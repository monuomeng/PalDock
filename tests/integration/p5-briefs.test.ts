/**
 * P5 第四片包 1（离线）：每日简报和回到电脑时的那一份。三个时机共用一个快照、一个比较；键挡重复；
 * 和上一份隔不到 10 分钟的并进去；回来没变化什么都不出；免打扰压住、结束时合成一份；退出算离开；14 天清理；导出和清除。
 * 时间按本机时间算，时区钉在东八区（夏令时那几条另钉在纽约）。
 */
import { BriefService, clearPersonalData, DeliveryService, exportPersonalData } from '@paldock/application';
import type { EphemeralEvent, QuietRule } from '@paldock/contracts';
import { changesEmpty, compareSnapshots, type BriefChanges, type Snapshot } from '@paldock/domain';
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
  const personal = store.tasks.ensurePersonalSpace('D:/data/personal');
  const project = store.tasks.ensureWorkspace('商城后台', 'D:/shop');
  const notes: Extract<EphemeralEvent, { type: 'delivery.interrupt' }>[] = [];
  const presence = { uiRunning: true, locked: false, idle: false };
  const heads = new Map<string, string>([['D:/shop', 'a'.repeat(40)]]);
  const logs: string[] = [];
  const delivery = new DeliveryService({
    store,
    publish: () => {},
    publishEphemeral: () => {},
    log: () => {},
    presence: () => presence,
    sessionOfTask: () => undefined,
    toPhone: () => false,
    now: () => new Date(nowMs),
  });
  const make = () =>
    new BriefService({
      store,
      publish: () => {},
      publishEphemeral: (e) => void (e.type === 'delivery.interrupt' && notes.push(e)),
      log: (m) => void logs.push(m),
      presence: () => presence,
      holdsResult: (id) => delivery.holdsResult(id),
      health: async () => 'ok',
      head: async (root) => heads.get(root) ?? null,
      commitsBetween: async () => 3,
      todayIds: () => store.todos.allOpen().map((t) => t.id),
      now: () => new Date(nowMs),
    });
  let briefs = make();
  /** 一个任务走到完成。 */
  const finish = (title: string) => {
    const { task } = store.tasks.createTask({ workspaceId: project.id, title, goal: title, role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: title }).record;
    for (const to of ['queued', 'running', 'succeeded'] as const) {
      const t = store.tasks.getTask(task.id)!;
      if (t.status !== to) store.tasks.transitionTask(t.id, t.version, to);
    }
    return task.id;
  };
  const rows = () => store.db.all<{ kind: string; status: string }>(`SELECT kind, status FROM briefs ORDER BY created_at, rowid`);
  const keys = () => store.db.all<{ key: string }>(`SELECT key FROM brief_keys ORDER BY key`).map((r) => r.key);
  return {
    get briefs() {
      return briefs;
    },
    restart: () => (briefs = make()),
    delivery,
    personal,
    project,
    notes,
    logs,
    heads,
    finish,
    rows,
    keys,
    at: (ms: number) => void (nowMs = ms),
    advance: (ms: number) => void (nowMs += ms),
    /** 在不在电脑前变了（桌面报上来的）。 */
    present: async (yes: boolean) => {
      presence.locked = !yes;
      await briefs.presenceChanged({ ...presence });
    },
  };
}

