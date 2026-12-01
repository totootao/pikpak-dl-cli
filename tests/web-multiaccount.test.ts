import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../web/server";

// 无凭证时的多账号 Web 接口冒烟：账号列表/默认账号/任务列表都能正常返回，
// 防止多账号改造把路由或运行时搞崩（例如 status 改异步后忘记 await）。
test("Web API：未配置账号时账号列表为空、状态就绪位正确、任务为空", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pikpak-web-multi-"));
  const { server, runtime } = await createServer({
    host: "127.0.0.1", port: 0, password: "test-pass", secret: "test-secret",
    stateDir: join(dir, "state"), outputRoot: join(dir, "out"),
  });
  try {
    const port = server.port;
    const base = `http://127.0.0.1:${port}`;
    // 先登录拿 cookie。
    const login = await fetch(`${base}/api/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-pass" }),
    });
    expect(login.status).toBe(200);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const get = async (path: string) => (await fetch(base + path, { headers: { cookie } })).json();

    expect(await get("/health")).toEqual({ ok: true, ts: expect.any(Number) });
    const accounts = await get("/api/accounts") as any;
    expect(accounts.accounts).toEqual([]);
    expect(accounts.active).toBe(null);
    const status = await get("/api/status") as any;
    expect(status.ready).toBe(false);
    expect(status.accounts).toEqual([]);
    expect(status.jobs).toBe(0);
    expect((await get("/api/jobs") as any).jobs).toEqual([]);
    // 运行时方法本身也能正常调用。
    expect(await runtime.status()).toMatchObject({ ready: false, running: false, jobs: 0 });
  } finally {
    runtime.close();
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});
