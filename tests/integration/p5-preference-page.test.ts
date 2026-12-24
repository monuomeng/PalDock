/**
 * P5-04 偏好页（离线）：分组、按地方筛（只列那里主对话实际拿到的）、「没发给助手」按地方算，
 * 页面上的按钮（暂停、恢复、删、候选确认 / 不要、所有项目也用）、改字、改时段和加一条通知时段。版式见监督 12-18 G1–G8。
 */
import { PreferenceService } from '@paldock/application';
import { CommandArgs, type NewPreference, type PreferenceRecord } from '@paldock/contracts';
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

let store: Store | undefined;
afterEach(() => {
  store?.close();
  store = undefined;
});

/** 2026-12-18 周五 10:00（上海）。 */
async function setup() {
  const now = () => new Date(2026, 11, 18, 10, 0);
  store = await openStore(':memory:', now);
  const db = store;
  const personal = db.tasks.ensurePersonalSpace('D:/data/personal');
  const a = db.tasks.ensureWorkspace('商城后台', 'D:/a');
  const b = db.tasks.ensureWorkspace('账单整理', 'D:/b');
  const aSession = db.coordinator.createMainSession(a.id, '周五安排').record.sessionId;
  const service = new PreferenceService({ store: db, publish: () => {}, now });
  const add = (text: string, over: Partial<NewPreference> = {}): PreferenceRecord => db.preferences.create({ scope: 'long', kind: 'style', text, status: 'active', source: 'own_words', ...over }).record;
  return { db, service, personal, a, b, aSession, add };
}

const texts = (items: { text: string }[]) => items.map((i) => i.text);

