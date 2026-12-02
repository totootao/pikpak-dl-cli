// Web 运行时：复用原项目核心引擎（Engine / Store / Drive / SessionManager），
// 但用文件凭证、dummy 剪贴板驱动，专注"单任务串行下载"的 Web 场景。
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Store } from "../src/state/store";
import { prepareState } from "../src/state/paths";
import { acquireQueueLock } from "../src/state/lock";
import { SessionManager } from "../src/auth/session";
import { PikpakClient } from "../src/pikpak/client";
import { Drive } from "../src/pikpak/drive";
import { AccountTier } from "../src/pikpak/tier";
import { Engine, type RuntimeEvent } from "../src/runtime/engine";
import { RuntimeSession } from "../src/runtime/session";
import { IntakeReceiver } from "../src/intake/receiver";
import { systemFiles } from "../src/platform/file-system";
import { refresh, identity, type Tokens } from "../src/pikpak/protocol";
import type { Clipboard } from "../src/intake/clipboard";
import type { ClipboardSnapshot } from "../src/platform/types";
import { AppError } from "../src/errors";
import { FileSecrets } from "./secrets";
import { CaptchaManager } from "./captcha";
import { saveActiveFiles } from "../src/runtime/active-files";
import { ensureMultiConnections } from "../src/download/connections";
import type { Transport } from "../src/pikpak/protocol";

// 网页端签发的 refresh_token 只能用「网页 client」刷新（client_id 与 token 绑定）。
// 原项目会动态注册一个新 client 并用它 refresh，导致 key does not match / invalid_grant。
// 这里固定使用 PikPak 官方网页客户端凭据（AList / Gopeed 等均在用）。
const WEB_CLIENT = {
  clientId: "YUMx5nI8ZU8Ap8pm",
  clientSecret: "dbw2OtmVEeuUvIptb1Coyg",
  redirectUri: "http://127.0.0.1/callback",
  authMethod: "client_secret_post" as const,
};

// PikPak 会对「浏览器 UA + client_secret」返回 permission_denied，
// 因此认证相关请求统一使用非浏览器 UA（与 AList 的 okhttp 行为一致）。
// 固定的设备 ID：PikPak drive API 要求 X-Device-ID，且重启后保持不变，避免 token 被判为换设备。
// PikPak 要求 device_id 为 32 位小写十六进制（网页取 localStorage.deviceid 末段前 32 字符）。
// 带横杠的 UUID 会导致签名验证失败（invalid captcha_sign），务必保持 32 hex 格式。
const DEVICE_ID = "57bef3c6f3614bc487cc39c458ee7f5c";
// captcha token 按账号隔离：每个账号有自己的 token 链和版本号。
// 共用一个实例会让 A 的 code=9 刷新把 B 的链也推进，导致两个账号交替 captcha_invalid。
const captchas = new Map<string, CaptchaManager>();
function captchaFor(accountId: string): CaptchaManager {
  let value = captchas.get(accountId);
  if (!value) { value = new CaptchaManager(apiTransport, DEVICE_ID); captchas.set(accountId, value); }
  return value;
}
function forgetCaptcha(accountId: string): void { captchas.delete(accountId); }

// 认证请求（登录/刷新/captcha init）不带 drive 的 X-Captcha-Token，用无账号 transport。
const apiTransport: Transport = async (input, init) => {
  const headers = new Headers(init?.headers ?? {});
  if (!headers.has("User-Agent")) headers.set("User-Agent", "okhttp/4.9.0");
  headers.set("X-Device-ID", DEVICE_ID);
  return fetch(input, { ...init, headers });
};

