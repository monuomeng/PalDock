/**
 * P5 第四片包 2（离线）：主动程度三档、忙时攒着（前台全屏）、每日主动消息上限和第二天那一句；
 * 什么都没有的当天那一份不弹也不算上限（监督审 5b877b5 S1）。
 * 时间按本机时间算，时区钉在东八区（夏令时那条另钉在纽约）。
 */
import { BriefService, DeliveryService } from '@paldock/application';
import type { EphemeralEvent, PersistentEvent, ProactivityLevel } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const savedTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'Asia/Shanghai';
});
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

let store: Store;
afterEach(() => store?.close());

const MIN = 60_000;
/** 东八区本地时刻（2026-12-17 是周四）。 */
const local = (day: number, hh: number, mm = 0) => Date.UTC(2026, 11, day, hh - 8, mm);

async function setup(startMs = local(17, 7, 0)) {
  let nowMs = startMs;
  store = await openStore(':memory:', () => new Date(nowMs));
  store.tasks.ensurePersonalSpace('D:/data/personal');
  const project = store.tasks.ensureWorkspace('商城后台', 'D:/shop');
  const notes: Extract<EphemeralEvent, { type: 'delivery.interrupt' }>[] = [];
  const presence = { uiRunning: true, locked: false, idle: false };
  const state = { busy: false };
  /** 桌面那边：窗口在前台（不弹）、没连上（收不到）时不回报；锁屏时（sensitive）弹的也不回报。 */
  const desktop = { focused: false, connected: true };
  const note = (e: EphemeralEvent) => {
    if (e.type !== 'delivery.interrupt' || !desktop.connected) return;
    notes.push(e);
    if (e.ordinary && !e.sensitive && !desktop.focused) delivery.noteShown(e.matterKey);
  };
  const delivery: DeliveryService = new DeliveryService({
    store,
    publish: (events) => delivery.onEvents(events),
    publishEphemeral: note,
    log: () => {},
    presence: () => presence,
    sessionOfTask: () => undefined,
    toPhone: () => false,
    busy: () => state.busy,
    now: () => new Date(nowMs),
  });
  const briefs = new BriefService({
    store,
    publish: () => {},
    publishEphemeral: note,
    log: () => {},
    presence: () => presence,
    holdsResult: (id) => delivery.holdsResult(id),
    busy: () => state.busy,
    capReached: () => delivery.capReached(),
    cappedBetween: (from, to) => delivery.cappedBetween(from, to),
    ordinaryEvent: (event) => delivery.ordinaryEvent(event),
    health: async () => 'ok',
    head: async () => 'a'.repeat(40),
    commitsBetween: async () => null,
    todayIds: () => store.todos.allOpen().map((t) => t.id),
    now: () => new Date(nowMs),
  });
  let n = 0;
  /** 一个桌面建的任务走到完成（投递收到 task.status_changed，结果类的普通消息）。 */
  const finish = (title = `任务 ${++n}`) => {
    const { task } = store.tasks.createTask({ workspaceId: project.id, title, goal: title, role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: title }).record;
    for (const to of ['queued', 'running', 'succeeded'] as const) {
      const t = store.tasks.getTask(task.id)!;
      if (t.status !== to) delivery.onEvents(store.tasks.transitionTask(t.id, t.version, to).events as PersistentEvent[]);
    }
    return task.id;
  };
  const level = (proactivity: ProactivityLevel, extra: { dailyCap?: number | null; morningAt?: string } = {}) => store.briefs.saveSettings({ proactivity, ...extra });
  return {
    delivery,
    briefs,
    notes,
    state,
    desktop,
    presence,
    finish,
    level,
    titles: () => notes.map((x) => x.title),
    at: (ms: number) => void (nowMs = ms),
    advance: (ms: number) => void (nowMs += ms),
    present: async (yes: boolean) => {
      presence.locked = !yes;
      await briefs.presenceChanged({ ...presence });
    },
  };
}

