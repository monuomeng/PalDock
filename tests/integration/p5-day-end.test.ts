/**
 * P5-10 第二包（离线）：「今天先到这」。宿主拼，不叫模型：当场一张卡（已完成 / 卡在哪 / 下一步，只存编号），
 * 那一刻存一份快照当下一份简报的底；不记离开，人接着用电脑不会出「你回来了」；同一天再说一遍替换上一份、回执说了。
 * 第二天当天的简报第一节「昨天停在哪」（超过 3 天的不出），条目按出卡片时的样子现查，下一步链回待办或对话。
 * 时区在上海和洛杉矶各跑一遍。
 */
import { BriefService, DayEndService, clearPersonalData, exportPersonalData } from '@paldock/application';
import type { BriefView, PersistentEvent } from '@paldock/contracts';
import { localDate } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const savedTz = process.env.TZ;
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

let store: Store;
afterEach(() => store?.close());

const MIN = 60_000;
const RECEIPT = '好，今天先到这。收了一下：做完 2 件，卡着 3 件，下一步 2 件，卡片在下面。明天当天的简报从这里接着说。';

describe.each(['Asia/Shanghai', 'America/Los_Angeles'])('今天先到这 · %s', (tz) => {
  beforeAll(() => {
    process.env.TZ = tz;
  });

  /** 本地时刻：2026-12-23 是周三。 */
  const local = (day: number, hh: number, mm = 0) => new Date(2026, 11, day, hh, mm).getTime();

  async function setup(startMs = local(23, 9, 0)) {
    let nowMs = startMs;
    store = await openStore(':memory:', () => new Date(nowMs));
    const personal = store.tasks.ensurePersonalSpace('D:/data/personal');
    const project = store.tasks.ensureWorkspace('商城后台', 'D:/shop');
    const personalChat = store.coordinator.createMainSession(personal.id, '个人').record;
    const projectChat = store.coordinator.createMainSession(project.id, '商城后台').record;
    const events: PersistentEvent[] = [];
    const presence = { uiRunning: true, locked: false, idle: false };
    const now = () => new Date(nowMs);
    const todayIds = (at: Date) => store.todos.allOpen().filter((t) => t.plannedOn === localDate(at)).map((t) => t.id);
    const briefs = new BriefService({
      store,
      publish: (e) => void events.push(...e),
      publishEphemeral: () => {},
      log: () => {},
      presence: () => presence,
      holdsResult: () => false,
      health: async () => 'ok',
      head: async () => 'a'.repeat(40),
      commitsBetween: async () => 0,
      todayIds,
      now,
    });
    const dayEnd = new DayEndService({ store, publish: (e) => void events.push(...e), briefs: () => briefs, todayIds, now });
    const todo = (title: string, patch: Parameters<Store['todos']['update']>[2] = {}) => {
      const t = store.todos.create({ workspaceId: personal.id, title, source: 'desk' }, null).record;
      return Object.keys(patch).length ? store.todos.update(t.id, t.version, patch).record : t;
    };
    const task = (title: string, end: 'succeeded' | 'failed') => {
      const { task } = store.tasks.createTask({ workspaceId: project.id, title, goal: title, role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: title }).record;
      for (const to of ['queued', 'running', end] as const) {
        const t = store.tasks.getTask(task.id)!;
        if (t.status !== to) store.tasks.transitionTask(t.id, t.version, to);
      }
      return task.id;
    };
    const lines = (sessionId: string) => store.db.all<{ body: string }>(`SELECT body FROM messages WHERE session_id = ? AND role = 'system' ORDER BY id`, sessionId).map((m) => m.body);
    const say = (text: string, sessionId = personalChat.sessionId, by = 'desktop', source: string | null = null, taskId: string | null = null) => dayEnd.intercept(sessionId, text, source, by, taskId);
    const cards = (): BriefView[] => briefs.cards(personalChat.sessionId);
    const kinds = () => store.db.all<{ kind: string }>(`SELECT kind FROM briefs ORDER BY created_at`).map((r) => r.kind);
    return { store, personal, project, personalChat, projectChat, events, briefs, dayEnd, todo, task, lines, say, cards, kinds, at: (ms: number) => void (nowMs = ms), advance: (ms: number) => void (nowMs += ms) };
  }

  /** 一天的样子：做完的待办和任务、等你确认的、等别人的、没做成的任务、在做的（有下一步）、明天排着的。 */
  async function aDay() {
    const t = await setup(local(23, 9, 0));
    // 早上那一份先出了（当天说的「今天先到这」留给第二天那一份）
    await t.briefs.tick();
    const done = t.todo('寄快递');
    t.store.todos.update(done.id, done.version, { status: 'done' });
    const shipped = t.task('导出报表', 'succeeded');
    const confirm = t.todo('交房租', { status: 'waiting_confirm' });
    const others = t.todo('合同盖章', { status: 'waiting_others', waitingOn: '法务' });
    const failed = t.task('升级依赖', 'failed');
    const doing = t.todo('写周报', { status: 'doing', nextStep: '补上数据那一节' });
    const tomorrow = t.todo('约体检', { plannedOn: localDate(new Date(local(24, 9))) });
    t.at(local(23, 18, 30));
    return { ...t, ids: { done, shipped, confirm, others, failed, doing, tomorrow } };
  }

  it('个人空间里整句说：宿主当场回一句、出一张卡（三栏），只存编号；不开一轮、不记离开', async () => {
    const t = await aDay();
    expect(t.say('今天先到这')).toEqual({ handled: true, note: '宿主收了今天停在哪' });
    expect(t.lines(t.personalChat.sessionId)).toEqual([RECEIPT]);
    await t.briefs.tick();
    const row = t.store.db.get<{ day: string; items: string; session_id: string }>(`SELECT day, items, session_id FROM day_ends`)!;
    expect(row.day).toBe('2026-12-23');
    expect(row.session_id).toBe(t.personalChat.sessionId);
    expect(JSON.parse(row.items)).toEqual({
      done: [`todo:${t.ids.done.id}`, `task:${t.ids.shipped}`],
      stuck: [`confirm:${t.ids.confirm.id}`, `others:${t.ids.others.id}`, `failed:${t.ids.failed}`],
      next: [`step:${t.ids.doing.id}`, `today:${t.ids.tomorrow.id}`],
    });
    // 只存编号：标题、下一步的字都不在库里这一行
    for (const word of ['寄快递', '交房租', '法务', '补上数据', '约体检']) expect(row.items).not.toContain(word);
    expect(t.store.db.get<{ n: number }>(`SELECT count(*) AS n FROM away_periods`)!.n).toBe(0);
    expect(t.events.some((e) => e.type === 'day_end.saved')).toBe(true);
    const card = t.cards().find((c) => c.kind === 'day_end');
    expect(card).toMatchObject({ kind: 'day_end', title: '今天先到这', countsLine: '做完 2 件 · 卡着 3 件 · 下一步 2 件' });
    expect(card!.sections.map((s) => [s.key, s.head, s.lines])).toEqual([
      ['done', '已完成', ['「寄快递」', expect.stringMatching(/^#\S+「导出报表」$/)]],
      ['stuck', '卡在哪', ['等你确认做完了没有：「交房租」', '在等法务：「合同盖章」', expect.stringMatching(/^没做成：#\S+「升级依赖」$/)]],
      ['next', '下一步', []],
    ]);
    expect(card!.sections[2]!.links).toEqual([
      { text: '「写周报」：补上数据那一节', to: { kind: 'todos' } },
      { text: '明天先做：「约体检」', to: { kind: 'todos' } },
    ]);
    // 卡片排在早上那一份后面
    expect(t.cards().map((c) => c.kind)).toEqual(['morning', 'day_end']);
    // 人一直在电脑前：之后看一眼也不出「你回来了」，当天那一份也不带这一份
    t.advance(40 * MIN);
    await t.briefs.tick();
    expect(t.kinds()).toEqual(['morning']);
    expect(t.cards()[0]!.sections.some((s) => s.key === 'yesterday')).toBe(false);
  });

  it('同一天再说一遍：替换上一份，回执说了；库里只有一份', async () => {
    const t = await aDay();
    t.say('先到这吧');
    await t.briefs.tick();
    t.advance(30 * MIN);
    expect(t.say('我下班了')).toMatchObject({ handled: true });
    expect(t.lines(t.personalChat.sessionId).at(-1)).toBe(`${RECEIPT}今天早些时候说过一次，这一份替换了那一份。`);
    await t.briefs.tick();
    expect(t.store.db.all<{ said_at: string }>(`SELECT said_at FROM day_ends`)).toEqual([{ said_at: new Date(local(23, 19, 0)).toISOString() }]);
    expect(t.cards().filter((c) => c.kind === 'day_end')).toHaveLength(1);
  });

  it('不接手：项目对话、单聊、外部来源、任务群、不是整句', async () => {
    const t = await aDay();
    const no = { handled: false };
    expect(t.say('今天先到这', t.projectChat.sessionId)).toEqual(no);
    expect(t.say('今天先到这', t.personalChat.sessionId, 'feishu')).toEqual(no);
    expect(t.say('今天先到这', t.personalChat.sessionId, 'desktop', 'mcp')).toEqual(no);
    expect(t.say('今天先到这', t.personalChat.sessionId, 'desktop', null, t.ids.shipped)).toEqual(no);
    expect(t.say('今天先到这，明天接着写')).toEqual(no);
    await t.briefs.tick();
    expect(t.store.db.get<{ n: number }>(`SELECT count(*) AS n FROM day_ends`)!.n).toBe(0);
    expect(t.lines(t.personalChat.sessionId)).toEqual([]);
  });

  it('第二天当天的简报：第一节「昨天停在哪」，按此刻的样子写；底是说那句的那一刻', async () => {
    const t = await aDay();
    t.say('今天先到这');
    await t.briefs.tick();
    // 说完以后又做完一个任务：第二天的简报从那一刻比，算得进来；说之前做完的不再列
    t.advance(10 * MIN);
    t.task('合并分支', 'succeeded');
    // 夜里交房租那条确认了、写周报做完了
    t.store.todos.update(t.ids.confirm.id, t.store.todos.get(t.ids.confirm.id)!.version, { status: 'done' });
    t.store.todos.update(t.ids.doing.id, t.store.todos.get(t.ids.doing.id)!.version, { status: 'done' });
    t.at(local(24, 9, 0));
    await t.briefs.tick();
    const morning = t.cards().filter((c) => c.kind === 'morning').at(-1)!;
    const first = morning.sections[0]!;
    expect(first.key).toBe('yesterday');
    expect(first.head).toBe('昨天停在哪');
    expect(first.lines).toEqual(['做完了 2 件', '等你确认做完了没有：「交房租」（已经处理了）', '在等法务：「合同盖章」', expect.stringMatching(/^没做成：#\S+「升级依赖」$/)]);
    expect(first.links).toEqual([
      { text: '「写周报」（做完了）', to: { kind: 'todos' } },
      { text: '明天先做：「约体检」', to: { kind: 'todos' } },
    ]);
    const changes = morning.sections.find((s) => s.key === 'changes');
    expect(changes?.lines.join('\n')).toContain('合并分支');
    expect(changes?.lines.join('\n') ?? '').not.toContain('导出报表');
  });

  it('超过 3 天的不出那一节；只出一次（后一天的简报不再带）', async () => {
    const t = await aDay();
    t.say('今天先到这');
    await t.briefs.tick();
    t.at(local(24, 9, 0));
    await t.briefs.tick();
    t.at(local(25, 9, 0));
    await t.briefs.tick();
    const mornings = t.cards().filter((c) => c.kind === 'morning');
    expect(mornings.map((m) => m.sections[0]?.key === 'yesterday')).toEqual([false, true, false]);

    const late = await aDay();
    late.say('今天先到这');
    await late.briefs.tick();
    late.at(local(27, 9, 0));
    await late.briefs.tick();
    expect(late.cards().filter((c) => c.kind === 'morning').map((m) => m.sections.some((s) => s.key === 'yesterday'))).toEqual([false, false]);
  });

  it('只留 14 天；进个人数据的导出（只有编号），清除一并清', async () => {
    const t = await aDay();
    t.say('今天先到这');
    await t.briefs.tick();
    const data = exportPersonalData(t.store, new Date());
    expect(data.dayEnds).toEqual([expect.objectContaining({ day: '2026-12-23', items: expect.objectContaining({ next: [`step:${t.ids.doing.id}`, `today:${t.ids.tomorrow.id}`] }) })]);
    expect(JSON.stringify(data.dayEnds)).not.toContain('写周报');
    const dayEnds = () => t.store.db.get<{ n: number }>(`SELECT count(*) AS n FROM day_ends`)!.n;
    t.store.briefs.prune(new Date(local(23, 18, 0)).toISOString());
    expect(dayEnds()).toBe(1);
    t.store.briefs.prune(new Date(local(24, 0, 0)).toISOString());
    expect(dayEnds()).toBe(0);
    t.say('今天先到这');
    await t.briefs.tick();
    expect(dayEnds()).toBe(1);
    clearPersonalData(t.store, () => {});
    expect(dayEnds()).toBe(0);
  });
});
