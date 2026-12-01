import { AppError } from "../errors";
import type { Store } from "../state/store";

// 单个文件的下载连接数（add-parallel-segment-download 决策 3）：默认 4，允许 1–8，新值从下一个文件开始生效。
export const DEFAULT_CONNECTIONS = 4, MAX_CONNECTIONS = 8;
export function parseConnections(value: string): number | null { return /^[1-8]$/.test(value) ? Number(value) : null; }
// 未设置或库中值无效时取默认值。
export function configuredConnections(store: Pick<Store, "config">): number {
  return parseConnections(store.config("download_connections") ?? "") ?? DEFAULT_CONNECTIONS;
}
// serialSave 只限制「同时下载 1 个文件」和云盘只保留 1 份副本；同一个文件仍按配置使用多连接 Range 下载。
// 旧版本 Web 会把连接数写成 1；保留第二个参数只为兼容调用方，不再强制单连接。
export function effectiveConnections(store: Pick<Store, "config">, _serialSave?: boolean): number {
  return configuredConnections(store);
}
// Web 启动时把遗留的强制单连接升级为默认 4；用户显式配置的其他值保持不变。
export function ensureMultiConnections(store: Pick<Store, "config" | "setConfig">): number {
  const value = store.config("download_connections");
  return parseConnections(value ?? "") === 1 ? saveConnections(store, DEFAULT_CONNECTIONS) : configuredConnections(store);
}
// 超出 1–8、非整数或带多余字符的值一律拒绝，原值保持不变。
export function saveConnections(store: Pick<Store, "setConfig">, value: number | string): number {
  const count = parseConnections(String(value));
  if (count === null) throw new AppError("invalid_input");
  store.setConfig("download_connections", String(count));
  return count;
}
