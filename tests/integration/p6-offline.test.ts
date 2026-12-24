/**
 * 断网、睡眠、改时区、时钟往回调（P6-05，设计见 docs 里的 P6 说明）：该告诉他的，手机和电脑两边加起来正好一次。
 */
import { ChannelDeliveryError, type Card } from '@paldock/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeDay, type FakeDay } from './fake-day.js';

let day: FakeDay;
afterEach(() => day?.end());

const HOUR = 3_600_000;
const outbox = (d: FakeDay) => d.store.db.all<{ subject: string; status: string }>(`SELECT subject, status FROM outbox ORDER BY id`);
const phoneAt = (d: FakeDay, text: string) => d.on('phone', text).map((x) => x.at);
const deskAt = (d: FakeDay, text: string) => d.on('desktop', text).map((x) => x.at);

describe('断网', () => {
  it('断一小时：压着的恢复后按原来的次序各到一次，看得出是几点的；断着的时候只拿一条试、一小时不超过 70 次，日志只留断了、恢复了两行', async () => {
    day = await fakeDay();
    for (const t of ['每天 9 点半提醒我吃药', '每天 9 点 45 分提醒我喝水', '每天 10 点半提醒我站起来']) day.remind(t);
    await day.sleepUntil(day.at(2, 9, 20));
    await day.lock(true);
    await day.minutes(9);
    const [tries, logged] = [day.phone.tries, day.logs.length];
    day.phone.cut();
    await day.until(day.at(2, 10, 28));
    expect(day.phone.tries - tries).toBeGreaterThan(50);
    expect(day.phone.tries - tries).toBeLessThanOrEqual(70);
    day.phone.back();
    await day.until(day.at(2, 10, 40));
    expect(day.on('phone', '到点提醒').map((x) => [x.at, x.body.split('\n')[0]])).toEqual([
      ['18 日 10:28', '吃药'],
      ['18 日 10:28', '喝水'],
      ['18 日 10:30', '站起来'],
    ]);
    expect(day.on('phone', '吃药')[0]!.body).toContain('09:30');
    expect(day.on('phone', '站起来')[0]!.body).toBe('站起来');
    expect(day.on('desktop', '到点提醒')).toEqual([]);
    expect(day.logs.slice(logged).filter((l) => l.startsWith('feishu'))).toEqual([expect.stringContaining('断'), expect.stringContaining('2')]);
  });

  for (const [what, every] of [['报了一次断开', 0], ['每 20 秒报一次断开', 20_000]] as const)
    it(`平台${what}、其实发得出去（断的是收消息那条）：一分钟内到手机，日志不说断了`, async () => {
      day = await fakeDay();
      for (const t of ['每天 9 点半提醒我吃药', '每天 9 点 35 分提醒我喝水']) day.remind(t);
      await day.sleepUntil(day.at(2, 9, 20));
      await day.lock(true);
      const [tries, logged] = [day.phone.tries, day.logs.length];
      day.phone.sink!.state('reconnecting', '收消息的连接断了');
      while (Date.now() < day.at(2, 9, 40)) {
        await day.go(every || 60_000);
        if (every) day.phone.sink!.state('reconnecting', '轮询失败');
      }
      const said = day.on('phone', '到点提醒').map((x) => [x.at, x.body.split('\n')[0]]);
      expect(said.map((x) => x[1])).toEqual(['吃药', '喝水']);
      expect(['18 日 09:30', '18 日 09:31']).toContain(said[0]![0]);
      expect(['18 日 09:35', '18 日 09:36']).toContain(said[1]![0]);
      expect(day.phone.tries - tries).toBe(2);
      expect(day.logs.slice(logged).filter((l) => l.startsWith('feishu') && !l.includes('reconnecting'))).toEqual([]);
    });

  it('真的断了、平台又每 20 秒报一次：次数照样有上限，不因为报得勤就停更久', async () => {
    day = await fakeDay();
    day.remind('每天 9 点半提醒我吃药');
    await day.sleepUntil(day.at(2, 9, 20));
    await day.lock(true);
    const tries = day.phone.tries;
    day.phone.net = 'off';
    while (Date.now() < day.at(2, 10, 30)) {
      day.phone.sink!.state('reconnecting', '轮询失败');
      await day.go(20_000);
    }
    expect(day.phone.tries - tries).toBeGreaterThan(50);
    expect(day.phone.tries - tries).toBeLessThanOrEqual(70);
    day.phone.net = 'on';
    await day.minutes(1.5);
    expect(phoneAt(day, '吃药')).toHaveLength(1);
  });

  for (const [what, fail] of [
    ['平台每次回 500', () => new ChannelDeliveryError('retry', '平台暂时不可用（500）')],
    ['适配器自己抛错', () => new TypeError('boom')],
  ] as const)
    it(`一张卡片总发不出去（${what}）：只有它退避、最多试 5 次，别的准点到，最后落进「错过的提醒」`, async () => {
      day = await fakeDay();
      for (const t of ['明天 9 点半提醒我吃药', '明天 9 点 31 分提醒我喝水', '明天 9 点 32 分提醒我开窗', '明天 10 点 15 分提醒我站起来']) day.remind(t);
      await day.sleepUntil(day.at(2, 9, 20));
      await day.lock(true);
      let refused = 0;
      day.phone.refuse = (card) => (card.lines.join('').includes('喝水') ? (refused++, fail()) : undefined);
      const logged = day.logs.length;
      await day.until(day.at(2, 22));
      expect(refused).toBe(5);
      expect(day.on('phone', '到点提醒').map((x) => [x.at, x.body.split('\n')[0]])).toEqual([
        ['18 日 09:30', '吃药'],
        ['18 日 09:32', '开窗'],
        ['18 日 10:15', '站起来'],
      ]);
      expect(day.logs.slice(logged).filter((l) => l.startsWith('feishu'))).toHaveLength(1);
      expect(day.s.todos.board().missed.map((m) => m.title)).toEqual(['喝水']);
    });

  it('平台没报断开、只是发不出去：整队只拿最早的一条去试，间隔越来越长；好了按原来的次序各到一次', async () => {
    day = await fakeDay();
    for (const t of ['每天 9 点半提醒我吃药', '每天 9 点 31 分提醒我喝水', '每天 9 点 32 分提醒我开窗']) day.remind(t);
    await day.sleepUntil(day.at(2, 9, 20));
    await day.lock(true);
    day.phone.cut(false);
    const before = day.phone.tries;
    await day.until(day.at(2, 10, 30));
    expect(day.phone.tries - before).toBeLessThan(75);
    day.phone.net = 'on';
    await day.minutes(3);
    expect(day.on('phone', '到点提醒').map((x) => x.body.split('\n')[0])).toEqual(['吃药', '喝水', '开窗']);
  });

  it('他先回到电脑前：撤回手机那一份，改在电脑上说一次；网好了手机上不再来', async () => {
    day = await fakeDay();
    day.remind('每天 9 点半提醒我吃药');
    await day.sleepUntil(day.at(2, 9, 20));
    await day.lock(true);
    day.phone.cut();
    await day.until(day.at(2, 9, 50));
    expect(day.on('desktop', '吃药')).toEqual([]);
    await day.lock(false);
    expect(deskAt(day, '吃药')).toEqual(['18 日 09:50']);
    expect(day.on('desktop', '吃药')[0]!.body).toContain('09:30');
    day.phone.back();
    await day.minutes(10);
    expect(day.on('phone', '吃药')).toEqual([]);
    expect(deskAt(day, '吃药')).toHaveLength(1);
  });

  for (const [what, net] of [['发成了', 'on'], ['没发成', 'off']] as const)
    it(`正在发的那一刻他回到电脑前，后来${what}：两边加起来正好一次`, async () => {
      day = await fakeDay();
      day.remind('每天 9 点半提醒我吃药');
      await day.sleepUntil(day.at(2, 9, 20));
      await day.lock(true);
      let release!: () => void;
      day.phone.gate = new Promise((r) => (release = r));
      await day.until(day.at(2, 9, 30) + 30_000);
      await day.lock(false);
      expect(day.on('desktop', '吃药')).toEqual([]);
      day.phone.net = net;
      release();
      day.phone.gate = undefined;
      await day.minutes(2);
      day.phone.net = 'on';
      await day.minutes(5);
      expect([day.on('phone', '吃药').length, day.on('desktop', '吃药').length]).toEqual(net === 'on' ? [1, 0] : [0, 1]);
    });

  it('断网期间开始了免打扰：撤回来压着，结束时和别的一起在摘要里说，手机上不单独响', async () => {
    day = await fakeDay();
    day.remind('每天 9 点半提醒我吃药');
    await day.sleepUntil(day.at(2, 9, 20));
    await day.lock(true);
    day.phone.cut();
    await day.until(day.at(2, 9, 40));
    day.s.delivery.set({ minutes: 60, mode: 'silent', exceptions: [] });
    await day.minutes(2);
    day.phone.back();
    await day.until(day.at(2, 10, 30));
    expect(day.on('phone', '吃药')).toEqual([]);
    await day.until(day.at(2, 10, 45));
    expect(day.on('phone', '吃药').map((x) => x.title)).toEqual(['免打扰结束']);
  });

  it('巡检叫你的，回到电脑前说一次，外部文字不上电脑；免打扰结束的摘要出来时锁着屏，回来带正文再说一次', async () => {
    day = await fakeDay();
    day.remind('每天 9 点半提醒我吃药');
    await day.sleepUntil(day.at(2, 9, 20));
    day.s.delivery.set({ minutes: 20, mode: 'silent', exceptions: [] });
    await day.lock(true);
    day.phone.cut();
    await day.until(day.at(2, 9, 45));
    const card = (title: string): Card => ({ title, tone: 'warning', lines: ['外面的人写的字'], buttons: [] });
    day.s.delivery.watch({ key: 'call:1', tier: 'call', workspaceId: '', what: '「商城后台」的检查没过', body: 'b' }, () => card('要叫你：检查没过'));
    day.s.delivery.watch({ key: 'inspect:1', tier: 'recovered', workspaceId: '', what: '「商城后台」的检查', body: 'b' }, () => card('恢复了：检查'));
    await day.minutes(10);
    expect(day.on('desktop', '检查')).toEqual([]);
    await day.lock(false);
    day.phone.back();
    await day.minutes(5);
    const said = day.seen.filter((x) => x.title !== '今天的简报');
    expect(said.map((x) => [x.where, x.title])).toEqual([
      ['desktop', '免打扰结束'],
      ['desktop', '要叫你：检查没过'],
      ['desktop', '恢复了：检查'],
      ['desktop', '免打扰结束'],
    ]);
    expect(said[3]!.body).toContain('吃药');
    expect(said[3]!.body).toContain('09:40 的，手机上没发出去');
    expect(said[0]!.body).toContain('吃药');
    expect(said[1]!.body).toContain('「商城后台」的检查没过');
    expect(said.map((x) => x.body).join()).not.toContain('外面的人');
  });

  it('免打扰结束的摘要出来时没锁屏、只是人不在：正文电脑上弹过，回来只撤手机的，不重说', async () => {
    day = await fakeDay();
    day.remind('每天 9 点半提醒我吃药');
    await day.sleepUntil(day.at(2, 9, 20));
    day.s.delivery.set({ minutes: 20, mode: 'silent', exceptions: [] });
    day.s.setPresence({ locked: false, idle: true });
    day.phone.cut();
    await day.until(day.at(2, 9, 55));
    await day.lock(false);
    day.phone.back();
    await day.minutes(5);
    expect(day.seen.filter((x) => x.title === '免打扰结束').map((x) => x.where)).toEqual(['desktop']);
  });

  it('平台说出错、其实还能发的（同一个 Token 有别处在收）：照发，不停着', async () => {
    day = await fakeDay();
    day.remind('每天 9 点半提醒我吃药');
    await day.sleepUntil(day.at(2, 9, 20));
    await day.lock(true);
    day.phone.sink!.state('error', '409');
    await day.until(day.at(2, 9, 31));
    expect(phoneAt(day, '吃药')).toEqual(['18 日 09:30']);
  });

  it('断了 12 小时还没发出去：落进「错过的提醒」，不会就此没了；重要的再说一次', async () => {
    day = await fakeDay();
    day.remind('明天 9 点半提醒我吃药');
    await day.sleepUntil(day.at(2, 9, 20));
    await day.lock(true);
    day.phone.cut();
    await day.until(day.at(2, 21, 20));
    expect(day.s.todos.board().missed).toEqual([]);
    await day.until(day.at(2, 21, 35));
    expect(day.s.todos.board().missed.map((m) => m.title)).toEqual(['吃药']);
    day.phone.back();
    await day.minutes(10);
    expect(day.on('phone', '吃药')).toEqual([]);
  });

  it('断网时在电脑上处理掉的，恢复后手机上不再来：审批、问题、计划停了、待办做完；还等着的照样到', async () => {
    day = await fakeDay();
    day.remind('明天 9 点半提醒我吃药');
    await day.sleepUntil(day.at(2, 9, 20));
    await day.lock(true);
    day.phone.cut();
    const { store } = day;
    const shop = store.tasks.ensureWorkspace('商城后台', `${day.dir}/shop`);
    const session = store.coordinator.createMainSession(shop.id, '主对话').record;
    const round = store.runs.createRun({ subtaskId: session.subtaskId, sessionId: session.sessionId, runtime: 'claude' }).record;
    const ask = (summary: string) => store.runs.requestApproval({ runId: round.id, kind: 'command', riskLevel: 'medium', summary, detail: 'x', cwd: day.dir, nativeRequestId: null, ttlMs: 5 * HOUR }).record;
    const [done, open] = [ask('装依赖'), ask('清缓存')];
    const question = (body: string) => store.coordinator.addNotice({ sessionId: session.sessionId, runId: null, kind: 'question', body }).record;
    const [answered] = [question('发不发 1.2？'), question('用哪个端口？')];
    const plan = store.plans.propose({ workspaceId: shop.id, title: '大活', goal: '做完', proposedByRunId: round.id, nodes: [{ key: 'a', role: 'developer', title: '做 a', goal: 'g', paths: [], dependsOn: [] }] }).record;
    store.plans.setPreflight(plan.id, 'clear', []);
    await day.until(day.at(2, 9, 40));
    const waiting = () => outbox(day).filter((r) => r.status === 'pending').map((r) => r.subject.split(':')[0]).sort();
    expect(waiting()).toEqual(['approval', 'approval', 'delivery', 'notice', 'notice', 'plan']);
    // 都在电脑上处理掉（人没解锁过也一样，比如用别的客户端）
    await day.s.handlers['approval.decide']!({ approvalId: done.id, expectedVersion: done.version, decision: 'denied' });
    store.db.run(`UPDATE user_notices SET answered_at = ?, status = 'read' WHERE id = ?`, new Date().toISOString(), answered!.id);
    await day.s.handlers['task.cancel']!({ taskId: plan.taskId, expectedVersion: store.tasks.getTask(plan.taskId)!.version });
    const todo = store.todos.allOpen().find((t) => t.title === '吃药')!;
    await day.s.handlers['todo.act']!({ todoId: todo.id, expectedVersion: todo.version, action: 'done' });
    day.phone.back();
    await day.minutes(5);
    const got = day.seen.filter((x) => x.where === 'phone').map((x) => `${x.title}\n${x.body}`).join('\n---\n');
    expect(got).toContain('清缓存');
    expect(got).toContain('用哪个端口');
    for (const gone of ['装依赖', '发不发', '大活', '吃药']) expect(got).not.toContain(gone);
    expect(open.id).not.toBe(done.id);
  });

  it('等着重试时退出再打开：接着试，只到一次', async () => {
    day = await fakeDay();
    day.remind('每天 9 点半提醒我吃药');
    await day.sleepUntil(day.at(2, 9, 20));
    await day.lock(true);
    day.phone.cut();
    await day.until(day.at(2, 9, 40));
    day.phone.net = 'on';
    await day.restart();
    await day.lock(true);
    await day.minutes(3);
    expect(day.on('phone', '吃药')).toHaveLength(1);
  });

  it('停用渠道：等着的作废，重新启用也不补发', async () => {
    day = await fakeDay();
    day.phone.cut();
    const dm = day.store.channels.activeDirectConversations()[0]!;
    day.store.outbox.enqueue('feishu', dm.id, { title: '旧的', tone: 'info', lines: [], buttons: [] } satisfies Card);
    const set = (enabled: boolean) => {
      const { version } = day.store.channels.listSettings().find((x) => x.provider === 'feishu')!;
      return day.s.handlers['channel.configure']!({ provider: 'feishu', expectedVersion: version, enabled, proxyUrl: null });
    };
    await set(false);
    day.phone.net = 'on';
    await set(true);
    await day.minutes(2);
    expect(day.on('phone', '旧的')).toEqual([]);
  });
});

