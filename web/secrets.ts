// 文件型 SecretStore：替代原项目的系统钥匙串（无头服务器/容器里 libsecret 不可用）。
// 所有密钥以 JSON 存在状态目录下的 secrets.json，权限 0600。
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import type { SecretStore } from "../src/platform/types";

type Bag = Record<string, string>;

export class FileSecrets implements SecretStore {
  private bag: Bag = {};
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed = JSON.parse(raw);
      this.bag = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Bag : {};
    } catch { this.bag = {}; }
  }

  private persist(): Promise<void> {
    this.queue = this.queue.then(async () => {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      await writeFile(this.file, JSON.stringify(this.bag, null, 2), { mode: 0o600 });
    });
    return this.queue;
  }

  async get(reference: string): Promise<string | null> {
    return Object.prototype.hasOwnProperty.call(this.bag, reference) ? this.bag[reference]! : null;
  }
  async set(reference: string, value: string): Promise<void> {
    this.bag[reference] = value;
    await this.persist();
  }
  async delete(reference: string): Promise<void> {
    delete this.bag[reference];
    await this.persist();
  }
  // Web 专用：查看是否已配置任意 PikPak 账号（不暴露明文）。
  hasCredentials(): boolean {
    return Object.keys(this.bag).some(k => k === "session.current" || k.startsWith("session.account."));
  }
  // Web 专用：账号索引（只列 ID，不暴露 token）。
  accountIds(): string[] {
    try {
      const parsed: unknown = JSON.parse(this.bag["session.accounts"] ?? "[]");
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
    } catch { return []; }
  }
  // Web 专用：彻底清除所有 PikPak 账号凭证。
  async clearCredentials(): Promise<void> {
    const refs = Object.keys(this.bag).filter(k => k === "session.current" || k === "session.pending" || k === "session.accounts"
      || k.startsWith("session.account.") || k.startsWith("session.pending.")
      || k === "openid-client.v1"
      || /^session\.[0-9a-f-]{36}\.(access|refresh)$/.test(k) || /^share\.[0-9a-f-]{36}$/.test(k));
    for (const ref of refs) delete this.bag[ref];
    await this.persist();
  }
}
