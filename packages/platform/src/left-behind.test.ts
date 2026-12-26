import { describe, expect, it } from 'vitest';
import { ancestorsOf, findLeftBehind, withDescendants, type OldRun, type Surroundings } from './left-behind.js';
import type { ProcessInfo } from './process-snapshot.js';

const t = (s: number) => new Date(Date.UTC(2026, 11, 24, 9, 0, s)).toISOString();
/** 进程号、父进程号、第几秒起的；进程组只有 macOS、Linux 用。 */
const p = (pid: number, ppid: number, s: number | null, pgid?: number): ProcessInfo => ({ pid, ppid, name: `p${pid}`, startedAt: s === null ? null : t(s), ...(pgid ? { pgid } : {}) });
const DIR = '/work/a';
/** 根进程第 10 秒起，最后一次确定还活着是第 42 秒，最晚第 60 秒还可能起新的。 */
const ROOT = { pid: 100, startedAt: t(10), seenAt: t(42) };
const run = (extra: Partial<OldRun> = {}): OldRun => ({ root: ROOT, known: [], from: t(9), until: t(60), dir: DIR, ...extra });
const posix = (dirs: [number, string][] = []) => ({ windows: false, workingDirs: async () => new Map(dirs) });
const around = (processes: ProcessInfo[], extra: Partial<Surroundings> = {}): Surroundings => ({ processes, ours: new Set(), bootAt: 0, windows: true, workingDirs: async () => new Map(), ...extra });
const find = async (r: OldRun, a: Surroundings) => {
  const found = await findLeftBehind(r, a);
  return [found.state, found.processes.map((x) => x.pid).sort((x, y) => x - y)];
};

