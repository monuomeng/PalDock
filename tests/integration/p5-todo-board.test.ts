/**
 * P5 第一片（离线）：桌面待办页。四栏和「等你确认」、错过的提醒、页面上的操作、快速输入、交办。
 * 真实存储 + TodoService；时间由测试控制，投递不接（这里只看页面要的数据和操作）。
 */
import { TodoService } from '@paldock/application';
import type { TodoRecord } from '@paldock/contracts';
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
  it('今天按宿主的次序和依据；等你确认另列；接下来按最早的日子排；暂缓的没定日期；了结的进已完成', async () => {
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
    expect(board.now).toBe('2026-12-17（周四）15:00，本机时间');
    // 后两条建的时刻相同，谁先谁后不定
    expect(board.today.slice(0, 2).map((t) => [t.title, t.reasons.join('，')])).toEqual([
      ['交季度报告', '明天截止，标了重要'],
      ['吃药', '今天 21:00 提醒'],
    ]);
    expect(board.today.slice(2).map((t) => t.title).sort()).toEqual(['买牛奶', '首页文案定稿'].sort());
    expect(board.today.find((t) => t.title === '吃药')).toMatchObject({ repeatText: '每天 21:00', remindText: '12 月 17 日（周四）21:00' });
    expect(board.today.find((t) => t.title === '首页文案定稿')!.project).toBe('官网改版');
    expect(board.confirm.map((t) => [t.title, t.statusText])).toEqual([['看体检报告', '等你确认']]);
    expect(board.upcoming.map((t) => [t.title, t.plannedText ?? t.remindText])).toEqual([
      ['交房租', '12 月 20 日（周日）09:00'],
      ['订机票', '12 月 22 日（周二）'],
    ]);
    expect(board.undated.map((t) => [t.title, t.statusText])).toEqual([['学吉他', '延期']]);
    expect(board.closed.map((t) => [t.title, t.closedText])).toEqual([['寄快递', '12 月 17 日（周四）15:00 完成']]);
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
  it('完成、取消、重新打开（提醒不恢复，回执说清楚）', async () => {
    const { todos, mk, fresh } = await setup();
    const t = mk('复诊', {}, new Date(2026, 11, 18, 9, 0));
    expect(todos.act({ todoId: t.id, expectedVersion: t.version, action: 'done' }).receipt).toBe('好，「复诊」标成完成了；提醒也停了。');
    expect(db().todos.triggersOf(t.id)[0]!.nextFireAt).toBeNull();
    expect(() => todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'cancel' })).toThrow('这条已经了结了，先重新打开');
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'reopen' }).receipt).toBe('好，「复诊」重新打开了。原来的提醒没恢复，要提醒就点「稍后提醒」设一个。');
    expect(fresh(t.id)).toMatchObject({ status: 'todo', doneAt: null });
    expect(db().todos.triggersOf(t.id)[0]!.nextFireAt).toBeNull();
    expect(() => todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'reopen' })).toThrow('这条还没了结');
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'cancel' }).receipt).toBe('好，「复诊」取消了；提醒也停了。');
  });

  it('周期提醒没有完成，只有停掉（= 取消）', async () => {
    const { todos, daily, fresh } = await setup();
    const t = daily('吃药');
    expect(() => todos.act({ todoId: t.id, expectedVersion: t.version, action: 'done' })).toThrow('「吃药」是每天 21:00 的周期提醒，没有完成；不用再提醒就点「停掉」');
    expect(fresh(t.id).status).toBe('todo');
    expect(todos.act({ todoId: t.id, expectedVersion: t.version, action: 'cancel' }).receipt).toBe('好，「吃药」停掉了，以后不再提醒。');
    expect(fresh(t.id).status).toBe('cancelled');
    expect(db().todos.triggersOf(t.id)[0]!.nextFireAt).toBeNull();
  });

  it('稍后提醒、推到哪天、暂缓、置顶；过去的时刻和日子不收；版本不对不改', async () => {
    const { todos, mk, fresh } = await setup();
    const t = mk('写周报', { plannedOn: '2026-12-17', dueAt: new Date(2026, 11, 19, 18, 0).toISOString() });
    expect(() => todos.act({ todoId: t.id, expectedVersion: t.version, action: 'snooze', at: '2026-12-17 14:00' })).toThrow('提醒时间 2026-12-17 14:00 已经过了');
    expect(todos.act({ todoId: t.id, expectedVersion: t.version, action: 'snooze', at: '2026-12-17 20:00' }).receipt).toBe('好，「写周报」12 月 17 日（周四）20:00 再提醒你，截止还是 12 月 19 日（周六）18:00。');
    expect(() => todos.act({ todoId: t.id, expectedVersion: t.version, action: 'postpone', to: '2026-12-16' })).toThrow('12 月 16 日（周三）已经过了');
    expect(todos.act({ todoId: t.id, expectedVersion: t.version, action: 'postpone', to: '2026-12-18' }).receipt).toBe('好，「写周报」从 12 月 17 日（周四）推到 12 月 18 日（周五），截止还是 12 月 19 日（周六）18:00。');
    expect(() => todos.act({ todoId: t.id, expectedVersion: t.version, action: 'pin' })).toThrow('这条待办刚被改过');
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'pin' }).receipt).toBe('好，「写周报」置顶了。');
    // 推到明天的延期不进今天（今天这一份的规则不因置顶变）
    expect(todos.board().upcoming[0]).toMatchObject({ title: '写周报', pinned: true, statusText: '延期' });
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'unpin' }).receipt).toBe('好，「写周报」不再置顶。');
    expect(todos.act({ todoId: t.id, expectedVersion: fresh(t.id).version, action: 'pause' }).receipt).toBe('好，「写周报」先暂缓，截止还是 12 月 19 日（周六）18:00。提醒还在：12 月 17 日（周四）20:00。');
    expect(fresh(t.id)).toMatchObject({ status: 'postponed', plannedOn: null, postponedFrom: '2026-12-18', pinnedRank: null });
  });
});

describe('快速输入（零模型）', () => {
  it('「提醒我…」「记一下…」照对话里的认法；只写一件事的按记一下；时间认不准的不记', async () => {
    const { todos, personal } = await setup();
    expect(todos.add('提醒我明天下午三点开会')).toEqual({ added: true, receipt: '记下了：开会，12 月 18 日（周五）15:00 提醒你（记在个人待办）。' });
    expect(todos.add('买牛奶')).toEqual({ added: true, receipt: '记下了：买牛奶（记在个人待办）。' });
    expect(todos.add('下周五前后提醒我交报告')).toMatchObject({ added: false });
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