describe('主动程度', () => {
  it('低：回到电脑那一份不出，当天那一份照出', async () => {
    const t = await setup(local(17, 14, 0));
    t.level('low', { morningAt: '23:59' });
    await t.present(false);
    t.finish();
    t.advance(40 * MIN);
    await t.present(true);
    expect(store.db.all(`SELECT kind FROM briefs`)).toEqual([]);
    t.level('low', { morningAt: '08:30' });
    await t.briefs.tick();
    expect(store.db.all(`SELECT kind FROM briefs`)).toEqual([{ kind: 'morning' }]);
  });

  it('高：离开 20 分钟就算；中：不算', async () => {
    for (const [level, rows] of [['high', 1], ['mid', 0]] as const) {
      const t = await setup(local(17, 14, 0));
      t.level(level, { morningAt: '23:59' });
      await t.present(false);
      t.finish();
      t.advance(20 * MIN);
      await t.present(true);
      expect(store.db.all(`SELECT kind FROM briefs WHERE kind = 'return'`)).toHaveLength(rows);
      store.close();
      store = undefined as unknown as Store;
    }
  });

  it('三档下免打扰的判断逐条相同（主动程度只进宿主的调度）', async () => {
    const t = await setup(local(17, 10, 0));
    const ws = store.tasks.listWorkspaces().map((w) => w.id);
    const seen = (['low', 'mid', 'high'] as const).map((p) => {
      t.level(p);
      const off = ws.map((id) => t.delivery.holdsResult(id));
      t.delivery.set({ minutes: 30, mode: 'exceptions', exceptions: [] });
      const on = ws.map((id) => t.delivery.holdsResult(id));
      t.delivery.end();
      return JSON.stringify([off, on, t.delivery.quiet()]);
    });
    expect(new Set(seen).size).toBe(1);
  });
});

describe('每日上限', () => {
  it('中档 8 条：第 9 个完成的任务不弹，记成过了上限；第二天当天那一份末尾说一句', async () => {
    const t = await setup(local(17, 9, 0));
    t.level('mid', { morningAt: '23:00' });
    for (let i = 0; i < 9; i++) t.finish();
    expect(t.titles()).toEqual(Array(8).fill('任务完成'));
    expect(store.db.get<{ n: number }>(`SELECT count(*) AS n FROM deliveries WHERE held_by = 'cap'`)!.n).toBe(1);
    // 过了上限的不进免打扰的摘要（held 没动）
    expect(store.focus.held()).toEqual([]);
    t.at(local(18, 8, 0));
    t.level('mid', { morningAt: '08:30' });
    t.at(local(18, 8, 40));
    await t.briefs.tick();
    expect(t.notes.at(-1)).toMatchObject({ title: '今天的简报' });
    expect(t.notes.at(-1)!.body).toContain('之前有 1 条过了每日上限，没主动告诉你，在对话和页面里');
  });

  it('设置里填了上限按填的；简报弹过通知的也算一条', async () => {
    const t = await setup(local(17, 8, 40));
    t.level('mid', { dailyCap: 2 });
    t.finish();
    await t.briefs.tick();
    t.finish();
    expect(t.titles()).toEqual(['任务完成', '今天的简报']);
    expect(t.delivery.capReached()).toBe(true);
  });

  it('什么都没有的当天那一份：照样记下、键用掉，不弹、不算上限（S1）', async () => {
    const t = await setup(local(17, 7, 0));
    t.level('mid', { dailyCap: 2 });
    // 07:00 回来出过一份「你回来了」，08:31 的当天那一份什么都没有
    await t.present(false);
    t.finish();
    t.advance(40 * MIN);
    await t.present(true);
    expect(t.titles()).toEqual(['任务完成', '你回来了']);
    t.at(local(17, 8, 31));
    await t.briefs.tick();
    // 上限 2 条已经用完；这一份是「什么都没有」，记成 empty 而不是 cap，第二天也不算进「没主动告诉你」
    expect(store.db.all(`SELECT kind, status, quiet FROM briefs ORDER BY created_at`)).toEqual([
      { kind: 'return', status: 'shown', quiet: null },
      { kind: 'morning', status: 'shown', quiet: 'empty' },
    ]);
    expect(t.titles()).toEqual(['任务完成', '你回来了']);
    expect(store.briefs.cappedBetween(new Date(local(17, 0)).toISOString(), new Date(local(18, 0)).toISOString())).toBe(0);
  });

  it('夏令时切换那天（纽约）按本机日期的零点清零', async () => {
    process.env.TZ = 'America/New_York';
    try {
      const t = await setup(new Date(2026, 2, 7, 23, 0).getTime());
      t.level('mid', { dailyCap: 2, morningAt: '23:59' });
      t.finish();
      t.finish();
      t.finish();
      expect(t.titles()).toHaveLength(2);
      // 3 月 8 日 01:30（02:00 跳到 03:00）：新的一天，清零
      t.at(new Date(2026, 2, 8, 1, 30).getTime());
      t.finish();
      t.at(new Date(2026, 2, 8, 3, 30).getTime());
      t.finish();
      t.finish();
      expect(t.titles()).toHaveLength(4);
      // 11 月 1 日（01:00–02:00 过两遍）：同一天只算一次零点
      t.at(new Date(2026, 9, 31, 23, 30).getTime());
      t.finish();
      t.at(new Date(2026, 10, 1, 1, 30).getTime());
      t.finish();
      t.at(new Date(2026, 10, 1, 1, 30).getTime() + 60 * MIN);
      t.finish();
      t.finish();
      expect(t.titles()).toHaveLength(7);
    } finally {
      process.env.TZ = 'Asia/Shanghai';
    }
  });
});

