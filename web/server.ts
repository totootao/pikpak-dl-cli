// Web HTTP 服务：密码登录（180 天）+ 任务管理 API + 静态前端。
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { WebRuntime } from "./runtime";
import { AppError } from "../src/errors";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(__dirname, "public");
const SESSION_DAYS = 180;

export type ServerOptions = {
  host: string;
  port: number;
  password: string;
  secret: string;
  stateDir: string;
  outputRoot: string;
};

function sign(value: string, secret: string): string {
  return createHmac("sha256", secret).update(value).digest("base64url");
}

function cookieValue(request: Request, name: string): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return null;
}

function isAuthed(request: Request, secret: string): boolean {
  const token = cookieValue(request, "pikpak_session");
  if (!token) return false;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return false;
  const expected = sign(payload, secret);
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof data.exp === "number" && data.exp > Date.now() && data.ok === true;
  } catch { return false; }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

async function staticFile(path: string): Promise<Response> {
  const map: Record<string, string> = { "/": "index.html", "/index.html": "index.html", "/login.html": "login.html", "/login": "login.html", "/app.js": "app.js", "/style.css": "style.css" };
  const name = map[path];
  if (!name) return html("Not Found", 404);
  try {
    const body = await readFile(join(PUBLIC, name));
    const type = name.endsWith(".js") ? "application/javascript; charset=utf-8"
      : name.endsWith(".css") ? "text/css; charset=utf-8" : "text/html; charset=utf-8";
    return new Response(body, { headers: { "Content-Type": type } });
  } catch { return html("Not Found", 404); }
}

