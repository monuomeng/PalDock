import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { awakeClock, judge, PAUSE_MS, percentile, powerEvents, sortPauses, withLimit } from '../../scripts/p6/soak.mjs';
import { buildYear, sizeOf } from '../../scripts/p6/year-data.mjs';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pd-year-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('造一年的数据', () => {
  const size = { days: 12, messages: 120, runs: 30, events: 900 };

  it('条数对得上，状态都收尾了，时间落在现在之前；再打开没有要恢复的', async () => {
    const endAt = new Date('2026-12-23T08:00:00.000Z');
    const done = await buildYear(dir, { openStore, size, endAt });
    expect(done).toMatchObject({ runs: 30, messages: 120, tasks: 8 });
    expect(done.events).toBeGreaterThanOrEqual(900);

    const store = await openStore(dir, () => endAt);
    const count = (table: string) => store.db.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)!.n;
    expect({ runs: count('runs'), messages: count('messages'), launches: count('run_launches'), todos: count('todos') }).toEqual({ runs: 30, messages: 120, launches: 30, todos: 12 });
    expect(store.db.get<{ at: string }>('SELECT max(occurred_at) AS at FROM events')!.at < endAt.toISOString()).toBe(true);
    // 对话在库里也是任务，一直是草稿；这里只看干活的
    expect(store.db.all(`SELECT DISTINCT status FROM tasks WHERE title LIKE '任务 %'`)).toEqual([{ status: 'succeeded' }]);
    expect(store.coordinator.eventsAfterWakeCursor(10)).toEqual([]);
    expect(store.interruptActiveWork('服务重启').interruptedRuns).toEqual([]);
    expect(store.db.all('PRAGMA foreign_key_check')).toEqual([]);
    store.close();
    expect(sizeOf(dir)).toBeGreaterThan(sizeOf(join(dir, 'paldock.db')));
  });

  it('目录里已经有库：不动它', async () => {
    await buildYear(dir, { openStore, size: { days: 1, messages: 1, runs: 1, events: 1 } });
    await expect(buildYear(dir, { openStore, size })).rejects.toThrow('已经有库');
    expect(existsSync(join(dir, 'paldock.db'))).toBe(true);
  });
});

describe('长跑的判断', () => {
  const samples = (rss: (i: number) => number, handles: (i: number) => number | null = () => 30, children = 0) =>
    Array.from({ length: 50 }, (_, i) => ({ rssMb: rss(i), handles: handles(i), children: i === 49 ? children : 2 }));
  const failed = (...args: Parameters<typeof judge>) => judge(...args).checks.filter((c) => !c.ok).map((c) => c.name);

  it('平稳、开头热身高一截、中间有尖峰都算过', () => {
    expect(failed(samples((i) => (i < 5 ? 300 : i === 25 ? 400 : 100)), { 任务列表: [1, 2, 3] }, [])).toEqual([]);
  });

  it('慢慢涨、句柄漏、留下子进程、变慢、报错各自认得出', () => {
    expect(failed(samples((i) => 100 + i), {}, [])).toEqual(['内存不持续涨']);
    expect(failed(samples(() => 100, (i) => 30 + i), {}, [])).toEqual(['句柄数不涨']);
    expect(failed(samples(() => 100, undefined, 1), {}, [])).toEqual(['停下来后没有留下子进程']);
    expect(failed(samples(() => 100), { 任务列表: Array(100).fill(150) }, [])).toEqual(['任务列表 的用时']);
    expect(failed(samples(() => 100), {}, [{ at: '', name: 'task.get', message: 'x' }])).toEqual(['命令没有报错']);
  });

  it('Windows：句柄平时几百个，涨 5% 以内算平；自己占的内存单独看；问不到的那几次不算', () => {
    const windows = (own: (i: number) => number, handles: (i: number) => number) => samples(() => 100, handles).map((s, i) => (i % 7 === 3 ? { rssMb: null, privateMb: null, handles: null, children: null } : { ...s, privateMb: own(i) }));
    expect(failed(windows(() => 80, (i) => 400 + i / 5), {}, [])).toEqual([]);
    expect(failed(windows((i) => 80 + i, (i) => 400 + i), {}, [])).toEqual(['自己占的内存不持续涨', '句柄数不涨']);
  });

  it('采样太少不下结论；读不到句柄的系统只看内存', () => {
    expect(failed(samples(() => 100).slice(0, 5), {}, [])).toContain('采样够不够判断');
    expect(judge(samples(() => 100, () => null), {}, []).checks.map((c) => c.name)).not.toContain('句柄数不涨');
  });

  it('内存分项和线程只报不判；服务没报的不写', () => {
    const { ok, parts } = judge(samples(() => 100).map((s, i) => ({ ...s, heapUsedMb: 20 + i, externalMb: null })), {}, []);
    expect(ok).toBe(true);
    expect(parts).toEqual({ heapUsedMb: { from: 29, to: 65 } });
  });

  it('百分位', () => {
    expect(percentile([5, 1, 4, 2, 3], 0.95)).toBe(5);
    expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 0.95)).toBe(96);
  });
});

