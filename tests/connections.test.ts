import { expect, test } from "bun:test";
import { DEFAULT_CONNECTIONS, MAX_CONNECTIONS, configuredConnections, effectiveConnections, ensureMultiConnections, parseConnections, saveConnections } from "../src/download/connections";

function memoryConfig(initial: string | null = null) {
  let value = initial;
  return { config: () => value, setConfig: (_key: string, next: string) => { value = next; }, get value() { return value; } };
}

test("连接数只接受 1–8 的整数，未设置或库中值无效时取默认值 4", () => {
  expect([DEFAULT_CONNECTIONS, MAX_CONNECTIONS]).toEqual([4, 8]);
  expect(["1", "4", "8"].map(parseConnections)).toEqual([1, 4, 8]);
  for (const bad of ["0", "-1", "9", "10", "4.5", "04", " 4", "4 ", "", "abc", "1e1"]) expect(parseConnections(bad)).toBe(null);
  expect(configuredConnections(memoryConfig())).toBe(4);
  expect(configuredConnections(memoryConfig("6"))).toBe(6);
  expect(configuredConnections(memoryConfig("12"))).toBe(4);
});

test("保存非法值时报错并保留原值", () => {
  const store = memoryConfig("6");
  for (const bad of [0, -1, 4.5, 9, "x"]) { expect(() => saveConnections(store, bad)).toThrow(); expect(store.value).toBe("6"); }
  expect(saveConnections(store, 8)).toBe(8); expect(store.value).toBe("8");
  expect(saveConnections(store, "1")).toBe(1); expect(store.value).toBe("1");
});

test("串行省空间模式不再强制单连接，同一文件仍按配置多连接下载", () => {
  // serialSave 只限制同时下载 1 个文件；单文件连接数从配置读取。
  expect(effectiveConnections(memoryConfig("8"), true)).toBe(8);
  expect(effectiveConnections(memoryConfig("4"), true)).toBe(4);
  expect(effectiveConnections(memoryConfig(null), true)).toBe(4);
  // 非串行模式保持原有语义：读配置、无效值取默认 4。
  expect(effectiveConnections(memoryConfig("8"), false)).toBe(8);
  expect(effectiveConnections(memoryConfig(null), false)).toBe(4);
});

test("Web 启动把遗留的单连接升级为默认 4，显式配置的其他值保持不变", () => {
  const legacy = memoryConfig("1");
  expect(ensureMultiConnections(legacy)).toBe(4);
  expect(legacy.value).toBe("4");

  const custom = memoryConfig("6");
  expect(ensureMultiConnections(custom)).toBe(6);
  expect(custom.value).toBe("6");

  const invalid = memoryConfig("99");
  expect(ensureMultiConnections(invalid)).toBe(4);
  expect(invalid.value).toBe("99");
});
