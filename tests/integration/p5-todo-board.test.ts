/**
 * P5 第一片（离线）：桌面待办页。四栏和「等你确认」、错过的提醒、页面上的操作、快速输入、交办。
 * 真实存储 + TodoService；时间由测试控制，投递不接（这里只看页面要的数据和操作）。
 */
import { TodoService } from '@paldock/application';
import { CommandArgs, type PersistentEvent, type TodoRecord } from '@paldock/contracts';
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
const db = () => store!;
afterEach(() => {
  store?.close();
  store = undefined;
});

/** 2026-12-17 周四 15:00（上海）。 */
async function setup() {
  let nowMs = new Date(2026, 11, 17, 15, 0).getTime();
  const now = () => new Date(nowMs);
  store = await openStore(':memory:', now);
  const todos = new TodoService({ store, publish: () => {}, log: () => {}, delivery: () => undefined, toConversation: () => true, now });
  const personal = db().tasks.ensurePersonalSpace('D:/data/personal');
  const project = db().tasks.ensureWorkspace('官网改版', 'D:/site');
  const mk = (title: string, extra: Partial<TodoRecord> = {}, at?: Date) =>
    db().todos.create({ workspaceId: personal.id, title, source: 'desk', ...extra }, at ? { kind: 'once', fireAt: at.toISOString(), rule: null, nextFireAt: at.toISOString() } : null).record;
  const daily = (title: string) => db().todos.create({ workspaceId: personal.id, title, source: 'desk' }, { kind: 'recurring', fireAt: null, rule: { every: 'day', at: '21:00' }, nextFireAt: new Date(2026, 11, 17, 21, 0).toISOString() }).record;
  const fresh = (id: string) => db().todos.get(id)!;
  /** 交办用的建任务入口（真实的会校验仓库，这里直接建）。 */
  const started: { rootPath: string; goal: string }[] = [];
  const startTask = async ({ rootPath, goal, idempotencyKey }: { rootPath: string; goal: string; idempotencyKey: string }) => {
    started.push({ rootPath, goal });
    const found = db().tasks.findTaskByIdempotencyKey(idempotencyKey);
    if (found) return { task: found };
    return { task: db().tasks.createTask({ workspaceId: project.id, title: goal, goal, role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey }).record.task };
  };
  return { todos, personal, project, mk, daily, fresh, startTask, started, setNow: (d: Date) => (nowMs = d.getTime()) };
}

