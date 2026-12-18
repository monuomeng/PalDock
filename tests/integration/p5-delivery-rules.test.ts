/**
 * P5-04 投递接线（离线）：偏好里的通知规则接到免打扰和投递。
 * 规则时段里按合成的免打扰算；「这次先关掉」；「先别催」压住待办提醒；没回的候选到期清理接到 tick。
 * 压住的事只告诉一次，在不再有任何免打扰管着它的那一刻（监督审 55ed1ba K1、K2，用例 S1–S10 照审查记录）。
 * 时段按本机时间算，时区钉在东八区。
 */
import { clearPersonalData, DeliveryService, focusCard } from '@paldock/application';
import type { Card, EphemeralEvent, NewPreference, PersistentEvent, QuietRule } from '@paldock/contracts';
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

async function setup(startMs = local(17, 8, 50)) {
  let nowMs = startMs;
  store = await openStore(':memory:', () => new Date(nowMs));
  const interrupts: Extract<EphemeralEvent, { type: 'delivery.interrupt' }>[] = [];
  const phone: Card[] = [];
  const subjects: string[] = [];
  let away = false;
  const published: PersistentEvent[] = [];
  let pruned = 0;
  const service = () =>
    new DeliveryService({
      store,
      publish: (events) => (published.push(...events), delivery.onEvents(events)),
      publishEphemeral: (e) => {
        if (e.type === 'delivery.interrupt') interrupts.push(e);
      },
      log: () => {},
      presence: () => ({ uiRunning: !away, locked: false, idle: false }),
      sessionOfTask: () => undefined,
      toPhone: (card, subject) => (phone.push(card), subjects.push(subject), true),
      pruneCandidates: () => void (pruned += 1),
      now: () => new Date(nowMs),
    });
  let delivery = service();
  const a = store.tasks.ensureWorkspace('A', 'D:/a');
  const b = store.tasks.ensureWorkspace('B', 'D:/b');
  /** 一个任务走到完成（结果类事项）。 */
  const finish = (workspaceId: string, title: string) => {
    const { task } = store.tasks.createTask({ workspaceId, title, goal: title, role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: title }).record;
    for (const to of ['queued', 'running', 'succeeded'] as const) {
      const t = store.tasks.getTask(task.id)!;
      if (t.status !== to) delivery.onEvents(store.tasks.transitionTask(t.id, t.version, to).events as PersistentEvent[]);
    }
  };
  /** 一个子任务失败（阻塞类事项）。 */
  const fail = (workspaceId: string, title: string) => {
    const { subtask } = store.tasks.createTask({ workspaceId, title, goal: title, role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: title }).record;
    for (const to of ['queued', 'running', 'failed'] as const) {
      const s = store.tasks.getSubtask(subtask.id)!;
      if (s.status !== to) delivery.onEvents(store.tasks.transitionSubtask(s.id, s.version, to, to === 'failed' ? '检查没过' : undefined).events as PersistentEvent[]);
    }
  };
  const pref = (input: Partial<NewPreference> & Pick<NewPreference, 'topic' | 'rule' | 'text'>) =>
    store.preferences.create({ scope: 'long', kind: 'notify', status: 'active', source: 'own_words', ...input }).record;
  const quiet = (rule: Partial<QuietRule>, extra: Partial<NewPreference> = {}) =>
    pref({ topic: 'notify.quiet', rule: { v: 1, from: '09:00', to: '12:00', days: 'workday', tier: 'quiet', ...rule }, text: '每周一到周五 09:00–12:00 按安静工作处理', ...extra });
  return {
    get delivery() {
      return delivery;
    },
    restart: () => (delivery = service()),
    interrupts,
    published,
    subjects,
    setAway: (v: boolean) => void (away = v),
    phone,
    pruned: () => pruned,
    a,
    b,
    finish,
    fail,
    pref,
    quiet,
    at: (ms: number) => (nowMs = ms),
    summaries: () => interrupts.filter((i) => i.matterKey.startsWith('focus-summary:')),
  };
}

const hold = (t: Awaited<ReturnType<typeof setup>>, validUntil: number, extra: Partial<NewPreference> = {}) =>
  t.pref({ topic: 'notify.hold', rule: { v: 1, what: 'reminders' }, text: '今天别催我', validUntil: new Date(validUntil).toISOString(), ...extra });
