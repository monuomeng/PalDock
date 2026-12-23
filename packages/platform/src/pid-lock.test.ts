import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireDataLock, acquirePidLock, LOCK_FILE, SAME_START_MS } from './pid-lock.js';
import { listProcesses, type ProcessList } from './process-snapshot.js';

let dir: string;
const lock = () => join(dir, LOCK_FILE);
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'paldock-lock-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** 号还活着的一个进程：就用跑测试的父进程。 */
const PID = process.ppid;
const START = '2026-12-23T08:00:00.000Z';
const held = (startedAt = START) => writeFileSync(lock(), `${PID}\n${startedAt} PalDock.exe\n`);
const running = (startedAt: string | null, pid = PID): (() => Promise<ProcessList>) => () =>
  Promise.resolve({ ok: true, processes: [{ pid, ppid: 1, name: 'x', startedAt }] });

describe('数据根的锁：核实是不是原来那个进程', () => {
  it('没有锁：直接拿到，不列进程，也不算上次没正常退出', async () => {
    const list = vi.fn();
    expect(await acquireDataLock(dir, list)).toMatchObject({ acquired: true, leftover: false });
    expect(list).not.toHaveBeenCalled();
    // 第一行只有进程号：旧版本照样读得懂
    expect(readFileSync(lock(), 'utf8')).toMatch(new RegExp(`^${process.pid}\\n\\d{4}-\\S+Z \\S+\\n$`));
  });

  it('正常放掉以后再拿：不算没正常退出', async () => {
    const first = acquirePidLock(dir);
    if (first.acquired) first.release();
    expect(readdirSync(dir)).toEqual([]);
    expect(await acquireDataLock(dir)).toMatchObject({ acquired: true, leftover: false });
  });

  it('留下锁的进程已经没了：接管，算没正常退出，不用列进程', async () => {
    writeFileSync(lock(), `999999\n${START} PalDock.exe\n`);
    const list = vi.fn();
    expect(await acquireDataLock(dir, list)).toMatchObject({ acquired: true, leftover: true });
    expect(list).not.toHaveBeenCalled();
  });

  it('号还在、启动时间对得上（差一分钟以内）：真的被占着', async () => {
    held();
    expect(await acquireDataLock(dir, running('2026-12-23T08:00:55.000Z'))).toEqual({ acquired: false, holderPid: PID });
    expect(await acquireDataLock(dir, running('2026-12-23T07:59:05.000Z'))).toEqual({ acquired: false, holderPid: PID });
  });

  it('号被别的程序占了（启动时间对不上）：接管，算没正常退出', async () => {
    held();
    expect(await acquireDataLock(dir, running('2026-12-23T09:30:00.000Z'))).toMatchObject({ acquired: true, leftover: true });
    expect(readFileSync(lock(), 'utf8')).toMatch(new RegExp(`^${process.pid}\\n`));
    expect(readdirSync(dir)).toEqual([LOCK_FILE]);
  });

  it('列的时候那个进程正好退了：接管', async () => {
    held();
    expect(await acquireDataLock(dir, running(START, PID + 1_000_000))).toMatchObject({ acquired: true, leftover: true });
  });

  it.each<[string, () => void, () => Promise<ProcessList>]>([
    ['旧格式没有启动时间', () => writeFileSync(lock(), String(PID)), running('2026-12-23T09:30:00.000Z')],
    ['进程列不出来', held, () => Promise.resolve({ ok: false, reason: 'timeout', detail: '' })],
    ['读不到它的启动时间', held, running(null)],
  ])('拿不准就拒绝：%s', async (_name, prepare, list) => {
    prepare();
    const before = readFileSync(lock(), 'utf8');
    expect(await acquireDataLock(dir, list)).toEqual({ acquired: false, holderPid: PID });
    expect(readFileSync(lock(), 'utf8')).toBe(before);
  });

  it('核实的时候别人先接管了：不动别人的锁', async () => {
    held();
    const other = `${PID}\n2026-12-23T10:00:00.000Z PalDock.exe\n`;
    const result = await acquireDataLock(dir, () => {
      writeFileSync(lock(), other);
      return running('2026-12-23T09:30:00.000Z')();
    });
    expect(result).toEqual({ acquired: false, holderPid: PID });
    expect(readFileSync(lock(), 'utf8')).toBe(other);
    expect(readdirSync(dir)).toEqual([LOCK_FILE]);
  });

  it('真的列一次：自己写的启动时间和系统记的对得上，同一个进程不会被当成别人', async () => {
    acquirePidLock(dir);
    const started = Date.parse(readFileSync(lock(), 'utf8').split('\n')[1]!.split(' ')[0]!);
    const list = await listProcesses(30_000);
    if (!list.ok) throw new Error(list.detail);
    expect(Math.abs(Date.parse(list.processes.find((p) => p.pid === process.pid)!.startedAt!) - started)).toBeLessThan(SAME_START_MS);
    // 用刚列出来的那份：再起一次 PowerShell 可能超过默认的 5 秒，那样也是拒绝，就测不出时间对没对上
    expect(await acquireDataLock(dir, () => Promise.resolve(list))).toEqual({ acquired: false, holderPid: process.pid });
  }, 60_000);
});