describe('快照和比较（领域层）', () => {
  const snap = (at: string, ended: string[], extra: Partial<Snapshot['personal']> = {}): Snapshot => ({
    v: 1,
    at,
    projects: { w1: { ended, blocked: [], cards: [], health: 'ok', head: 'h1', hits: [] } },
    personal: { closed: [], confirm: [], missed: [], today: [], ...extra },
  });

  it('只比两边都有的；新结束的、新做完的待办算出来', () => {
    const changes = compareSnapshots(snap('t1', ['succeeded:x']), snap('t2', ['succeeded:x', 'failed:y', 'succeeded:z'], { closed: ['d1'] }));
    expect(changes.projects).toEqual([expect.objectContaining({ workspaceId: 'w1', succeeded: ['z'], failed: ['y'] })]);
    expect(changes.closed).toEqual(['d1']);
    // 新加的项目这一份不列
    const added = snap('t2', []);
    added.projects.w2 = { ended: ['succeeded:q'], blocked: [], cards: [], health: 'ok', head: null, hits: [] };
    expect(compareSnapshots(snap('t1', []), added).projects).toEqual([]);
  });

  it('健康、提交读不到（空）的两边不比', () => {
    const before = snap('t1', []);
    const after = snap('t2', []);
    after.projects.w1!.health = null;
    after.projects.w1!.head = null;
    expect(compareSnapshots(before, after).projects).toEqual([]);
  });

  it('窗口里新的一条被删掉、窗口外更老的一条补进来：比底还早的不算新的（N6）', () => {
    const before = snap('2026-12-17T10:00:00.000Z', ['succeeded:new@2026-12-17T09:00:00.000Z'], { closed: ['d2@2026-12-17T09:00:00.000Z'] });
    const after = snap('2026-12-17T11:00:00.000Z', ['succeeded:old@2026-12-10T09:00:00.000Z', 'succeeded:late@2026-12-17T10:30:00.000Z'], { closed: ['d1@2026-12-09T09:00:00.000Z'] });
    after.projects.w1!.hits = ['new_issue:h0@2026-12-01T00:00:00.000Z', 'new_pr:h9@2026-12-17T10:59:00.000Z'];
    const changes = compareSnapshots(before, after);
    expect(changes.projects[0]).toMatchObject({ succeeded: ['late'], hits: { new_pr: ['h9'] } });
    expect(changes.closed).toEqual([]);
  });

  it('同一份比自己：什么都没变', () => {
    expect(changesEmpty(compareSnapshots(snap('t1', ['succeeded:x']), snap('t1', ['succeeded:x'])))).toBe(true);
  });
});

