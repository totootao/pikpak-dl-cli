import { randomUUID } from "node:crypto";
import { AppError } from "../errors";
import type { SecretStore } from "../platform/types";
import { discover, identity, profile, quotaReadable, refresh, register, transport, type Client, type Profile, type Tokens, type Transport } from "../pikpak/protocol";
import { grantedScopes } from "./permissions";

// scopes：服务端授予的授权范围；旧记录或服务端未返回时省略，读作未知。
type Session = { accountId: string; clientId: string; accessKey: string; refreshKey?: string; expiresAt: number; scopes?: string[] };
type Pending = { candidate: Session; cleanup: string[]; phase: "preparing" | "ready" };
const tokenReference = (value: unknown): value is string => typeof value === "string" && /^session\.[0-9a-f-]{36}\.(access|refresh)$/.test(value);
function parseSession(raw: string): Session {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new AppError("credentials_unavailable"); }
  if (!value || typeof value !== "object") throw new AppError("credentials_unavailable");
  const record = value as Record<string, unknown>;
  if (typeof record.accountId !== "string" || !record.accountId || typeof record.clientId !== "string" || !record.clientId
    || !tokenReference(record.accessKey) || (record.refreshKey !== undefined && !tokenReference(record.refreshKey))
    || typeof record.expiresAt !== "number" || !Number.isFinite(record.expiresAt)
    || (record.scopes !== undefined && !(Array.isArray(record.scopes) && record.scopes.every(item => typeof item === "string")))) throw new AppError("credentials_unavailable");
  return record as Session;
}
const keys = (session: Session | null): string[] => session ? [session.accessKey, ...(session.refreshKey ? [session.refreshKey] : [])] : [];

// 多账号：每个账号独立的 session/pending，另用索引记录账号顺序。
// session.current 保留为「CLI 当前账号」镜像，单账号 CLI 行为不变；Web 不再依赖它判断是否有凭证。
const ACCOUNTS_KEY = "session.accounts";
const sessionKey = (accountId: string) => `session.account.${accountId}`;
const pendingKey = (accountId: string) => `session.pending.${accountId}`;

export class SessionManager {
  private readonly flights = new Map<string, Promise<{ accountId: string; token: string; renewed: boolean }>>();
  private readonly blocked = new Set<string>();
  private accountsFlight: Promise<string[]> | null = null;
  constructor(private readonly secrets: SecretStore, private readonly http: Transport = transport,
    private readonly onFailure: (accountId: string) => void = () => {}, private readonly now = Date.now) {}