export async function createServer(options: ServerOptions) {
  const runtime = new WebRuntime(options.stateDir, options.outputRoot);
  await runtime.init();

  // 容器重启后凭证仍在 /data 卷里：自动恢复后台引擎，继续扫描/下载未完成任务。
  // 之前只有配置凭证时才 start()，导致重启后任务显示"扫描中"却无人消费、日志空白。
  // 后台异步执行，避免 captcha 预热的网络等待阻塞 HTTP 服务监听。
  if (runtime.credentialsReady()) {
    void runtime.start().catch(err => {
      console.log("[start] 自动恢复引擎失败：" + String((err as Error)?.message ?? err));
    });
  } else {
    console.log("[start] 未检测到已保存凭证，等待在设置页配置账号后启动引擎");
  }

  const routes = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    // 健康检查（不鉴权，供部署探活）。
    if (path === "/health") return json({ ok: true, ts: Date.now() });

    // 登录接口。
    if (path === "/api/login" && method === "POST") {
      let body: any = {};
      try { body = await request.json(); } catch {}
      if (typeof body.password !== "string" || body.password !== options.password) {
        return json({ ok: false, reason: "wrong_password" }, 401);
      }
      const payload = Buffer.from(JSON.stringify({ ok: true, exp: Date.now() + SESSION_DAYS * 86400_000, iat: Date.now() })).toString("base64url");
      const token = `${payload}.${sign(payload, options.secret)}`;
      const maxAge = SESSION_DAYS * 86400;
      const cookie = `pikpak_session=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax`;
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json", "Set-Cookie": cookie } });
    }

    // 登出。
    if (path === "/api/logout" && method === "POST") {
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json", "Set-Cookie": "pikpak_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax" } });
    }

    // 未登录：API 返回 401；登录页所需静态资源放行；其余一律返回登录页。
    if (!isAuthed(request, options.secret)) {
      if (path.startsWith("/api/")) return json({ ok: false, reason: "unauthorized" }, 401);
      if (path === "/login.html" || path === "/login" || path === "/style.css") return staticFile(path);
      return staticFile("/login.html");
    }

    // 已登录：登录页直接跳首页。
    if (path === "/login.html" || path === "/login") return new Response(null, { status: 302, headers: { Location: "/" } });

    // ===== 以下接口均需登录 =====
    if (path === "/api/status") return json(await runtime.status());
    // 账号列表与当前默认账号（提交任务时未指定账号则用它）。
    if (path === "/api/accounts" && method === "GET") {
      return json({ accounts: await runtime.accounts(), active: (await runtime.status()).account });
    }
    // 切换默认账号。
    const activateMatch = /^\/api\/accounts\/([^/]+)\/activate$/.exec(path);
    if (activateMatch && method === "POST") {
      try { await runtime.activateAccount(decodeURIComponent(activateMatch[1]!)); return json({ ok: true }); }
      catch (error) { return json({ ok: false, reason: (error as any)?.message ?? "activate_failed" }, 400); }
    }
    // 删除单个账号（停掉它的引擎、删掉会话，其他账号继续运行）。
    const accountMatch = /^\/api\/accounts\/([^/]+)$/.exec(path);
    if (accountMatch && method === "DELETE") {
      try { await runtime.clearCredentials(decodeURIComponent(accountMatch[1]!)); return json({ ok: true }); }
      catch (error) { return json({ ok: false, reason: (error as any)?.message ?? "delete_failed" }, 400); }
    }
    if (path === "/api/account" && method === "GET") return json({ account: (await runtime.status()).account });

    if (path === "/api/credentials" && method === "GET") {
      return json({ configured: runtime.hasCredentials(), ready: runtime.credentialsReady(), outputRoot: runtime.getOutputRoot(), accounts: await runtime.accounts() });
    }

    if (path === "/api/credentials" && method === "POST") {
      let body: any = {};
      try { body = await request.json(); } catch {}
      try {
        const result = await runtime.configureCredentials(String(body.refreshToken ?? ""));
        await runtime.start();
        console.log("[credentials] configured via refresh_token:", result.accountId);
        return json({ ok: true, accountId: result.accountId, profile: result.profile });
      } catch (error) {
        console.error("[credentials] refresh_token failed:", error);
        const reason = error instanceof AppError ? error.code : (error as any)?.message ?? "configure_failed";
        return json({ ok: false, reason }, 400);
      }
    }

    // 容器内用账号密码直接登录，自动获取 refresh_token 并托管续期。
    // 密码只在本次请求内存中使用，不写入任何文件或日志。
    if (path === "/api/credentials/login" && method === "POST") {
      let body: any = {};
      try { body = await request.json(); } catch {}
      try {
        const result = await runtime.configureWithPassword(String(body.username ?? ""), String(body.password ?? ""));
        await runtime.start();
        console.log("[credentials] configured via password:", result.accountId);
        return json({ ok: true, accountId: result.accountId, profile: result.profile });
      } catch (error) {
        console.error("[credentials] password signin failed:", error);
        const reason = error instanceof AppError ? error.code : (error as any)?.message ?? "signin_failed";
        return json({ ok: false, reason }, 400);
      }
    }

    if (path === "/api/credentials/clear" && method === "POST") {
      let body: any = {};
      try { body = await request.json(); } catch {}
      const accountId = typeof body.accountId === "string" && body.accountId ? body.accountId : undefined;
      try { await runtime.clearCredentials(accountId); return json({ ok: true }); }
      catch (error) { return json({ ok: false, reason: (error as any)?.message ?? "clear_failed" }, 400); }
    }

    if (path === "/api/output" && method === "POST") {
      let body: any = {};
      try { body = await request.json(); } catch {}
      const root = String(body.path ?? "").trim();
      if (!root) return json({ ok: false, reason: "invalid_path" }, 400);
      try {
        const { mkdir } = await import("node:fs/promises");
        await mkdir(root, { recursive: true });
        runtime.setOutputRoot(root);
        return json({ ok: true, outputRoot: root });
      } catch (error) { return json({ ok: false, reason: (error as any)?.message ?? "invalid_path" }, 400); }
    }

    if (path === "/api/jobs" && method === "GET") {
      const account = url.searchParams.get("account") ?? undefined;
      return json({ jobs: runtime.jobs(account) });
    }

    if (path === "/api/jobs" && method === "POST") {
      let body: any = {};
      try { body = await request.json(); } catch {}
      const text = String(body.text ?? "").trim();
      if (!text) return json({ ok: false, reason: "empty_input" }, 400);
      const accountId = typeof body.accountId === "string" && body.accountId ? body.accountId : undefined;
      try {
        const result = await runtime.submit(text, accountId);
        return json(result, result.ok ? 200 : 400);
      } catch (error) {
        return json({ ok: false, reason: (error as any)?.message ?? "submit_failed" }, 400);
      }
    }

    const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(path);
    if (jobMatch) {
      const id = decodeURIComponent(jobMatch[1]!);
      if (method === "POST" && url.searchParams.get("action") === "retry") {
        await runtime.retry(id); return json({ ok: true });
      }
      if (method === "POST" && url.searchParams.get("action") === "cancel") {
        await runtime.cancelJob(id); return json({ ok: true });
      }
      if (method === "DELETE") {
        await runtime.deleteJob(id); return json({ ok: true });
      }
    }

    if (path === "/api/events" && method === "GET") {
      const since = Number(url.searchParams.get("since") ?? 0) || 0;
      return json({ events: runtime.events(since), jobs: runtime.jobs() });
    }

    // 静态资源。
    return staticFile(path);
  };

  const server = Bun.serve({ hostname: options.host, port: options.port, fetch: routes });
  return { server, runtime };
}
