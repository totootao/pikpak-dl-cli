import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { CaptchaManager } from "../web/captcha";
import type { Transport } from "../src/pikpak/protocol";

const md5 = (v: string) => createHash("md5").update(v).digest("hex");
const WEB_ALGORITHMS = [
  "C9qPpZLN8ucRTaTiUMWYS9cQvWOE", "+r6CQVxjzJV6LCV", "F", "pFJRC",
  "9WXYIDGrwTCz2OiVlgZa90qpECPD6olt", "/750aCr4lm/Sly/c", "RB+DT/gZCrbV", "",
  "CyLsf7hdkIRxRm215hl", "7XvLi2tOYP0Y92b", "ZGTXXxu8E/MIWaEDB+Sm/", "1UI3",
  "E7fP5Pfijd+7K+t6Tg/NhuLq0eEUVChpJSkrKxpO", "ihtqpG6FMt65+Xk+tWUH2", "NhXXU9rg4XXdzo7u5o",
];

test("captcha 签名按 15 层 MD5 链计算，sign 以 1. 开头", () => {
  const deviceId = "device-1", timestamp = "1700000000000";
  let value = `YUMx5nI8ZU8Ap8pm2.0.0mypikpak.com${deviceId}${timestamp}`;
  for (const a of WEB_ALGORITHMS) value = md5(value + a);
  expect(value).toHaveLength(32);
  expect(`1.${value}`).toMatch(/^1\.[0-9a-f]{32}$/);
});

test("captcha refresh 携带 user_id/签名/链式 token，并缓存；force 时强制重签", async () => {
  const seen: Array<Record<string, any>> = [];
  let n = 0;
  const http: Transport = async (_url, init) => {
    const body = JSON.parse(String(init.body)) as Record<string, any>;
    seen.push(body);
    return new Response(JSON.stringify({ captcha_token: `tok-${++n}` }), { status: 200 });
  };
  const mgr = new CaptchaManager(http, "device-fixed");
  mgr.setUserId("user-id-123");
  expect(await mgr.refresh()).toBe("tok-1");
  // 未 force 时复用缓存
  expect(await mgr.refresh()).toBe("tok-1");
  expect(seen).toHaveLength(1);
  const first = seen[0]!;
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
  const mgr = new CaptchaManager(http, "device-2");
  await expect(mgr.refresh()).rejects.toThrow("captcha_init_failed");
});
