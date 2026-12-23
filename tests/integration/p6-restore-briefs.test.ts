/**
 * 从备份恢复以后的简报（P6-02 包 4，离线）：备份那时候没结束的离开、免打扰快照、压着的几份都不再出；
 * 当天早上过了就不出，没过照常等；恢复后的第一份不拿备份那时候的样子来比；以后照常。
 */
import { BriefService, DeliveryService, voidAfterRestore } from '@paldock/application';
import type { EphemeralEvent } from '@paldock/contracts';
import type { BriefChanges } from '@paldock/domain';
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

/** 东八区本地时刻。 */
const local = (day: number, hh: number, mm = 0) => Date.UTC(2026, 11, day, hh - 8, mm);

async function setup(startMs: number) {
  let nowMs = startMs;
  store = await openStore(':memory:', () => new Date(nowMs));
  const personal = store.tasks.ensurePersonalSpace('D:/data/personal');
  store.tasks.ensureWorkspace('商城后台', 'D:/shop');
  const notes: Extract<EphemeralEvent, { type: 'delivery.interrupt' }>[] = [];
  const presence = { uiRunning: true, locked: false, idle: false };
  const common = { store, publish: () => {}, presence: () => presence, now: () => new Date(nowMs) };
  const delivery = new DeliveryService({ ...common, publishEphemeral: () => {}, log: () => {}, sessionOfTask: () => undefined, toPhone: () => false });
  let head = 'a'.repeat(40);
  const make = () =>
    new BriefService({
      ...common,
      publishEphemeral: (e) => void (e.type === 'delivery.interrupt' && notes.push(e)),
      log: (m) => {
        throw new Error(m);
      },
      holdsResult: (id) => delivery.holdsResult(id),
      health: async () => 'ok',
      head: async () => head,
      commitsBetween: async () => 3,
      todayIds: () => store.todos.allOpen().map((t) => t.id),
    });
  let briefs = make();
  return {
    notes,
    at: (ms: number) => void (nowMs = ms),
    commit: () => void (head = head === 'a'.repeat(40) ? 'b'.repeat(40) : 'c'.repeat(40)),
    todo: (title: string) => store.todos.create({ workspaceId: personal.id, title, source: 'desk' }).record,
    tick: () => briefs.tick(),
    present: (yes: boolean) => {
      presence.locked = !yes;
      return briefs.presenceChanged({ ...presence });
    },
    quit: () => briefs.quit(),
    /** 换回备份、重新启动。 */
    restore: () => {
      voidAfterRestore(store, new Date(nowMs), null);
      briefs = make();
    },
    restart: () => void (briefs = make()),
  };
}
const shown = () => store.db.all<{ kind: string; changes: string }>(`SELECT kind, changes FROM briefs WHERE status = 'shown' ORDER BY created_at, rowid`).map((r) => ({ kind: r.kind, changes: JSON.parse(r.changes) as BriefChanges }));
const count = (table: string, where: string) => store.db.get<{ n: number }>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)!.n;