describe('时钟往回调', () => {
  it('等着重试时往回调两小时：网好了马上到，不等那两小时', async () => {
    day = await fakeDay();
    day.remind('每天 9 点半提醒我吃药');
    await day.sleepUntil(day.at(2, 9, 20));
    await day.lock(true);
    day.phone.cut(false);
    await day.until(day.at(2, 9, 31));
    day.setBack(2 * HOUR);
    day.phone.net = 'on';
    await day.minutes(2);
    expect(phoneAt(day, '吃药')).toHaveLength(1);
    await day.until(day.at(2, 12));
    expect(phoneAt(day, '吃药')).toHaveLength(1);
  });

  it('刚发过几条就往回调：先前那几条不再占「一分钟 10 条」', async () => {
    day = await fakeDay();
    for (let i = 0; i < 9; i++) day.phone.say('/tasks', `a${i}`);
    await day.minutes(0.5);
    day.setBack(2 * HOUR);
    day.seen.length = 0;
    for (let i = 0; i < 9; i++) day.phone.say('/tasks', `b${i}`);
    await day.minutes(1);
    expect(day.seen.filter((x) => x.where === 'phone')).toHaveLength(9);
  });

  it('响过的、出过的简报都不再来', async () => {
    day = await fakeDay();
    day.remind('每天 9 点半提醒我吃药');
    await day.sleepUntil(day.at(2, 8, 45));
    await day.until(day.at(2, 10));
    const briefs = day.on('desktop', '简报').length;
    day.setBack(2 * HOUR);
    await day.until(day.at(2, 11));
    expect(deskAt(day, '吃药')).toEqual(['18 日 09:30']);
    expect(day.on('desktop', '简报')).toHaveLength(briefs);
  });
});