describe('待办页的几栏', () => {
  it('今天按宿主的次序和依据；等你确认另列；接下来按最早的日子排；暂缓的先放着；了结的进已完成', async () => {
    const { todos, mk, daily, project } = await setup();
    mk('交季度报告', { importance: 3, dueAt: new Date(2026, 11, 18, 18, 0).toISOString() });
    mk('买牛奶');
    daily('吃药');
    const confirm = mk('看体检报告');
    db().todos.update(confirm.id, confirm.version, { status: 'waiting_confirm' });
    mk('订机票', { plannedOn: '2026-12-22' });
    mk('交房租', {}, new Date(2026, 11, 20, 9, 0));
    const paused = mk('学吉他', { plannedOn: '2026-12-17' });
    todos.act({ todoId: paused.id, expectedVersion: paused.version, action: 'pause' });
    db().todos.create({ workspaceId: project.id, title: '首页文案定稿', source: 'desk' }, null);
    const done = mk('寄快递');
    todos.act({ todoId: done.id, expectedVersion: done.version, action: 'done' });

    const board = todos.board();
    expect(board.dateText).toBe('12 月 17 日（周四）');
    // 后两条建的时刻相同，谁先谁后不定
    expect(board.today.slice(0, 2).map((t) => [t.title, t.reasons.join('，')])).toEqual([
      ['交季度报告', '明天截止，标了重要'],
      ['吃药', '今天 21:00 提醒'],
    ]);
    expect(board.today.slice(2).map((t) => t.title).sort()).toEqual(['买牛奶', '首页文案定稿'].sort());
    expect(board.today.find((t) => t.title === '吃药')).toMatchObject({ repeatText: '每天 21:00', remindText: '12 月 17 日（周四）21:00', occurrenceToday: true });
    expect(board.today.find((t) => t.title === '首页文案定稿')).toMatchObject({ project: '官网改版', projectId: project.id });
    expect(board.confirm.map((t) => [t.title, t.statusText])).toEqual([['看体检报告', '等你确认']]);
    expect(board.upcoming.map((t) => [t.title, t.plannedText ?? t.remindText])).toEqual([
      ['交房租', '12 月 20 日（周日）09:00'],
      ['订机票', '12 月 22 日（周二）'],
    ]);
    expect(board.parked.map((t) => [t.title, t.statusText])).toEqual([['学吉他', '延期']]);
    expect(board.closed.map((t) => [t.title, t.closedText])).toEqual([['寄快递', '12 月 17 日（周四）15:00 完成']]);
  });

  it('每条没了结的待办恰好落在一栏：各状态 × 有无计划日 / 截止 / 提醒；等别人的、暂缓的都在先放着', async () => {
    const { todos, mk } = await setup();
    const day = (n: number) => `2026-12-${String(17 + n).padStart(2, '0')}`;
    const ids: { id: string; status: string; planned: string | null }[] = [];
    for (const status of ['todo', 'doing', 'waiting_others', 'waiting_confirm', 'postponed'] as const)
      for (const planned of [null, day(-1), day(0), day(3)])
        for (const due of [null, new Date(2026, 11, 16, 9, 0), new Date(2026, 11, 25, 9, 0)])
          for (const remind of [null, new Date(2026, 11, 17, 20, 0), new Date(2026, 11, 22, 9, 0)]) {
            const t = mk(`${status}-${planned}-${due?.getDate()}-${remind?.getDate()}`, { plannedOn: planned, dueAt: due?.toISOString() ?? null }, remind ?? undefined);
            if (status !== 'todo') db().todos.update(t.id, t.version, { status });
            ids.push({ id: t.id, status, planned });
          }
    const board = todos.board();
    const where = new Map<string, string[]>();
    for (const col of ['today', 'confirm', 'upcoming', 'parked'] as const) for (const item of board[col]) where.set(item.id, [...(where.get(item.id) ?? []), col]);
    for (const { id, status, planned } of ids) {
      const cols = where.get(id) ?? [];
      expect(cols, `${status} ${planned}`).toHaveLength(1);
      if (status === 'waiting_others' || (status === 'postponed' && planned === null)) expect(cols).toEqual(['parked']);
      if (status === 'waiting_confirm') expect(cols).toEqual(['confirm']);
    }
    expect(where.size).toBe(ids.length);
  });

  it('错过的提醒：最近 30 天错过、进过汇总的按待办合并，标出重要的和已了结的；删掉的待办不列', async () => {
    const { todos, mk, daily, setNow } = await setup();
    const pill = daily('吃药');
    const tax = mk('交税', { importance: 3 }, new Date(2026, 11, 17, 16, 0));
    const gone = mk('删掉的', {}, new Date(2026, 11, 17, 16, 0));
    setNow(new Date(2026, 11, 18, 10, 0));
    todos.tick();
    setNow(new Date(2026, 11, 20, 10, 0));
    todos.tick();
    db().todos.remove(gone.id);
    todos.act({ todoId: tax.id, expectedVersion: db().todos.get(tax.id)!.version, action: 'done' });
    const missed = todos.board().missed;
    expect(missed).toEqual([
      { todoId: pill.id, title: '吃药', text: '错过 2 次，最近 12 月 19 日（周六）21:00', important: false, open: true },
      { todoId: tax.id, title: '交税', text: '错过 12 月 17 日（周四）16:00', important: true, open: false },
    ]);
    // 30 天以前的不列
    setNow(new Date(2027, 0, 25, 10, 0));
    expect(todos.board().missed).toEqual([]);
  });
});

