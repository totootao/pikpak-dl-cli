// App 风格主动清理（移植自外置插件 PikPakShare v1.5.1）的单元测试。
// 核心规则：只保留最近 1 个转存副本；删前删后按 id 实查；只有确认 GONE 才清账本；
// batchDelete 返回成功但文件仍在（EXISTS）时保留待重试；无法判定（ERROR）也保留。
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { Store } from "../src/state/store";
import { Drive } from "../src/pikpak/drive";
import { SpaceManager } from "../src/pikpak/space";
import { ProviderError } from "../src/pikpak/protocol";
import type { PikpakClient } from "../src/pikpak/client";
import type { CreationEvidence } from "../src/pikpak/ownership";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pikpak-cleanup-test-"));
  const path = join(root, "db.sqlite"), store = new Store(path);
  store.ensureAccount("account");
  const share = store.accept("account", "share", root, "reference");
  const scan = store.claimScan("account", share.id)!;
  // files：仍在云端的远端对象；lingering：batchDelete 返回成功但仍查得到（服务端没真删）。
  // deletedOnProbe：删后实查时强制报 404（用于验证 GONE 清账本）。
  const state = {
    files: new Map<string, Record<string, unknown>>(), lingering: new Set<string>(), forceGoneOnProbe: new Set<string>(),
    deletions: [] as string[], logs: [] as string[], probeCount: new Map<string, number>(),
  };
  const add = (remoteId: string, completedAt: number, owned = true) => {
    const size = 40n;
    const file = store.mergeFile(scan, { sourceId: `source-${remoteId}`, size, gcid: "a".repeat(40), relativePath: "synthetic" });
    const operation = store.beginOperation("account", file.id, "restore"); store.submitted("account", operation, `task-${remoteId}`);
    const copyId = store.recordCopy("account", operation, { remoteId, parentId: "parent", size, gcid: file.gcid });
    const proof: CreationEvidence = { taskId: `task-${remoteId}`, taskCreatedAt: "2026-10-08T10:00:00Z", copyCreatedAt: "2026-10-08T10:00:01Z",
      sourceId: file.sourceId, shareId: "share", copyId: remoteId, parentId: "parent", name: `${remoteId}.bin`, gcid: file.gcid, size: size.toString(), notBefore: "2026-10-08T10:00:00Z" };
    if (owned) store.recordCreation("account", copyId, operation, proof);
    state.files.set(remoteId, { id: remoteId, kind: "drive#file", phase: "PHASE_TYPE_COMPLETE", name: proof.name, parent_id: "parent", size: size.toString(), hash: file.gcid,
      created_time: proof.copyCreatedAt, params: { original_file_id: file.sourceId, original_share_id: "share" } });
    // 标记为已有本地成果（completed + delivered），这样才能进入 candidates。
    store.allocateDelivery("account", file.id, join(root, "missing.part"), join(root, `${remoteId}-removed.bin`));
    store.bindTemporary("account", file.id, { volume: "synthetic-volume", file: remoteId });
    store.transition("account", file.id, "ready"); store.transition("account", file.id, "downloading"); store.transition("account", file.id, "verifying");
    store.planPublication("account", file.id, { parent: "parent", name: proof.name, tempParent: "tmp", tempName: "tmp", baseName: proof.name }, join(root, proof.name), "a".repeat(64));
    store.completePublication("account", file.id, { volume: "synthetic-volume", file: remoteId }, "a".repeat(64));
    const db = new Database(path); db.query("UPDATE deliveries SET completed_at=? WHERE file_id=?").run(completedAt, file.id); db.close();
    return { file, copyId };
  };
  const api: Pick<PikpakClient, "request"> = { request: async (_, route, init = {}, before) => {
    if (route.endsWith("/about")) return { quota: { limit: "1000", usage: "0" } };
    if (route === "/drive/v1/files:batchDelete") {
      before?.();
      const ids = JSON.parse(String(init.body)).ids as string[];
      for (const id of ids) {
        state.deletions.push(id);
        if (!state.lingering.has(id) && !state.forceGoneOnProbe.has(id)) state.files.delete(id);
      }
      // 返回成功（task_id），但文件可能仍在（lingering）——模拟"返回成功≠真删"。
      return { task_id: "task-delete" };
    }
    const id = route.split("/").at(-1)!;
    state.probeCount.set(id, (state.probeCount.get(id) ?? 0) + 1);
    if (state.forceGoneOnProbe.has(id)) throw new ProviderError("metadata", "file_not_found", 404);
    const file = state.files.get(id);
    if (file) return file;
    throw new ProviderError("metadata", "file_not_found", 404);
  } };
  let now = 0;
  const manager = new SpaceManager(store, new Drive(api, "account"), async ms => { now += ms; }, () => now, msg => state.logs.push(msg));
  return { root, store, state, add, manager, close: async () => { store.close(); await rm(root, { recursive: true, force: true }); } };
}