describe('偏好页：分组和按地方筛', () => {
  it('选「全部」：生效、暂停、候选、已替换、已过期各归各的；选了地方只列那里主对话拿到的，其余折起来', async () => {
    const { service, db, a, add, aSession } = await setup();
    add('汇报先给结论');
    add('别叫我老板', { kind: 'personal' });
    add('提交说明写中文', { scope: 'project', kind: 'project_rule', workspaceId: a.id });
    add('报表用表格', { scope: 'project', workspaceId: (await db.tasks.listWorkspaces()).find((w) => w.name === '账单整理')!.id });
    add('这个对话里用英文回', { scope: 'session', workspaceId: a.id, sessionId: aSession });
    add('周末不发周报', { status: 'paused' });
    add('喜欢表格对比', { status: 'candidate', source: 'inferred', sourceRunId: 'run_1' });
    add('今天回复短一点', { validUntil: new Date(2026, 11, 18).toISOString() });
    const all = service.page('all');
    expect(all.filter).toBe('all');
    expect(all.places.map((p) => p.name)).toEqual(['个人空间', '商城后台', '账单整理']);
    expect(texts(all.active).sort()).toEqual(['别叫我老板', '提交说明写中文', '报表用表格', '汇报先给结论', '这个对话里用英文回'].sort());
    expect(all.notHere).toEqual([]);
    expect(texts(all.paused)).toEqual(['周末不发周报']);
    expect(texts(all.candidates)).toEqual(['喜欢表格对比']);
    expect(all.candidates[0]!.candidate).toEqual({ becomes: '所有项目和个人空间', daysLeft: 7 });
    expect(texts(all.expired)).toEqual(['今天回复短一点']);
    expect(all.expired[0]!.validity).toBe('12 月 17 日（周四）结束，已过期');

    const inA = service.page(a.id);
    // 项目主对话拿到的：项目级在长期之前（级别从高到低），私事、别的项目、别的对话都不在
    expect(texts(inA.active)).toEqual(['提交说明写中文', '汇报先给结论']);
    expect(texts(inA.notHere).sort()).toEqual(['别叫我老板', '报表用表格', '这个对话里用英文回'].sort());
    const mine = service.page('personal');
    expect(texts(mine.active).sort()).toEqual(['别叫我老板', '汇报先给结论'].sort());
    // 不认得的筛选当「全部」
    expect(service.page('ws_gone').filter).toBe('all');
  });

  it('每条的级别、种类、用在哪、来源（谁记的、渠道）、有效期；私事能「所有项目也用」，通知规则不能改字', async () => {
    const { service, a, add } = await setup();
    add('别叫我老板', { kind: 'personal', channel: 'desk', sourceQuote: '记住，别叫我老板' });
    add('汇报先给结论', { sourceRunId: 'run_1', sourceQuote: '以后汇报都先给结论吧', channel: 'feishu' });
    add('每周一到周五 09:00–12:00 按安静工作处理', { scope: 'project', workspaceId: a.id, kind: 'notify', topic: 'notify.quiet', rule: { v: 1, from: '09:00', to: '12:00', days: 'workday', tier: 'quiet' } });
    const items = Object.fromEntries(service.page('all').active.map((i) => [i.text, i]));
    expect(items['别叫我老板']).toMatchObject({ scopeText: '长期', kindText: '私事', where: '只在个人空间用', validity: '一直有效', canAllProjects: true, canEditText: true, source: { quote: null, how: '你说的', channelText: '桌面' } });
    // 原话去掉「记住，」后和这条一样：来源那行不重复原话（监督审 f35801d J12）；不一样的照写
    expect(items['汇报先给结论']!.source.quote).toBe('以后汇报都先给结论吧');
    expect(items['汇报先给结论']).toMatchObject({ where: '所有项目和个人空间', canAllProjects: false, source: { how: '助手按你这句话记的', channelText: '飞书' } });
    expect(items['每周一到周五 09:00–12:00 按安静工作处理']).toMatchObject({
      scopeText: '项目',
      kindText: '通知规则',
      where: '项目「商城后台」',
      canEditText: false,
      ruleText: '每周一到周五 09:00–12:00，要你决定的事、结果和到点的提醒先不弹，所有项目卡住了、或者盯着的事要叫你，照样叫你，12:00 把压住的一起告诉你',
    });
  });

  it('「没发给助手」按所选的地方算；选「全部」时按每条自己的归属算', async () => {
    const { service, a, add } = await setup();
    for (let i = 0; i < 6; i++) add(`${i}`.padEnd(300, '长'));
    add('项目里的规矩', { scope: 'project', kind: 'project_rule', workspaceId: a.id });
    const all = service.page('all');
    expect(all.active.filter((i) => i.notSent)).toHaveLength(2);
    expect(all.active.find((i) => i.text === '项目里的规矩')!.notSent).toBe(false);
    // 在项目里：项目级占了位置，长期的多丢一条
    const inA = service.page(a.id);
    expect(inA.active.filter((i) => i.notSent)).toHaveLength(2);
    expect(inA.active.find((i) => i.text === '项目里的规矩')!.notSent).toBe(false);
  });
});