describe('待办页上的操作（你本人点的）', () => {
  it('完成、取消、重新打开（没到点的提醒接回去，回执说清楚）', async () => {
    const { todos, mk, fresh } = await setup();
    const t = mk('复诊', {}, new Date(2026, 11, 18, 9, 0));
    expect(todos.act({ todoId: t.id, expectedVersion: t.version, action: 'done' }).receipt).toBe('好，「复诊」标成完成了；提醒也停了。');
    expect(db().todos.triggersOf(t.id)[0]!.nextFireAt).toBeNull();
    expect(() => todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'cancel' })).toThrow('这条已经了结了，先重新打开');
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'reopen' }).receipt).toBe('好，「复诊」重新打开了。提醒接着：下次 12 月 18 日（周五）09:00。');
    expect(fresh(t.id)).toMatchObject({ status: 'todo', doneAt: null });
    expect(db().todos.triggersOf(t.id)[0]!.nextFireAt).toBe(new Date(2026, 11, 18, 9, 0).toISOString());
    expect(() => todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'reopen' })).toThrow('这条还没了结');
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'cancel' }).receipt).toBe('好，「复诊」取消了；提醒也停了。');
  });

  it('重新打开：提醒时间已经过了的不接回，回执说实话；没设过提醒的不提提醒；工具改回待办走同一个方法', async () => {
    const { todos, mk, fresh, setNow } = await setup();
    const t = mk('复诊', {}, new Date(2026, 11, 18, 9, 0));
    const bare = mk('买牛奶');
    todos.act({ todoId: t.id, expectedVersion: t.version, action: 'done' });
    todos.act({ todoId: bare.id, expectedVersion: bare.version, action: 'done' });
    setNow(new Date(2026, 11, 18, 10, 0));
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'reopen' }).receipt).toBe('好，「复诊」重新打开了。原来的提醒时间已经过了，没有接回。');
    expect(db().todos.triggersOf(t.id)[0]!.nextFireAt).toBeNull();
    expect(todos.act({ todoId: bare.id, expectedVersion: fresh(bare.id).version, action: 'reopen' }).receipt).toBe('好，「买牛奶」重新打开了。');
    // 工具：他本人那一轮改回待办，周期提醒从下一次接着算
    const daily = db().todos.create({ workspaceId: t.workspaceId, title: '吃药', source: 'desk' }, { kind: 'recurring', fireAt: null, rule: { every: 'day', at: '21:00' }, nextFireAt: new Date(2026, 11, 18, 21, 0).toISOString() }).record;
    todos.act({ todoId: daily.id, expectedVersion: daily.version, action: 'cancel' });
    const r = todos.toolUpdate({ id: daily.id, version: fresh(daily.id).version, status: 'todo' }, { mayEdit: true, mayConfirm: true }, null);
    expect(r).toMatchObject({ applied: true, receipt: '改好了：「吃药」，待办，下次 12 月 18 日（周五）21:00 提醒。' });
  });

  it('周期提醒没有完成，只有停掉（= 取消）', async () => {
    const { todos, daily, fresh } = await setup();
    const t = daily('吃药');
    expect(() => todos.act({ todoId: t.id, expectedVersion: t.version, action: 'done' })).toThrow('「吃药」是每天 21:00 的周期提醒，没有完成；不用再提醒就点「停掉」');
    expect(fresh(t.id).status).toBe('todo');
    // 这次做了：和对话里「吃药做完了」一样，跳过今天这次
    expect(todos.act({ todoId: t.id, expectedVersion: t.version, action: 'done_once' }).receipt).toBe('好，「吃药」今天这次不提醒了，下次 12 月 18 日（周五）21:00 照常提醒。要整个停掉就说一声。');
    expect(todos.board().today.find((x) => x.id === t.id)).toBeUndefined();
    expect(todos.board().upcoming.find((x) => x.id === t.id)).toMatchObject({ occurrenceToday: false });
    // 稍后提醒另记一次，周期那条不动
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'snooze', at: '2026-12-17 18:00' }).receipt).toBe('好，「吃药」12 月 17 日（周四）18:00 再提醒你，截止没变。每天 21:00 的周期提醒照旧。');
    expect(db().todos.triggersOf(t.id).find((x) => x.kind === 'recurring')!.nextFireAt).toBe(new Date(2026, 11, 18, 21, 0).toISOString());
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'cancel' }).receipt).toBe('好，「吃药」停掉了，以后不再提醒。');
    expect(fresh(t.id).status).toBe('cancelled');
    expect(db().todos.triggersOf(t.id).map((x) => x.nextFireAt)).toEqual([null, null]);
  });

  it('等你确认：确认完成就是完成；还没好放回今天，关联的任务留着；别的状态不收还没好', async () => {
    const { todos, mk, fresh, project } = await setup();
    const task = db().tasks.createTask({ workspaceId: project.id, title: '整理体检报告', goal: '整理体检报告', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'key-confirm' }).record.task;
    const t = mk('看体检报告', { linkedTaskId: task.id });
    db().todos.update(t.id, t.version, { status: 'waiting_confirm' });
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'not_yet' }).receipt).toBe('好，「看体检报告」放回今天的单子了。要再交办，在「更多」里。');
    expect(fresh(t.id)).toMatchObject({ status: 'todo', linkedTaskId: task.id });
    expect(todos.board().today.map((x) => x.id)).toContain(t.id);
    expect(() => todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'not_yet' })).toThrow('「看体检报告」不在等你确认');
  });

  it('稍后提醒、推到哪天、暂缓、置顶；过去的时刻和日子不收；版本不对不改', async () => {
    const { todos, mk, fresh } = await setup();
    const t = mk('写周报', { plannedOn: '2026-12-17', dueAt: new Date(2026, 11, 19, 18, 0).toISOString() });
    expect(() => todos.act({ todoId: t.id, expectedVersion: t.version, action: 'snooze', at: '2026-12-17 14:00' })).toThrow('提醒时间 2026-12-17 14:00 已经过了');
    expect(todos.act({ todoId: t.id, expectedVersion: t.version, action: 'snooze', at: '2026-12-17 20:00' }).receipt).toBe('好，「写周报」12 月 17 日（周四）20:00 再提醒你，截止还是 12 月 19 日（周六）18:00。');
    expect(() => todos.act({ todoId: t.id, expectedVersion: t.version, action: 'postpone', to: '2026-12-16' })).toThrow('12 月 16 日（周三）已经过了');
    expect(todos.act({ todoId: t.id, expectedVersion: t.version, action: 'postpone', to: '2026-12-18' }).receipt).toBe('好，「写周报」从 12 月 17 日（周四）推到 12 月 18 日（周五），截止还是 12 月 19 日（周六）18:00。提醒跟着改到 12 月 18 日（周五）20:00。');
    expect(() => todos.act({ todoId: t.id, expectedVersion: t.version, action: 'pin' })).toThrow('这条待办刚被改过');
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'pin' }).receipt).toBe('好，「写周报」置顶了。它延期到 12 月 18 日（周五），到那天排最前。');
    // 推到明天的延期不进今天（今天这一份的规则不因置顶变）
    expect(todos.board().upcoming[0]).toMatchObject({ title: '写周报', pinned: true, statusText: '延期' });
    const milk = mk('买牛奶');
    expect(todos.act({ todoId: milk.id, expectedVersion: milk.version, action: 'pin' }).receipt).toBe('好，「买牛奶」置顶了，排到今天最前。');
    todos.act({ todoId: milk.id, expectedVersion: fresh(milk.id).version, action: 'unpin' });
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'unpin' }).receipt).toBe('好，「写周报」不再置顶。');
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'pause' }).receipt).toBe('好，「写周报」先暂缓，截止还是 12 月 19 日（周六）18:00。提醒还在：12 月 18 日（周五）20:00。');
    expect(fresh(t.id)).toMatchObject({ status: 'postponed', plannedOn: null, postponedFrom: '2026-12-18', pinnedRank: null });
  });
});