test("只保留最近 1 个：旧的删掉、最新的保留，删后确认 GONE 才清账本", async () => {
  const f = await fixture();
  try {
    const old = f.add("old", 1), newer = f.add("newer", 2), newest = f.add("newest", 3);
    const outcome = await f.manager.cleanup(1);
    expect(outcome.kept).toBe(1);
    expect(outcome.gone).toBe(2);
    expect(outcome.still).toBe(0);
    expect(f.state.deletions.sort()).toEqual(["newer", "old"]);
    expect(f.state.files.has("newest")).toBe(true);
    expect(f.store.copy("account", old.copyId).state).toBe("deleted");
    expect(f.store.copy("account", newer.copyId).state).toBe("deleted");
    expect(f.store.copy("account", newest.copyId).state).toBe("retained");
    // 每个待删 id 都做了删前实查 + 删前身份核对 + 删后实查，共 3 次 GET。
    expect(f.state.probeCount.get("old")).toBe(3);
    expect(f.state.probeCount.get("newer")).toBe(3);
  } finally { await f.close(); }
});

test("batchDelete 返回成功但文件仍在（EXISTS）时保留待重试，不清账本", async () => {
  const f = await fixture();
  try {
    const old = f.add("old", 1); f.add("newest", 2);
    f.state.lingering.add("old"); // 删除接口报成功，但文件没真删
    const outcome = await f.manager.cleanup(1);
    expect(outcome.gone).toBe(0);
    expect(outcome.still).toBe(1);
    expect(f.store.copy("account", old.copyId).state).toBe("retained"); // 保留，下次重试
    expect(f.state.deletions).toEqual(["old"]);
  } finally { await f.close(); }
});

test("删前就已 GONE 的直接清账本，不发删除请求", async () => {
  const f = await fixture();
  try {
    const old = f.add("old", 1); f.add("newest", 2);
    f.state.files.delete("old"); // 云端已不存在（之前删过但状态没同步）
    const outcome = await f.manager.cleanup(1);
    expect(outcome.gone).toBe(1);
    expect(f.state.deletions).toEqual([]); // 没发删除
    expect(f.store.copy("account", old.copyId).state).toBe("deleted");
  } finally { await f.close(); }
});

test("无法判定（ERROR，如 captcha/风控）时保留待重试，绝不当已删", async () => {
  const f = await fixture();
  try {
    const old = f.add("old", 1); f.add("newest", 2);
    // 让 probeFile 对 old 抛非 404 错误（captcha_invalid 之类）。
    const drive = new Drive({ request: async (account, route) => {
      if (route.includes("/files/old")) throw new ProviderError("drive", "captcha_invalid", 400);
      const id = route.split("/").at(-1)!;
      return f.state.files.get(id) ?? {};
    } }, "account");
    const manager = new SpaceManager(f.store, drive, async () => {}, () => 0);
    const outcome = await manager.cleanup(1);
    expect(outcome.error).toBeGreaterThanOrEqual(1);
    expect(f.store.copy("account", old.copyId).state).toBe("retained");
    expect(f.state.deletions).toEqual([]);
  } finally { await f.close(); }
});

test("副本不足或等于保留数时不删除", async () => {
  const f = await fixture();
  try {
    f.add("only", 1);
    expect(await f.manager.cleanup(1)).toMatchObject({ kept: 1, gone: 0 });
    expect(f.state.deletions).toEqual([]);
    expect(f.state.logs.some(l => l.includes("无需清理"))).toBe(true);
  } finally { await f.close(); }
});

test("身份/指纹变更的副本保护跳过，只删自己的转存副本", async () => {
  const f = await fixture();
  try {
    const changed = f.add("changed", 1); f.add("newest", 2);
    f.state.files.get("changed")!.parent_id = "user-location"; // 被人移动过
    const outcome = await f.manager.cleanup(1);
    expect(outcome.changed).toBe(1);
    expect(f.store.copy("account", changed.copyId).state).toBe("protected");
    expect(f.state.deletions).toEqual([]);
  } finally { await f.close(); }
});

test("全链路日志包含删前实查、batchDelete 原始响应、删后实查、汇总", async () => {
  const f = await fixture();
  try {
    f.add("old", 1); f.add("newest", 2);
    await f.manager.cleanup(1);
    expect(f.state.logs.some(l => l.includes("删前实查"))).toBe(true);
    expect(f.state.logs.some(l => l.includes("batchDelete 原始响应"))).toBe(true);
    expect(f.state.logs.some(l => l.includes("删后实查"))).toBe(true);
    expect(f.state.logs.some(l => l.includes("完成：确认已删"))).toBe(true);
  } finally { await f.close(); }
});
