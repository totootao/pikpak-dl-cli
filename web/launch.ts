// Web 入口：读取配置/环境变量，生成或复用登录密码与签名密钥，启动服务。
import { randomBytes } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, dirname, isAbsolute, resolve } from "node:path";
import { homedir } from "node:os";
import { createServer } from "./server";

type Config = {
  host: string;
  port: number;
  password: string;      // 明文仅本地保存；也可由 WEB_PASSWORD 环境变量覆盖。
  secret: string;        // cookie 签名密钥。
  stateDir: string;
  outputRoot: string;
};

const DEFAULT_BASE = join(homedir(), ".pikpak-web");

function randomPassword(): string {
  // 12 位易读随机密码（去掉易混淆字符）。
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = randomBytes(12);
  return Array.from(bytes, b => alphabet[b % alphabet.length]).join("");
}

async function loadConfig(): Promise<Config> {
  // stateDir 决定 base：默认 ~/.pikpak-web/state；容器里设 WEB_STATE_DIR=/data/state 时，
  // config.json 落在 /data/config.json，与状态/凭证同处一个 volume，重启后密码与会话不丢。
  const stateDirRaw = process.env.WEB_STATE_DIR || join(DEFAULT_BASE, "state");
  const stateDir = isAbsolute(stateDirRaw) ? stateDirRaw : resolve(process.cwd(), stateDirRaw);
  const base = dirname(stateDir);
  const configFile = process.env.WEB_CONFIG_FILE ? resolve(process.env.WEB_CONFIG_FILE) : join(base, "config.json");
  await mkdir(base, { recursive: true, mode: 0o700 });
  let saved: Partial<Config> = {};
  try { saved = JSON.parse(await readFile(configFile, "utf8")); } catch {}

  let password = process.env.WEB_PASSWORD || saved.password;
  if (!password) {
    password = randomPassword();
    console.log(`\n  首次启动，已生成 Web 登录密码：${password}\n  （WEB_PASSWORD 环境变量或 config.json 可修改）\n`);
  }
  const secret = process.env.WEB_SECRET || saved.secret || randomBytes(32).toString("hex");
  const outputRootRaw = process.env.WEB_OUTPUT || saved.outputRoot || join(homedir(), "Downloads", "PikPak");
  const outputRoot = isAbsolute(outputRootRaw) ? outputRootRaw : resolve(process.cwd(), outputRootRaw);

  const config: Config = {
    host: process.env.WEB_HOST || saved.host || "0.0.0.0",
    port: Number(process.env.WEB_PORT || saved.port || 7788),
    password,
    secret,
    stateDir,
    outputRoot,
  };
  await writeFile(configFile, JSON.stringify({ ...config, password }, null, 2), { mode: 0o600 });
  return config;
}

const config = await loadConfig();
const { server } = await createServer(config);
console.log(`Cloud Downloader 已启动：http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${config.port}`);
console.log(`登录密码：${config.password}`);
console.log(`下载目录：${config.outputRoot}`);
console.log(`状态目录：${config.stateDir}`);

const shutdown = async () => { server.stop(); process.exit(0); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