// drive 请求按账号注入 captcha token；code=9 时只刷新该账号自己的令牌链。
function createAccountTransport(accountId: string): Transport {
  return async (input, init) => {
    const captcha = captchaFor(accountId);
    const send = (token?: string) => {
      const headers = new Headers(init?.headers ?? {});
      if (!headers.has("User-Agent")) headers.set("User-Agent", "okhttp/4.9.0");
      headers.set("X-Device-ID", DEVICE_ID);
      const chosen = token ?? (init?.headers instanceof Headers ? init.headers.get("X-Captcha-Token") : null);
      if (chosen) headers.set("X-Captcha-Token", chosen);
      else if (!headers.has("X-Captcha-Token") && captcha.current()) headers.set("X-Captcha-Token", captcha.current());
      return fetch(input, { ...init, headers });
    };
    const isDrive = String(input).includes("api-drive.mypikpak.com");
    // 记录本次请求实际使用的令牌版本。并发请求同时收到 code=9 时，只有第一个版本最新者真正刷新；
    // 其余请求发现令牌版本已前进，直接用新令牌重放，避免链式 token 互相挤掉造成刷新风暴。
    const usedRevision = captcha.currentRevision();
    const first = await send();
    if (!isDrive || first.status !== 400) return first;
    // 检测 captcha_invalid（error_code 9）：刷新该账号的 token 后重放一次。
    let body: Record<string, unknown> = {};
    try { body = (await first.clone().json()) as Record<string, unknown>; } catch { return first; }
    const code = body.error_code;
    if (code !== 9 && body.error !== "captcha_invalid") return first;
    const { token, refreshed } = await captcha.refreshIfStale(usedRevision);
    console.log(refreshed ? `[captcha][${accountId.slice(0, 8)}] code=9 令牌失效，刷新后重试`
      : `[captcha][${accountId.slice(0, 8)}] 令牌已由并发请求刷新，直接用新令牌重放（rev=${usedRevision}→${captcha.currentRevision()}）`);
    // 用刷新后的令牌重放：显式提供 token，避免 send() 再次读取已被其他请求更新的 current()。
    return send(token);
  };
}

const AUTH_BASE = "https://user.mypikpak.com";

// 直接用账号密码登录，让容器自己拿到 refresh_token。
// 只在内存中使用密码，不落盘、不写日志；之后由 SessionManager 自动续期。
async function signInWithPassword(username: string, password: string): Promise<Tokens> {
  const headers = { "Content-Type": "application/json; charset=utf-8" };
  const initRes = await apiTransport(`${AUTH_BASE}/v1/shield/captcha/init`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      client_id: WEB_CLIENT.clientId,
      action: "POST:/v1/auth/signin",
      device_id: randomUUID(),
      captcha_token: "",
      meta: { username, client_version: "2.0.0", package_name: "com.pikpak.android" },
    }),
  });
  const initData: any = await initRes.json().catch(() => ({}));
  const captchaToken = typeof initData.captcha_token === "string" ? initData.captcha_token : "";

  const res = await apiTransport(`${AUTH_BASE}/v1/auth/signin`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      client_id: WEB_CLIENT.clientId,
      client_secret: WEB_CLIENT.clientSecret,
      username,
      password,
      captcha_token: captchaToken,
    }),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || typeof data.refresh_token !== "string" || !data.refresh_token) {
    const desc = data.error_description || data.error || `http_${res.status}`;
    throw new Error(`signin_failed: ${desc}`);
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: typeof data.expires_in === "number" ? data.expires_in : 0,
  };
}

export type JobView = {
  id: string;
  accountId: string;
  shareId: string;
  title: string | null;
  state: string;
  cancelled: boolean;
  bytes: number;
  size: number;
  percent: number;
  reason: string | null;
  files: number;
  completed: number;
};

const dummyClipboard: Clipboard = {
  async read(): Promise<ClipboardSnapshot | null> { return null; },
  async close(): Promise<void> {},
};

// 每个账号一套独立的引擎、会话、传输层与中断控制器，并行运行互不干扰。
type AccountRuntime = {
  accountId: string;
  session: RuntimeSession;
  engine: Engine;
  abort: AbortController;
  running: Promise<void>;
  transport: Transport;
};

export class WebRuntime {
  readonly secrets: FileSecrets;
  private store!: Store;
  private sessionManager!: SessionManager;
  private readonly runtimes = new Map<string, AccountRuntime>();
  private listeners = new Set<(event: RuntimeEvent) => void>();
  private lock: { release(): void } | null = null;
  private eventLog: Array<{ at: string; type: string; text: string }> = [];
  private activeAccountId: string | null = null;
  private outputRoot: string;
  private stateDir: string;

  get started(): boolean { return this.runtimes.size > 0; }

  constructor(stateDir: string, outputRoot: string) {
    this.stateDir = stateDir;
    this.outputRoot = outputRoot;
    this.secrets = new FileSecrets(join(stateDir, "secrets.json"));
  }