describe('从备份恢复以后的简报', () => {
  it('对照：没恢复过，退出再开照常出「你回来了」和早上那一份', async () => {
    const t = await setup(local(17, 20));
    await t.tick();
    await t.quit();
    t.notes.length = 0;
    t.commit();
    t.at(local(18, 10));
    t.restart();
    await t.tick();
    expect(t.notes).toHaveLength(1);
    expect(shown().at(-1)!.changes.projects).toHaveLength(1);
  });

  it('恢复时已经过了早上：当天什么都不出，再正常重启也不出；第二天的第一份只列现在的，第三天起照常比', async () => {
    const t = await setup(local(17, 20));
    t.todo('交周报');
    await t.tick();
    await t.quit();
    const before = shown().length;
    t.notes.length = 0;
    t.commit();
    t.at(local(18, 10));
    t.restore();
    expect(count('away_periods', 'ended_at IS NULL')).toBe(0);
    await t.tick();
    t.restart();
    t.at(local(18, 15));
    await t.tick();
    expect(t.notes).toEqual([]);
    expect(shown()).toHaveLength(before);

    t.at(local(19, 9));
    await t.tick();
    expect(t.notes.map((n) => n.body)).toEqual(['数据换过以后的第一份，变化从下一份开始列；今天先做 1 条。']);
    expect(shown().at(-1)).toMatchObject({ kind: 'morning', changes: { first: true, restored: true, projects: [], missed: [] } });

    t.commit();
    t.at(local(20, 9));
    await t.tick();
    expect(t.notes.at(-1)!.body).toBe('1 个项目有新提交，今天先做 1 条。');
  });

  it('恢复时还没到早上：到点照常出，不和刚恢复前出过的并在一起', async () => {
    const t = await setup(local(18, 8, 25));
    store.briefs.saveSettings({ morningAt: '08:30' });
    const old = { v: 1, at: new Date(local(18, 8, 24)).toISOString(), projects: {}, personal: { closed: [], confirm: [], missed: [], today: [] } };
    store.briefs.add('return:x', { kind: 'return', status: 'shown', heldBy: null, sessionId: 's', base: old, snapshot: old, changes: { projects: [], closed: [], confirm: [], missed: [] } });
    t.at(local(18, 8, 27));
    t.restore();
    await t.tick();
    expect(t.notes).toEqual([]);
    t.at(local(18, 8, 31));
    await t.tick();
    expect(t.notes).toHaveLength(1);
    expect(shown()).toMatchObject([{ kind: 'return' }, { kind: 'morning', changes: { restored: true } }]);
  });

  it('压着的几份删掉；免打扰还管着就重新拍，结束时只说恢复以后的', async () => {
    const t = await setup(local(17, 21));
    await t.tick();
    store.focus.set({ mode: 'silent', until: new Date(local(18, 12)).toISOString(), exceptions: [] });
    await t.tick();
    await t.present(false);
    t.commit();
    t.at(local(18, 9));
    await t.present(true);
    expect(store.briefs.held()).toHaveLength(1);
    const snapped = store.briefs.openFocus()!.id;
    t.notes.length = 0;

    t.at(local(18, 10));
    t.restore();
    expect(store.briefs.held()).toEqual([]);
    expect(store.briefs.openFocus()).toBeUndefined();
    await t.tick();
    expect(store.briefs.openFocus()!.id).not.toBe(snapped);
    t.at(local(18, 12, 1));
    await t.tick();
    expect(t.notes).toEqual([]);
  });

  it('「今天先到这」：3 天内的照常写停在哪，它的快照不当底', async () => {
    const t = await setup(local(17, 21));
    await t.tick();
    const { sessionId } = store.briefs.latest()!;
    const todo = t.todo('写周报');
    store.briefs.saveDayEnd({ day: '2026-12-17', saidAt: new Date(local(17, 21, 30)).toISOString(), sessionId: sessionId!, snapshot: store.briefs.latest()!.snapshot, items: { done: [`todo:${todo.id}`], stuck: [], next: [] } });
    t.commit();
    t.at(local(18, 7));
    t.restore();
    t.at(local(18, 9));
    await t.tick();
    expect(shown().at(-1)!.changes).toMatchObject({ restored: true, projects: [], dayEnd: store.briefs.dayEndOn('2026-12-17')!.id });
  });

  it('过了每日上限没弹的，只从恢复那一刻数起', async () => {
    const t = await setup(local(17, 9));
    await t.tick();
    const snap = store.briefs.latest()!.snapshot;
    const capped = (key: string) => store.briefs.add(key, { kind: 'return', status: 'shown', heldBy: null, quiet: 'cap', sessionId: 's', base: snap, snapshot: snap, changes: { projects: [], closed: [], confirm: [], missed: [] } });
    t.at(local(17, 15));
    capped('return:1');
    t.at(local(17, 20));
    t.restore();
    t.at(local(17, 21));
    capped('return:2');
    t.at(local(18, 9));
    await t.tick();
    expect(shown().at(-1)!.changes.capped).toBe(1);
  });
});