describe('快速输入（零模型）', () => {
  it('「提醒我…」「记一下…」照对话里的认法；只写一件事的按记一下；时间认不准的不记', async () => {
    const { todos, personal } = await setup();
    expect(todos.add('提醒我明天下午三点开会')).toEqual({ added: true, receipt: '记下了：开会，12 月 18 日（周五）15:00 提醒你（记在个人待办）。' });
    expect(todos.add('买牛奶')).toEqual({ added: true, receipt: '记下了：买牛奶（记在个人待办）。' });
    expect(todos.add('下周五前后提醒我交报告')).toMatchObject({ added: false });
    // 只管记新的：改已有的说法不记
    for (const text of ['买牛奶做完了', '买牛奶推到明天', '买牛奶先暂缓', '今天先做什么']) expect(todos.add(text), text).toEqual({ added: false, receipt: '这里只记新的。要改已有的，点那条上的按钮，或在对话里说。' });
    expect(db().todos.allOpen().map((t) => [t.title, t.workspaceId, t.source])).toEqual([
      ['开会', personal.id, 'desk'],
      ['买牛奶', personal.id, 'desk'],
    ]);
  });
});

describe('交办', () => {
  it('在项目里起任务、记下关联、改成进行中；还在做的不再交办；失败了能重新交办，页面上标出结局', async () => {
    const { todos, mk, project, personal, fresh, startTask, started } = await setup();
    const t = mk('首页改版', { note: '先改导航' });
    await expect(todos.delegate({ todoId: t.id, expectedVersion: t.version, workspaceId: personal.id, goal: '首页改版', idempotencyKey: 'key-0001' }, startTask)).rejects.toThrow('只能交办到项目');
    const r = await todos.delegate({ todoId: t.id, expectedVersion: t.version, workspaceId: project.id, goal: '首页改版：先改导航', idempotencyKey: 'key-0001' }, startTask);
    expect(r.receipt).toBe('交给项目「官网改版」了：任务「首页改版：先改导航」。做成了这条进「等你确认」，由你点完成。');
    expect(started).toEqual([{ rootPath: 'D:/site', goal: '首页改版：先改导航' }]);
    expect(fresh(t.id)).toMatchObject({ status: 'doing', linkedTaskId: r.taskId });
    // 任务页反查（只给桌面任务页）
    expect(todos.ofTask(r.taskId)).toEqual([{ id: t.id, title: '首页改版', statusText: '进行中' }]);
    expect(todos.board().today.find((x) => x.id === t.id)!.task).toMatchObject({ id: r.taskId, text: '进行中', attention: false });
    await expect(todos.delegate({ todoId: t.id, expectedVersion: fresh(t.id).version, workspaceId: project.id, goal: '再来', idempotencyKey: 'key-0002' }, startTask)).rejects.toThrow('已经交办了：任务「首页改版：先改导航」还在做');

    const task = db().tasks.getTask(r.taskId)!;
    const running = db().tasks.transitionTask(task.id, task.version, 'running').record;
    db().tasks.transitionTask(task.id, running.version, 'failed', '测试');
    expect(todos.board().today.find((x) => x.id === t.id)!.task).toMatchObject({ text: '失败了，等你定', attention: true });
    expect(fresh(t.id).status).toBe('doing');
    const again = await todos.delegate({ todoId: t.id, expectedVersion: fresh(t.id).version, workspaceId: project.id, goal: '首页改版，换个做法', idempotencyKey: 'key-0003' }, startTask);
    expect(fresh(t.id).linkedTaskId).toBe(again.taskId);
  });
});