  async init(): Promise<void> {
    await this.secrets.load();
    const paths = await prepareState(this.stateDir);
    try { this.lock = acquireQueueLock(paths.lock); }
    catch { /* 另一个实例持锁；仍以只读方式读取状态 */ }
    this.store = new Store(paths.database, !this.lock);
    this.sessionManager = new SessionManager(this.secrets, apiTransport);
    // 触发旧版单会话迁移：把 session.current 升级为按账号索引，Web 的账号列表才有数据。
    for (const id of await this.sessionManager.accounts()) this.store.ensureAccount(id);
    const active = await this.activeAccount();
    if (active) this.activeAccountId = active;
  }

  // 已配置账号列表；active_account 作为提交任务时的默认账号。
  private async activeAccount(): Promise<string | null> {
    const ids = await this.sessionManager.accounts();
    if (!ids.length) return null;
    const preferred = this.store.config("active_account");
    if (preferred && ids.includes(preferred)) return preferred;
    return ids[ids.length - 1]!;
  }
  private accountOfJob(id: string): string | null {
    return this.store?.accountOfShare(id) ?? null;
  }

  // 用账号密码在容器内直接登录（走容器自己的网络/代理），自动获取并托管 token。
  async configureWithPassword(username: string, password: string): Promise<{ accountId: string; profile: { id: string; name: string | null; email: string | null } }> {
    const user = username.trim();
    if (!user || !password) throw new AppError("invalid_input");
    await this.secrets.set("openid-client.v1", JSON.stringify(WEB_CLIENT));
    const tokens = await signInWithPassword(user, password);
    return this.activate(tokens, tokens.refreshToken);
  }

  // 用手工粘贴的 refresh_token 建立会话（备用方式）。
  async configureCredentials(refreshToken: string): Promise<{ accountId: string; profile: { id: string; name: string | null; email: string | null } }> {
    const token = refreshToken.trim();
    if (!token) throw new AppError("invalid_input");
    // 固定写入网页 client，确保 refresh / 后续续期都用签发 token 的同一个 client。
    await this.secrets.set("openid-client.v1", JSON.stringify(WEB_CLIENT));
    const client = await this.sessionManager.client();
    // 用 refresh_token 换取 access_token（非浏览器 UA，避免 permission_denied）。
    const tokens = await refresh(client, token, apiTransport);
    return this.activate(tokens, token);
  }

  // 配额接口只作可读性探测：失败不阻断凭证配置。
  // 把服务端原始响应同时写入容器 stdout 与 Web 运行日志，方便定位代理/地区限制。
  private async probeQuota(accessToken: string): Promise<void> {
    const url = "https://api-drive.mypikpak.com/drive/v1/about";
    const browserUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    const auth = `Bearer ${accessToken}`;
    const variants = [
      { label: "okhttp", headers: { "User-Agent": "okhttp/4.9.0", Authorization: auth } },
      { label: "browser", headers: { "User-Agent": browserUa, Authorization: auth } },
      // 开源实现（AList）会额外带 X-Device-ID，一并探测，便于判断是否为请求头差异。
      { label: "browser+device", headers: { "User-Agent": browserUa, "X-Device-ID": randomUUID(), Authorization: auth } },
    ];
    const record = (text: string) => {
      console.log("[quota] " + text);
      this.eventLog.push({ at: new Date().toISOString(), type: "warning", text: "[quota] " + text });
      if (this.eventLog.length > 300) this.eventLog.shift();
    };
    for (const v of variants) {
      try {
        const res = await fetch(url, {
          headers: v.headers,
          signal: AbortSignal.timeout(15_000),
        });
        const body = (await res.text()).slice(0, 600);
        record(`${v.label}: http=${res.status} body=${body}`);
        if (res.ok && !/"error"\s*:/i.test(body)) return;
      } catch (err) {
        record(`${v.label}: request failed: ${(err as Error)?.message ?? String(err)}`);
      }
    }
    record("配额接口不可用（不阻断登录）；若后续下载报同样错误，多半是容器代理出口被 PikPak 判定为机房 IP");
  }