describe('长跑：睡着还是卡住', () => {
  const T0 = Date.parse('2026-12-30T20:00:00.000Z');
  const at = (minute: number) => T0 + minute * 60_000;
  const iso = (minute: number) => new Date(at(minute)).toISOString();
  const pause = { from: at(10), until: at(40) };
  const kinds = (events: Parameters<typeof sortPauses>[1], pauses = [pause]) => {
    const { sleeps, stalls } = sortPauses(pauses, events);
    return [sleeps.length, stalls.length];
  };

  it('系统日志记着睡过又醒来，算睡着：三种记法都认', () => {
    expect(kinds([{ id: 1, at: iso(40.1), sleep: iso(9.9), wake: iso(40) }])).toEqual([1, 0]);
    expect(kinds([{ id: 107, at: iso(40) }, { id: 42, at: iso(10) }])).toEqual([1, 0]);
    expect(kinds([{ id: 506, at: iso(5) }, { id: 507, at: iso(40.5) }])).toEqual([1, 0]);
    // 睡下又醒、马上又睡：几段合起来盖得住就行
    expect(kinds([{ id: 1, at: iso(20), sleep: iso(10), wake: iso(20) }, { id: 1, at: iso(40), sleep: iso(20.2), wake: iso(40) }])).toEqual([1, 0]);
  });

  it('查不到日志、没有醒来的记录、醒来在别的时候：都算卡住', () => {
    expect(kinds(null)).toEqual([0, 1]);
    expect(kinds([])).toEqual([0, 1]);
    expect(kinds([{ id: 42, at: iso(10) }])).toEqual([0, 1]);
    expect(kinds([{ id: 107, at: iso(40) }])).toEqual([0, 1]);
    expect(kinds([{ id: 1, at: iso(5), sleep: iso(1), wake: iso(5) }])).toEqual([0, 1]);
    expect(kinds([{ id: 506, at: iso(5) }, { id: 507, at: iso(90) }])).toEqual([0, 1]);
    expect(sortPauses([pause], null).stalls[0]).toMatchObject({ from: iso(10), until: iso(40), minutes: 30, why: expect.stringContaining('查不到系统日志') });
  });

  it('只睡了一小会儿，剩下的是卡住；同一段记了两遍的不重复算', () => {
    const short = { id: 1, at: iso(12), sleep: iso(10), wake: iso(20) };
    expect(kinds([short])).toEqual([0, 1]);
    expect(kinds([short, short, short])).toEqual([0, 1]);
  });

  it('电脑停着的时间不算醒着，记成一段；对时往回拨不减', () => {
    let now = T0;
    const clock = awakeClock(() => now);
    now += 1_000;
    expect(clock.read()).toBe(1_000);
    now += PAUSE_MS;
    expect(clock.read()).toBe(1_000);
    now -= 5_000;
    expect(clock.read()).toBe(1_000);
    now += 2_000;
    expect(clock.read()).toBe(3_000);
    expect(clock.pauses).toEqual([{ from: T0 + 1_000, until: T0 + 1_000 + PAUSE_MS }]);
  });

  it('服务一直不回：到时限报错，不记成电脑停过；中间睡过的不算它的用时', async () => {
    let now = T0;
    const clock = awakeClock(() => (now += 1_000));
    await expect(withLimit(clock, 30_000, () => new Promise(() => {}), 1)).rejects.toMatchObject({ code: 'soak_timeout' });
    expect(clock.pauses).toEqual([]);

    const slept = withLimit(clock, 30_000, () => new Promise((r) => {
      now += 60 * 60_000;
      setTimeout(() => r('好了'), 5);
    }), 1);
    await expect(slept).resolves.toMatchObject({ value: '好了' });
    expect((await slept).ms).toBeLessThan(30_000);
    expect(clock.pauses).toHaveLength(1);
  });

  it('系统日志：Windows 上查得到（没有就是空的），别的系统给 null', () => {
    const events = powerEvents(Date.now() - 60_000);
    if (process.platform === 'win32') expect(events).toBeInstanceOf(Array);
    else expect(events).toBeNull();
  }, 90_000);
});