describe('睡一夜、改时区', () => {
  it('睡一夜：夜里那条醒来补一次，写明原定几点；连睡两夜只补最近一次', async () => {
    day = await fakeDay();
    day.remind('每天凌晨 2 点提醒我看跑批');
    await day.sleepUntil(day.at(3, 8, 45));
    await day.until(day.at(3, 12));
    expect(deskAt(day, '看跑批')).toEqual(['19 日 08:45']);
    expect(day.on('desktop', '看跑批')[0]!.body).toContain('02:00');
  });

  // 从上海往西跨过日界线：到那边又是 18 日，18 日的响过了，下一次是 19 日，要等 39 个半小时
  for (const [what, from, tz, hours] of [
    ['往东', 'Etc/UTC', 'Pacific/Auckland', 34],
    ['往西', 'Etc/UTC', 'Pacific/Honolulu', 34],
    ['从上海往西', 'Asia/Shanghai', 'Pacific/Honolulu', 46],
  ] as const)
    it(`程序开着时改时区${what}：按新的当地钟点响，今天响过的不再响，日志记一行`, async () => {
      day = await fakeDay(undefined, {}, from);
      day.remind('每天 9 点半提醒我吃药');
      await day.sleepUntil(day.at(2, 9, 20));
      await day.until(day.at(2, 12));
      expect(deskAt(day, '吃药')).toHaveLength(1);
      day.zone(tz);
      await day.minutes(hours * 60);
      expect(deskAt(day, '吃药').slice(1).every((x) => x.endsWith('09:30'))).toBe(true);
      expect(new Set(deskAt(day, '吃药').map((x) => x.slice(0, 4))).size).toBe(deskAt(day, '吃药').length);
      expect(deskAt(day, '吃药').length).toBeGreaterThan(1);
      expect(day.logs.filter((l) => l.includes('time zone'))).toEqual([expect.stringContaining(tz)]);
    });
});