  private async activate(tokens: Tokens, fallbackRefreshToken?: string): Promise<{ accountId: string; profile: { id: string; name: string | null; email: string | null } }> {
    const client = await this.sessionManager.client();
    const id = await identity(tokens.accessToken, apiTransport);
    await this.probeQuota(tokens.accessToken);
    // 只接受新会话，不再 logout：其他账号的 token 与任务必须保留。
    const refreshToken = tokens.refreshToken ?? fallbackRefreshToken;
    // exactOptionalPropertyTypes：refreshToken 为 undefined 时不能显式写进对象。
    const acceptTokens: Tokens = refreshToken ? { ...tokens, refreshToken } : { accessToken: tokens.accessToken, expiresIn: tokens.expiresIn, ...(tokens.scope ? { scope: tokens.scope } : {}) };
    const accountId = await this.sessionManager.accept(acceptTokens, client);
    this.store.ensureAccount(accountId);
    this.store.setConfig("active_account", accountId);
    this.store.clearAuthenticationPause(accountId);
    // 单任务串行：每个账号同时只下载 1 个文件，云盘只保留 1 份副本；
    // 同一个文件使用多连接 Range 并行下载，全部写入同一个 .pikpak-part。
    saveActiveFiles(this.store, 1);
    ensureMultiConnections(this.store);
    this.activeAccountId = accountId;
    // 预热该账号自己的 captcha token：drive API（扫描/列目录）必须带有效的 X-Captcha-Token。
    await this.ensureCaptcha(accountId);
    const profile = await this.sessionManager.profile(accountId);
    return { accountId, profile };
  }

  // 确保该账号的 captcha 管理器存在且已预热。容器重启后按持久化账号重建。
  private async ensureCaptcha(accountId: string): Promise<void> {
    const captcha = captchaFor(accountId);
    captcha.setUserId(accountId);
    if (captcha.current()) return;
    try {
      await captcha.refresh();
      this.eventLog.push({ at: new Date().toISOString(), type: "info", text: `[${accountId.slice(0, 8)}] 验证码令牌已就绪` });
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      console.log(`[captcha][${accountId.slice(0, 8)}] 预热失败：` + msg);
      this.eventLog.push({ at: new Date().toISOString(), type: "warning", text: `[${accountId.slice(0, 8)}] 验证码令牌预热失败：` + msg });
    }
  }

  hasCredentials(): boolean { return this.secrets.hasCredentials(); }

  // 清除全部账号凭证（保留兼容）或只清除指定账号。
  async clearCredentials(accountId?: string): Promise<void> {
    if (accountId) {
      await this.stopRuntime(accountId);
      await this.sessionManager.forget(accountId).catch(() => {});
      forgetCaptcha(accountId);
      const active = await this.activeAccount();
      if (active) this.store.setConfig("active_account", active);
      this.activeAccountId = active;
      return;
    }
    await this.stopRuntime();
    await this.sessionManager?.logout().catch(() => {});
    await this.secrets.clearCredentials();
    captchas.clear();
    this.activeAccountId = null;
  }

  credentialsReady(): boolean {
    return this.hasCredentials() && this.secrets.accountIds().length > 0;
  }

  setOutputRoot(path: string): void {
    this.store.setConfig("output_root", path);
    this.outputRoot = path;
  }

  getOutputRoot(): string {
    return this.store.config("output_root") ?? this.outputRoot;
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: RuntimeEvent, accountId?: string): void {
    const label = accountId ? `[${accountId.slice(0, 8)}] ` : "";
    const raw = this.describe(event);
    const text = event.type === "progress" ? raw : label + raw;
    const at = new Date().toISOString();
    this.eventLog.push({ at, type: event.type, text });
    if (this.eventLog.length > 300) this.eventLog.shift();
    // 同步打到容器 stdout，方便 `docker logs` 排错（Web 页面与 Docker 日志一致）。
    // progress 每 250ms 一条，打进 stdout 会刷屏（页面进度条仍从 eventLog/listeners 正常更新），故只跳过它的 stdout。
    if (event.type !== "progress") console.log(`[event] ${at} ${event.type}${text ? " " + text : ""}`);
    for (const l of this.listeners) { try { l(event); } catch { /* ignore */ } }
  }