  // 账号索引：首次读取时把旧版单会话升级为多会话结构。
  private async accountIds(): Promise<string[]> {
    if (this.accountsFlight) return this.accountsFlight;
    this.accountsFlight = this.loadAccountIds().finally(() => { this.accountsFlight = null; });
    return this.accountsFlight;
  }
  private async loadAccountIds(): Promise<string[]> {
    const raw = await this.secrets.get(ACCOUNTS_KEY);
    let ids: string[] = [];
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) ids = parsed.filter((value): value is string => typeof value === "string" && value.length > 0);
      } catch { /* 损坏的索引按空处理 */ }
    }
    if (ids.length === 0) {
      // 旧版单会话迁移：把 session.current 转为该账号的独立记录。
      const legacy = await this.secrets.get("session.current");
      if (legacy) {
        try {
          const session = parseSession(legacy);
          ids = [session.accountId];
          await this.secrets.set(sessionKey(session.accountId), legacy);
          await this.secrets.set(ACCOUNTS_KEY, JSON.stringify(ids));
        } catch { /* 旧会话损坏则忽略 */ }
      }
    }
    return ids;
  }
  private async registerAccount(accountId: string): Promise<void> {
    const ids = await this.accountIds();
    if (ids.includes(accountId)) return;
    ids.push(accountId);
    await this.secrets.set(ACCOUNTS_KEY, JSON.stringify(ids));
  }
  // 已配置且仍可解析会话的账号列表。
  async accounts(): Promise<string[]> {
    const ids = await this.accountIds();
    const result: string[] = [];
    for (const id of ids) if (await this.currentFor(id)) result.push(id);
    return result;
  }

  private async currentFor(accountId: string): Promise<Session | null> {
    const raw = await this.secrets.get(sessionKey(accountId));
    if (raw) return parseSession(raw);
    // 兼容尚未迁移的旧版单会话。
    const legacy = await this.secrets.get("session.current");
    if (legacy) {
      const session = parseSession(legacy);
      if (session.accountId === accountId) return session;
    }
    return null;
  }
  private async pendingFor(accountId: string): Promise<Pending | null> {
    let raw = await this.secrets.get(pendingKey(accountId));
    if (!raw) {
      const legacy = await this.secrets.get("session.pending");
      if (legacy) {
        try { if ((JSON.parse(legacy) as Pending)?.candidate?.accountId === accountId) raw = legacy; } catch { /* ignore */ }
      }
    }
    if (!raw) return null;
    let value: Pending;
    try { value = JSON.parse(raw) as Pending; } catch { throw new AppError("credentials_unavailable"); }
    if (!value || !["preparing", "ready"].includes(value.phase) || !Array.isArray(value.cleanup) || !value.cleanup.every(tokenReference)) throw new AppError("credentials_unavailable");
    return { ...value, candidate: parseSession(JSON.stringify(value.candidate)) };
  }

  // 只清理指定账号的旧代次 token，不触碰其他账号。
  private async cleanup(accountId: string, pending: Pending): Promise<void> {
    const retained = new Set(keys(pending.candidate));
    for (const reference of pending.cleanup) if (!retained.has(reference)) await this.secrets.delete(reference);
    await this.secrets.delete(pendingKey(accountId));
    const legacy = await this.secrets.get("session.pending");
    if (legacy) {
      try { if ((JSON.parse(legacy) as Pending)?.candidate?.accountId === accountId) await this.secrets.delete("session.pending"); } catch { /* ignore */ }
    }
  }
  private async recover(accountId: string): Promise<void> {
    const pending = await this.pendingFor(accountId);
    if (!pending) return;
    const access = await this.secrets.get(pending.candidate.accessKey);
    const refreshValue = pending.candidate.refreshKey ? await this.secrets.get(pending.candidate.refreshKey) : true;
    if (!access || !refreshValue) throw new AppError("authorization_failed");
    if (await identity(access, this.http) !== pending.candidate.accountId) throw new AppError("account_mismatch");
    await this.secrets.set(sessionKey(accountId), JSON.stringify(pending.candidate));
    await this.secrets.set("session.current", JSON.stringify(pending.candidate));
    await this.cleanup(accountId, pending);
  }
  async client(redirectUri = "http://127.0.0.1:53683/callback"): Promise<Client> {
    const raw = await this.secrets.get("openid-client.v1");
    if (raw) {
      let value: unknown;
      try { value = JSON.parse(raw); } catch { throw new AppError("credentials_unavailable"); }
      if (!value || typeof value !== "object") throw new AppError("credentials_unavailable");
      const client = value as Partial<Client>;
      if (typeof client.clientId !== "string" || !client.clientId || typeof client.clientSecret !== "string" || !client.clientSecret
        || typeof client.redirectUri !== "string" || client.authMethod !== "client_secret_post") throw new AppError("credentials_unavailable");
      const url = new URL(client.redirectUri);
      if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/callback" || url.username || url.password || url.search || url.hash) throw new AppError("credentials_unavailable");
      return client as Client;
    }
    await discover(this.http);
    const client = await register(redirectUri, this.http);
    await this.secrets.set("openid-client.v1", JSON.stringify(client));
    return client;
  }
  private async save(tokens: Tokens, accountId: string, client: Client, previousRefresh?: string, previousScopes?: string[]): Promise<void> {
    const old = await this.currentFor(accountId);
    const prior = await this.pendingFor(accountId);
    const generation = randomUUID();
    const refreshValue = tokens.refreshToken ?? previousRefresh;
    // 刷新响应不带授权范围时沿用上一代。
    const scopes = grantedScopes(tokens) ?? previousScopes;
    const candidate: Session = { accountId, clientId: client.clientId, accessKey: `session.${generation}.access`,
      ...(refreshValue ? { refreshKey: `session.${generation}.refresh` } : {}),
      expiresAt: this.now() + Math.max(0, tokens.expiresIn) * 1000, ...(scopes ? { scopes } : {}) };
    const pending: Pending = { candidate, cleanup: [...new Set([...keys(old), ...(prior ? [...keys(prior.candidate), ...prior.cleanup] : [])])], phase: "preparing" };
    await this.secrets.set(pendingKey(accountId), JSON.stringify(pending));
    await this.secrets.set(candidate.accessKey, tokens.accessToken);
    if (candidate.refreshKey && refreshValue) await this.secrets.set(candidate.refreshKey, refreshValue);
    pending.phase = "ready";
    await this.secrets.set(pendingKey(accountId), JSON.stringify(pending));
    await this.secrets.set(sessionKey(accountId), JSON.stringify(candidate));
    // CLI 只认 session.current，继续维护它指向最近登录的账号；Web 不再依赖它。
    await this.secrets.set("session.current", JSON.stringify(candidate));
    await this.registerAccount(accountId);
    await this.cleanup(accountId, pending);
  }
  async accept(tokens: Tokens, client: Client): Promise<string> {
    const accountId = await identity(tokens.accessToken, this.http);
    // 配额接口只是前置探测：部分网络/客户端环境（代理、地区限制、请求头差异）会拒绝它，
    // 但不应因此阻止会话建立。失败只记警告，运行时仍可正常重试。
    try { await quotaReadable(tokens.accessToken, this.http); }
    catch (error) {
      console.warn("[session] quota probe failed (ignored):", error instanceof Error ? error.message : error);
    }
    try { await this.save(tokens, accountId, client); }
    catch (error) { this.blocked.add(accountId); this.onFailure(accountId); throw error; }
    this.blocked.delete(accountId);
    return accountId;
  }
  private async obtain(expected: string, force: boolean): Promise<{ accountId: string; token: string; renewed: boolean }> {
    if (this.blocked.has(expected)) throw new AppError("authorization_failed");
    try {
      await this.recover(expected);
      const session = await this.currentFor(expected);
      if (!session) throw new AppError("login_required");
      const access = await this.secrets.get(session.accessKey);
      if (!force && access && session.expiresAt > this.now() + 60_000) return { accountId: expected, token: access, renewed: false };
      const refreshValue = session.refreshKey ? await this.secrets.get(session.refreshKey) : null;
      if (!refreshValue) throw new AppError("login_required");
      const client = await this.client();
      if (client.clientId !== session.clientId) throw new AppError("account_mismatch");
      const renewed = await refresh(client, refreshValue, this.http);
      if (await identity(renewed.accessToken, this.http) !== expected) throw new AppError("account_mismatch");
      await this.save(renewed, expected, client, refreshValue, session.scopes);
      return { accountId: expected, token: renewed.accessToken, renewed: true };
    } catch (error) { this.blocked.add(expected); this.onFailure(expected); throw error; }
  }
  async access(expected: string, force = false): Promise<string> {
    let flight = this.flights.get(expected);
    if (!flight) {
      flight = this.obtain(expected, force).finally(() => { this.flights.delete(expected); });
      this.flights.set(expected, flight);
    }
    const result = await flight;
    if (result.accountId !== expected) throw new AppError("account_mismatch");
    if (force && !result.renewed) { this.flights.delete(expected); return this.access(expected, true); }
    return result.token;
  }
  async existingLogin(): Promise<string | null> {
    const legacy = await this.secrets.get("session.current");
    if (!legacy) return null;
    const session = parseSession(legacy);
    const token = await this.access(session.accountId);
    if (await identity(token, this.http) !== session.accountId) throw new AppError("account_mismatch");
    await quotaReadable(token, this.http);
    return session.accountId;
  }
  // 当前会话的授权范围；没有会话或未知时为 null。
  async scopes(): Promise<string[] | null> {
    const legacy = await this.secrets.get("session.current");
    if (!legacy) return null;
    const session = parseSession(legacy);
    await this.recover(session.accountId);
    return (await this.currentFor(session.accountId))?.scopes ?? null;
  }
  async profile(expected: string): Promise<Profile> {
    const result = await profile(await this.access(expected), this.http);
    if (result.id !== expected) throw new AppError("account_mismatch");
    return result;
  }
  // 删除单个账号会话（不动其他账号）。
  async forget(accountId: string): Promise<void> {
    await this.flights.get(accountId)?.catch(() => {});
    const session = await this.currentFor(accountId);
    const pending = await this.pendingFor(accountId);
    const references = new Set([...keys(session), ...(pending ? [...keys(pending.candidate), ...pending.cleanup] : [])]);
    for (const reference of references) await this.secrets.delete(reference);
    await this.secrets.delete(pendingKey(accountId));
    await this.secrets.delete(sessionKey(accountId));
    this.flights.delete(accountId);
    this.blocked.delete(accountId);
    const ids = (await this.accountIds()).filter(id => id !== accountId);
    await this.secrets.set(ACCOUNTS_KEY, JSON.stringify(ids));
    if (session?.accountId === accountId) {
      const next = ids.length ? await this.currentFor(ids[ids.length - 1]!) : null;
      if (next) await this.secrets.set("session.current", JSON.stringify(next));
      else await this.secrets.delete("session.current");
    }
  }
  // 清除全部账号（CLI 的登出语义）。
  async logout(): Promise<void> {
    for (const accountId of await this.accountIds()) await this.forget(accountId);
    await this.secrets.delete("session.current");
    await this.secrets.delete("session.pending");
    await this.secrets.delete(ACCOUNTS_KEY);
    this.flights.clear();
    this.blocked.clear();
  }
}
