import { describe, expect, it } from 'vitest';
import { ancestorsOf, findLeftBehind, withDescendants, type OldRun, type Surroundings } from './left-behind.js';
import type { ProcessInfo } from './process-snapshot.js';

const t = (s: number) => new Date(Date.UTC(2026, 11, 24, 9, 0, s)).toISOString();
/** 进程号、父进程号、第几秒起的；进程组只有 macOS、Linux 用。 */
const p = (pid: number, ppid: number, s: number | null, pgid?: number): ProcessInfo => ({ pid, ppid, name: `p${pid}`, startedAt: s === null ? null : t(s), ...(pgid ? { pgid } : {}) });
const DIR = '/work/a';
const run = (extra: Partial<OldRun> = {}): OldRun => ({ root: { pid: 100, startedAt: t(10) }, known: [], from: t(9), until: t(60), dir: DIR, ...extra });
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

  it('没记下根进程的创建时间：同一个号的说不清；号也没记下的，只看来路不明的', async () => {
    expect(await find(run({ root: { pid: 100, startedAt: null } }), around([p(1, 0, 0), p(100, 1, 10), p(200, 100, 20)]))).toEqual(['unclear', [100, 200]]);
    expect(await find(run({ root: { pid: null, startedAt: null } }), around([p(1, 0, 0), p(200, 100, 20), p(300, 1, 20)]))).toEqual(['unclear', [200]]);
    expect(await find(run({ root: { pid: null, startedAt: null } }), around([p(1, 0, 0), p(300, 1, 20)]))).toEqual(['gone', []]);
  });

  it('上次认出来的后来退了，它起的还能顺着找到', async () => {
    const known = [{ pid: 200, ppid: 100, name: 'p200', startedAt: t(20) }];
    expect(await find(run({ known }), around([p(201, 200, 30)]))).toEqual(['alive', [201]]);
    // 上次停掉以后才起来的：200 那个号可能早给过别人，说不清
    expect(await find(run({ known }), around([p(201, 200, 70)]))).toEqual(['unclear', [201]]);
    // 它一直还在（until 为空）就都算它的
    expect(await find(run({ known, until: null }), around([p(201, 200, 70)]))).toEqual(['alive', [201]]);
  });

  it('macOS、Linux：进程组是它的算还在，父进程早换成 1 也认得出；自己另开一组的看工作目录', async () => {
    const posix = (dirs: [number, string][] = []) => ({ windows: false, workingDirs: async () => new Map(dirs) });
    expect(await find(run(), around([p(1, 0, 0), p(200, 1, 20, 100)], posix()))).toEqual(['alive', [200]]);
    // 秒级的创建时间两次读出来会差一秒
    expect(await find(run(), around([p(100, 1, 11, 100)], posix()))).toEqual(['alive', [100]]);
    const list = [p(1, 0, 0), p(300, 1, 30, 300), p(301, 1, 30, 301), p(302, 1, 5, 302)];
    expect(await find(run(), around(list, posix([[300, `${DIR}/sub`], [301, '/work/ab'], [302, DIR]])))).toEqual(['unclear', [300]]);
  });
});