describe('偏好页：按钮、改字、通知时段', () => {
  it('按钮核对版本；暂停、恢复、确认、不要、删、所有项目也用，回执点名', async () => {
    const { service, db, add } = await setup();
    const style = add('汇报先给结论');
    const cand = add('喜欢表格对比', { status: 'candidate', source: 'inferred' });
    const other = add('看不上的候选', { status: 'candidate', source: 'inferred' });
    const priv = add('别叫我老板', { kind: 'personal' });
    expect(() => service.act(style.id, 99, 'pause')).toThrow('刚被改过');
    expect(service.act(style.id, style.version, 'pause').receipt).toBe('「汇报先给结论」暂停了，恢复前不发给助手、也不管通知。');
    expect(() => service.act(style.id, db.preferences.get(style.id)!.version, 'pause')).toThrow('只有生效的能暂停');
    expect(service.act(style.id, db.preferences.get(style.id)!.version, 'resume').receipt).toBe('「汇报先给结论」恢复了。');
    expect(service.act(cand.id, cand.version, 'confirm').receipt).toBe('记住了「喜欢表格对比」（所有项目和个人空间）。');
    expect(db.preferences.get(cand.id)).toMatchObject({ status: 'active', source: 'confirmed' });
    expect(service.act(other.id, other.version, 'reject').receipt).toBe('不记「看不上的候选」。');
    expect(db.preferences.get(other.id)).toBeUndefined();
    expect(service.act(priv.id, priv.version, 'all_projects').receipt).toBe('好，「别叫我老板」所有项目也照做了（长期）。');
    expect(db.preferences.get(priv.id)!.status).toBe('superseded');
    const fresh = db.preferences.get(style.id)!;
    expect(service.act(fresh.id, fresh.version, 'delete').receipt).toBe('删了「汇报先给结论」。删了找不回来。');
    const audit = db.db.all<{ action: string }>(`SELECT action FROM audit_log WHERE actor = 'user' AND action LIKE 'pref.%' ORDER BY id`).map((r) => r.action);
    expect(audit).toEqual(['pref.update', 'pref.update', 'pref.confirm', 'pref.reject', 'pref.update', 'pref.delete']);
  });

  it('改字：新的一条顶掉旧的、来源记偏好页；通知规则、已替换、已过期的不改；带密码、别打扰的拒', async () => {
    const { service, db, add } = await setup();
    const style = add('汇报简短', { sourceQuote: '以后汇报简短', channel: 'desk' });
    const paused = add('周末不发周报', { status: 'paused' });
    const old = add('今天回复短一点', { validUntil: new Date(2026, 11, 18).toISOString() });
    const rule = add('以后上午别打扰', { kind: 'notify', topic: 'notify.quiet', rule: { v: 1, from: '09:00', to: '12:00', days: 'every', tier: 'quiet' } });
    expect(service.editText(style.id, style.version, '汇报先给结论').receipt).toBe('改好了：「汇报先给结论」（原来是「汇报简短」）。');
    const [now] = db.preferences.all();
    expect(now).toMatchObject({ text: '汇报先给结论', status: 'active', source: 'settings', sourceQuote: null, channel: null });
    expect(db.preferences.get(style.id)).toMatchObject({ status: 'superseded', supersededBy: now!.id });
    // 暂停的改了字还是暂停
    service.editText(paused.id, paused.version, '周末不发日报');
    expect(db.preferences.all().find((p) => p.text === '周末不发日报')!.status).toBe('paused');
    const superseded = db.preferences.get(style.id)!;
    expect(() => service.editText(superseded.id, superseded.version, 'x 改一下')).toThrow('已替换、已过期的不能改');
    expect(() => service.editText(old.id, old.version, '回复短一点')).toThrow('已替换、已过期的不能改');
    expect(() => service.editText(rule.id, rule.version, '以后下午别打扰')).toThrow('通知规则改时段，不改字');
    expect(() => service.editText(now!.id, now!.version, '下午两点到四点别打扰')).toThrow('请加一条通知时段');
    expect(() => service.editText(now!.id, now!.version, '测试库密码是 Abc12345')).toThrow('密码、密钥这类不记在偏好里');
    expect(() => service.editText(now!.id, now!.version, '云账号 AKIAABCDEFGHIJKLMNOP')).toThrow('密码、密钥这类不记在偏好里');
    // 没带值的密码、密钥规矩照改（监督审 e33f6b9 H1）
    expect(service.editText(now!.id, now!.version, '汇报里别贴 api key').receipt).toBe('改好了：「汇报里别贴 api key」（原来是「汇报先给结论」）。');
  });

  it('通知时段：加一条（长期或某个项目）、改时段（新的一条顶掉旧的）；文字由宿主按字段写；重叠的一起顶掉并点名', async () => {
    const { service, db, a, personal, add } = await setup();
    expect(service.rule({ workspaceId: null, from: '14:00', to: '16:00', days: 'every', tier: 'quiet' }).receipt).toBe('加好了：每天 14:00–16:00 按安静工作处理。');
    const added = db.preferences.all()[0]!;
    expect(added).toMatchObject({ scope: 'long', kind: 'notify', topic: 'notify.quiet', source: 'settings', workspaceId: null, rule: { v: 1, from: '14:00', to: '16:00', days: 'every', tier: 'quiet' } });
    const morning = add('以后上午别打扰', { scope: 'project', workspaceId: a.id, kind: 'notify', topic: 'notify.quiet', rule: { v: 1, from: '09:00', to: '12:00', days: 'every', tier: 'quiet' } });
    expect(service.rule({ workspaceId: a.id, from: '11:00', to: '13:00', days: 'workday', tier: 'silent' }).receipt).toBe('加好了：每周一到周五 11:00–13:00 完全静音（只管项目「商城后台」的事）。原来的「以后上午别打扰」和它时段重叠，不再算了。');
    expect(db.preferences.get(morning.id)!.status).toBe('superseded');
    expect(service.rule({ id: added.id, expectedVersion: added.version, from: '15:00', to: '17:00', days: 'every', tier: 'silent' }).receipt).toBe('改好了：每天 15:00–17:00 完全静音。');
    expect(db.preferences.get(added.id)!.status).toBe('superseded');
    expect(() => service.rule({ workspaceId: null, from: '09:00', to: '09:00', days: 'every', tier: 'quiet' })).toThrow('全天的规则不收');
    expect(() => service.rule({ workspaceId: personal.id, from: '09:00', to: '10:00', days: 'every', tier: 'quiet' })).toThrow('只能加在长期或某个项目上');
    const style = add('汇报简短');
    expect(() => service.rule({ id: style.id, expectedVersion: style.version, from: '09:00', to: '10:00', days: 'every', tier: 'quiet' })).toThrow('只有生效或暂停的通知时段能改');
  });
});