describe('一次醒来三样同时到', () => {
  /** 免打扰 19:00–08:00，里面压着一个做完的任务；重要提醒错过 12 小时以上；08:30 的简报；08:45 才醒。 */
  async function together(locked: boolean): Promise<void> {
    day = await fakeDay();
    day.remind('今天晚上 8 点提醒我交报告');
    day.store.db.run(`UPDATE todos SET importance = 3`);
    day.store.preferences.create({ scope: 'long', kind: 'notify', status: 'active', source: 'own_words', topic: 'notify.quiet', rule: { v: 1, from: '19:00', to: '08:00', days: 'every', tier: 'quiet' }, text: '每天 19:00–08:00 别打扰' });
    const shop = day.store.tasks.ensureWorkspace('商城后台', `${day.dir}/shop`);
    await day.until(day.at(1, 19, 10));
    const { task } = day.store.tasks.createTask({ workspaceId: shop.id, title: '换登录页', goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k' }).record;
    for (const to of ['queued', 'running', 'succeeded'] as const) {
      const t = day.store.tasks.getTask(task.id)!;
      if (t.status !== to) day.s.delivery.onEvents(day.store.tasks.transitionTask(t.id, t.version, to).events);
    }
    if (locked) await day.lock(true);
    await day.until(day.at(1, 19, 30));
    day.seen.length = 0;
    await day.sleepUntil(day.at(2, 8, 45));
    await day.minutes(2);
  }

  it('就在电脑前：摘要、错过的提醒、今天的简报各一条；弹窗和页面写的是同一个标题', async () => {
    await together(false);
    expect(day.seen.map((x) => [x.where, x.title])).toEqual([
      ['desktop', '免打扰时段结束'],
      ['desktop', '错过的提醒'],
      ['desktop', '今天的简报'],
    ]);
    const briefs = day.store.db.all<{ kind: string; keys: number }>(`SELECT kind, (SELECT count(*) FROM brief_keys k WHERE k.brief_id = b.id) AS keys FROM briefs b ORDER BY rowid`);
    expect(briefs.at(-1)).toEqual({ kind: 'morning', keys: 2 });
  });

  it('锁着醒来：摘要和错过的提醒在手机上，解锁后电脑上只有简报，不重说', async () => {
    await together(true);
    expect(day.on('phone', '交报告')).toHaveLength(1);
    await day.lock(false);
    await day.minutes(2);
    expect(day.on('desktop', '交报告')).toEqual([]);
    expect(day.on('desktop', '今天的简报')).toHaveLength(1);
  });
});

describe('跨零点', () => {
  it('23:59 和 0:00 各响一次，日子不串；23:59 断着网、过了零点才到的写明是前一天', async () => {
    day = await fakeDay();
    for (const t of ['每天 23 点 59 分提醒我吃药', '每天 0 点提醒我看跑批']) day.remind(t);
    await day.until(day.at(2, 0, 10));
    expect(deskAt(day, '到点提醒')).toEqual(['17 日 23:59', '18 日 00:00']);
    await day.sleepUntil(day.at(2, 23, 50));
    await day.lock(true);
    await day.until(day.at(2, 23, 58));
    day.phone.cut();
    await day.until(day.at(3, 0, 10));
    day.phone.back();
    await day.until(day.at(3, 0, 20));
    expect(day.on('phone', '到点提醒').map((x) => [x.at, x.body])).toEqual([
      ['19 日 00:10', '吃药\n（12 月 18 日（周五）23:59 发出，晚到了）'],
      ['19 日 00:10', '看跑批\n（00:00 发出，晚到了）'],
    ]);
    expect(deskAt(day, '到点提醒')).toHaveLength(2);
  });

  it('23:58 睡着、零点以后醒：两条都补一次，前一天的写明是哪天', async () => {
    day = await fakeDay();
    for (const t of ['每天 23 点 59 分提醒我吃药', '每天 0 点提醒我看跑批']) day.remind(t);
    await day.until(day.at(1, 23, 58));
    await day.sleepUntil(day.at(2, 0, 5));
    await day.minutes(10);
    expect(day.on('desktop', '到点提醒').map((x) => [x.at, x.body])).toEqual([
      ['18 日 00:05', '吃药（原定 12 月 17 日（周四）23:59）'],
      ['18 日 00:05', '看跑批（原定 00:00）'],
    ]);
  });
});

describe('夏令时（纽约）：每天的和只响一次的都走整条链', () => {
  const NEW_YORK = 'America/New_York';

  it('跳过的那一小时：02:30 的在 03:00 响一次，第二天照旧 02:30', async () => {
    day = await fakeDay(undefined, {}, NEW_YORK, [2027, 3, 12]);
    for (const t of ['每天凌晨 2 点半提醒我吃药', '3 月 14 日凌晨 2 点半提醒我看跑批']) day.remind(t);
    await day.sleepUntil(day.at(3, 1, 50));
    await day.until(day.at(3, 5));
    expect([deskAt(day, '吃药'), deskAt(day, '看跑批')]).toEqual([['14 日 03:00'], ['14 日 03:00']]);
    await day.sleepUntil(day.at(4, 2, 20));
    await day.minutes(20);
    expect(deskAt(day, '吃药')).toEqual(['14 日 03:00', '15 日 02:30']);
  });

  it('重复的那一小时：01:30 的只在头一次响，过一小时又到 01:30 不再响；第二天照旧', async () => {
    day = await fakeDay(undefined, {}, NEW_YORK, [2027, 11, 5]);
    for (const t of ['每天凌晨 1 点半提醒我吃药', '11 月 7 日凌晨 1 点半提醒我看跑批']) day.remind(t);
    await day.sleepUntil(day.at(3, 1, 20));
    await day.minutes(11);
    const once = [deskAt(day, '吃药'), deskAt(day, '看跑批')];
    expect(once).toEqual([['7 日 01:30'], ['7 日 01:30']]);
    await day.minutes(60);
    expect(new Date().getHours()).toBe(1); // 又走到了一次 01:30
    await day.minutes(120);
    expect([deskAt(day, '吃药'), deskAt(day, '看跑批')]).toEqual(once);
    await day.sleepUntil(day.at(4, 1, 20));
    await day.minutes(20);
    expect(deskAt(day, '吃药')).toEqual(['7 日 01:30', '8 日 01:30']);
  });
});

describe('群里的提醒另外数：群里一次，你这边（电脑加单聊）也正好一次', () => {
  async function meeting(): Promise<void> {
    day = await fakeDay();
    day.store.tasks.ensureWorkspace('商城后台', `${day.dir}/shop`);
    day.phone.sayInGroup('大家好', 'g0');
    await day.minutes(1);
    const [group] = day.store.db.all<{ id: string; version: number }>(`SELECT id, version FROM external_conversations WHERE kind = 'group'`);
    await day.s.handlers['channel.setGroupAllowed']!({ conversationId: group!.id, expectedVersion: group!.version, allowed: true });
    day.phone.sayInGroup('明天下午三点开会，到时在群里提醒大家', 'g1');
    await day.minutes(1);
    expect(day.on('group', '记下了')).toHaveLength(1);
    await day.sleepUntil(day.at(2, 14, 50));
    day.seen.length = 0;
  }
  const meetingAt = () => (['group', 'phone', 'desktop'] as const).map((where) => day.on(where, '开会').map((x) => x.at));

  it('在电脑前：群里一次、电脑一次，单聊不来', async () => {
    await meeting();
    await day.minutes(60);
    expect(meetingAt()).toEqual([['18 日 15:00'], [], ['18 日 15:00']]);
  });

  it('锁着屏、到点时断着网：网好了群里一次、单聊一次，回到电脑前不重说', async () => {
    await meeting();
    await day.lock(true);
    day.phone.cut();
    await day.until(day.at(2, 15, 20));
    day.phone.back();
    await day.minutes(10);
    await day.lock(false);
    await day.minutes(10);
    expect(meetingAt()).toEqual([['18 日 15:20'], ['18 日 15:20'], []]);
  });

  it('断着网时他回到电脑前：撤的只是单聊那份，群里的照样到', async () => {
    await meeting();
    await day.lock(true);
    day.phone.cut();
    await day.until(day.at(2, 15, 10));
    await day.lock(false);
    await day.minutes(5);
    day.phone.back();
    await day.minutes(10);
    expect(meetingAt()).toEqual([['18 日 15:15'], [], ['18 日 15:10']]);
  });
});
