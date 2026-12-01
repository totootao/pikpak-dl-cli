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
// captcha token 由 activate() 建立并预热；drive 请求自动带上当前 token。
let captcha: CaptchaManager | null = null;
const apiTransport: Transport = async (input, init) => {
  const send = () => {
    const headers = new Headers(init?.headers ?? {});
    if (!headers.has("User-Agent")) headers.set("User-Agent", "okhttp/4.9.0");
    headers.set("X-Device-ID", DEVICE_ID);
    // drive API 必须带 X-Captcha-Token（error_code 9 = captcha_invalid）。
    // 调用方若已显式提供则尊重它（刷新请求会带旧 token）；否则注入缓存的当前值。
    if (!headers.has("X-Captcha-Token") && captcha?.current()) headers.set("X-Captcha-Token", captcha.current());
    return fetch(input, { ...init, headers });
  };
  const isDrive = String(input).includes("api-drive.mypikpak.com");
  // 记录本次请求实际使用的令牌版本。并发请求同时收到 code=9 时，只有第一个版本最新者真正刷新；
  // 其余请求发现令牌版本已前进，直接用新令牌重放，避免链式 token 互相挤掉造成刷新风暴。
  const usedRevision = captcha?.currentRevision() ?? 0;
  const first = await send();
  if (!isDrive || !captcha || first.status !== 400) return first;
  // 检测 captcha_invalid（error_code 9）：刷新 token 后用新 token 重放一次。
  let body: Record<string, unknown> = {};
  try { body = (await first.clone().json()) as Record<string, unknown>; } catch { return first; }
  const code = body.error_code;
  if (code !== 9 && body.error !== "captcha_invalid") return first;
  const { token, refreshed } = await captcha.refreshIfStale(usedRevision);
  console.log(refreshed ? "[captcha] code=9 令牌失效，刷新后重试" : `[captcha] 令牌已由并发请求刷新，直接用新令牌重放（rev=${usedRevision}→${captcha.currentRevision()}）`);
  // 用刷新后的令牌重放：显式提供 token，避免 send() 再次读取已被其他请求更新的 current()。
  const headers = new Headers(init?.headers ?? {});
  if (!headers.has("User-Agent")) headers.set("User-Agent", "okhttp/4.9.0");
  headers.set("X-Device-ID", DEVICE_ID);
  headers.set("X-Captcha-Token", token);
  return fetch(input, { ...init, headers });
};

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

