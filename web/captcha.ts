// PikPak drive API 要求每个请求带有效的 X-Captcha-Token（error_code 9 = captcha_invalid）。
// 这里按 AList 的 Web 平台实现：用固定的网页 client 参数 + 15 层 MD5 签名，
// 调 /v1/shield/captcha/init 换取 captcha token，进程内缓存，过期（code=9）时强制刷新。
import { createHash, randomUUID } from "node:crypto";
import type { Transport } from "../src/pikpak/protocol";

const CLIENT_ID = "YUMx5nI8ZU8Ap8pm";
const CLIENT_VERSION = "2.0.0";
const PACKAGE_NAME = "mypikpak.com";
const REDIRECT_URI = "xlaccsdk01://xbase.cloud/callback?state=harbor";
// AList drivers/pikpak/util.go 的 WebAlgorithms，顺序不可变。
const WEB_ALGORITHMS = [
  "C9qPpZLN8ucRTaTiUMWYS9cQvWOE", "+r6CQVxjzJV6LCV", "F", "pFJRC",
  "9WXYIDGrwTCz2OiVlgZa90qpECPD6olt", "/750aCr4lm/Sly/c", "RB+DT/gZCrbV", "",
  "CyLsf7hdkIRxRm215hl", "7xHvLi2tOYP0Y92b", "ZGTXXxu8E/MIWaEDB+Sm/", "1UI3",
  "E7fP5Pfijd+7K+t6Tg/NhuLq0eEUVChpJSkrKxpO", "ihtqpG6FMt65+Xk+tWUH2", "NhXXU9rg4XXdzo7u5o",
];
const md5 = (value: string) => createHash("md5").update(value).digest("hex");

// PikPak 服务端校验签名时要求 device_id 为 32 位小写十六进制。
// 浏览器端取 localStorage.deviceid 的最后一段前 32 字符；带横杠的 UUID 会签名失败。
function normalizeDeviceId(input: string): string {
  const raw = (input ?? "").trim().replace(/-/g, "");
  const last = raw.split(".").pop() ?? "";
  const id = last.slice(0, 32).toLowerCase();
  return /^[0-9a-f]{32}$/.test(id) ? id : "";
}

// 设备 ID：持久化在 state 目录，重启后保持不变（AList 用 md5(用户名+密码)，这里用随机 UUID 稳定保存）。
// timestamp 可注入，便于测试用固定值确定性验证算法（生产调用用当前毫秒时间）。
export function captchaSign(deviceId: string, timestamp = String(Date.now())): { timestamp: string; captcha_sign: string } {
  let value = `${CLIENT_ID}${CLIENT_VERSION}${PACKAGE_NAME}${deviceId}${timestamp}`;
  for (const algorithm of WEB_ALGORITHMS) value = md5(value + algorithm);
  return { timestamp, captcha_sign: `1.${value}` };
}

export class CaptchaManager {
  private token = "";
  private userId = "";
  private deviceId: string;
  private inflight: Promise<string> | null = null;
  // 令牌版本号：每次成功签发 +1。并发请求检测到 code=9 时用它判断令牌是否已被别的请求刷新过，
  // 避免每个请求各自 force refresh 造成链式 token 互相挤掉（刷新以上一个 token 为输入）。
  private revision = 0;
  // action 用 AList 的 GetAction 规则：METHOD:/path。登录时用 GET:/drive/v1/files 预热。
  private readonly action: string;

  constructor(private readonly http: Transport, deviceId: string, action = "GET:/drive/v1/files") {
    this.deviceId = normalizeDeviceId(deviceId) || normalizeDeviceId(randomUUID())!;
    this.action = action;
  }

  setUserId(id: string): void { this.userId = id; }
  current(): string { return this.token; }
  currentRevision(): number { return this.revision; }

  // 检测 code=9 后调用：传入请求实际使用的令牌版本。
  // 若令牌已被其他并发请求刷新（版本已前进），直接返回当前令牌，不再重复签发；
  // 否则强制刷新。返回 { token, refreshed } 供调用方决定日志措辞。
  async refreshIfStale(usedRevision: number): Promise<{ token: string; refreshed: boolean }> {
    if (this.revision > usedRevision && this.token) return { token: this.token, refreshed: false };
    return { token: await this.refresh(true), refreshed: true };
  }

  // force=true 用于 code=9 之后强制重新签发（携带当前 token 作为链式输入）。
  async refresh(force = false): Promise<string> {
    if (!force && this.token) return this.token;
    if (this.inflight) return this.inflight;
    this.inflight = this.obtain().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private async obtain(): Promise<string> {
    const { timestamp, captcha_sign } = captchaSign(this.deviceId);
    const body = {
      action: this.action,
      captcha_token: this.token,
      client_id: CLIENT_ID,
      device_id: this.deviceId,
      meta: {
        client_version: CLIENT_VERSION,
        package_name: PACKAGE_NAME,
        user_id: this.userId,
        timestamp,
        captcha_sign,
      },
      redirect_uri: REDIRECT_URI,
    };
    const res = await this.http(`https://user.mypikpak.com/v1/shield/captcha/init?client_id=${CLIENT_ID}`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8", "X-Captcha-Token": this.token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    let data: Record<string, unknown> = {};
    try { data = (await res.json()) as Record<string, unknown>; } catch { /* 空响应按失败处理 */ }
    if (!res.ok || typeof data.captcha_token !== "string" || !data.captcha_token) {
      // 需要人机验证时服务端返回 url；明确抛出便于上层提示。
      const desc = typeof data.error_description === "string" ? data.error_description
        : typeof data.error === "string" ? data.error : `http_${res.status}`;
      throw new Error(`captcha_init_failed: ${desc}`);
    }
    this.token = data.captcha_token;
    this.revision += 1;
    return this.token;
  }
}