describe('偏好页：监督审 f35801d 的 J1、J2、J3、J5、J14', () => {
  const quiet = (from: string, to: string) => ({ kind: 'notify' as const, topic: 'notify.quiet' as const, rule: { v: 1, from, to, days: 'every', tier: 'quiet' } as const });

  it('J1 暂停着的通知时段改时段：还是暂停、不顶别的；恢复时按新存一条算，重叠的生效规则被顶掉并点名', async () => {
    const { service, db, add } = await setup();
    const morning = add('每天 09:00–12:00 按安静工作处理', quiet('09:00', '12:00'));
    const paused = add('每天 14:00–16:00 按安静工作处理', { ...quiet('14:00', '16:00'), status: 'paused' });
    expect(service.rule({ id: paused.id, expectedVersion: paused.version, from: '10:00', to: '13:00', days: 'every', tier: 'quiet' }).receipt).toBe('改好了：每天 10:00–13:00 按安静工作处理。');
    const edited = db.preferences.all().find((p) => p.text === '每天 10:00–13:00 按安静工作处理')!;
    expect(edited.status).toBe('paused');
    expect(db.preferences.get(morning.id)!.status).toBe('active');
    expect(service.act(edited.id, edited.version, 'resume').receipt).toBe('「每天 10:00–13:00 按安静工作处理」恢复了。原来的「每天 09:00–12:00 按安静工作处理」和它时段重叠，不再算了。');
    expect(db.preferences.get(morning.id)!.status).toBe('superseded');
    expect(db.preferences.active().map((p) => p.text)).toEqual(['每天 10:00–13:00 按安静工作处理']);
  });

  it('J2 一样的不出两条：确认和生效同字的候选、改字改成别的一条、加一模一样的时段、什么都没改', async () => {
    const { service, db, add, a } = await setup();
    const kept = add('汇报先给结论', { scope: 'project', workspaceId: a.id });
    const cand = add('汇报先给结论', { scope: 'project', workspaceId: a.id, status: 'candidate', source: 'inferred' });
    expect(service.act(cand.id, cand.version, 'confirm').receipt).toBe('这条已经记着了：「汇报先给结论」。偏好页能改、暂停或删。');
    expect(db.preferences.get(cand.id)).toBeUndefined();
    const other = add('用表格对比', { scope: 'project', workspaceId: a.id });
    expect(() => service.editText(other.id, other.version, '汇报先给结论')).toThrow('已经有一条一样的了');
    expect(service.editText(kept.id, kept.version, ' 汇报先给结论 ').receipt).toBe('没有改动。');
    const rule = add('每天 09:00–12:00 按安静工作处理', quiet('09:00', '12:00'));
    expect(service.rule({ workspaceId: null, from: '09:00', to: '12:00', days: 'every', tier: 'quiet' }).receipt).toBe('这条已经有了：每天 09:00–12:00 按安静工作处理。');
    expect(service.rule({ id: rule.id, expectedVersion: rule.version, from: '09:00', to: '12:00', days: 'every', tier: 'quiet' }).receipt).toBe('没有改动。');
    expect(db.preferences.get(rule.id)).toMatchObject({ status: 'active', version: rule.version });
    expect(db.preferences.all()).toHaveLength(3);
  });

  it('J3 候选不能改字（页面和 pref_update 都拒），页面上候选没有「改字」', async () => {
    const { service, db, add } = await setup();
    const cand = add('喜欢表格', { status: 'candidate', source: 'inferred' });
    expect(() => service.editText(cand.id, cand.version, '喜欢用表格')).toThrow('候选先确认，再改字');
    expect(service.page('all').candidates[0]).toMatchObject({ canEditText: false, expired: false });
    expect(db.preferences.get(cand.id)!.text).toBe('喜欢表格');
  });

  it('J11 选「全部」时每一级里也是后说的在上（同一刻存的按存进去的先后）', async () => {
    const { service, add, a } = await setup();
    add('先记的长期');
    add('先记的项目', { scope: 'project', workspaceId: a.id });
    add('后记的长期');
    add('后记的项目', { scope: 'project', workspaceId: a.id });
    expect(service.page('all').active.map((i) => i.text)).toEqual(['后记的项目', '后记的长期', '先记的项目', '先记的长期']);
  });

  it('J14 改字带权限词回执加那句；「先别催」不能暂停；过期由宿主给布尔值', async () => {
    const { service, add } = await setup();
    const style = add('汇报简短');
    expect(service.editText(style.id, style.version, '推送前先问我').receipt).toBe('改好了：「推送前先问我」（原来是「汇报简短」）。偏好只影响我怎么说话和提醒，审批和权限照旧按规则走。');
    const hold = add('今天别催我', { kind: 'notify', topic: 'notify.hold', rule: { v: 1, what: 'reminders' }, validUntil: new Date(2026, 11, 19).toISOString() });
    expect(() => service.act(hold.id, hold.version, 'pause')).toThrow('「先别催」不能暂停，不要了就删');
    const old = add('今天回复短一点', { validUntil: new Date(2026, 11, 18, 9).toISOString() });
    expect(service.page('all').expired.map((i) => [i.id, i.expired])).toEqual([[old.id, true]]);
  });

  it('J5 仓库：按对话删会话级偏好（各种状态），每条一个删除事件（删对话那一步见 p3-coordinator）', async () => {
    const { db, add, a } = await setup();
    const session = db.coordinator.createMainSession(a.id, '要删的对话').record.sessionId;
    add('这个对话里用表格', { scope: 'session', sessionId: session });
    add('这个对话里先给结论', { scope: 'session', sessionId: session, status: 'paused' });
    add('长期的', {});
    const removed = db.transaction(() => db.preferences.removeOfSession(session));
    expect(removed.count).toBe(2);
    expect(removed.events.map((e) => e.type)).toEqual(['preference.changed', 'preference.changed']);
    expect(db.preferences.all().map((p) => p.text)).toEqual(['长期的']);
  });
});

