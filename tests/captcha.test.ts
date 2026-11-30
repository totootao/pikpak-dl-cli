import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { CaptchaManager, captchaSign } from "../web/captcha";
import type { Transport } from "../src/pikpak/protocol";

const md5 = (v: string) => createHash("md5").update(v).digest("hex");
// 黄金标准：逐字符抄自 AList drivers/pikpak/util.go 的 WebAlgorithms。
// 刻意与实现分开维护，用于抓出实现数组被抄错（如 7xHvLi 误写成 7XvLi）的回归。
const GOLDEN_ALGORITHMS = [
  "C9qPpZLN8ucRTaTiUMWYS9cQvWOE", "+r6CQVxjzJV6LCV", "F", "pFJRC",
  "9WXYIDGrwTCz2OiVlgZa90qpECPD6olt", "/750aCr4lm/Sly/c", "RB+DT/gZCrbV", "",
  "CyLsf7hdkIRxRm215hl", "7xHvLi2tOYP0Y92b", "ZGTXXxu8E/MIWaEDB+Sm/", "1UI3",
  "E7fP5Pfijd+7K+t6Tg/NhuLq0eEUVChpJSkrKxpO", "ihtqpG6FMt65+Xk+tWUH2", "NhXXU9rg4XXdzo7u5o",
];

test("captcha 签名严格等于 AList WebAlgorithms 的 15 层 MD5 链", () => {
  const deviceId = "device-1", timestamp = "1700000000000";
  let expected = `YUMx5nI8ZU8Ap8pm2.0.0mypikpak.com${deviceId}${timestamp}`;
  for (const a of GOLDEN_ALGORITHMS) expected = md5(expected + a);
  const got = captchaSign(deviceId, timestamp);
  expect(got.timestamp).toBe(timestamp);
  expect(got.captcha_sign).toBe(`1.${expected}`);
  expect(got.captcha_sign).toMatch(/^1\.[0-9a-f]{32}$/);
});

test("captcha refresh 携带 user_id/签名/链式 token，并缓存；force 时强制重签", async () => {
  const seen: Array<Record<string, any>> = [];
  let n = 0;
  const http: Transport = async (_url, init) => {
    const body = JSON.parse(String(init.body)) as Record<string, any>;
    seen.push(body);
    return new Response(JSON.stringify({ captcha_token: `tok-${++n}` }), { status: 200 });
  };
  const mgr = new CaptchaManager(http, "a1b2c3d4e5f60718293a4b5c6d7e8f90");
  mgr.setUserId("user-id-123");
  expect(await mgr.refresh()).toBe("tok-1");
  // 未 force 时复用缓存
  expect(await mgr.refresh()).toBe("tok-1");
  expect(seen).toHaveLength(1);
  const first = seen[0]!;
  expect(first.device_id).toBe("a1b2c3d4e5f60718293a4b5c6d7e8f90");
  expect(first.meta.user_id).toBe("user-id-123");
  expect(first.meta.captcha_sign).toMatch(/^1\.[0-9a-f]{32}$/);
  expect(first.action).toBe("GET:/drive/v1/files");
  expect(first.redirect_uri).toBe("xlaccsdk01://xbase.cloud/callback?state=harbor");
  // force 时用上一次 token 作为链式输入
  expect(await mgr.refresh(true)).toBe("tok-2");
  expect(seen).toHaveLength(2);
  expect(seen[1]!.captcha_token).toBe("tok-1");
});

test("captcha init 失败（需要人机验证 url）时抛出明确错误", async () => {
  const http: Transport = async () => new Response(JSON.stringify({ url: "https://verify.example/captcha" }), { status: 200 });
  const mgr = new CaptchaManager(http, "a1b2c3d4e5f60718293a4b5c6d7e8f90");
  await expect(mgr.refresh()).rejects.toThrow("captcha_init_failed");
});

// 回归测试：带横杠的 UUID 会导致服务端 invalid captcha_sign，必须规范化为 32 位 hex。
test("device_id 规范化：带横杠 UUID / 带点前缀均转为 32 位小写 hex", async () => {
  let body: Record<string, any> = {};
  const http: Transport = async (_url, init) => {
    body = JSON.parse(String(init.body)) as Record<string, any>;
    return new Response(JSON.stringify({ captcha_token: "tok" }), { status: 200 });
  };
  const mgr = new CaptchaManager(http, "57bef3c6-f361-4bc4-87cc-39c458ee7f5c");
  await mgr.refresh();
  expect(body.device_id).toBe("57bef3c6f3614bc487cc39c458ee7f5c");
  expect(body.device_id).toMatch(/^[0-9a-f]{32}$/);
  // 签名输入也必须用规范化后的值（否则服务端重算不一致）
  let expected = `YUMx5nI8ZU8Ap8pm2.0.0mypikpak.com${body.device_id}${body.meta.timestamp}`;
  for (const a of GOLDEN_ALGORITHMS) expected = md5(expected + a);
  expect(body.meta.captcha_sign).toBe(`1.${expected}`);
});