describe('忙时攒着（前台全屏）', () => {
  it('忙的时候完成的任务攒着；不忙了合成一条「刚才你在忙」，只弹一次', async () => {
    const t = await setup(local(17, 10, 0));
    t.level('mid', { morningAt: '23:59' });
    t.state.busy = true;
    t.finish('改价格');
    t.finish('改库存');
    expect(t.notes).toEqual([]);
    t.delivery.tick();
    expect(t.notes).toEqual([]);
    t.state.busy = false;
    t.advance(MIN);
    t.delivery.tick();
    expect(t.titles()).toEqual(['刚才你在忙']);
    expect(t.notes[0]!.body).toMatch(/^刚才你在忙，有 2 件事：.*改价格.*；.*改库存/);
    t.delivery.tick();
    expect(t.notes).toHaveLength(1);
    // 攒着的不进免打扰的摘要
    expect(store.focus.held()).toEqual([]);
  });

  it('一直忙：攒够一个间隔（中档 30 分钟）照样放一次；低档 60 分钟', async () => {
    for (const [level, wait] of [['mid', 30], ['low', 60]] as const) {
      const t = await setup(local(17, 10, 0));
      t.level(level, { morningAt: '23:59' });
      t.state.busy = true;
      t.finish();
      t.advance((wait - 1) * MIN);
      t.delivery.tick();
      expect(t.notes).toEqual([]);
      t.advance(MIN);
      t.delivery.tick();
      expect(t.titles()).toEqual(['刚才你在忙']);
      store.close();
      store = undefined as unknown as Store;
    }
  });

  it('攒着的时候开了免打扰：放的时候交给免打扰，结束时进摘要', async () => {
    const t = await setup(local(17, 10, 0));
    t.level('mid', { morningAt: '23:59' });
    t.state.busy = true;
    t.finish('改价格');
    t.delivery.set({ minutes: 60, mode: 'exceptions', exceptions: [] });
    t.state.busy = false;
    t.delivery.tick();
    expect(t.notes).toEqual([]);
    expect(store.focus.held().map((d) => d.matterKey)).toEqual([expect.stringMatching(/^done:/)]);
  });

  it('忙的时候到了早上：当天那一份压着；不忙了再出', async () => {
    const t = await setup(local(17, 8, 0));
    t.state.busy = true;
    t.at(local(17, 8, 40));
    await t.briefs.tick();
    expect(store.db.all(`SELECT status, held_by AS heldBy FROM briefs`)).toEqual([{ status: 'held', heldBy: 'busy' }]);
    expect(t.notes).toEqual([]);
    t.state.busy = false;
    t.advance(MIN);
    await t.briefs.tick();
    expect(t.titles()).toEqual(['今天的简报']);
  });

  it('巡检「告诉你」那一档也攒；「叫你」那一档照旧弹', async () => {
    const t = await setup(local(17, 10, 0));
    const ws = store.tasks.listWorkspaces().find((w) => w.kind === 'project')!.id;
    t.state.busy = true;
    expect(t.delivery.watch({ key: 'inspect:tell:1', tier: 'tell', workspaceId: ws, what: '新 issue #1', body: '新 issue #1' })).toBe('held');
    expect(t.delivery.watch({ key: 'call:1', tier: 'call', workspaceId: ws, what: 'Actions 失败', body: 'Actions 失败' })).toBe('desktop');
    expect(t.titles()).toEqual(['要叫你：Actions 失败']);
  });
});