describe('监督复审 718d013', () => {
  const succeeded = (taskId: string): PersistentEvent => ({ seq: 1, aggregateId: taskId, type: 'task.status_changed', payload: { from: 'running', to: 'succeeded' }, schemaVersion: 1, occurredAt: '' }) as unknown as PersistentEvent;

  it('2 快速输入：对不上已有待办的完整「提醒我 / 记一下」照新的记；对得上的不记；光一句像改已有的又对不上不猜；「记一下」三个字不记成一条；太长的说太长', async () => {
    const { todos, mk } = await setup();
    mk('买牛奶');
    expect(todos.add('提醒我明天下午三点把报告做完')).toEqual({ added: true, receipt: '记下了：把报告做完，12 月 18 日（周五）15:00 提醒你（记在个人待办）。' });
    expect(todos.add('记一下把报告做完')).toMatchObject({ added: true });
    expect(todos.add('买牛奶做完了')).toEqual({ added: false, receipt: '这里只记新的。要改已有的，点那条上的按钮，或在对话里说。' });
    expect(todos.add('完成季度总结')).toEqual({ added: false, receipt: '没找到这条待办。要记成新的，前面加「记一下」。' });
    expect(todos.add('记一下')).toEqual({ added: false, receipt: '没认出来，没记。写成「提醒我 + 时间 + 事」或「记一下 + 事」。' });
    expect(db().todos.allOpen().map((t) => t.title).sort()).toEqual(['买牛奶', '把报告做完', '把报告做完'].sort());
    const long = CommandArgs['todo.add'].safeParse({ text: '字'.repeat(201) });
    expect(long.success ? null : long.error.issues[0]!.message).toBe('太长了：一条待办最多 200 字');
  });

  it('3 工具重新打开只认他本人那一轮：不是就不改、问他；是就打开并接回提醒（监督 12-18 定）', async () => {
    const { todos, daily, fresh } = await setup();
    const t = daily('喝水');
    todos.act({ todoId: t.id, expectedVersion: t.version, action: 'cancel' });
    const before = fresh(t.id);
    const r = todos.toolUpdate({ id: t.id, version: before.version, status: 'todo' }, { mayEdit: true, mayConfirm: false }, null);
    expect(r).toMatchObject({ applied: false, ask: '「喝水」已经了结了。要重新打开吗？' });
    expect(fresh(t.id)).toMatchObject({ status: 'cancelled', version: before.version });
    expect(db().todos.triggersOf(t.id)[0]!.nextFireAt).toBeNull();
    const ok = todos.toolUpdate({ id: t.id, version: before.version, status: 'todo' }, { mayEdit: true, mayConfirm: true }, null);
    expect(ok).toMatchObject({ applied: true, receipt: '改好了：「喝水」，待办，下次 12 月 17 日（周四）21:00 提醒。' });
    expect(db().todos.triggersOf(t.id)[0]!.nextFireAt).toBe(new Date(2026, 11, 17, 21, 0).toISOString());
  });

  it('4 带周期提醒的交办：任务做成永远不标完成；不用验收的回到待办，要验收的进等你确认，确认完成 = 这次确认了，提醒照旧', async () => {
    const { todos, fresh, project, personal } = await setup();
    const task = (key: string) => db().tasks.createTask({ workspaceId: project.id, title: key, goal: key, role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: key }).record.task;
    const rule = { every: 'day' as const, at: '21:00' };
    const next = new Date(2026, 11, 17, 21, 0).toISOString();
    const mkDaily = (title: string, taskId: string, needsConfirm: boolean) =>
      db().todos.create({ workspaceId: personal.id, title, source: 'desk', linkedTaskId: taskId, needsConfirm }, { kind: 'recurring', fireAt: null, rule, nextFireAt: next }).record;
    const t1 = task('key-daily-1');
    const t2 = task('key-daily-2');
    const plain = mkDaily('整理日报', t1.id, false);
    const checked = mkDaily('核对日报', t2.id, true);
    todos.onEvents([succeeded(t1.id), succeeded(t2.id)]);
    expect(fresh(plain.id).status).toBe('todo');
    expect(fresh(checked.id).status).toBe('waiting_confirm');
    expect(db().todos.triggersOf(plain.id)[0]!.nextFireAt).toBe(next);
    expect(todos.act({ todoId: checked.id, expectedVersion: fresh(checked.id).version, action: 'done' }).receipt).toBe('好，「核对日报」这次确认了，回到待办；每天 21:00 的提醒照旧，下次 12 月 17 日（周四）21:00。');
    expect(fresh(checked.id).status).toBe('todo');
    expect(db().todos.triggersOf(checked.id)[0]!.nextFireAt).toBe(next);
  });

  it('5 重新打开按稍后提醒改过的时刻接回；响过以后又稍后提醒的也接回', async () => {
    const { todos, mk, fresh, setNow } = await setup();
    const t = mk('交报告', {}, new Date(2026, 11, 17, 19, 0));
    todos.act({ todoId: t.id, expectedVersion: t.version, action: 'snooze', at: '2026-12-18 09:00' });
    todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'done' });
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'reopen' }).receipt).toBe('好，「交报告」重新打开了。提醒接着：下次 12 月 18 日（周五）09:00。');
    // 响过以后又点了稍后提醒
    const u = mk('回电话', {}, new Date(2026, 11, 17, 16, 0));
    setNow(new Date(2026, 11, 17, 16, 0));
    todos.tick();
    expect(db().todos.triggersOf(u.id)[0]!.lastFiredAt).not.toBeNull();
    todos.act({ todoId: u.id, expectedVersion: fresh(u.id).version, action: 'snooze', at: '2026-12-17 20:00' });
    todos.act({ todoId: u.id, expectedVersion: fresh(u.id).version, action: 'done' });
    expect(todos.act({ todoId: u.id, expectedVersion: fresh(u.id).version, action: 'reopen' }).receipt).toBe('好，「回电话」重新打开了。提醒接着：下次 12 月 17 日（周四）20:00。');
  });

  it('6 还没好的回执按实际落在哪写', async () => {
    const { todos, mk, fresh } = await setup();
    const t = mk('订机票', { plannedOn: '2026-12-22' });
    db().todos.update(t.id, t.version, { status: 'waiting_confirm' });
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'not_yet' }).receipt).toBe('好，「订机票」放回去了，排在 12 月 22 日（周二）。要再交办，在「更多」里。');
    expect(todos.board().upcoming.map((x) => x.id)).toContain(t.id);
  });
});