  private describe(event: RuntimeEvent): string {
    const id = "id" in event && event.id ? ` ${event.id}` : "";
    switch (event.type) {
      case "started": return "下载引擎已启动";
      case "stopped": return "下载引擎已停止";
      case "received": return `已接收任务${id}`;
      case "trace": return `trace: ${event.reason ?? ""}`;
      case "cloud_cleanup": return `云端清理: ${event.reason ?? ""}`;
      case "scanning": return `正在扫描分享${id}`;
      case "scan_error": return `扫描失败${id}：${event.reason ?? "未知错误"}`;
      case "saving": return `正在转存${id}`;
      case "downloading": return `正在下载${id}`;
      case "completed": return `文件完成${id}`;
      // 文件瞬时失败会反复重试，必须把失败原因打进日志，否则只有 "file_waiting" 无法定位卡点。
      case "file_waiting": return `文件等待处理${id}，原因=${event.reason ?? "未知"}`;
      case "paused": return `已暂停：${event.reason}`;
      case "intake_issues": return "分享文本解析有问题，请检查链接与提取码";
      case "intake_failed": return `任务提交失败：${event.reason}`;
      case "command_failed": return `操作失败：${event.reason}`;
      case "progress": return "";
      default: return `${event.type}${id}`;
    }
  }

  // 启动后台执行器（幂等）：不传 accountId 时启动所有已配置账号，每个账号独立并行。
  async start(accountId?: string): Promise<void> {
    if (!this.credentialsReady()) throw new AppError("login_required");
    const ids = accountId ? [accountId] : await this.sessionManager.accounts();
    for (const id of ids) await this.startAccount(id);
  }

  private async startAccount(account: string): Promise<void> {
    if (this.runtimes.has(account)) return;
    console.log(`[start] 引擎启动 account=${account}`);
    // 容器重启后 captcha 缓存丢失，按持久化的账号 ID 重新预热。
    await this.ensureCaptcha(account);
    // 清掉上次运行残留的所有运行时标记：暂停、限流、队列暂停都是上一次进程对当时环境
    // （token、出口 IP、云盘空间）的判断，重启后条件可能已变化，应重新评估。
    // 关键：扫描只被 authentication/permission/database 阻断，但下载与转存被【所有】暂停阻断，
    // 且命中时静默跳过——残留 traffic_quota/local_space 等会导致"扫描完成但零下载"。
    // 真正的条件问题会在下一轮下载/转存中重新检测并重新暂停，不会因清除而丢失。
    const residual = this.store.paused(account);
    const rateLimited = this.store.rateLimited(account);
    const queuePaused = this.store.config("queue_paused") === "1";
    if (residual) this.store.clearAllPauses(account);
    if (rateLimited) this.store.clearRateLimit(account);
    if (queuePaused) this.store.setConfig("queue_paused", "0");
    if (residual || rateLimited || queuePaused) {
      const parts: string[] = [];
      if (residual) parts.push(`暂停=${residual.reason}`);
      if (rateLimited) parts.push("限流");
      if (queuePaused) parts.push("队列暂停");
      const msg = `[start][${account.slice(0, 8)}] 已清除上次运行残留的 ${parts.join("/")}，恢复扫描与下载`;
      console.log(msg);
      this.eventLog.push({ at: new Date().toISOString(), type: "info", text: msg });
    }
    // 旧版本把 needs_reconciliation（机房 IP / NAS 身份抖动）误判为 needs_attention 永久终态，
    // 这些文件会卡住、part 不改名、云盘副本不回收。更新后重启时把这类误判恢复为可调度状态。
    const revived = this.store.reviveReconciliationAttention(account);
    if (revived > 0) {
      const msg = `[start][${account.slice(0, 8)}] 已恢复 ${revived} 个被误判为需核对的文件，重新排队下载`;
      console.log(msg);
      this.eventLog.push({ at: new Date().toISOString(), type: "info", text: msg });
    }
    const root = this.getOutputRoot();
    await mkdir(root, { recursive: true });
    // 每个分享有自己的 output_root（改过目录或旧任务可能不同）。启动时不预建这些目录，
    // 下载时 FileWorkspace.open 会因目录不存在抛错，被一律归类为 target_unavailable 并永久暂停，
    // 表现为"扫描完成但零下载"。这里统一补齐，避免历史任务卡死。
    for (const share of this.store.shares(account)) {
      if (!share.outputRoot || share.outputRoot === root) continue;
      try { await mkdir(share.outputRoot, { recursive: true }); }
      catch (err) { console.log(`[start][${account.slice(0, 8)}] 预建分享目录失败 ${share.outputRoot}: ${String((err as Error)?.message ?? err)}`); }
    }
    const filesystem = systemFiles();
    const secrets = this.secrets;
    // 每个账号独立的 transport：drive 请求注入该账号自己的 captcha token。
    const transport = createAccountTransport(account);
    const client = new PikpakClient(this.sessionManager, this.store, transport);
    const drive = new Drive(client, account);
    const tier = new AccountTier(client, account, this.store);
    // 省空间串行模式：每个账号同时只下载 1 个文件，云盘只保留 1 份副本；
    // 同一个文件使用多连接 Range 并行下载，全部写入同一个 .pikpak-part。
    const engine = new Engine(this.store, secrets, drive, filesystem, event => this.emit(event, account), undefined, undefined,
      { tier, incrementalScan: true, serialSave: true });
    const receiver = new IntakeReceiver(this.store, secrets, account, root);
    const session = new RuntimeSession(this.store, account, engine, receiver, dummyClipboard);
    // 关闭剪贴板监听：Web 只走手动提交。
    this.store.setConfig("clipboard_watch", "0");
    const abort = new AbortController();
    const running = session.run(abort.signal)
      .catch(err => { this.eventLog.push({ at: new Date().toISOString(), type: "error", text: `[${account.slice(0, 8)}] ${String(err?.message ?? err)}` }); })
      .finally(async () => { await filesystem.close(); });
    this.runtimes.set(account, { accountId: account, session, engine, abort, running, transport });
    // App 风格主动清理：引擎启动后强制清理一次历史遗留/超额转存副本（异步不阻塞下载）。
    // 只留最近用到的 1 份，删前删后按 id 实查确认真删了才清账本，全链路日志见 docker logs。
    void engine.cleanupCloud(true, abort.signal);
  }

