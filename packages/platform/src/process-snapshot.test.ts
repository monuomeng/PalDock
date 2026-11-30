import { describe as group, expect, it } from 'vitest';
import { aliveMembers, collectTree, describe, leafFirst, TREE_LIMIT, type ProcessInfo, type TrackedProcess } from './process-snapshot.js';

const t = (s: number) => new Date(Date.UTC(2026, 10, 30, 9, 0, s)).toISOString();
const p = (pid: number, ppid: number, s: number | null, name = `p${pid}.exe`): ProcessInfo => ({ pid, ppid, name, startedAt: s === null ? null : t(s) });
const root: TrackedProcess = { pid: 100, ppid: 1, name: 'node.exe', startedAt: t(10) };

group('叫停后的进程快照（P4-21 补强）：构造数据', () => {
  it('从根往下找父子孙；早于父进程创建的同父 PID 进程是复用前那个进程的孩子，不算', () => {
    const list = [p(100, 1, 10, 'node.exe'), p(200, 100, 11), p(300, 200, 12), p(400, 100, 5), p(999, 1, 1)];
    const tree = collectTree([root], list);
    expect(tree.members.map((m) => m.pid)).toEqual([100, 200, 300]);
    expect(tree.gaps).toEqual([]);
  });

  it('根进程已不在（或 PID 被别的程序占用）时不从它往下找；第二次采集从上一份里还活着的成员继续', () => {
    const first = collectTree([root], [p(100, 1, 10), p(200, 100, 11)]);
    // 根退出了，100 被别的程序复用；200 还在，又起了 500
    const now = [p(100, 1, 50, 'other.exe'), p(200, 100, 11), p(500, 200, 60), p(600, 100, 61)];
    const second = collectTree(aliveMembers(first, now), now, first);
    expect(second.members.map((m) => m.pid)).toEqual([100, 200, 500]);
    expect(aliveMembers(second, now).map((m) => m.pid)).toEqual([200, 500]); // 根的身份对不上，算已退出；600 是新占用者的孩子，不算
  });

  it('创建时间读不到：不算进来，记缺口', () => {
    const tree = collectTree([root], [p(100, 1, 10), p(200, 100, null, 'svc.exe')]);
    expect(tree.members.map((m) => m.pid)).toEqual([100]);
    expect(tree.gaps).toEqual([{ kind: 'missing_start', detail: '创建时间不可读：svc.exe（PID 200）' }]);
  });

  it(`超过 ${TREE_LIMIT} 项截断，记缺口；父子关系成环不会死循环`, () => {
    const many = [p(100, 1, 10), ...Array.from({ length: TREE_LIMIT + 5 }, (_, i) => p(1000 + i, 100, 20))];
    const tree = collectTree([root], many);
    expect(tree.members).toHaveLength(TREE_LIMIT);
    expect(tree.gaps.map((g) => g.kind)).toEqual(['truncated']);
    const loop = collectTree([root], [p(100, 300, 10), p(200, 100, 11), p(300, 200, 12)]);
    expect(loop.members.map((m) => m.pid).sort()).toEqual([100, 200, 300]);
  });

  it('补杀顺序叶子在前、根在后；说明最多列 3 个', () => {
    const tree = collectTree([root], [p(100, 1, 10), p(200, 100, 11), p(300, 200, 12), p(400, 100, 13)]);
    const order = leafFirst(tree.members).map((m) => m.pid);
    expect(order[0]).toBe(300);
    expect(order.at(-1)).toBe(100);
    expect(describe(tree.members)).toBe('node.exe（PID 100）、p200.exe（PID 200）、p400.exe（PID 400） 等 4 个');
  });
});