describe('早上那一份', () => {
  it('过了 08:30、第一次在电脑前才出；一天一份，第二天再出', async () => {
    const t = await setup(local(17, 8, 0));
    await t.briefs.tick();
    expect(t.rows()).toEqual([]);
    t.at(local(17, 8, 31));
    await t.briefs.tick();
    expect(t.rows()).toEqual([{ kind: 'morning', status: 'shown' }]);
    expect(t.notes.map((n) => n.title)).toEqual(['今天的简报']);
    t.at(local(17, 15, 0));
    await t.briefs.tick();
    expect(t.rows()).toHaveLength(1);
    t.at(local(18, 8, 45));
    await t.briefs.tick();
    expect(t.keys()).toEqual(['morning:2026-12-17', 'morning:2026-12-18']);
    expect(t.logs).toEqual([]);
  });

  it('08:30 锁着屏不出，解锁那一刻出', async () => {
    const t = await setup(local(17, 8, 0));
    await t.present(false);
    t.at(local(17, 8, 40));
    await t.briefs.tick();
    expect(t.rows()).toEqual([]);
    t.at(local(17, 9, 10));
    await t.present(true);
    // 离开 70 分钟、期间没变化：回来那一份不出，早上那一份照出
    expect(t.rows()).toEqual([{ kind: 'morning', status: 'shown' }]);
  });

  it('库里一份底都没有的第一份：照实说变化从下一份开始列（N2）', async () => {
    const t = await setup(local(17, 8, 40));
    t.finish('改价格');
    await t.briefs.tick();
    expect(t.notes.map((n) => n.body)).toEqual(['这是第一份简报，变化从下一份开始列。']);
  });

  it('14:00 才第一次到电脑前：标题是「今天的简报」（N3）', async () => {
    const t = await setup(local(17, 14, 0));
    await t.briefs.tick();
    expect(t.notes.map((n) => n.title)).toEqual(['今天的简报']);
  });

  it('设置里改了时刻按改的算', async () => {
    const t = await setup(local(17, 8, 40));
    store.briefs.saveSettings({ morningAt: '09:00' });
    await t.briefs.tick();
    expect(t.rows()).toEqual([]);
    t.at(local(17, 9, 0));
    await t.briefs.tick();
    expect(t.rows()).toHaveLength(1);
  });

  it('和上一份简报比：中间完成的任务、做完的待办列出来；正文只有计数，库里只有编号', async () => {
    const t = await setup(local(17, 8, 40));
    await t.briefs.tick();
    const id = t.finish('登录页改版');
    const todo = store.todos.create({ workspaceId: t.personal.id, title: '交房租', source: 'desk' }, null).record;
    store.todos.update(todo.id, todo.version, { status: 'done' });
    t.heads.set('D:/shop', 'b'.repeat(40));
    t.at(local(18, 8, 40));
    await t.briefs.tick();
    const latest = store.briefs.latest()!;
    const changes = latest.changes as BriefChanges;
    expect(changes.projects).toEqual([expect.objectContaining({ succeeded: [id], commits: 3 })]);
    expect(changes.closed).toEqual([todo.id]);
    expect(t.notes.at(-1)!.body).toBe('完成了 1 个任务，1 个项目有新提交，做完 1 条待办。');
    // 标题只在给桌面看的那一份里按编号现查，库里一个字都没有
    const raw = store.db.all<{ j: string }>(`SELECT base || snapshot || changes AS j FROM briefs`).map((r) => r.j).join('');
    expect(raw).not.toContain('登录页改版');
    expect(raw).not.toContain('交房租');
    // 卡片改成契约第 2 节的几节（包 5）：变化一节每个项目一行，做完的待办另一行
    expect(t.briefs.view(latest.id)!.sections).toEqual([{ key: 'changes', head: '各项目的变化', lines: [expect.stringMatching(/^商城后台：完成了 #\S+「登录页改版」，3 个新提交$/), '待办：做完了 「交房租」'] }]);
    // 不进对话消息（也就不进提示词、不发频道）
    expect(store.db.get<{ n: number }>(`SELECT count(*) AS n FROM messages`)!.n).toBe(0);
  });
});

describe('夏令时那天（纽约）', () => {
  it('切换那天也按本机日期一天一份，时刻照本机钟', async () => {
    process.env.TZ = 'America/New_York';
    try {
      // 2026-03-08 02:00 跳到 03:00；2026-11-01 02:00 回到 01:00
      const t = await setup(new Date(2026, 2, 8, 8, 0).getTime());
      await t.briefs.tick();
      expect(t.rows()).toEqual([]);
      t.at(new Date(2026, 2, 8, 8, 30).getTime());
      await t.briefs.tick();
      t.at(new Date(2026, 2, 8, 23, 59).getTime());
      await t.briefs.tick();
      expect(t.keys()).toEqual(['morning:2026-03-08']);
      t.at(new Date(2026, 2, 9, 8, 30).getTime());
      await t.briefs.tick();
      expect(t.keys()).toEqual(['morning:2026-03-08', 'morning:2026-03-09']);
      t.at(new Date(2026, 10, 1, 8, 29).getTime());
      await t.briefs.tick();
      t.at(new Date(2026, 10, 1, 8, 30).getTime());
      await t.briefs.tick();
      t.at(new Date(2026, 10, 1, 23, 0).getTime());
      await t.briefs.tick();
      // 三月那两份过了 14 天已经清掉
      expect(t.keys()).toEqual(['morning:2026-11-01']);
    } finally {
      process.env.TZ = 'Asia/Shanghai';
    }
  });
});

describe('回到电脑', () => {
  it('离开不到 30 分钟不出，也不留记录', async () => {
    const t = await setup(local(17, 14, 0));
    store.briefs.saveSettings({ morningAt: '23:59' });
    await t.present(false);
    t.finish('改价格');
    t.advance(29 * MIN);
    await t.present(true);
    expect(t.rows()).toEqual([]);
    expect(store.db.get<{ n: number }>(`SELECT count(*) AS n FROM away_periods`)!.n).toBe(0);
  });

  it('离开 40 分钟、期间什么都没变：什么都不写、不弹', async () => {
    const t = await setup(local(17, 14, 0));
    store.briefs.saveSettings({ morningAt: '23:59' });
    await t.present(false);
    t.advance(40 * MIN);
    await t.present(true);
    expect(t.rows()).toEqual([]);
    expect(t.notes).toEqual([]);
    expect(store.db.get<{ n: number }>(`SELECT count(*) AS n FROM away_periods`)!.n).toBe(0);
  });

  it('离开 40 分钟、期间完成了一个任务：出一份，键是那条离开记录', async () => {
    const t = await setup(local(17, 14, 0));
    store.briefs.saveSettings({ morningAt: '23:59' });
    await t.present(false);
    const away = store.briefs.openAway()!;
    t.finish('改价格');
    t.advance(40 * MIN);
    await t.present(true);
    expect(t.rows()).toEqual([{ kind: 'return', status: 'shown' }]);
    expect(t.keys()).toEqual([`return:${away.id}`]);
    expect(t.notes.map((n) => [n.title, n.body])).toEqual([['你回来了', '完成了 1 个任务。']]);
  });

  it('来回抖（锁了又解、空闲来回跳）只算一次离开、一次回来', async () => {
    const t = await setup(local(17, 14, 0));
    store.briefs.saveSettings({ morningAt: '23:59' });
    await t.present(false);
    t.finish('改价格');
    t.advance(45 * MIN);
    await t.present(true);
    // 回来以后 20 秒内连着抖三下
    for (let i = 0; i < 3; i++) {
      t.advance(5_000);
      await t.present(false);
      t.advance(2_000);
      await t.present(true);
    }
    // 重复报「在」也不另算
    await t.present(true);
    await t.briefs.tick();
    expect(t.rows()).toEqual([{ kind: 'return', status: 'shown' }]);
    expect(t.notes).toHaveLength(1);
    expect(store.db.get<{ n: number }>(`SELECT count(*) AS n FROM away_periods`)!.n).toBe(1);
  });

  /** 08:31 出了早上那一份；离开（离开记录的起点挪到 07:50，算够 30 分钟）、期间完成一个任务，minutes 分钟后回来。 */
  async function returnAfterMorning(minutes: number) {
    const t = await setup(local(17, 8, 31));
    await t.briefs.tick();
    await t.present(false);
    const away = store.briefs.openAway()!;
    store.db.run(`UPDATE away_periods SET started_at = ? WHERE id = ?`, new Date(local(17, 7, 50)).toISOString(), away.id);
    t.finish('改价格');
    t.at(local(17, 8, 31 + minutes));
    await t.present(true);
    return { t, away };
  }

  it('和上一份隔 9 分钟：并进上一份（换成更早的底重算），不再弹', async () => {
    const { t, away } = await returnAfterMorning(9);
    expect(t.rows()).toEqual([{ kind: 'morning', status: 'shown' }]);
    expect(t.notes).toHaveLength(1);
    expect((store.briefs.latest()!.changes as BriefChanges).projects[0]!.succeeded).toHaveLength(1);
    expect(t.keys()).toEqual(['morning:2026-12-17', `return:${away.id}`]);
  });

  it('隔 11 分钟：另出一份', async () => {
    const { t } = await returnAfterMorning(11);
    expect(t.rows()).toEqual([
      { kind: 'morning', status: 'shown' },
      { kind: 'return', status: 'shown' },
    ]);
    expect(t.notes.map((n) => n.title)).toEqual(['今天的简报', '你回来了']);
  });
});

describe('免打扰压住、结束时合成一份', () => {
  it('手动免打扰里到了早上：压着不弹；结束时出一份（早上那一份），键不重出', async () => {
    const t = await setup(local(17, 8, 0));
    t.delivery.set({ minutes: 120, mode: 'exceptions', exceptions: [] });
    await t.briefs.focusChanged();
    t.at(local(17, 8, 40));
    await t.briefs.tick();
    expect(t.rows()).toEqual([{ kind: 'morning', status: 'held' }]);
    expect(t.notes).toEqual([]);
    t.finish('改价格');
    t.delivery.end();
    await t.briefs.focusChanged();
    expect(t.rows()).toEqual([{ kind: 'morning', status: 'shown' }]);
    expect(t.notes.map((n) => [n.title, n.body])).toEqual([['今天的简报', '完成了 1 个任务。']]);
    expect(t.keys()).toEqual([expect.stringMatching(/^focus-end:/), 'morning:2026-12-17']);
    t.at(local(17, 9, 0));
    await t.briefs.tick();
    expect(t.rows()).toHaveLength(1);
  });

  it('早上落在规则时段（08:00–10:00 安静）里：等时段结束合成一条', async () => {
    const t = await setup(local(17, 7, 50));
    store.preferences.create({ scope: 'long', kind: 'notify', status: 'active', source: 'own_words', topic: 'notify.quiet', rule: { v: 1, from: '08:00', to: '10:00', days: 'workday', tier: 'quiet' } satisfies QuietRule, text: '每周一到周五 08:00–10:00 按安静工作处理' });
    await t.briefs.tick();
    t.at(local(17, 8, 0));
    await t.briefs.tick();
    expect(store.briefs.openFocus()).toBeDefined();
    t.at(local(17, 8, 40));
    await t.briefs.tick();
    expect(t.rows()).toEqual([{ kind: 'morning', status: 'held' }]);
    t.finish('改价格');
    t.at(local(17, 10, 0));
    await t.briefs.tick();
    expect(t.rows()).toEqual([{ kind: 'morning', status: 'shown' }]);
    expect(t.notes).toHaveLength(1);
    expect((store.briefs.latest()!.changes as BriefChanges).projects[0]!.succeeded).toHaveLength(1);
  });

  it('免打扰期间什么都没变、也没压着的：结束时不出', async () => {
    const t = await setup(local(17, 14, 0));
    store.briefs.saveSettings({ morningAt: '23:59' });
    t.delivery.set({ minutes: 60, mode: 'silent', exceptions: [] });
    await t.briefs.focusChanged();
    t.advance(61 * MIN);
    await t.briefs.tick();
    expect(store.briefs.openFocus()).toBeUndefined();
    expect(t.rows()).toEqual([]);
  });
});

describe('人不在电脑前时（监督审 5b877b5 N1–N3）', () => {
  it('免打扰在人锁着屏时结束：不出不弹；解锁那一刻合成一份，只弹一次（隔 75 分钟）', async () => {
    const t = await setup(local(17, 9, 0));
    await t.briefs.tick();
    t.at(local(17, 10, 0));
    t.delivery.set({ minutes: 60, mode: 'exceptions', exceptions: [] });
    await t.briefs.focusChanged();
    t.at(local(17, 10, 5));
    await t.present(false);
    t.at(local(17, 10, 30));
    t.finish('改价格');
    t.at(local(17, 11, 1));
    await t.briefs.tick();
    expect(t.rows()).toEqual([
      { kind: 'morning', status: 'shown' },
      { kind: 'focus_end', status: 'held' },
    ]);
    expect(store.db.get<{ h: string }>(`SELECT held_by AS h FROM briefs WHERE status = 'held'`)!.h).toBe('away');
    t.at(local(17, 11, 20));
    await t.present(true);
    expect(t.rows()).toEqual([
      { kind: 'morning', status: 'shown' },
      { kind: 'focus_end', status: 'shown' },
    ]);
    expect(t.notes.map((n) => [n.title, n.body, n.sensitive])).toEqual([
      ['今天的简报', expect.any(String), false],
      ['免打扰结束后的简报', '完成了 1 个任务。', false],
    ]);
  });

  it('同上，隔 5 分钟就解锁（离开不够 30 分钟）：照样在回来那一刻出一次', async () => {
    const t = await setup(local(17, 9, 0));
    await t.briefs.tick();
    t.at(local(17, 10, 0));
    t.delivery.set({ minutes: 60, mode: 'exceptions', exceptions: [] });
    await t.briefs.focusChanged();
    t.at(local(17, 10, 30));
    t.finish('改价格');
    t.at(local(17, 11, 0));
    await t.present(false);
    t.at(local(17, 11, 1));
    await t.briefs.tick();
    expect(t.notes).toHaveLength(1);
    t.at(local(17, 11, 6));
    await t.present(true);
    expect(t.notes.map((n) => n.title)).toEqual(['今天的简报', '免打扰结束后的简报']);
  });

  it('夜里锁屏、第二天 09:00 解锁：出一份「今天的简报」，回来那一份并在里面', async () => {
    const t = await setup(local(17, 9, 0));
    await t.briefs.tick();
    t.at(local(17, 22, 0));
    await t.present(false);
    t.finish('改价格');
    t.at(local(18, 9, 0));
    await t.present(true);
    expect(t.notes.map((n) => [n.title, n.body])).toEqual([
      ['今天的简报', expect.any(String)],
      ['今天的简报', '完成了 1 个任务。'],
    ]);
    expect(t.rows()).toEqual([
      { kind: 'morning', status: 'shown' },
      { kind: 'morning', status: 'shown' },
    ]);
    expect(t.keys()).toEqual(['morning:2026-12-17', 'morning:2026-12-18', expect.stringMatching(/^return:/)]);
  });

  it('离开超过 14 天：清理不删还开着的离开记录；回来照实列出期间的变化', async () => {
    const t = await setup(local(1, 9, 0));
    await t.briefs.tick();
    t.at(local(1, 18, 0));
    await t.present(false);
    t.finish('改价格');
    t.at(local(16, 8, 20));
    await t.briefs.tick();
    expect(store.briefs.openAway()).toBeDefined();
    t.at(local(16, 9, 0));
    await t.present(true);
    expect(t.notes.at(-1)!.body).toBe('完成了 1 个任务。');
    expect(t.notes.at(-1)!.title).toBe('今天的简报');
  });
});

describe('退出 PalDock 算离开', () => {
  it('退出时存一份；重启后人在电脑前、过了 30 分钟：和那一份比，照回到电脑出', async () => {
    const t = await setup(local(17, 14, 0));
    store.briefs.saveSettings({ morningAt: '23:59' });
    await t.briefs.quit();
    expect(store.briefs.openAway()).toBeDefined();
    t.finish('改价格');
    t.advance(50 * MIN);
    t.restart();
    await t.briefs.tick();
    expect(t.rows()).toEqual([{ kind: 'return', status: 'shown' }]);
    // 退出时不读 git：健康、提交那两样不比
    expect((store.briefs.latest()!.changes as BriefChanges).projects[0]).toMatchObject({ health: null, head: null });
  });

  it('离开时退出：不另记，回来按离开那一刻比', async () => {
    const t = await setup(local(17, 14, 0));
    store.briefs.saveSettings({ morningAt: '23:59' });
    await t.present(false);
    await t.briefs.quit();
    expect(store.db.get<{ n: number }>(`SELECT count(*) AS n FROM away_periods`)!.n).toBe(1);
  });
});

describe('只留 14 天；导出和清除', () => {
  it('一小时清一次：14 天前出过的简报（连键）、结束了的离开记录删掉；还开着的离开记录留着', async () => {
    const t = await setup(local(1, 8, 40));
    await t.briefs.tick();
    await t.present(false);
    t.advance(40 * MIN);
    await t.present(true);
    await t.present(false);
    expect(t.rows()).toHaveLength(1);
    expect(store.db.get<{ n: number }>(`SELECT count(*) AS n FROM away_periods`)!.n).toBe(1);
    t.at(local(16, 8, 20));
    await t.briefs.tick();
    expect(t.rows()).toEqual([]);
    expect(t.keys()).toEqual([]);
    expect(store.db.all<{ open: number }>(`SELECT ended_at IS NULL AS open FROM away_periods`)).toEqual([{ open: 1 }]);
  });

  it('导出带简报和离开记录（只有编号和计数）；清除一并清掉，回执说了', async () => {
    const t = await setup(local(17, 8, 40));
    await t.briefs.tick();
    await t.present(false);
    const data = exportPersonalData(store, new Date());
    expect(data.briefs).toEqual([expect.objectContaining({ kind: 'morning', status: 'shown' })]);
    expect(data.awayPeriods).toHaveLength(1);
    const { receipt } = clearPersonalData(store, () => {});
    expect(receipt).toContain('简报和离开记录 2 条');
    expect(store.briefs.exportRows()).toEqual({ briefs: [], awayPeriods: [] });
    expect(t.keys()).toEqual([]);
  });
});
