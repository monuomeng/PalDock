import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryHost, type MemoryHostOptions } from './memory-host.js';
import type { ProcessInfo } from './process-snapshot.js';

const FAKE = fileURLToPath(new URL('../../../apps/desktop/memory/fake-memshim.mjs', import.meta.url));
const PROJECT = 'ws_00000000-0000-4000-8000-000000000001';
const roots: string[] = [];
const hosts: MemoryHost[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.stop();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function host(opts: Partial<MemoryHostOptions> & { script?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'paldock-memhost-'));
  roots.push(root);
  const args = opts.script ? ['-e', opts.script, '--'] : [FAKE];
  const procs: ProcessInfo[] = [];
  const killed: number[] = [];
  const h = new MemoryHost({
    launch: { file: process.execPath, args, env: { PATH: process.env.PATH } },
    root,
    processes: {
      list: async () => ({ ok: true, processes: [...procs, ...(lastPid(h) ? [{ pid: lastPid(h)!, ppid: 1, name: 'node', startedAt: '2026-12-22T00:00:00.000Z' }] : [])] }),
      kill: async (pid) => (killed.push(pid), true),
    },
    ...opts,
  });
  hosts.push(h);
  return { h, root, procs, killed };
}
/** 等到条件成立（最多 5 秒），不靠固定的等待时间。 */
async function until(check: () => boolean): Promise<void> {
  for (const end = Date.now() + 5_000; !check(); ) {
    if (Date.now() > end) throw new Error('等不到');
    await new Promise((r) => setTimeout(r, 10));
  }
}
const lastPid = (h: MemoryHost | undefined) => (h as unknown as { live?: { child: { pid?: number } } } | undefined)?.live?.child.pid;