/** 某一天（东八区）真的弹到眼前、算进上限的条数。 */
const shownOn = (day: number) => {
  const since = new Date(local(day, 0)).toISOString();
  return store.focus.ordinarySince(since) + store.briefs.notifiedSince(since);
};

describe('只数真的弹到眼前的（监督审 a7aa93f）', () => {
  it('M1：当天那一份不受上限管，照弹；弹了照样算一条', async () => {
    const t = await setup(local(17, 7, 0));
    t.level('mid', { dailyCap: 2 });
    t.finish();
    t.finish();
    expect(t.delivery.capReached()).toBe(true);
    t.at(local(17, 8, 40));
    await t.briefs.tick();
    expect(store.db.all(`SELECT kind, quiet FROM briefs`)).toEqual([{ kind: 'morning', quiet: null }]);
    expect(t.titles()).toEqual(['任务完成', '任务完成', '今天的简报']);
    expect(shownOn(17)).toBe(3);
  });

  it('M1 回报：窗口在前台没回报的不算；锁屏时弹的不算；桌面没连上的不算；没发过的键、不是普通消息的键报上来也不记', async () => {
    const t = await setup(local(17, 10, 0));
    t.level('mid', { dailyCap: 2, morningAt: '23:59' });
    const ws = store.tasks.listWorkspaces().find((w) => w.kind === 'project')!.id;
    t.desktop.focused = true;
    t.finish();
    t.finish();
    t.finish();
    expect(t.titles()).toEqual(Array(3).fill('任务完成'));
    expect(shownOn(17)).toBe(0);
    t.desktop.focused = false;
    t.presence.locked = true;
    t.finish();
    expect(t.notes.at(-1)).toMatchObject({ ordinary: true, sensitive: true });
    expect(shownOn(17)).toBe(0);
    t.presence.locked = false;
    t.desktop.connected = false;
    t.finish();
    expect(shownOn(17)).toBe(0);
    t.desktop.connected = true;
    // 别处来的回报：服务没发过的键、「叫你」那一档的键、简报的假键都不记
    t.delivery.noteShown('done:nope');
    t.delivery.noteShown('brief:nope');
    expect(t.delivery.watch({ key: 'call:1', tier: 'call', workspaceId: ws, what: 'Actions 失败', body: 'Actions 失败' })).toBe('desktop');
    expect(t.notes.at(-1)!.ordinary).toBeUndefined();
    t.delivery.noteShown('call:1');
    expect(shownOn(17)).toBe(0);
    expect(t.delivery.capReached()).toBe(false);
    // 真的弹了的才算：两条到上限，第三条不弹
    t.finish();
    t.finish();
    t.finish();
    expect(shownOn(17)).toBe(2);
    expect(store.db.get<{ n: number }>(`SELECT count(*) AS n FROM deliveries WHERE held_by = 'cap'`)!.n).toBe(1);
    // 同一个键报两遍只算一次
    t.delivery.noteShown(t.notes.at(-1)!.matterKey);
    expect(shownOn(17)).toBe(2);
  });

  it('M1：简报出了但没回报（窗口在前台）不算，按 notified_at 数', async () => {
    const t = await setup(local(17, 8, 0));
    t.level('mid', { dailyCap: 2 });
    t.desktop.focused = true;
    t.at(local(17, 8, 40));
    await t.briefs.tick();
    expect(t.titles()).toEqual(['今天的简报']);
    expect(store.db.all(`SELECT notified_at AS n FROM briefs`)).toEqual([{ n: null }]);
    expect(shownOn(17)).toBe(0);
  });

  it('M2：放忙时攒的那几件时已经到上限：只把那几件记成过了上限，不建合成的那一行', async () => {
    const t = await setup(local(17, 10, 0));
    t.level('mid', { dailyCap: 1, morningAt: '23:59' });
    t.state.busy = true;
    t.finish('改价格');
    t.finish('改库存');
    t.state.busy = false;
    t.finish('改运费');
    expect(t.titles()).toEqual(['任务完成']);
    t.advance(MIN);
    t.delivery.tick();
    expect(t.notes).toHaveLength(1);
    expect(store.db.all(`SELECT matter_key FROM deliveries WHERE matter_key LIKE 'busy:%'`)).toEqual([]);
    expect(store.db.get<{ n: number }>(`SELECT count(*) AS n FROM deliveries WHERE held_by = 'cap'`)!.n).toBe(2);
    expect(store.db.get<{ n: number }>(`SELECT count(*) AS n FROM deliveries WHERE held_by = 'busy'`)!.n).toBe(0);
  });

  it('M3：当天那一份数的是上一份当天那一份之后过了上限的（隔一天没来也接得上，之前说过的不再说）', async () => {
    const t = await setup(local(17, 7, 0));
    t.level('mid', { dailyCap: 1 });
    t.finish();
    t.finish();
    t.at(local(17, 8, 40));
    await t.briefs.tick();
    expect(t.notes.at(-1)!.body).toContain('之前有 1 条过了每日上限');
    t.at(local(17, 20, 0));
    t.finish();
    await t.present(false);
    // 18 日一整天锁着屏
    t.at(local(19, 8, 40));
    await t.present(true);
    expect(t.notes.at(-1)).toMatchObject({ title: '今天的简报' });
    expect(t.notes.at(-1)!.body).toContain('之前有 1 条过了每日上限，没主动告诉你，在对话和页面里');
  });

  it('S6：压着的一份并成当天那一份：按它真的出的时刻接着数，前一天晚上过了上限的那条不说第二遍', async () => {
    const t = await setup(local(17, 21, 0));
    t.level('mid', { dailyCap: 1 });
    t.finish();
    // 22:00–23:00 免打扰（期间完成一件），22:10 锁屏：免打扰结束那一份 23:00 出、因为人不在压着
    t.at(local(17, 22, 0));
    t.delivery.set({ minutes: 60, mode: 'exceptions', exceptions: [] });
    await t.briefs.focusChanged();
    t.at(local(17, 22, 5));
    t.finish();
    t.at(local(17, 22, 10));
    await t.present(false);
    t.at(local(17, 23, 0));
    t.delivery.tick();
    await t.briefs.focusChanged();
    expect(store.db.all(`SELECT kind, held_by AS h FROM briefs`)).toEqual([{ kind: 'focus_end', h: 'away' }]);
    // 23:30 锁着屏完成一件：过了上限
    t.at(local(17, 23, 30));
    t.finish();
    expect(store.db.all(`SELECT held, held_by AS h FROM deliveries WHERE matter_key LIKE 'done:%' ORDER BY rowid`)).toEqual([
      { held: 0, h: null },
      { held: 0, h: null },
      { held: 0, h: 'cap' },
    ]);
    // 18 日早上回来：当天那一份并进压着的那一份，说一次
    t.at(local(18, 8, 40));
    await t.present(true);
    expect(t.notes.at(-1)).toMatchObject({ title: '今天的简报' });
    expect(t.notes.at(-1)!.body).toContain('之前有 1 条过了每日上限');
    const before = t.notes.length;
    // 19 日早上：之后没有过了上限的，也没别的变化，这一份不为那一句再弹
    t.at(local(19, 8, 40));
    await t.briefs.tick();
    expect(store.db.all(`SELECT quiet FROM briefs WHERE created_at >= ?`, new Date(local(19, 0)).toISOString())).toEqual([{ quiet: 'empty' }]);
    expect(t.notes).toHaveLength(before);
  });

  it('M4：忙时攒的，人不在（锁屏、空闲）时不放，回来以后放', async () => {
    const t = await setup(local(17, 10, 0));
    t.level('mid', { morningAt: '23:59' });
    t.state.busy = true;
    t.finish('改价格');
    t.state.busy = false;
    t.presence.locked = true;
    t.advance(MIN);
    t.delivery.tick();
    t.presence.locked = false;
    t.presence.idle = true;
    t.delivery.tick();
    expect(t.notes).toEqual([]);
    expect(store.focus.heldBusy()).toHaveLength(1);
    t.presence.idle = false;
    t.delivery.tick();
    expect(t.titles()).toEqual(['刚才你在忙']);
  });

  it('S1：简报因为忙压着的间隔从开始忙着压的那一刻算（之前免打扰压着的不算）', async () => {
    const t = await setup(local(17, 8, 0));
    t.level('mid');
    // 先离开一下留个底，免打扰里完成一件，08:40 回来：当天那一份被免打扰压着
    await t.present(false);
    t.delivery.set({ minutes: 90, mode: 'exceptions', exceptions: [] });
    t.finish('改价格');
    t.at(local(17, 8, 40));
    await t.present(true);
    expect(store.db.all(`SELECT held_by AS h FROM briefs`)).toEqual([{ h: 'focus' }]);
    t.state.busy = true;
    t.at(local(17, 9, 30));
    t.delivery.end();
    await t.briefs.focusChanged();
    await t.briefs.tick();
    // 免打扰结束那一句照旧（不是普通消息）；简报还压着
    const briefsShown = () => t.titles().filter((x) => !x.startsWith('免打扰结束') || x.includes('简报'));
    expect(briefsShown()).toEqual([]);
    t.at(local(17, 9, 59));
    await t.briefs.tick();
    expect(briefsShown()).toEqual([]);
    t.at(local(17, 10, 0));
    await t.briefs.tick();
    expect(briefsShown()).toEqual(['今天的简报']);
  });

  it('S2：昨天压着、今天才弹的简报算今天的', async () => {
    const t = await setup(local(17, 23, 0));
    t.level('high', { dailyCap: 1, morningAt: '23:59' });
    t.delivery.set({ minutes: 90, mode: 'exceptions', exceptions: [] });
    await t.present(false);
    t.finish();
    t.at(local(17, 23, 40));
    await t.present(true);
    expect(store.db.all(`SELECT kind, held_by AS h FROM briefs`)).toEqual([{ kind: 'return', h: 'focus' }]);
    t.at(local(18, 0, 40));
    await t.briefs.tick();
    expect(t.titles().at(-1)).toBe('你回来了');
    expect(shownOn(18)).toBe(1);
    expect(t.delivery.capReached()).toBe(true);
  });

  it('S3：用掉最后一个名额的那一条末尾说一句（任务、巡检「告诉你」、忙时合成的、简报）', async () => {
    const tail = '今天主动告诉你的到上限了（2 条），后面的不再弹，在对话和页面里看。';
    const cases: Array<(t: Awaited<ReturnType<typeof setup>>) => Promise<void>> = [
      async (t) => void t.finish(),
      async (t) => {
        const ws = store.tasks.listWorkspaces().find((w) => w.kind === 'project')!.id;
        t.delivery.watch({ key: 'inspect:tell:1', tier: 'tell', workspaceId: ws, what: '新 issue #1', body: '新 issue #1' });
      },
      async (t) => {
        t.state.busy = true;
        t.finish();
        t.state.busy = false;
        t.advance(MIN);
        t.delivery.tick();
      },
      async (t) => {
        t.at(local(17, 8, 40));
        await t.briefs.tick();
      },
    ];
    for (const last of cases) {
      const t = await setup(local(17, 7, 0));
      t.level('mid', { dailyCap: 2 });
      t.finish();
      expect(t.notes[0]!.body).not.toContain(tail);
      await last(t);
      expect(t.notes).toHaveLength(2);
      expect(t.notes[1]!.body).toContain(tail);
      expect(t.delivery.capReached()).toBe(true);
      store.close();
      store = undefined as unknown as Store;
    }
  });
});
