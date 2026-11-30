import { expect, test } from "bun:test";
import { publishRename, type RenameOps } from "../src/platform/linux-files";

// errno 数值（Linux）：EEXIST=17, EISDIR=21, ENOTEMPTY=39, EINVAL=22, ENOSYS=38, ENOTSUP=95, EACCES=13, EPERM=1
const X = { EEXIST: 17, EISDIR: 21, ENOTEMPTY: 39, EINVAL: 22, ENOSYS: 38, ENOTSUP: 95, EACCES: 13 };

// 构造一组可注入操作：rename 返回 -1 并设置 errno；link 默认成功；记录 unlink 调用次数。
function ops(opts: { renameCode?: number; linkCode?: number; linkErrno?: number }): RenameOps & { unlinked: () => number } {
  let current = 0, unlinks = 0;
  return {
    rename: () => { if (opts.renameCode === undefined) return 0; current = opts.renameCode; return -1; },
    link: () => { if (opts.linkCode === undefined) return 0; current = opts.linkCode; return -1; },
    removeSource: () => { unlinks++; return 0; },
    errno: () => opts.linkCode !== undefined && current === opts.linkCode && opts.linkErrno !== undefined ? opts.linkErrno : (opts.renameCode ?? 0),
    unlinked: () => unlinks,
  };
}

test("renameat2 成功时直接发布，不触发 linkat", () => {
  const o = ops({});
  expect(publishRename(o)).toBe(true);
  expect(o.unlinked()).toBe(0);
});

test("目标已存在（EEXIST/EISDIR/ENOTEMPTY）返回 false，绝不覆盖也不降级", () => {
  for (const code of [X.EEXIST, X.EISDIR, X.ENOTEMPTY]) {
    const o = ops({ renameCode: code, linkCode: 0 });
    expect(publishRename(o)).toBe(false);
    expect(o.unlinked()).toBe(0);
  }
});

test("NAS 不支持 RENAME_NOREPLACE（EINVAL）时降级 linkat+unlinkat 成功改名", () => {
  const o = ops({ renameCode: X.EINVAL });
  expect(publishRename(o)).toBe(true);
  expect(o.unlinked()).toBe(1);
});

test("整个 renameat2 系统调用缺失（ENOSYS/ENOTSUP）同样降级", () => {
  for (const code of [X.ENOSYS, X.ENOTSUP]) {
    const o = ops({ renameCode: code });
    expect(publishRename(o)).toBe(true);
    expect(o.unlinked()).toBe(1);
  }
});

test("降级时目标已存在（linkat EEXIST）返回 false，不删除源 part", () => {
  const o = ops({ renameCode: X.EINVAL, linkCode: -1, linkErrno: X.EEXIST });
  expect(publishRename(o)).toBe(false);
  expect(o.unlinked()).toBe(0);
});

test("非兼容性真实错误（EACCES）直接抛出，不降级", () => {
  const o = ops({ renameCode: X.EACCES });
  expect(() => publishRename(o)).toThrow();
  expect(o.unlinked()).toBe(0);
});