describe('监督 12-18 复审 0bddd95', () => {
  it('3 项目页「这个项目的待办」：只列这个项目没了结的；今天的在前带依据，其余按最早的日子；个人空间的、了结的不列', async () => {
    const { todos, project, personal } = await setup();
    const mkp = (ws: string, title: string, extra: Partial<TodoRecord> = {}) => db().todos.create({ workspaceId: ws, title, source: 'desk', ...extra }, null).record;
    mkp(project.id, '发版说明', { dueAt: new Date(2026, 11, 17, 18, 0).toISOString() });
    mkp(project.id, '晚些的', { plannedOn: '2026-12-22' });
    mkp(project.id, '早些的', { plannedOn: '2026-12-19' });
    const done = mkp(project.id, '做完的');
    db().todos.update(done.id, done.version, { status: 'done' });
    mkp(personal.id, '私事', { dueAt: new Date(2026, 11, 17, 18, 0).toISOString() });
    const r = todos.ofProject(project.id);
    expect(r.today.map((t) => [t.title, t.reasons])).toEqual([['发版说明', ['今天截止']]]);
    expect(r.rest.map((t) => t.title)).toEqual(['早些的', '晚些的']);
  });
});

describe('待办了结时它还压着的提醒（监督审 1cbaa19 L3）', () => {
  it('做完、取消：投递记录里它的提醒标成已解决，不再进摘要「到点的提醒」那行', async () => {
    const { todos, mk } = await setup();
    const at = new Date(2026, 11, 17, 14, 0);
    const done = mk('交周报', {}, at);
    const kept = mk('买牛奶', {}, at);
    const key = (id: string) => `todo:${db().todos.triggersOf(id)[0]!.id}:${at.toISOString()}`;
    for (const t of [done, kept]) {
      db().focus.track({ matterKey: key(t.id), class: 'result', workspaceId: t.workspaceId, taskId: null, sessionId: null, title: t.title });
      db().focus.markHeld(key(t.id));
    }
    todos.act({ todoId: done.id, expectedVersion: done.version, action: 'done' });
    expect(db().focus.delivery(key(done.id))!.resolvedAt).not.toBeNull();
    expect(db().focus.delivery(key(kept.id))!.resolvedAt).toBeNull();
  });
});