export class WebRuntime {
  readonly secrets: FileSecrets;
  private store!: Store;
  private sessionManager!: SessionManager;
  private drive!: Drive;
  private client!: PikpakClient;
  private session: RuntimeSession | null = null;
  private engine: Engine | null = null;
  private abort: AbortController | null = null;
  private running: Promise<void> | null = null;
  private listeners = new Set<(event: RuntimeEvent) => void>();
  private lock: { release(): void } | null = null;
  private eventLog: Array<{ at: string; type: string; text: string }> = [];
  private started = false;
  private accountId: string | null = null;
  private outputRoot: string;
  private stateDir: string;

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
    // 清掉旧会话后写入新会话。
    await this.sessionManager.logout().catch(() => {});
    const accountId = await this.sessionManager.accept(
      { ...tokens, refreshToken: tokens.refreshToken ?? fallbackRefreshToken }, client);
    this.store.ensureAccount(accountId);
    this.store.setConfig("active_account", accountId);
    this.store.clearAuthenticationPause(accountId);
    // 单任务串行：同时只下载 1 个文件，云盘只保留 1 份副本；
    // 同一个文件使用多连接 Range 并行下载，全部写入同一个 .pikpak-part。
    saveActiveFiles(this.store, 1);
    ensureMultiConnections(this.store);
    this.accountId = accountId;
    // 预热 captcha token：drive API（扫描/列目录）必须带有效的 X-Captcha-Token。
    await this.ensureCaptcha(accountId);
    const profile = await this.sessionManager.profile(accountId);
    return { accountId, profile };
  }

  // 确保 captcha 管理器存在且已预热。容器重启后需按持久化的 accountId 重建。
  private async ensureCaptcha(accountId: string): Promise<void> {
    const userId = accountId || this.store.config("active_account") || "";
    if (!captcha) {
      captcha = new CaptchaManager(apiTransport, DEVICE_ID);
    }
    captcha.setUserId(userId);
    if (captcha.current()) return;
    try {
      await captcha.refresh();
      this.eventLog.push({ at: new Date().toISOString(), type: "info", text: "验证码令牌已就绪" });
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      console.log("[captcha] 预热失败：" + msg);
      this.eventLog.push({ at: new Date().toISOString(), type: "warning", text: "验证码令牌预热失败：" + msg });
    }
  }

  hasCredentials(): boolean { return this.secrets.hasCredentials(); }

  async clearCredentials(): Promise<void> {
    await this.stopRuntime();
    await this.sessionManager?.logout().catch(() => {});
    await this.secrets.clearCredentials();
    this.accountId = null;
  }

  credentialsReady(): boolean {
    return this.hasCredentials() && Boolean(this.store?.config("active_account"));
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

  private emit(event: RuntimeEvent): void {
    const text = this.describe(event);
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

  // 启动后台执行器（幂等）。
  async start(): Promise<void> {
    if (this.started) return;
    if (!this.credentialsReady()) throw new AppError("login_required");
    const account = this.store.config("active_account")!;
    console.log(`[start] 引擎启动 account=${account}`);
    this.accountId = account;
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
      const msg = `[start] 已清除上次运行残留的 ${parts.join("/")}，恢复扫描与下载`;
      console.log(msg);
      this.eventLog.push({ at: new Date().toISOString(), type: "info", text: msg });
    }
    // 旧版本把 needs_reconciliation（机房 IP / NAS 身份抖动）误判为 needs_attention 永久终态，
    // 这些文件会卡住、part 不改名、云盘副本不回收。更新后重启时把这类误判恢复为可调度状态。
    const revived = this.store.reviveReconciliationAttention(account);
    if (revived > 0) {
      const msg = `[start] 已恢复 ${revived} 个被误判为需核对的文件，重新排队下载`;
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
      catch (err) { console.log(`[start] 预建分享目录失败 ${share.outputRoot}: ${String((err as Error)?.message ?? err)}`); }
    }
    const filesystem = systemFiles();
    const secrets = this.secrets;
    const client = new PikpakClient(this.sessionManager, this.store, apiTransport);
    const drive = new Drive(client, account);
    const tier = new AccountTier(client, account, this.store);
    // 省空间串行模式：Web 面向小云盘用户，关闭预转存、单文件串行、下载完成后立即回收副本，
    // 保证同一时刻云盘里最多只有正在处理的那一份副本，避免转存远快于下载导致空间被占满。
    const engine = new Engine(this.store, secrets, drive, filesystem, event => this.emit(event), undefined, undefined,
      { tier, incrementalScan: true, serialSave: true });
    const receiver = new IntakeReceiver(this.store, secrets, account, root);
    const session = new RuntimeSession(this.store, account, engine, receiver, dummyClipboard);
    // 关闭剪贴板监听：Web 只走手动提交。
    this.store.setConfig("clipboard_watch", "0");
    this.session = session;
    this.engine = engine;
    this.abort = new AbortController();
    this.started = true;
    this.running = session.run(this.abort.signal)
      .catch(err => { this.eventLog.push({ at: new Date().toISOString(), type: "error", text: String(err?.message ?? err) }); })
      .finally(async () => { await filesystem.close(); });
  }

  async stopRuntime(): Promise<void> {
    this.abort?.abort();
    if (this.running) await Promise.race([this.running, new Promise(r => setTimeout(r, 8000))]);
    this.started = false;
    this.session = null;
    this.engine = null;
    this.abort = null;
    this.running = null;
  }

  // 提交分享任务；text 可以是链接+提取码，或整段复制的分享文本。
  async submit(text: string): Promise<{ ok: boolean; ids: string[]; issues: string[]; reason?: string }> {
    if (!this.credentialsReady()) return { ok: false, ids: [], issues: [], reason: "login_required" };
    if (!this.started) await this.start();
    const result = await this.session!.command({ kind: "submitText", text });
    return result.ok
      ? { ok: true, ids: result.ids, issues: result.issues }
      : { ok: false, ids: [], issues: [], reason: result.reason };
  }

  // 补填提取码。
  async setPassCode(id: string, passCode: string): Promise<{ ok: boolean; reason?: string }> {
    if (!this.session) return { ok: false, reason: "not_running" };
    const result = await this.session.command({ kind: "setPassCode", id, passCode });
    return result.ok ? { ok: true } : { ok: false, reason: result.reason };
  }

  // 任务列表（含进度）。
  jobs(): JobView[] {
    if (!this.store) return [];
    const account = this.store.config("active_account");
    if (!account) return [];
    const shares = this.store.shares(account);
    return shares.map(share => {
      const views = this.store.fileViews(account, share.id);
      let bytes = 0n, size = 0n, completed = 0;
      for (const f of views) {
        bytes += f.checkpoint ?? 0n;
        size += f.size ?? 0n;
        if (f.state === "completed") completed += 1;
      }
      const summary = this.store.summary(account, share.id);
      const percent = size > 0n ? Math.min(100, Math.round(Number(bytes * 100n / size))) : 0;
      return {
        id: share.id,
        shareId: share.remoteId,
        title: share.title ?? null,
        state: summary.status,
        cancelled: Boolean(share.cancelled),
        bytes: Number(bytes),
        size: Number(size),
        percent,
        reason: summary.reason ?? null,
        files: summary.total,
        completed: summary.completed,
      };
    });
  }

  // 取消 / 重试 / 删除任务。
  async cancel(id: string): Promise<void> { if (this.session) await this.session.command({ kind: "cancel", id }); }
  // 取消任务（仅打取消标记，保留记录，可重试/重新添加）。
  async cancelJob(id: string): Promise<void> {
    if (this.session) await this.session.command({ kind: "cancel", id });
    else {
      const account = this.store?.config("active_account");
      if (account) this.store.cancel(account, id);
    }
  }
  async retry(id: string): Promise<void> {
    console.log(`[retry] 收到重试请求 id=${id} session=${this.session ? "有" : "无"}`);
    if (!this.session && this.credentialsReady()) {
      // 引擎尚未启动（如刚重启、自动恢复未完成）：先启动，确保重试的任务有人消费。
      await this.start();
    }
    if (this.session) await this.session.command({ kind: "retry", id });
    else { this.store.retry(this.store.config("active_account")!, id); }
    const s = this.store.summary(this.store.config("active_account")!, id);
    console.log(`[retry] 完成后状态 status=${s.status} total=${s.total} reason=${s.reason ?? "none"}`);
  }
  async deleteJob(id: string): Promise<void> {
    const account = this.store?.config("active_account");
    if (!account) return;
    // 先取消在途任务，停止下载/扫描，避免删除后引擎又写回记录。
    if (this.session) await this.session.command({ kind: "cancel", id });
    else this.store.cancel(account, id);
    // 级联删除本地任务记录（不动云盘副本与已下载文件）。
    const reference = this.store.deleteShare(account, id);
    if (reference) {
      const { collectShareAccess } = await import("../src/auth/share-access");
      await collectShareAccess(this.store, this.secrets, reference).catch(() => false);
    }
    console.log(`[delete] 已删除任务 ${id}`);
  }

  account(): { id: string; name: string | null; email: string | null } | null {
    const id = this.store?.config("active_account");
    if (!id) return null;
    // 名称/邮箱从已保存的会话资料读取较麻烦，这里返回 ID 即可。
    return { id, name: null, email: null };
  }

  events(since = 0): Array<{ at: string; type: string; text: string }> { return this.eventLog.slice(since); }

  status(): { ready: boolean; running: boolean; account: string | null; outputRoot: string | null; jobs: number } {
    return {
      ready: this.credentialsReady(),
      running: this.started,
      account: this.store?.config("active_account") ?? null,
      outputRoot: this.store?.config("output_root") ?? null,
      jobs: this.store ? this.store.shares(this.store.config("active_account") ?? "").length : 0,
    };
  }

  close(): void {
    this.abort?.abort();
    this.store?.close();
    this.lock?.release();
  }
}