const remind = (t: Awaited<ReturnType<typeof setup>>, key: string, body: string, workspaceId = t.a.id) => t.delivery.remind({ key, workspaceId, sessionId: null, title: '到点提醒', body });
const heads = (t: Awaited<ReturnType<typeof setup>>) => t.summaries().map((i) => i.body.split('\n')[0]);

describe('通知规则接免打扰（P5-04）', () => {
  it('长期的安静工作时段：结果压住、阻塞照样叫你；桌面写来由；时段结束出一份摘要，只一次，重启也不重出', async () => {
    const t = await setup();
    t.quiet({});
    t.at(local(17, 9, 30));
    expect(t.delivery.quiet()).toBe(true);
    expect(t.delivery.view()).toMatchObject({ active: true, mode: 'exceptions', until: new Date(local(17, 12)).toISOString(), rules: ['按你的规则 09:00–12:00 安静工作'] });
    t.finish(t.b.id, 'B 的重构');
    expect(t.interrupts).toHaveLength(0);
    t.fail(t.a.id, 'A 的发布前测试');
    expect(t.interrupts).toHaveLength(1);
    expect(t.interrupts[0]!.why).toBe('你设了免打扰，所有项目除外');
    t.at(local(17, 11, 59));
    t.delivery.tick();
    expect(t.summaries()).toHaveLength(0);
    t.at(local(17, 12) + 30_000);
    t.delivery.tick();
    expect(t.summaries()).toHaveLength(1);
    const lines = t.summaries()[0]!.body.split('\n');
    expect(lines[0]).toBe('按你的规则「每周一到周五 09:00–12:00 按安静工作处理」，09:00–12:00 这段结束了。');
    expect(lines.slice(1).map((l) => l.split('：')[0])).toEqual(['完成了 1 个任务', '例外打断了你 1 件事']);
    expect(t.summaries()[0]!.body).toContain('B 的重构');
    expect(t.delivery.view()).toMatchObject({ active: false, rules: [], lastSummary: t.summaries()[0]!.body });
    t.delivery.tick();
    t.restart().tick();
    expect(t.summaries()).toHaveLength(1);
  });

  it('时段里什么都没压住：不出摘要', async () => {
    const t = await setup();
    t.quiet({});
    t.at(local(17, 10));
    t.fail(t.a.id, '阻塞照样叫你');
    t.at(local(17, 12, 1));
    t.delivery.tick();
    expect(t.summaries()).toHaveLength(0);
  });

  it('项目的规则只管那个项目：别的项目的结果照常打断；摘要只列那个项目的；渠道和桌面都按工作区算', async () => {
    const t = await setup();
    t.quiet({ days: 'every' }, { scope: 'project', workspaceId: t.a.id, text: '每天 09:00–12:00 按安静工作处理' });
    t.at(local(17, 10));
    expect(t.delivery.quiet()).toBe(false);
    expect(t.delivery.quiet(t.a.id)).toBe(true);
    expect(t.delivery.view().rules).toEqual(['按你的规则 项目「A」 09:00–12:00 安静工作']);
    t.finish(t.b.id, 'B 的任务');
    expect(t.interrupts.map((i) => i.title)).toEqual(['任务完成']);
    t.finish(t.a.id, 'A 的任务');
    expect(t.interrupts).toHaveLength(1);
    t.at(local(17, 12, 1));
    t.delivery.tick();
    const [summary] = t.summaries();
    expect(summary!.body).toContain('（项目「A」）');
    expect(summary!.body).toContain('A 的任务');
    expect(summary!.body).not.toContain('B 的任务');
  });

  it('完全静音那一档：阻塞也压住，到点出摘要', async () => {
    const t = await setup(local(17, 22));
    t.quiet({ from: '23:00', to: '07:00', days: 'every', tier: 'silent' }, { text: '每天 23:00 到第二天 07:00 完全静音' });
    t.at(local(18, 2));
    expect(t.delivery.view()).toMatchObject({ mode: 'silent', rules: ['按你的规则 23:00–07:00 完全静音'] });
    t.fail(t.a.id, '夜里卡住的');
    expect(t.interrupts).toHaveLength(0);
    t.at(local(18, 7, 0) + 30_000);
    t.delivery.tick();
    expect(t.summaries()).toHaveLength(1);
    expect(t.summaries()[0]!.body).toContain('卡住了 1 个：');
  });

  it('S3 这次先关掉：此刻在管的每一条都跳到自己这段结束；压住的当场合成一份，原时段结束时不再出；之后的事照常打断，第二天照常', async () => {
    const t = await setup();
    const long = t.quiet({});
    const project = t.quiet({ from: '09:00', to: '10:30', days: 'every' }, { scope: 'project', workspaceId: t.b.id, text: '每天 09:00–10:30 按安静工作处理' });
    t.at(local(17, 9, 15));
    expect(t.delivery.view().rules).toEqual(['按你的规则 09:00–12:00 安静工作', '另有 项目「B」 09:00–10:30 安静工作']);
    t.at(local(17, 9, 30));
    t.finish(t.a.id, '早上压住的任务');
    t.at(local(17, 10));
    const view = t.delivery.end();
    expect(view).toMatchObject({ active: false, rules: [] });
    expect(store.preferences.get(long.id)!.skipUntil).toBe(new Date(local(17, 12)).toISOString());
    expect(store.preferences.get(project.id)!.skipUntil).toBe(new Date(local(17, 10, 30)).toISOString());
    expect(t.summaries()).toHaveLength(1);
    expect(t.summaries()[0]!.body).toBe('你关掉了免打扰。\n完成了 1 个任务：#' + t.summaries()[0]!.body.split('#')[1]);
    expect(t.summaries()[0]!.body).toContain('早上压住的任务');
    expect(view.lastSummary).toBe(t.summaries()[0]!.body);
    t.finish(t.b.id, 'B 的任务');
    expect(t.interrupts.map((i) => i.title)).toEqual(['免打扰结束', '任务完成']);
    t.at(local(17, 12, 1));
    t.delivery.tick();
    expect(t.summaries()).toHaveLength(1);
    t.at(local(18, 9, 15));
    expect(t.delivery.view().active).toBe(true);
    expect(t.delivery.quiet()).toBe(true);
  });

  it('只关了规则、没有压住东西：什么都不弹', async () => {
    const t = await setup();
    t.quiet({});
    t.at(local(17, 10));
    t.delivery.end();
    expect(t.interrupts).toHaveLength(0);
  });

  it('手动免打扰在有效期内优先；你关手动的时规则时段一起先关掉', async () => {
    const t = await setup();
    const rule = t.quiet({});
    t.at(local(17, 9, 15));
    t.delivery.set({ minutes: 30, mode: 'silent', exceptions: [] });
    expect(t.delivery.view()).toMatchObject({ mode: 'silent', rules: [] });
    t.delivery.end();
    expect(store.preferences.get(rule.id)!.skipUntil).toBe(new Date(local(17, 12)).toISOString());
    // 手动的到点结束不算你关：规则照管
    const other = await setup(local(17, 9, 10));
    other.quiet({});
    other.delivery.set({ minutes: 20, mode: 'silent', exceptions: [] });
    other.at(local(17, 9, 31));
    other.delivery.tick();
    expect(other.delivery.view()).toMatchObject({ active: true, rules: ['按你的规则 09:00–12:00 安静工作'] });
  });

  it('S1 规则时段里插一段手动免打扰：手动到点时规则还在管，不弹；规则结束时一份，两件都在', async () => {
    const t = await setup();
    t.quiet({});
    t.at(local(17, 9, 30));
    t.finish(t.a.id, '甲任务');
    t.at(local(17, 10));
    t.delivery.set({ minutes: 30, mode: 'silent', exceptions: [] });
    t.at(local(17, 10, 10));
    t.finish(t.b.id, '乙任务');
    t.at(local(17, 10, 31));
    t.delivery.tick();
    expect(t.interrupts).toHaveLength(0);
    t.at(local(17, 12, 1));
    t.delivery.tick();
    expect(heads(t)).toEqual(['按你的规则「每周一到周五 09:00–12:00 按安静工作处理」，09:00–12:00 这段结束了。']);
    expect(t.summaries()[0]!.body).toContain('完成了 2 个任务');
    expect(t.summaries()[0]!.body).toContain('甲任务');
    expect(t.summaries()[0]!.body).toContain('乙任务');
    expect(store.focus.held()).toEqual([]);
  });

  it('手动到点时规则还在管，但有放出来的事（安静工作档里的阻塞）：照弹', async () => {
    const t = await setup();
    t.quiet({});
    t.at(local(17, 10));
    t.delivery.set({ minutes: 30, mode: 'silent', exceptions: [] });
    t.at(local(17, 10, 10));
    t.fail(t.a.id, '静音时卡住的');
    t.finish(t.a.id, '静音时完成的');
    expect(t.interrupts).toHaveLength(0);
    t.at(local(17, 10, 31));
    t.delivery.tick();
    expect(heads(t)).toEqual(['免打扰 10:00–10:30 结束。']);
    expect(t.summaries()[0]!.body).toContain('卡住了 1 个');
    expect(t.summaries()[0]!.body).not.toContain('静音时完成的');
    t.at(local(17, 12, 1));
    t.delivery.tick();
    expect(heads(t)[1]).toBe('按你的规则「每周一到周五 09:00–12:00 按安静工作处理」，09:00–12:00 这段结束了。');
    expect(t.summaries()[1]!.body).toContain('静音时完成的');
  });

  it('S2a 项目的时段结束时长期的完全静音还在管：不弹；第二天静音结束时一份', async () => {
    const t = await setup(local(17, 18, 50));
    t.quiet({ from: '19:00', to: '23:00', days: 'every' }, { scope: 'project', workspaceId: t.a.id, text: '每天 19:00–23:00 按安静工作处理' });
    t.quiet({ from: '22:00', to: '07:00', days: 'every', tier: 'silent' }, { text: '每天 22:00 到第二天 07:00 完全静音' });
    t.at(local(17, 20));
    t.finish(t.a.id, 'A 的晚间任务');
    t.at(local(17, 23, 1));
    t.delivery.tick();
    expect(t.interrupts).toHaveLength(0);
    expect(t.phone).toHaveLength(0);
    t.at(local(18, 7, 1));
    t.delivery.tick();
    expect(heads(t)).toEqual(['按你的规则「每天 22:00 到第二天 07:00 完全静音」，22:00–07:00 这段结束了。']);
    expect(t.summaries()[0]!.body).toContain('A 的晚间任务');
  });

  it('S2b 规则时段结束时手动的完全静音还在：不弹；手动到点时一份，里面有上午那件', async () => {
    const t = await setup();
    t.quiet({});
    t.at(local(17, 9, 30));
    t.finish(t.a.id, '上午的任务');
    t.at(local(17, 11, 30));
    t.delivery.set({ minutes: 90, mode: 'silent', exceptions: [] });
    t.at(local(17, 12, 1));
    t.delivery.tick();
    expect(t.interrupts).toHaveLength(0);
    t.at(local(17, 13, 1));
    t.delivery.tick();
    expect(heads(t)).toEqual(['免打扰 11:30–13:00 结束。']);
    expect(t.summaries()[0]!.body).toContain('上午的任务');
  });

  it('S5 长期和项目的时段套着：项目的结束时不弹；长期的结束时一份，那件事只一次', async () => {
    const t = await setup();
    t.quiet({});
    t.quiet({ from: '10:00', to: '11:00', days: 'every' }, { scope: 'project', workspaceId: t.a.id, text: '每天 10:00–11:00 按安静工作处理' });
    t.at(local(17, 10, 30));
    t.finish(t.a.id, 'A 的任务');
    t.at(local(17, 11, 1));
    t.delivery.tick();
    expect(t.interrupts).toHaveLength(0);
    t.at(local(17, 12, 1));
    t.delivery.tick();
    expect(heads(t)).toEqual(['按你的规则「每周一到周五 09:00–12:00 按安静工作处理」，09:00–12:00 这段结束了。']);
    expect(t.summaries()[0]!.body.split('A 的任务')).toHaveLength(2);
  });

  it('时段结束以后才启动：迟了也告诉一次（不设 12 小时上限）', async () => {
    const t = await setup();
    t.quiet({});
    t.at(local(17, 10));
    t.finish(t.a.id, '上午完成的');
    t.at(local(18, 0, 1));
    t.restart().tick();
    expect(t.summaries()).toHaveLength(1);
    expect(t.summaries()[0]!.body).toContain('上午完成的');
    t.restart().tick();
    expect(t.summaries()).toHaveLength(1);
  });

  it('S10 没有任何偏好：手动免打扰到点的老行为不变（总有一份，期间没事也说一句）', async () => {
    const t = await setup();
    t.at(local(17, 9, 30));
    t.delivery.set({ minutes: 30, mode: 'silent', exceptions: [] });
    t.finish(t.a.id, '手动期间的任务');
    t.at(local(17, 10, 1));
    t.delivery.tick();
    expect(t.summaries().map((s) => s.matterKey)).toEqual([`focus-summary:${new Date(local(17, 9, 30)).toISOString()}`]);
    expect(t.summaries()[0]!.body).toMatch(/^免打扰 09:30–10:00 结束。\n完成了 1 个任务：#\w+「手动期间的任务」$/);
    const quiet = await setup();
    quiet.delivery.set({ minutes: 10, mode: 'silent', exceptions: [] });
    quiet.at(local(17, 9, 1));
    quiet.delivery.tick();
    expect(quiet.summaries()[0]!.body).toBe('免打扰 08:50–09:00 结束。\n期间没有需要你知道的事。');
  });
});

describe('摘要的主题和标题（监督审 1cbaa19 L1、L2）', () => {
  it('N1 两份摘要主题不重（外部聊天里同一主题是改那张卡片）；删了项目规则放出来的，标题不写早就结束的长期时段', async () => {
    const t = await setup(local(16, 21));
    t.setAway(true);
    t.quiet({ from: '22:00', to: '08:00', days: 'every' }, { text: '每天 22:00 到第二天 08:00 按安静工作处理' });
    const project = t.quiet({ from: '22:00', to: '10:00', days: 'every' }, { scope: 'project', workspaceId: t.a.id, text: '每天 22:00 到第二天 10:00 按安静工作处理' });
    t.delivery.tick();
    t.at(local(16, 23));
    t.finish(t.b.id, 'B 的夜间任务');
    t.at(local(16, 23, 30));
    t.finish(t.a.id, 'A 的夜间任务');
    t.at(local(17, 8, 1));
    t.delivery.tick();
    t.at(local(17, 9));
    t.delivery.onEvents(store.preferences.remove(project.id).events as PersistentEvent[]);
    t.delivery.tick();
    expect(t.subjects).toHaveLength(2);
    expect(new Set(t.subjects).size).toBe(2);
    expect(t.phone.map((c) => c.lines[0])).toEqual(['按你的规则「每天 22:00 到第二天 08:00 按安静工作处理」，22:00–08:00 这段结束了。', '这几件之前压住了，现在没有免打扰管着：']);
    expect(t.phone.map((c) => c.title)).toEqual(['免打扰时段结束', '压住的事']);
    expect(t.phone[1]!.lines.join('\n')).toContain('A 的夜间任务');
  });

  it('N2 早就到期的「先别催」不当这次的标题；「先别催」只对提醒算', async () => {
    const t = await setup(local(16, 10));
    hold(t, local(17, 0));
    t.delivery.tick();
    t.at(local(17, 12, 50));
    const rule = t.quiet({ from: '13:00', to: '15:00' });
    t.delivery.tick();
    t.at(local(17, 13, 30));
    t.finish(t.a.id, '下午的任务');
    t.at(local(17, 14));
    t.delivery.onEvents(store.preferences.remove(rule.id).events as PersistentEvent[]);
    t.delivery.tick();
    expect(t.summaries().map((s) => [s.title, s.body.split('\n')[0]])).toEqual([['压住的事', '这几件之前压住了，现在没有免打扰管着：']]);
  });

  it('N3 手动免打扰还开着、改了例外放出来的：标题不说免打扰结束了', async () => {
    const t = await setup(local(17, 10));
    t.delivery.set({ minutes: 120, mode: 'silent', exceptions: [] });
    t.at(local(17, 10, 10));
    t.fail(t.a.id, 'A 卡住的任务');
    t.at(local(17, 10, 20));
    t.delivery.set({ minutes: 120, mode: 'exceptions', exceptions: [{ kind: 'workspace', id: t.a.id }] });
    t.at(local(17, 10, 21));
    t.delivery.tick();
    expect(t.summaries().map((s) => s.title)).toEqual(['压住的事']);
    expect(t.summaries()[0]!.body).toContain('卡住了 1 个');
    expect(t.delivery.view().active).toBe(true);
  });

  it('删掉的「先别催」标题用过一次就删；它那份摘要不带「例外打断了你」那行', async () => {
    const t = await setup(local(17, 10));
    const h = hold(t, local(18, 0));
    t.delivery.set({ minutes: 60, mode: 'exceptions', exceptions: [{ kind: 'workspace', id: t.a.id }] });
    t.at(local(17, 10, 10));
    t.fail(t.a.id, '例外里卡住的');
    t.at(local(17, 11, 30));
    t.delivery.tick();
    t.at(local(17, 14));
    remind(t, 'todo:a:1', '交周报');
    t.at(local(17, 15));
    t.delivery.onEvents(store.preferences.remove(h.id).events as PersistentEvent[]);
    t.delivery.tick();
    const last = t.summaries().at(-1)!;
    expect(last.body).toBe('「今天别催我」删掉了。\n到点的提醒 1 条：交周报');
    const again = hold(t, local(18, 0), { text: '今天还是别催我' });
    t.at(local(17, 16));
    remind(t, 'todo:b:1', '买牛奶');
    t.at(local(17, 16, 30));
    store.preferences.update(again.id, again.version, { status: 'paused' });
    t.delivery.tick();
    expect(t.summaries().at(-1)!.body).toBe('「今天还是别催我」暂停了。\n到点的提醒 1 条：买牛奶');
  });
});

describe('清除个人数据、待办了结之后（监督审 1cbaa19 L3）', () => {
  it('N4 清除之后被清掉的提醒不再弹，「先别催」的标题也不留', async () => {
    const t = await setup(local(17, 10));
    const personal = store.tasks.ensurePersonalSpace('D:/data/personal');
    hold(t, local(18, 0));
    const fireAt = new Date(local(17, 14)).toISOString();
    const todo = store.todos.create({ workspaceId: personal.id, title: '给妈妈打电话', source: 'desk' }, { kind: 'once', fireAt, rule: null, nextFireAt: fireAt }).record;
    t.at(local(17, 14));
    expect(remind(t, `todo:${store.todos.triggersOf(todo.id)[0]!.id}:${fireAt}`, '给妈妈打电话', personal.id)).toBe('held');
    t.delivery.tick();
    t.at(local(17, 15));
    clearPersonalData(store, (events) => t.delivery.onEvents(events));
    t.delivery.forgetHolds();
    t.delivery.tick();
    t.at(local(18, 9, 1));
    t.delivery.tick();
    expect(t.interrupts).toHaveLength(0);
    expect(store.db.all(`SELECT matter_key FROM deliveries`)).toEqual([]);
  });

  it('已经解决的提醒放出来时不列', async () => {
    const t = await setup(local(17, 10));
    const h = hold(t, local(18, 0));
    remind(t, 'todo:x:1', '交周报');
    remind(t, 'todo:y:1', '买牛奶');
    store.focus.resolveMatching(['todo:x:']);
    t.at(local(17, 11));
    t.delivery.onEvents(store.preferences.remove(h.id).events as PersistentEvent[]);
    t.delivery.tick();
    expect(t.summaries().map((s) => s.body)).toEqual(['「今天别催我」删掉了。\n到点的提醒 1 条：买牛奶']);
  });
});

describe('这一下关掉时返回的摘要（监督审 1cbaa19 L4）', () => {
  it('N5 这次先关掉、这次没有压住的事：返回的摘要为空，不拿上一次的；/dnd off 的卡片写「期间没有压住的事」', async () => {
    const t = await setup();
    t.quiet({ days: 'every' });
    t.at(local(17, 9, 30));
    t.finish(t.a.id, '17 日压住的');
    t.at(local(17, 10));
    expect(t.delivery.end().lastSummary).toContain('17 日压住的');
    t.at(local(18, 10));
    const view = t.delivery.end();
    expect(view.lastSummary).toBeNull();
    expect(focusCard(view, true).lines).toEqual(['期间没有压住的事。']);
    expect(t.interrupts).toHaveLength(1);
  });
});

describe('桌面跟着时段变（监督审 55ed1ba K4）', () => {
  const focusEvents = (t: Awaited<ReturnType<typeof setup>>) => t.published.filter((e) => e.type === 'focus.changed').map((e) => (e.type === 'focus.changed' ? e.payload.active : null));

  it('S11 时段开始、结束时发 focus.changed；启动那一次只记下；没变的 tick 不发', async () => {
    const t = await setup();
    t.quiet({});
    t.delivery.tick();
    expect(focusEvents(t)).toEqual([]);
    t.at(local(17, 9) + 30_000);
    t.delivery.tick();
    t.delivery.tick();
    expect(focusEvents(t)).toEqual([true]);
    t.at(local(17, 12) + 30_000);
    t.delivery.tick();
    expect(focusEvents(t)).toEqual([true, false]);
  });

  it('在时段里说了、暂停了一条规则，这次先关掉：各发一次；手动的设、清只发仓库那一个', async () => {
    const t = await setup(local(17, 9, 30));
    t.delivery.tick();
    const rule = t.quiet({});
    t.delivery.onEvents(store.events.since(0, 1000).filter((e) => e.type === 'preference.changed') as PersistentEvent[]);
    expect(focusEvents(t)).toEqual([true]);
    t.delivery.onEvents(store.preferences.update(rule.id, rule.version, { status: 'paused' }).events as PersistentEvent[]);
    expect(focusEvents(t)).toEqual([true, false]);
    t.delivery.set({ minutes: 30, mode: 'silent', exceptions: [] });
    t.delivery.tick();
    expect(focusEvents(t)).toEqual([true, false, true]);
    t.delivery.end();
    t.delivery.tick();
    expect(focusEvents(t)).toEqual([true, false, true, false]);
    const resumed = store.preferences.get(rule.id)!;
    t.delivery.onEvents(store.preferences.update(resumed.id, resumed.version, { status: 'active' }).events as PersistentEvent[]);
    expect(focusEvents(t)).toEqual([true, false, true, false, true]);
    t.delivery.end();
    expect(focusEvents(t)).toEqual([true, false, true, false, true, false]);
  });
});

describe('先别催（P5-04）', () => {
  it('待办提醒压住、要你决定的和结果照常；今天到 00:00 到期的，已经压住的等到 09:00 一起告诉；到期以后新到点的照常', async () => {
    const t = await setup(local(17, 10));
    hold(t, local(18, 0));
    expect(remind(t, 'todo:td1:1', '交周报')).toBe('held');
    t.at(local(17, 15));
    expect(remind(t, 'todo:td2:1', '买牛奶', t.b.id)).toBe('held');
    t.finish(t.a.id, '任务照常');
    expect(t.interrupts.map((i) => i.title)).toEqual(['任务完成']);
    t.at(local(18, 0, 1));
    t.delivery.tick();
    t.at(local(18, 8));
    expect(remind(t, 'todo:td3:1', '早上八点的提醒')).toBe('desktop');
    t.at(local(18, 8, 59));
    t.delivery.tick();
    expect(t.summaries()).toHaveLength(0);
    t.at(local(18, 9, 0) + 30_000);
    t.delivery.tick();
    expect(t.summaries()).toHaveLength(1);
    expect(t.summaries()[0]).toMatchObject({ title: '先别催的提醒', body: '「今天别催我」到期了。\n到点的提醒 2 条：交周报；买牛奶' });
    t.delivery.tick();
    t.restart().tick();
    expect(t.summaries()).toHaveLength(1);
  });

  it('白天到期的当时放；期间没压住东西的什么都不出；项目的只管那个项目', async () => {
    const t = await setup(local(17, 10));
    hold(t, local(17, 15), { scope: 'project', workspaceId: t.a.id, text: '这个项目今天下午三点前别催我' });
    expect(remind(t, 'todo:td3:1', '别的项目照常', t.b.id)).toBe('desktop');
    t.at(local(17, 15, 1));
    t.delivery.tick();
    expect(t.interrupts).toHaveLength(1);
    expect(t.summaries()).toHaveLength(0);
  });

  it('S9 到期那一刻在规则时段里：跟着时段结束放，同一条提醒只列一次', async () => {
    const t = await setup(local(17, 8));
    t.quiet({});
    hold(t, local(17, 10), { text: '这会儿别催我' });
    t.at(local(17, 9, 30));
    expect(remind(t, 'todo:m:1', '吃药')).toBe('held');
    t.at(local(17, 10, 1));
    t.delivery.tick();
    expect(t.interrupts).toHaveLength(0);
    t.at(local(17, 12, 1));
    t.delivery.tick();
    expect(t.summaries()).toHaveLength(1);
    expect(t.summaries()[0]!.body).toBe('按你的规则「每周一到周五 09:00–12:00 按安静工作处理」，09:00–12:00 这段结束了。\n到点的提醒 1 条：吃药');
  });

  it('S6a 中途删掉：下一次 tick 就放，标题写删掉了', async () => {
    const t = await setup(local(17, 10));
    const h = hold(t, local(18, 0));
    t.at(local(17, 14));
    expect(remind(t, 'todo:a:1', '交周报')).toBe('held');
    t.at(local(17, 15));
    t.delivery.onEvents(store.preferences.remove(h.id).events as PersistentEvent[]);
    t.delivery.tick();
    expect(t.summaries()).toHaveLength(1);
    expect(t.summaries()[0]!.body).toBe('「今天别催我」删掉了。\n到点的提醒 1 条：交周报');
    expect(store.focus.delivery('todo:a:1')?.held).toBe(false);
    t.at(local(18, 9, 1));
    t.delivery.tick();
    expect(t.summaries()).toHaveLength(1);
  });

  it('S7 中途暂停：下一次 tick 就放；那时规则时段在管就跟着时段', async () => {
    const t = await setup(local(17, 8));
    const h = hold(t, local(18, 0));
    t.at(local(17, 8, 30));
    remind(t, 'todo:a:1', '交周报');
    t.at(local(17, 8, 40));
    t.delivery.onEvents(store.preferences.update(h.id, h.version, { status: 'paused' }).events as PersistentEvent[]);
    t.delivery.tick();
    expect(t.summaries()[0]!.body).toBe('「今天别催我」暂停了。\n到点的提醒 1 条：交周报');
    const u = await setup(local(17, 8));
    u.quiet({});
    const h2 = hold(u, local(18, 0));
    u.at(local(17, 9, 30));
    remind(u, 'todo:a:1', '交周报');
    u.at(local(17, 10));
    u.delivery.onEvents(store.preferences.update(h2.id, h2.version, { status: 'paused' }).events as PersistentEvent[]);
    u.delivery.tick();
    expect(u.summaries()).toHaveLength(0);
    u.at(local(17, 12, 1));
    u.delivery.tick();
    expect(heads(u)).toEqual(['按你的规则「每周一到周五 09:00–12:00 按安静工作处理」，09:00–12:00 这段结束了。']);
  });

  it('S6b 被新的顶掉：旧的压住的跟新的一起放', async () => {
    const t = await setup(local(17, 10));
    const h1 = hold(t, local(18, 0));
    t.at(local(17, 14));
    remind(t, 'todo:a:1', '交周报');
    t.at(local(17, 15));
    store.preferences.supersede([h1], { scope: 'long', kind: 'notify', status: 'active', source: 'own_words', topic: 'notify.hold', rule: { v: 1, what: 'reminders' }, text: '这两天别提醒我', validUntil: new Date(local(19, 0)).toISOString() });
    t.delivery.tick();
    t.at(local(17, 16));
    remind(t, 'todo:b:1', '买牛奶');
    t.at(local(18, 9, 1));
    t.delivery.tick();
    expect(t.summaries()).toHaveLength(0);
    t.at(local(19, 9, 1));
    t.delivery.tick();
    expect(t.summaries().map((s) => s.body)).toEqual(['「这两天别提醒我」到期了。\n到点的提醒 2 条：交周报；买牛奶']);
  });
});

describe('候选到期清理接到 tick', () => {
  it('一小时最多清一次', async () => {
    const t = await setup();
    t.delivery.tick();
    t.at(local(17, 9, 30));
    t.delivery.tick();
    expect(t.pruned()).toBe(1);
    t.at(local(17, 9, 51));
    t.delivery.tick();
    expect(t.pruned()).toBe(2);
  });
});