describe('上次的执行器留下了什么（P6-03）：构造数据', () => {
  it('根进程还在：算还在，它起的一起算；父进程活着的别人的进程不算', async () => {
    expect(await find(run(), around([p(1, 0, 0), p(100, 50, 10), p(200, 100, 20), p(201, 200, 21), p(300, 1, 30)]))).toEqual(['alive', [100, 200, 201]]);
  });

  it('根进程没了：它直接起的命令还认得出；号给了别的程序以后，那个程序起的不算', async () => {
    expect(await find(run(), around([p(200, 100, 20), p(201, 200, 21)]))).toEqual(['alive', [200, 201]]);
    // 100 号 40 秒时给了别人：20 秒起的 200 是旧的留下的，45 秒起的 400 是新主人的
    expect(await find(run(), around([p(1, 0, 0), p(100, 1, 40), p(200, 100, 20), p(400, 100, 45)]))).toEqual(['alive', [200]]);
  });

  it('都没了，别的进程父进程都在：没有留下的', async () => {
    expect(await find(run(), around([p(1, 0, 0), p(300, 1, 30)]))).toEqual(['gone', []]);
  });

  it('Windows 上中间那一层先退了：父进程已经不在、又是那段时间起来的，说不清；那段时间以外的不算', async () => {
    const list = [p(1, 0, 0), p(500, 499, 30), p(501, 498, 5), p(502, 497, 90), p(503, 1, 30)];
    expect(await find(run(), around(list))).toEqual(['unclear', [500]]);
    // 不知道上次活到什么时候：之后起来的也要算进来
    expect(await find(run({ until: null }), around(list))).toEqual(['unclear', [500, 502]]);
    // 父进程号现在是别人的，也算不在
    expect(await find(run(), around([p(1, 0, 0), p(499, 1, 40), p(500, 499, 30)]))).toEqual(['unclear', [500]]);
  });

  it('PalDock 自己的、托管着的不算', async () => {
    expect(await find(run(), around([p(500, 499, 30), p(501, 500, 31)], { ours: withDescendants([500], [p(500, 499, 30), p(501, 500, 31)]) }))).toEqual(['gone', []]);
    expect([...ancestorsOf(3, [p(1, 0, 0), p(2, 1, 0), p(3, 2, 0)])]).toEqual([2, 1]);
  });

  it('电脑重启过：进程号都重新排了，父进程号、来路不明都不看', async () => {
    expect(await find(run(), around([p(200, 100, 200), p(500, 499, 201)], { bootAt: Date.parse(t(150)) }))).toEqual(['gone', []]);
    // 开机时刻是算出来的，差几秒不算重启过
    expect(await find(run(), around([p(200, 100, 20)], { bootAt: Date.parse(t(15)) }))).toEqual(['alive', [200]]);
  });

  it('钟往前拨过：开机时刻显得比运行开始还晚，但还有更早起的进程、或者「开机」以后还看见过它，不算重启（独立审查第 5 条）', async () => {
    const boot = (s: number) => ({ bootAt: Date.parse(t(s)) });
    // 拨了很多：比「开机」还早的进程都在
    expect(await find(run(), around([p(200, 100, 20)], boot(8 * 3600)))).toEqual(['alive', [200]]);
    // 拨得不多：最后一次看见它活着在「开机」以后
    expect(await find(run({ from: t(-300), root: { ...ROOT, startedAt: t(-200), seenAt: t(200) } }), around([p(200, 100, 190)], boot(100)))).toEqual(['alive', [200]]);
  });

  it('看不全的算说不清，写明原因：创建时间读不到、工作目录整个读不了、旧执行器是 PalDock 的父辈（独立审查第 6、7、8 条）', async () => {
    const why = async (r: OldRun, a: Surroundings) => {
      const found = await findLeftBehind(r, a);
      return [found.state, found.processes, found.why];
    };
    expect(await why(run(), around([p(1, 0, 0), p(200, 100, null)]))).toEqual(['unclear', [], '读不到是什么时候起的：p200（PID 200）']);
    expect(await why(run(), around([p(1, 0, 0), p(200, 1, null, 100)], posix()))).toEqual(['unclear', [], '读不到是什么时候起的：p200（PID 200）']);
    expect(await find(run(), around([p(1, 0, 0), p(200, 1, null)]))).toEqual(['gone', []]);
    const other = p(300, 1, 30, 300);
    expect(await why(run(), around([p(1, 0, 0), other], { windows: false, workingDirs: async () => null }))).toEqual(['unclear', [], '读不到别的进程在哪个目录里干活']);
    expect(await find(run(), around([p(1, 0, 0), other], posix()))).toEqual(['gone', []]);
    // 100 是旧执行器，200 是它打开的 PalDock：不列进去，点「结束它们」也碰不到
    const list = [p(1, 0, 0), p(100, 1, 10), p(200, 100, 20)];
    const mine = { ours: new Set([1, 100, 200]), above: new Set([1, 100]) };
    expect(await why(run(), around(list, mine))).toEqual(['unclear', [], '现在这个 PalDock 就是从上次的执行器里打开的（p100，PID 100）']);
    // 托管着的不是父辈，照旧不算
    expect(await find(run(), around(list, { ours: new Set([1, 100, 200]), above: new Set([1]) }))).toEqual(['gone', []]);
  });

  it('没记下根进程的创建时间：同一个号的说不清；号也没记下的，只看来路不明的', async () => {
    expect(await find(run({ root: { ...ROOT, startedAt: null } }), around([p(1, 0, 0), p(100, 1, 10), p(200, 100, 20)]))).toEqual(['unclear', [100, 200]]);
    // macOS、Linux 上它那一组也说不清
    expect(await find(run({ root: { ...ROOT, startedAt: null } }), around([p(1, 0, 0), p(100, 1, 10, 100), p(200, 1, 20, 100)], posix()))).toEqual(['unclear', [100, 200]]);
    expect(await find(run({ root: { ...ROOT, pid: null, startedAt: null } }), around([p(1, 0, 0), p(200, 100, 20), p(300, 1, 20)]))).toEqual(['unclear', [200]]);
    expect(await find(run({ root: { ...ROOT, pid: null, startedAt: null } }), around([p(1, 0, 0), p(300, 1, 20)]))).toEqual(['gone', []]);
  });

  it('上次认出来的后来退了：最后一次看见它以前起的还顺着认得出，更晚的说不清', async () => {
    const known = [{ pid: 200, ppid: 100, name: 'p200', startedAt: t(20), seenAt: t(80) }];
    expect(await find(run({ known, until: null }), around([p(201, 200, 70), p(202, 201, 90)]))).toEqual(['alive', [201, 202]]);
    expect(await find(run({ known, until: null }), around([p(201, 200, 85), p(202, 201, 90)]))).toEqual(['unclear', [201, 202]]);
    // 它还在就都算它的，不管多晚起的
    expect(await find(run({ known, until: null }), around([p(200, 100, 20), p(201, 200, 85)]))).toEqual(['alive', [200, 201]]);
  });

  it('Windows：根进程的号后来给了别人，那个人起完程序就退了——不能算它起的（监督审 F1）', async () => {
    // 200 是真留下的；300 是第 3000 秒时占着 100 号的无关启动器起的，301 是 300 起的
    const known = [{ pid: 200, ppid: 100, name: 'p200', startedAt: t(20), seenAt: t(3100) }];
    const left = p(200, 100, 20);
    const strangers = [p(300, 100, 3000), p(301, 300, 3001)];
    const old = run({ known, until: null });
    // 号没人占；号又给了更晚的第三个；启动器还在
    expect(await find(old, around([left, ...strangers]))).toEqual(['alive', [200]]);
    expect(await find(old, around([left, ...strangers, p(100, 1, 4000)]))).toEqual(['alive', [200]]);
    expect(await find(old, around([left, ...strangers, p(100, 1, 2999)]))).toEqual(['alive', [200]]);
    // 真留下的也退了：最多说不清，不给结束；启动器还在的，和它没有关系
    expect(await find(old, around(strangers))).toEqual(['unclear', [300, 301]]);
    expect(await find(old, around([p(1, 0, 0), ...strangers, p(100, 1, 4000)]))).toEqual(['unclear', [300, 301]]);
    expect(await find(old, around([p(1, 0, 0), ...strangers, p(100, 1, 2999)]))).toEqual(['gone', []]);
  });

  it('根进程最后活到什么时候不知道：它起的只能算说不清', async () => {
    expect(await find(run({ root: { ...ROOT, seenAt: null }, until: null }), around([p(200, 100, 20)]))).toEqual(['unclear', [200]]);
    expect(await find(run({ root: { ...ROOT, seenAt: null }, until: null }), around([p(100, 1, 10), p(200, 100, 20)]))).toEqual(['alive', [100, 200]]);
  });

  it('macOS、Linux：进程组是它的算还在，父进程早换成 1 也认得出；自己另开一组的看工作目录', async () => {
    expect(await find(run(), around([p(1, 0, 0), p(200, 1, 20, 100)], posix()))).toEqual(['alive', [200]]);
    // 秒级的创建时间两次读出来会差一秒
    expect(await find(run(), around([p(100, 1, 11, 100)], posix()))).toEqual(['alive', [100]]);
    // 根进程的号给了别的组长（在不在都一样），那一组是别人的（监督审 F2）
    const leader = p(100, 1, 3000, 100);
    const member = p(210, 1, 3001, 100);
    expect(await find(run(), around([p(1, 0, 0), leader, member, p(211, 100, 3001, 100)], posix()))).toEqual(['gone', []]);
    // 组长退了、组员还在：从表上看不出是谁的，最多说不清
    expect(await find(run(), around([p(1, 0, 0), member], posix()))).toEqual(['unclear', [210]]);
    // 组里有一个是根进程还在的时候起的、或者上次认出来过的：这个号没给过别人，后来起的也是它的
    expect(await find(run(), around([p(1, 0, 0), p(200, 1, 20, 100), member], posix()))).toEqual(['alive', [200, 210]]);
    const known = [{ pid: 205, ppid: 1, name: 'p205', startedAt: t(70), seenAt: t(80) }];
    expect(await find(run({ known }), around([p(1, 0, 0), p(205, 1, 70, 100), member], posix()))).toEqual(['alive', [205, 210]]);
    // 根进程自己还在：整组都是它的
    expect(await find(run(), around([p(1, 0, 0), p(100, 1, 10, 100), member], posix()))).toEqual(['alive', [100, 210]]);
    const list = [p(1, 0, 0), p(300, 1, 30, 300), p(301, 1, 30, 301), p(302, 1, 5, 302)];
    expect(await find(run(), around(list, posix([[300, `${DIR}/sub`], [301, '/work/ab'], [302, DIR]])))).toEqual(['unclear', [300]]);
  });
});