describe('J4 偏好页的参数没填全：报中文（监督审 f35801d）', () => {
  it('钟点空着、改字清空：错误说的是哪儿没填', () => {
    const message = (name: 'pref.rule' | 'pref.edit', args: object) => CommandArgs[name].safeParse(args).error?.issues[0]?.message;
    expect(message('pref.rule', { workspaceId: null, from: '', to: '12:00', days: 'every', tier: 'quiet' })).toBe('开始的钟点没填好（写成 09:00 这样）');
    expect(message('pref.rule', { workspaceId: null, from: '09:00', to: '', days: 'every', tier: 'quiet' })).toBe('结束的钟点没填好（写成 12:00 这样）');
    expect(message('pref.edit', { id: 'pref_1', expectedVersion: 1, text: '  ' })).toBe('改成什么还没写');
  });
});

describe('个人数据：导出和清除（P5-00，监督 12-18 G3）', () => {
  it('导出全部行（不含到点记录），审计只记条数；清除所有偏好和个人空间的待办（连提醒、今日次序、投递记录里的提醒原文），项目里的不动，回执照实写不清的几处', async () => {
    const { db, service, personal, a, add } = await setup();
    const at = new Date(2026, 11, 18, 15, 0).toISOString();
    const mine = db.todos.create({ workspaceId: personal.id, title: '买牛奶', source: 'desk' }, { kind: 'once', fireAt: at, rule: null, nextFireAt: at }).record;
    db.todos.create({ workspaceId: personal.id, title: '交房租', source: 'desk' }, null);
    const theirs = db.todos.create({ workspaceId: a.id, title: '发版说明', source: 'desk' }, { kind: 'once', fireAt: at, rule: null, nextFireAt: at }).record;
    db.todos.setDayPlan('2026-12-18', [mine.id]);
    // 投递记录里的提醒原文（监督审 1cbaa19 L3）：个人空间的连同错过汇总一起删，项目的不动
    const track = (matterKey: string, workspaceId: string, title: string) => (db.focus.track({ matterKey, class: 'result', workspaceId, taskId: null, sessionId: null, title }), db.focus.markHeld(matterKey));
    track(`todo:${db.todos.triggersOf(mine.id)[0]!.id}:${at}`, personal.id, '买牛奶');
    track(`todo-missed:${at}`, personal.id, '错过的提醒：买牛奶');
    track(`todo:${db.todos.triggersOf(theirs.id)[0]!.id}:${at}`, a.id, '发版说明');
    add('汇报先给结论');
    add('别叫我老板', { kind: 'personal' });
    const data = service.exportPersonal();
    expect(data).toMatchObject({ version: 1, exportedAt: new Date(2026, 11, 18, 10, 0).toISOString() });
    expect([data.todos.length, data.todoTriggers.length, data.dayPlans.length, data.preferences.length]).toEqual([3, 2, 1, 2]);
    expect(Object.keys(data)).toEqual(['version', 'exportedAt', 'todos', 'todoTriggers', 'dayPlans', 'preferences', 'briefs', 'awayPeriods', 'dayEnds', 'restores']);
    const audit = () => db.db.all<{ action: string; detail: string }>(`SELECT action, result AS detail FROM audit_log WHERE action LIKE 'personal.%' ORDER BY rowid`);
    expect(audit()).toEqual([{ action: 'personal.export', detail: 'todos:3 triggers:2 dayPlans:1 preferences:2' }]);
    expect(service.clearPersonal().receipt).toBe('清除了：偏好 2 条，个人空间的待办 2 条（连提醒和今日次序）。项目里的待办没动：项目「商城后台」1 条。对话里你说的原话和 PalDock 的回执不清，在那个对话里接着聊，助手还会看到（要清就删那个对话）；已经发到手机上的卡片、助手自己的会话记录里已经读到的、PalDock 记下的发给助手的内容里已经发过的也不清。以前自动留的数据库备份（backups 目录）里还有清除前的数据，不在这次清除范围内。');
    expect(db.preferences.all()).toEqual([]);
    expect(db.todos.exportRows()).toMatchObject({ todos: [{ title: '发版说明' }], triggers: [{ todoId: theirs.id }], dayPlans: [] });
    expect(db.focus.held().map((d) => d.title)).toEqual(['发版说明']);
    expect(audit().at(-1)).toEqual({ action: 'personal.clear', detail: 'preferences:2 todos:2 deliveries:2' });
    expect(JSON.stringify(audit())).not.toContain('买牛奶');
  });
});