  async stopRuntime(accountId?: string): Promise<void> {
    const ids = accountId ? [accountId] : [...this.runtimes.keys()];
    for (const id of ids) {
      const runtime = this.runtimes.get(id);
      if (!runtime) continue;
      runtime.abort.abort();
      if (runtime.running) await Promise.race([runtime.running, new Promise(r => setTimeout(r, 8000))]);
      this.runtimes.delete(id);
    }
  }

  // 提交分享任务；可指定账号，默认提交到当前账号。
  async submit(text: string, accountId?: string): Promise<{ ok: boolean; ids: string[]; issues: string[]; reason?: string }> {
    const account = accountId ?? await this.activeAccount();
    if (!account) return { ok: false, ids: [], issues: [], reason: "login_required" };
    await this.start(account);
    const runtime = this.runtimes.get(account)!;
    const result = await runtime.session.command({ kind: "submitText", text });
    return result.ok
      ? { ok: true, ids: result.ids, issues: result.issues }
      : { ok: false, ids: [], issues: [], reason: result.reason };
  }

  // 补填提取码。
  async setPassCode(id: string, passCode: string, accountId?: string): Promise<{ ok: boolean; reason?: string }> {
    const account = accountId ?? this.accountOfJob(id) ?? await this.activeAccount();
    const runtime = account ? this.runtimes.get(account) : null;
    if (!runtime) return { ok: false, reason: "not_running" };
    const result = await runtime.session.command({ kind: "setPassCode", id, passCode });
    return result.ok ? { ok: true } : { ok: false, reason: result.reason };
  }

  // 任务列表（含进度）：默认返回所有账号的任务。
  jobs(accountId?: string): JobView[] {
    if (!this.store) return [];
    const ids = accountId ? [accountId] : this.secrets.accountIds();
    const result: JobView[] = [];
    for (const account of ids) {
      for (const share of this.store.shares(account)) {
        const views = this.store.fileViews(account, share.id);
        let bytes = 0n, size = 0n, completed = 0;
        for (const f of views) {
          bytes += f.checkpoint ?? 0n;
          size += f.size ?? 0n;
          if (f.state === "completed") completed += 1;
        }
        const summary = this.store.summary(account, share.id);
        const percent = size > 0n ? Math.min(100, Math.round(Number(bytes * 100n / size))) : 0;
        result.push({
          id: share.id,
          accountId: account,
          shareId: share.remoteId,
          title: null,
          state: summary.status,
          cancelled: Boolean(share.cancelled),
          bytes: Number(bytes),
          size: Number(size),
          percent,
          reason: summary.reason ?? null,
          files: summary.total,
          completed: summary.completed,
        });
      }
    }
    return result;
  }