describe('项目记忆垫片的看管', () => {
  it('用到时才起，一次一个请求，按 id 对回答', async () => {
    const { h, root } = host();
    expect(h.state()).toEqual({ state: 'idle' });
    const writes = [1, 2, 3].map((n) =>
      h.call('remember', { project: PROJECT, op_id: `op_00000000-0000-4000-8000-00000000000${n}`, mem_id: `mem_00000000-0000-4000-8000-00000000000${n}`, text: `第${n}条：小账用绿色`, kind: 'Fact' }),
    );
    expect((await Promise.all(writes)).every((r) => r.ok)).toBe(true);
    expect(h.state()).toEqual({ state: 'running' });
    const pidFile = JSON.parse(readFileSync(join(root, 'memshim.pid'), 'utf8'));
    expect(pidFile).toMatchObject({ name: 'node', startedAt: '2026-12-22T00:00:00.000Z' });
    const got = await h.call('list', { project: PROJECT });
    expect(got.ok && (got.result.items as unknown[]).length).toBe(3);
    const bad = await h.call('remember', { project: 'p1', text: 'x' });
    expect(bad).toMatchObject({ ok: false, code: 'bad_request' });
  });

  it('闲够时间自己关，下次用再起；关了删 pid 文件', async () => {
    const { h, root } = host({ limits: { idleMs: 100 } });
    await h.call('probe', {});
    expect(existsSync(join(root, 'memshim.pid'))).toBe(true);
    await until(() => h.state().state === 'idle');
    expect(existsSync(join(root, 'memshim.pid'))).toBe(false);
    expect((await h.call('probe', {})).ok).toBe(true);
  });

  it('超时杀掉算一次崩，退避期间直接回用不了', async () => {
    let t = 1_000_000;
    const { h } = host({ script: 'process.stdin.resume()', limits: { callMs: 200 }, now: () => t });
    expect(await h.call('probe', {})).toMatchObject({ ok: false, code: 'timeout' });
    await until(() => h.state().state === 'backoff');
    expect(await h.call('probe', {})).toMatchObject({ ok: false, code: 'unavailable' });
    t += 1_001;
    expect(h.state()).toEqual({ state: 'idle' });
  });

  it('10 分钟里崩满 5 次停用，点重试才再起', async () => {
    let t = 1_000_000;
    const { h } = host({ script: 'process.stdin.once("data", () => process.exit(1))', now: () => t });
    for (let i = 0; i < 5; i += 1) {
      expect(await h.call('probe', {})).toMatchObject({ ok: false, code: 'crashed' });
      t += 61_000;
    }
    expect(h.state()).toEqual({ state: 'stopped', crashes: 5 });
    expect(await h.call('probe', {})).toMatchObject({ ok: false, code: 'unavailable' });
    h.retry();
    expect(h.state()).toEqual({ state: 'idle' });
  });

  it('隔离检查不过（退出码 3）直接停用', async () => {
    const { h } = host({ script: 'process.exit(3)' });
    expect(await h.call('probe', {})).toMatchObject({ ok: false });
    expect(h.state()).toMatchObject({ state: 'stopped' });
  });

  it('上次留下的：PID、创建时间、进程名都对得上才杀', async () => {
    const { h, root, procs, killed } = host();
    procs.push({ pid: 424242, ppid: 1, name: 'python.exe', startedAt: '2026-12-21T00:00:00.000Z' });
    writeFileSync(join(root, 'memshim.pid'), JSON.stringify({ pid: 424242, startedAt: '2026-12-21T00:00:00.000Z', name: 'python.exe' }));
    await h.call('probe', {});
    expect(killed).toEqual([424242]);
    await h.stop();
    for (const saved of [{ startedAt: '2026-12-20T00:00:00.000Z', name: 'python.exe' }, { startedAt: '2026-12-21T00:00:00.000Z', name: 'notepad.exe' }]) {
      const o = host();
      o.procs.push({ pid: 424242, ppid: 1, name: 'python.exe', startedAt: '2026-12-21T00:00:00.000Z' });
      writeFileSync(join(o.root, 'memshim.pid'), JSON.stringify({ pid: 424242, ...saved }));
      await o.h.call('probe', {});
      expect(o.killed).toEqual([]);
    }
  });

  it('换了 octop-memory 版本：起之前先备份记忆库；备份不成就不起，停用等重试（V20）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'paldock-memhost-'));
    roots.push(root);
    writeFileSync(join(root, 'engine-version'), '1.0.7\n');
    writeFileSync(join(root, `proj-${PROJECT}.db`), '旧版本的库');
    const { h } = host({ root, launch: { file: process.execPath, args: [FAKE], env: { PATH: process.env.PATH }, version: '1.0.8' } });
    expect((await h.call('probe', {})).ok).toBe(true);
    expect(h.backups(PROJECT)).toHaveLength(1);
    expect(readFileSync(join(root, 'engine-version'), 'utf8').trim()).toBe('1.0.8');

    const bad = mkdtempSync(join(tmpdir(), 'paldock-memhost-'));
    roots.push(bad);
    writeFileSync(join(bad, 'engine-version'), '1.0.7\n');
    writeFileSync(join(bad, `proj-${PROJECT}.db`), '旧版本的库');
    writeFileSync(join(bad, 'backups'), '占着位置的文件，建不了目录');
    const { h: h2 } = host({ root: bad, launch: { file: process.execPath, args: [FAKE], env: { PATH: process.env.PATH }, version: '1.0.8' } });
    expect((await h2.call('probe', {})).ok).toBe(false);
    expect(h2.state().state).toBe('stopped');
    expect(readFileSync(join(bad, 'engine-version'), 'utf8').trim()).toBe('1.0.7');
  });

  it('起不来（Node 只发 error 不发 exit）：等着的马上回，不等满上限；文件不在当运行时不全，不再起（监督审 f4387e6 R2）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'paldock-memhost-'));
    roots.push(root);
    const logs: string[] = [];
    // 单次上限照产品的 30 秒：修之前要等满才回 timeout，状态一直是 running
    const h = new MemoryHost({ launch: { file: join(root, 'no-such-python.exe'), args: ['-I'], env: {} }, root: join(root, 'memory'), log: (m) => logs.push(m) });
    hosts.push(h);
    const t0 = Date.now();
    expect(await h.call('probe', {})).toMatchObject({ ok: false, code: 'crashed' });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(h.state()).toEqual({ state: 'unavailable', reason: 'no_runtime' });
    expect(await h.call('probe', {})).toMatchObject({ ok: false, code: 'unavailable' });
    expect(logs).toContain('memory: shim could not start (ENOENT)');
  });

  it('起不来的别的情形（启动文件是个目录）：同样马上回，状态不是 running', async () => {
    const root = mkdtempSync(join(tmpdir(), 'paldock-memhost-'));
    roots.push(root);
    const h = new MemoryHost({ launch: { file: root, args: [], env: {} }, root: join(root, 'memory') });
    hosts.push(h);
    const t0 = Date.now();
    expect(await h.call('probe', {})).toMatchObject({ ok: false });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(h.state().state).not.toBe('running');
  });

  it('这台电脑用不了：不起进程，回用不了', async () => {
    const h = new MemoryHost({ launch: { unavailable: 'unsupported_platform' }, root: tmpdir() });
    expect(h.state()).toEqual({ state: 'unavailable', reason: 'unsupported_platform' });
    expect(await h.call('probe', {})).toMatchObject({ ok: false, code: 'unavailable' });
  });
});
