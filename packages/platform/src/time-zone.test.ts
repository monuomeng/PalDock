import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { askTimeZone, localHours, useTimeZone, watchTimeZone } from './time-zone.js';

const saved = process.env.TZ;
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const savedZone = zone();
beforeEach(() => void vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }));
afterEach(() => {
  vi.useRealTimers();
  // Windows 上只删 TZ 换不回来，要先设回原来的名字
  useTimeZone(savedZone);
  if (saved !== undefined) process.env.TZ = saved;
});

describe('电脑的时区改了', () => {
  it('没变不回调；变了只回调一次，带先前的和现在的名字；停掉以后不再看', () => {
    process.env.TZ = 'Asia/Shanghai';
    const changes: string[] = [];
    const stop = watchTimeZone((from, to) => void changes.push(`${from} → ${to}`), 1000);
    vi.advanceTimersByTime(3000);
    expect(changes).toEqual([]);
    process.env.TZ = 'America/Los_Angeles';
    vi.advanceTimersByTime(3000);
    expect(changes).toEqual(['Asia/Shanghai → America/Los_Angeles']);
    stop();
    process.env.TZ = 'Asia/Shanghai';
    vi.advanceTimersByTime(3000);
    expect(changes).toHaveLength(1);
  });

  it('自己指定了 TZ 的不动它', () => {
    process.env.TZ = 'Asia/Shanghai';
    const stop = watchTimeZone(() => {}, 1000);
    vi.advanceTimersByTime(2000);
    expect(process.env.TZ).toBe('Asia/Shanghai');
    stop();
  });

  it('要自己去问系统的平台：问到换了就回调一次；停掉以后才问到的不回调', async () => {
    delete process.env.TZ;
    const to = zone() === 'Asia/Tokyo' ? 'Asia/Seoul' : 'Asia/Tokyo';
    let answer = () => {};
    const system = { refresh: () => new Promise<void>((done) => (answer = done)), close: vi.fn() };
    const changes: string[] = [];
    const stop = watchTimeZone((_, name) => void changes.push(name), 1000, system);
    vi.advanceTimersByTime(1000);
    process.env.TZ = to;
    answer();
    await vi.waitFor(() => expect(changes).toEqual([to]));
    delete process.env.TZ;
    vi.advanceTimersByTime(1000);
    stop();
    // 正退着又碰上系统关机，会再停一次
    stop();
    process.env.TZ = 'Europe/Paris';
    answer();
    await new Promise((r) => setTimeout(r, 20));
    expect(changes).toEqual([to]);
    expect(system.close).toHaveBeenCalledOnce();
  });

  it('新进程说得出现在的时区', async () => {
    expect(await askTimeZone()).toBe(zone());
  });

  // Windows 的 C 运行库读不懂这种名字，那边由 scripts/p6/zone-check.mjs 真改一次系统时区来量
  it.skipIf(process.platform === 'win32')('钟点看得出换了时区：现在差几小时一样、夏天不一样的也算', () => {
    const db = new DatabaseSync(':memory:');
    const hours = (['Asia/Shanghai', 'America/Phoenix', 'America/Denver'] as const).map((name) => {
      process.env.TZ = name;
      return localHours(db);
    });
    db.close();
    expect(new Set(hours).size).toBe(3);
  });
});