  private async runtimeFor(id: string): Promise<{ account: string; runtime: AccountRuntime | null }> {
    const account = this.accountOfJob(id) ?? await this.activeAccount() ?? "";
    let runtime = this.runtimes.get(account) ?? null;
    if (!runtime && account && this.credentialsReady()) {
      await this.start(account);
      runtime = this.runtimes.get(account) ?? null;
    }
    return { account, runtime };
  }

  async cancel(id: string): Promise<void> {
    const { runtime } = await this.runtimeFor(id);
    if (runtime) await runtime.session.command({ kind: "cancel", id });
  }
  // 取消任务（仅打取消标记，保留记录，可重试/重新添加）。
  async cancelJob(id: string): Promise<void> {
    const { account, runtime } = await this.runtimeFor(id);
    if (runtime) await runtime.session.command({ kind: "cancel", id });
    else if (account) this.store.cancel(account, id);
  }
  async retry(id: string): Promise<void> {
    const { account, runtime } = await this.runtimeFor(id);
    console.log(`[retry] 收到重试请求 id=${id} account=${account} session=${runtime ? "有" : "无"}`);
    if (runtime) await runtime.session.command({ kind: "retry", id });
    else if (account) this.store.retry(account, id);
    if (account) {
      const s = this.store.summary(account, id);
      console.log(`[retry] 完成后状态 status=${s.status} total=${s.total} reason=${s.reason ?? "none"}`);
    }
  }
  async deleteJob(id: string): Promise<void> {
    const { account, runtime } = await this.runtimeFor(id);
    if (!account) return;
    // 先取消在途任务，停止下载/扫描，避免删除后引擎又写回记录。
    if (runtime) await runtime.session.command({ kind: "cancel", id });
    else this.store.cancel(account, id);
    // 级联删除本地任务记录（不动云盘副本与已下载文件）。
    const reference = this.store.deleteShare(account, id);
    if (reference) {
      const { collectShareAccess } = await import("../src/auth/share-access");
      await collectShareAccess(this.store, this.secrets, reference).catch(() => false);
    }
    console.log(`[delete] 已删除任务 ${id}`);
  }

  // 所有已配置账号的资料（名称/邮箱从会话资料读取，失败则只返回 ID）。
  async accounts(): Promise<Array<{ id: string; name: string | null; email: string | null }>> {
    const ids = await this.sessionManager.accounts();
    const result: Array<{ id: string; name: string | null; email: string | null }> = [];
    for (const id of ids) {
      try {
        const profile = await this.sessionManager.profile(id);
        result.push({ id, name: profile.name, email: profile.email });
      } catch { result.push({ id, name: null, email: null }); }
    }
    return result;
  }

  // 切换默认提交账号。
  async activateAccount(accountId: string): Promise<void> {
    const ids = await this.sessionManager.accounts();
    if (!ids.includes(accountId)) throw new AppError("login_required");
    this.store.setConfig("active_account", accountId);
    this.activeAccountId = accountId;
  }

  events(since = 0): Array<{ at: string; type: string; text: string }> { return this.eventLog.slice(since); }

  async status(): Promise<{ ready: boolean; running: boolean; account: string | null; accounts: Array<{ id: string; running: boolean; jobs: number }>; outputRoot: string | null; jobs: number }> {
    const ids = await this.sessionManager.accounts();
    const accounts = ids.map(id => ({ id, running: this.runtimes.has(id), jobs: this.store.shares(id).length }));
    return {
      ready: ids.length > 0,
      running: this.runtimes.size > 0,
      account: await this.activeAccount(),
      accounts,
      outputRoot: this.store?.config("output_root") ?? null,
      jobs: accounts.reduce((sum, item) => sum + item.jobs, 0),
    };
  }

  close(): void {
    for (const runtime of this.runtimes.values()) runtime.abort.abort();
    this.store?.close();
    this.lock?.release();
  }
}
