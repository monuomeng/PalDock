/**
 * 群里 @ 成员（AU-09 第 3 条 3a、3b）：投递记录先落盘再发；成员这一步正在跑就插话，回执落到三态和说明行；
 * 送达未知不自动重发，「再发一次」新开一行、「不发了」记未送达；没有在跑的 Run 先排着，Run 开好了再投；叫停的任务里排着的都记未投递。
 * 3b：这一步没有在跑时开一轮只读的答复轮（续用原来的会话），最后的回复署名记进任务群、不推外部渠道；还没开工的开工时带上。
 * 离线，模拟执行器（插话的回执由测试代它给），真实 git 仓库。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CARRIED_NOTE, ChannelNotifier, CoordinatorService, McpGateway, MentionService, RunSupervisor, setCoordinatorEval, TaskService } from '@paldock/application';
import type { PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent, SteerAck, TurnCheck } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

interface FakeRun {
  request: RunStartRequest;
  emit(event: RuntimeEvent): void;
  steered: { id: string; text: string }[];
}

/** 名字决定插话方式（codex 走 steer，claude 走 append）；ack 是这次插话执行器怎么回。 */
class FakeRuntime implements RuntimeAdapter {
  readonly runs: FakeRun[] = [];
  ack: SteerAck = 'handed';
  /** 插话一直不回（模拟发出去以后 PalDock 退出，记录停在发送中）。 */
  hold = false;
  /** 插话时顺带发的回报（Codex 同一轮采纳时先报 handled）。 */
  onSteer: ((run: FakeRun, id: string) => void) | undefined;
  /** 设了就等它放行才退出（dispose 不返回，模拟打断后核实不了退出）。 */
  disposeGate: Promise<void> | undefined;
  /** 不回原生会话编号（模拟续不上的会话）。 */
  noThread = false;
  /** 设了就等它放行才开好（模拟执行器还在启动）。 */
  gate: Promise<void> | undefined;
  /**
   * 在 start 返回之前就发的事件（真实执行器会这样：Claude 适配器在 onMessage 里同步发，init 和 result 同一批输出时，
   * 比如立刻失败或马上答完）。按这次 Run 的提示词决定，返回空就照常；skipTurn 时连 turn 也不发（Run 还在启动）。
   */
  atStart: ((request: RunStartRequest) => { events: RuntimeEvent[]; skipTurn?: boolean } | undefined) | undefined;
  constructor(readonly name: string) {}
  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const run: FakeRun = { request, emit: onEvent, steered: [] };
    this.runs.push(run);
    await this.gate;
    if (!this.noThread) onEvent({ type: 'thread', threadId: request.resumeThreadId ?? `thr_${request.runId}` });
    const early = this.atStart?.(request);
    if (!early?.skipTurn) onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    for (const event of early?.events ?? []) onEvent(event);
    return {
      respondApproval: () => {},
      cancel: async () => onEvent({ type: 'interrupted' }),
      dispose: async () => this.disposeGate,
      steer: async (id: string, text: string) => {
        run.steered.push({ id, text });
        this.onSteer?.(run, id);
        return this.hold ? new Promise<SteerAck>(() => {}) : this.ack;
      },
    };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

let root: string;
let repo: string;
let store: Store;
let runtime: FakeRuntime;
let supervisor: RunSupervisor;
let coordinator: CoordinatorService;
let mentions: MentionService;
let tasks: TaskService;
const logs: string[] = [];

async function setup(name: 'claude' | 'codex', limits: { maxConcurrentRuns?: number; exitWaitMs?: number } = {}, replyTimeoutMs?: number) {
  root = mkdtempSync(join(tmpdir(), 'paldock-mention-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  mkdirSync(join(root, 'data'));
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  store = await openStore(':memory:');
  runtime = new FakeRuntime(name);
  const publish = (events: PersistentEvent[]) => {
    coordinator.onEvents(events);
    mentions.onEvents(events);
  };
  const log = (m: string) => logs.push(m);
  supervisor = new RunSupervisor({
    store,
    runtimes: { [name]: runtime },
    dataRoot: join(root, 'data'),
    publish,
    publishEphemeral: () => {},
    log,
    onSteerStatus: (runId, id, status) => mentions.onSteerStatus(runId, id, status),
    startNotes: (run) => mentions.startNotes(run),
    onReplyFinished: (runId, text) => mentions.onReplyFinished(runId, text),
    onRunReleased: (subtaskId) => mentions.onRunReleased(subtaskId),
    fullPrompt: (subtask) => `整份节点提示词：${subtask.goal}`,
    limits,
  });
  coordinator = new CoordinatorService({ store, supervisor, publish, log });
  mentions = new MentionService({ store, supervisor, publish, poke: (s) => coordinator.poke(s), log, ...(replyTimeoutMs ? { replyTimeoutMs } : {}) });
  tasks = new TaskService({ store, supervisor, dataRoot: join(root, 'data'), publish } as ConstructorParameters<typeof TaskService>[0]);
}

beforeEach(() => {
  logs.length = 0;
});

/** 收掉这次 setup 起的东西；可重入：收过的不再收（用例中途自己收了再起一次时，afterEach 不会二次关库、盖住真正的失败）。 */
async function teardown(): Promise<void> {
  setCoordinatorEval(false);
  if (!store) return;
  const [c, sup, st, dir] = [coordinator, supervisor, store, root];
  store = undefined as unknown as Store;
  c?.stop();
  await sup?.stop();
  st.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

afterEach(teardown);

async function until<T>(read: () => T, ok: (v: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（当前 ${JSON.stringify(value)}；日志 ${logs.join(' / ')}）`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 建一个单步任务，等开发那一轮跑起来；返回任务、开发成员、那次 Run。 */
async function running() {
  const detail = await tasks.createTask({ rootPath: repo, goal: '给 README 加一行', idempotencyKey: `t-${Math.random()}` } as Parameters<TaskService['createTask']>[0]);
  const run = await until(() => runtime.runs[0], Boolean, 'Run 开始');
  const subtaskId = detail.subtask!.id;
  await until(() => supervisor.liveRunOf(subtaskId)?.ready, Boolean, '句柄拿到');
  const member = store.members.get(store.runs.getRun(run.request.runId)!.memberId!)!;
  return { taskId: detail.task.id, subtaskId, member, run };
}

/**
 * 第 n 次答复轮。@ 一句话同时会叫醒协调助手（进度唤醒，也用这个模拟执行器），两次 Run 谁先起来不一定：
 * 按 Run 的用途找，不按第几个起来的找（009f972 的 CI 47321539899 就是取到了协调助手那一轮）。
 */
const replyRun = (n: number) => runtime.runs.filter((r) => store.runs.getRun(r.request.runId)?.purpose === 'reply')[n];

let seq = 0;
const say = (taskId: string, memberId: string, text: string, extra: { quotedMessageId?: number } = {}) =>
  mentions.mention({ taskId, memberId, text, idempotencyKey: `key-${++seq}`, ...extra });
const get = (id: string) => store.mentions.get(id)!;

describe('Codex 成员：同一轮插话', () => {
  it('交给同一轮：投递方式 steer，记已送达、这一轮处理了、采用它的 Run；原话记进任务群，协调助手收一条进度唤醒', async () => {
    await setup('codex');
    runtime.onSteer = (run, id) => run.emit({ type: 'steer_status', id, status: 'handled' });
    const { taskId, member, run } = await running();
    const m = say(taskId, member.id, '只改 Telegram');
    await until(() => get(m.id).status, (s) => s === 'delivered', '送达');
    expect(get(m.id)).toMatchObject({ via: 'steer', stage: 'handled', targetRunId: run.request.runId, adoptedRunId: run.request.runId, sentAt: expect.any(String) });
    expect(run.steered).toEqual([{ id: m.id, text: expect.stringContaining('只改 Telegram') }]);
    const message = store.messages.get(get(m.id).messageId!)!;
    expect(message).toMatchObject({ role: 'user', body: expect.stringMatching(/^@\S+ 只改 Telegram$/) });
    expect(store.messages.ofTask(taskId).map((x) => x.id)).toContain(message.id);
    const wakes = store.db.all<{ summary: string }>(`SELECT summary FROM wakes WHERE dedupe_key = ?`, `mention:${m.id}`);
    expect(wakes).toEqual([{ summary: expect.stringContaining('【进度') }]);
    // 同一幂等键再提交返回原来那条，不再发
    expect(mentions.mention({ taskId, memberId: member.id, text: '只改 Telegram', idempotencyKey: `key-${seq}` }).id).toBe(m.id);
    expect(run.steered).toHaveLength(1);
  });

  it('评估开关开着：@ 那次不单开一轮协调助手，唤醒记成只记进度；任务群里的消息和关着时一样（对照）', async () => {
    const isCoordinatorRun = (r: FakeRun) => store.tasks.getTask(store.tasks.getSubtask(store.runs.getRun(r.request.runId)!.subtaskId)!.taskId)?.kind === 'conversation';
    const mentionOnce = async (on: boolean) => {
      setCoordinatorEval(on);
      await setup('codex');
      runtime.onSteer = (run, id) => run.emit({ type: 'steer_status', id, status: 'handled' });
      const { taskId, member } = await running();
      const m = say(taskId, member.id, '这份报告的数据从哪张表来？');
      await until(() => get(m.id).status, (s) => s === 'delivered', '送达');
      const wake = () => store.db.get<{ sessionId: string; status: string; note: string | null; handling: string | null }>(`SELECT session_id AS sessionId, status, note, handling FROM wakes WHERE dedupe_key = ?`, `mention:${m.id}`)!;
      if (on) {
        // 唤醒和 @ 在同一个事务里就记成了 dropped。协调助手只从待处理的唤醒开轮（pump 取 nextPendingWake，开轮前先把它改成 running），
        // 所以这个会话没有待处理、也没有在跑的唤醒时，就不会再为它开轮：查库就够，不用等一段时间看会不会起来
        expect(wake()).toMatchObject({ status: 'dropped', note: CARRIED_NOTE, handling: 'kept' });
        expect(store.coordinator.nextPendingWake(wake().sessionId)).toBeUndefined();
        expect(store.coordinator.runningWake(wake().sessionId)).toBeUndefined();
      } else await until(() => runtime.runs.filter(isCoordinatorRun).length, (n) => n === 1, '开关关着：协调助手为 @ 开了一轮');
      const result = { wake: wake().status, coordinatorRuns: runtime.runs.filter(isCoordinatorRun).length, messages: store.messages.ofTask(taskId).map((x) => `${x.role}:${x.body}`) };
      await teardown();
      return result;
    };
    const off = await mentionOnce(false);
    const on = await mentionOnce(true);
    expect(off.wake).not.toBe('dropped');
    expect(on).toEqual({ wake: 'dropped', coordinatorRuns: 0, messages: off.messages });
  });

  it('执行器明确拒绝记未送达；没拿到回执记送达未知；这一轮还没开好（not_sent）放回排队，这一步的 Run 开好时再投', async () => {
    await setup('codex');
    const { taskId, member, run } = await running();
    runtime.ack = 'rejected';
    const rejected = say(taskId, member.id, '一');
    await until(() => get(rejected.id).status, (s) => s === 'undelivered', '拒绝');
    expect(get(rejected.id).reason).toBe('执行器拒绝了这条消息');
    runtime.ack = 'unknown';
    const unknown = say(taskId, member.id, '二');
    await until(() => get(unknown.id).status, (s) => s === 'unknown', '未知');
    expect(get(unknown.id).reason).toContain('不会自动重发');
    runtime.ack = 'not_sent';
    const later = say(taskId, member.id, '三');
    await until(() => get(later.id).status, (s) => s === 'queued', '放回排队');
    expect(get(later.id)).toMatchObject({ targetRunId: null, via: null });
    runtime.ack = 'handed';
    const started = store.db.get<{ seq: number }>(`SELECT seq FROM events WHERE aggregate_id = ? AND type = 'run.status_changed' ORDER BY seq DESC LIMIT 1`, run.request.runId)!;
    mentions.onEvents(store.coordinator.eventsAfterWakeCursor(10_000, 10_000).filter((e) => e.seq === started.seq));
    await until(() => get(later.id).status, (s) => s === 'delivered', '再投');
  });
});

describe('Claude 成员：追加', () => {
  it('写进去记已交给执行器（还没读到），读到、处理了跟着走；这一轮结束还没处理到记送达未知', async () => {
    await setup('claude');
    const { taskId, member, run } = await running();
    const m = say(taskId, member.id, '换个做法');
    await until(() => get(m.id).stage, (s) => s === 'handed', '交给执行器');
    expect(get(m.id)).toMatchObject({ status: 'delivered', via: 'append', adoptedRunId: null });
    run.emit({ type: 'steer_status', id: m.id, status: 'read' });
    expect(get(m.id).stage).toBe('read');
    run.emit({ type: 'steer_status', id: m.id, status: 'handled' });
    expect(get(m.id)).toMatchObject({ stage: 'handled', adoptedRunId: run.request.runId });

    const late = say(taskId, member.id, '再补一句');
    await until(() => get(late.id).stage, (s) => s === 'handed', '交给执行器');
    run.emit({ type: 'steer_status', id: late.id, status: 'unknown' });
    expect(get(late.id)).toMatchObject({ status: 'unknown', reason: expect.stringContaining('还没处理到') });
    // 别的 Run 报的不算
    run.emit({ type: 'steer_status', id: 'men_other', status: 'handled' });
  });

  it('送达未知：「再发一次」新开一行指向原来那条，照常投递；「不发了」记未送达；已送达的不能再发', async () => {
    await setup('claude');
    const { taskId, member } = await running();
    runtime.ack = 'unknown';
    const m = say(taskId, member.id, '先停一下');
    await until(() => get(m.id).status, (s) => s === 'unknown', '未知');
    runtime.ack = 'handed';
    const again = mentions.resend(m.id, 'resend-1');
    expect(again).toMatchObject({ resendOf: m.id, body: '先停一下', status: 'queued' });
    expect(mentions.resend(m.id, 'resend-1').id).toBe(again.id);
    await until(() => get(again.id).status, (s) => s === 'delivered', '再发送达');
    expect(() => mentions.resend(again.id, 'resend-2')).toThrow(/还在投递或已经送达/);

    runtime.ack = 'unknown';
    const other = say(taskId, member.id, '算了');
    await until(() => get(other.id).status, (s) => s === 'unknown', '未知');
    expect(mentions.drop(other.id)).toMatchObject({ status: 'undelivered', reason: '你选了不发了' });
    expect(() => mentions.drop(other.id)).toThrow(/已经送达或已经放弃/);
  });
});

describe('排队、叫停、拒绝', () => {
  it('执行器还在启动：先排着，说明行写刚开始；任务叫停后排着的记未投递，之后再 @ 直接拒绝', async () => {
    await setup('claude');
    let open!: () => void;
    runtime.gate = new Promise((r) => (open = r));
    const detail = await tasks.createTask({ rootPath: repo, goal: '给 README 加一行', idempotencyKey: 'starting' } as Parameters<TaskService['createTask']>[0]);
    const taskId = detail.task.id;
    const run = await until(() => runtime.runs[0], Boolean, 'Run 开始');
    const member = store.members.get(store.runs.getRun(run.request.runId)!.memberId!)!;
    const m = say(taskId, member.id, '还有一处');
    expect(get(m.id)).toMatchObject({ status: 'queued', targetRunId: null, reason: '它这一轮刚开始，准备好就交给它' });
    mentions.onEvents(store.transaction(() => store.tasks.requestStop(taskId, 'desktop')));
    expect(get(m.id)).toMatchObject({ status: 'undelivered', reason: '任务已叫停' });
    expect(() => say(taskId, member.id, '再说一句')).toThrow(/任务已叫停/);
    open();
  });

  it('成员和任务对不上、@ 协调助手、引用的消息不存在：各有原因', async () => {
    await setup('claude');
    const first = await running();
    const other = store.members.create(first.taskId, 'developer');
    const { record } = store.tasks.createTask({ workspaceId: store.tasks.getTask(first.taskId)!.workspaceId, title: 'x', goal: 'x', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'other-task' });
    expect(() => say(record.task.id, other.id, '你好')).toThrow(/这个任务里没有这个成员/);
    const coordinatorMember = store.members.ensureRole(first.taskId, 'coordinator');
    expect(() => say(first.taskId, coordinatorMember.id, '你好')).toThrow(/协调助手不用 @/);
    expect(() => say(first.taskId, first.member.id, '你好', { quotedMessageId: 999_999 })).toThrow(/引用的消息不在这个任务群里/);
    // 别的任务群里的消息、和任务无关的对话消息都不能引用（原文会发给成员）
    const elsewhere = say(first.taskId, first.member.id, '本任务里的一句');
    const session = store.messages.get(get(elsewhere.id).messageId!)!.sessionId;
    const foreign = store.messages.append(session, 'user', '别的任务的话', null, null, null, null, record.task.id).record;
    const loose = store.messages.append(session, 'user', '没挂任务的话').record;
    for (const id of [foreign.id, loose.id]) expect(() => say(first.taskId, first.member.id, '你好', { quotedMessageId: id }), String(id)).toThrow(/引用的消息不在这个任务群里/);
    // 本任务群里的可以
    expect(say(first.taskId, first.member.id, '你好', { quotedMessageId: get(elsewhere.id).messageId! }).quotedMessageId).toBe(get(elsewhere.id).messageId);
  });
});

describe('重启后核对停在发送中的（AU-09 第 4 条）', () => {
  /** 换一个只会核对会话记录的监管器，按投递编号回 checkTurn 的结果，模拟重启后的服务。 */
  function restarted(checks: Record<string, TurnCheck['status']>) {
    const asked: string[] = [];
    const adapter = { checkTurn: async (_thread: string, id: string) => (asked.push(id), { status: checks[id] ?? 'not_found' }) as TurnCheck };
    const fake = {
      liveRunOf: () => undefined,
      queuedPurpose: () => undefined,
      enqueue: () => {},
      replyThread: () => undefined,
      cancel: () => false,
      correct: () => false,
      steer: async () => 'not_sent' as const,
      adapter: () => adapter as unknown as RuntimeAdapter,
    };
    return { asked, service: new MentionService({ store, supervisor: fake, publish: () => {}, poke: () => {}, log: (m) => logs.push(m) }) };
  }

  it('Claude：会话记录里找到了记已读到，后面已经有答复记处理了，没找到记送达未知；都不重发', async () => {
    await setup('claude');
    runtime.hold = true;
    const { taskId, member, run } = await running();
    const [a, b, c] = ['日志写到 logs', '进程名改一下', '不用重启'].map((t) => say(taskId, member.id, t));
    await until(() => [a, b, c].map((m) => get(m!.id).status), (s) => s.every((x) => x === 'sending'), '都停在发送中');
    const { asked, service } = restarted({ [a!.id]: 'completed', [b!.id]: 'in_progress' });
    await service.recoverSending();
    expect(asked.sort()).toEqual([a!.id, b!.id, c!.id].sort());
    expect(get(a!.id)).toMatchObject({ status: 'delivered', stage: 'handled', adoptedRunId: run.request.runId });
    expect(get(b!.id)).toMatchObject({ status: 'delivered', stage: 'read' });
    expect(get(c!.id)).toMatchObject({ status: 'unknown', reason: expect.stringContaining('重启时这条还在发送中') });
    expect(run.steered).toHaveLength(3);
  });

  it('Codex：没有可查的记录，一律记送达未知，不去核对', async () => {
    await setup('codex');
    runtime.hold = true;
    const { taskId, member } = await running();
    const m = say(taskId, member.id, '只改 Telegram');
    await until(() => get(m.id).status, (s) => s === 'sending', '停在发送中');
    const { asked, service } = restarted({ [m.id]: 'completed' });
    await service.recoverSending();
    expect(asked).toEqual([]);
    expect(get(m.id)).toMatchObject({ status: 'unknown', reason: expect.stringContaining('不会自动重发') });
  });
});

describe('答复轮（AU-09 3b）', () => {
  /** 单步任务跑完一轮（进待验收），返回任务、成员、那次 Run。 */
  async function finished(name: 'claude' | 'codex' = 'claude') {
    await setup(name);
    const first = await running();
    first.run.emit({ type: 'completed', finalMessage: '做完了' });
    await until(() => supervisor.liveRunOf(first.subtaskId), (r) => r === undefined, '这一轮结束');
    return first;
  }
  const status = (subtaskId: string) => store.tasks.getSubtask(subtaskId)!.status;

  it('这一步没有在跑：续用原来的会话开一轮只读答复；最后的回复署成员名记进任务群，@ 记处理了并挂上这条消息；不动节点、不占尝试次数', async () => {
    const { taskId, subtaskId, member, run } = await finished();
    const before = status(subtaskId);
    const m = say(taskId, member.id, '为什么改了 README');
    const reply = await until(() => replyRun(0), Boolean, '答复轮开始');
    expect(reply.request).toMatchObject({ resumeThreadId: `thr_${run.request.runId}`, readOnly: true });
    expect(reply.request.prompt).toContain('这是答复轮');
    expect(reply.request.prompt).toContain('为什么改了 README');
    expect(reply.request.prompt).toContain('署你的名记进任务群');
    expect(store.runs.getRun(reply.request.runId)).toMatchObject({ purpose: 'reply', memberId: member.id });
    expect(store.runs.getRun(reply.request.runId)!.attempt).toBeLessThan(0);
    await until(() => get(m.id).status, (s) => s === 'delivered', '开起来记已读到');
    expect(get(m.id)).toMatchObject({ via: 'turn_start', stage: 'read', targetRunId: reply.request.runId, reason: '新开了一轮答复（续用它原来的会话）' });

    await until(() => [...supervisor['live'].values()].some((l: { run: { id: string }; handle?: unknown }) => l.run.id === reply.request.runId && l.handle), Boolean, '执行器开好');
    reply.emit({ type: 'completed', finalMessage: '因为任务要求加一行说明。' });
    await until(() => get(m.id).stage, (s) => s === 'handled', '答复了');
    const answer = store.messages.get(get(m.id).replyMessageId!)!;
    expect(answer).toMatchObject({ role: 'assistant', body: '因为任务要求加一行说明。', speaker: `member:${member.id}`, taskId, runId: reply.request.runId });
    expect(get(m.id)).toMatchObject({ status: 'delivered', adoptedRunId: reply.request.runId });
    expect(status(subtaskId)).toBe(before);
    expect(store.runs.latestRun(subtaskId)!.id).toBe(run.request.runId);
    // 不唤醒协调助手：只有 @ 那一条进度唤醒
    expect(store.db.all(`SELECT id FROM wakes`)).toHaveLength(1);
  });

  it('答复轮开着时再 @：插进这一轮，不另开；回复为空记送达未知，不写空消息', async () => {
    const { taskId, member } = await finished();
    const a = say(taskId, member.id, '一');
    const reply = await until(() => replyRun(0), Boolean, '答复轮开始');
    await until(() => supervisor.liveRunOf(get(a.id).subtaskId)?.ready, Boolean, '答复轮开好');
    const b = say(taskId, member.id, '二');
    await until(() => get(b.id).stage, (s) => s === 'handed', '插进答复轮');
    expect(reply.steered.map((x) => x.id)).toEqual([b.id]);
    expect(reply.steered[0]!.text).toContain('署你的名记进任务群');
    expect(runtime.runs.filter((r) => store.runs.getRun(r.request.runId)!.purpose === 'reply')).toHaveLength(1);
    const messages = store.messages.ofTask(taskId).length;
    await until(() => [...supervisor['live'].values()].some((l: { run: { id: string }; handle?: unknown }) => l.run.id === reply.request.runId && l.handle), Boolean, '执行器开好');
    reply.emit({ type: 'completed', finalMessage: '  ' });
    await until(() => get(a.id).status, (s) => s === 'unknown', '空回复');
    expect(get(a.id).reason).toContain('没有回复');
    expect(get(b.id)).toMatchObject({ status: 'unknown' });
    expect(store.messages.ofTask(taskId)).toHaveLength(messages);
  });

  it('答复轮失败记送达未知；叫停后被停掉的记未送达', async () => {
    const { taskId, subtaskId, member } = await finished();
    const a = say(taskId, member.id, '一');
    const reply = await until(() => replyRun(0), Boolean, '答复轮开始');
    await until(() => get(a.id).status, (s) => s === 'delivered', '开起来');
    await until(() => [...supervisor['live'].values()].some((l: { run: { id: string }; handle?: unknown }) => l.run.id === reply.request.runId && l.handle), Boolean, '执行器开好');
    reply.emit({ type: 'failed', message: 'boom' });
    await until(() => get(a.id).status, (s) => s === 'unknown', '失败');
    expect(get(a.id).reason).toContain('没正常结束');
    await until(() => supervisor.liveRunOf(subtaskId), (r) => r === undefined, '答复轮让出');

    const b = say(taskId, member.id, '二');
    const second = await until(() => replyRun(1), Boolean, '第二轮答复');
    await until(() => get(b.id).status, (s) => s === 'delivered', '开起来');
    await until(() => supervisor.liveRunOf(subtaskId)?.ready, Boolean, '第二轮开好');
    mentions.onEvents(store.transaction(() => store.tasks.requestStop(taskId, 'desktop')));
    supervisor.cancel(subtaskId);
    await until(() => get(b.id).status, (s) => s === 'undelivered', '叫停');
    expect(get(b.id).reason).toBe('任务已叫停');
    expect(second.request.readOnly).toBe(true);
  });

  it('成员的答复不推外部渠道；协调助手的回复照常推（对照）', async () => {
    const { taskId, member } = await finished();
    const m = say(taskId, member.id, '一');
    const reply = await until(() => replyRun(0), Boolean, '答复轮开始');
    await until(() => get(m.id).status, (s) => s === 'delivered', '开起来');
    await until(() => [...supervisor['live'].values()].some((l: { run: { id: string }; handle?: unknown }) => l.run.id === reply.request.runId && l.handle), Boolean, '执行器开好');
    reply.emit({ type: 'completed', finalMessage: '好的' });
    await until(() => get(m.id).replyMessageId, (id) => id !== null, '答复了');
    const answer = store.messages.get(get(m.id).replyMessageId!)!;
    const coordinatorSaid = store.messages.append(answer.sessionId, 'assistant', '协调助手的话', null, null, null, 'coordinator', taskId).record;
    // 外部渠道换成一个总能送到的群聊
    const channels = { conversationOfMainSession: () => ({ kind: 'group', groupAllowed: true }), voidActions: () => {}, clearCurrentTask: () => {} };
    const fakeStore = Object.create(store) as Store;
    Object.defineProperty(fakeStore, 'channels', { value: channels });
    const sent: unknown[] = [];
    const notifier = new ChannelNotifier({ store: fakeStore, send: (...args: unknown[]) => void sent.push(args), log: () => {} } as unknown as ConstructorParameters<typeof ChannelNotifier>[0]);
    const created = (id: number) => ({ type: 'message.created', aggregateId: String(id), payload: { sessionId: answer.sessionId, role: 'assistant', taskId } }) as unknown as PersistentEvent;
    notifier.onEvents([created(answer.id)]);
    expect(sent).toEqual([]);
    notifier.onEvents([created(coordinatorSaid.id)]);
    expect(sent).toHaveLength(1);
  });
});

describe('答复轮的几种开法、审阅时等审完、reply_in_group（AU-09 3b）', () => {
  it('原来的会话续不上：新开一轮，说明行写明', async () => {
    await setup('claude');
    runtime.noThread = true;
    const { taskId, subtaskId, member, run } = await running();
    run.emit({ type: 'completed', finalMessage: '做完了' });
    await until(() => supervisor.liveRunOf(subtaskId), (r) => r === undefined, '这一轮结束');
    const m = say(taskId, member.id, '在吗');
    const reply = await until(() => replyRun(0), Boolean, '答复轮开始');
    expect(reply.request.resumeThreadId).toBeUndefined();
    await until(() => get(m.id).status, (s) => s === 'delivered', '开起来');
    expect(get(m.id).reason).toBe('新开一轮（原来的会话续不上）');
  });

  it('这一步卡住了（这一轮失败）：不排着等开工，开答复轮', async () => {
    await setup('claude');
    const { taskId, subtaskId, member, run } = await running();
    run.emit({ type: 'failed', message: 'boom' });
    await until(() => supervisor.liveRunOf(subtaskId), (r) => r === undefined, '这一轮结束');
    expect(store.tasks.getSubtask(subtaskId)!.status).toBe('blocked');
    const m = say(taskId, member.id, '卡在哪了');
    const reply = await until(() => replyRun(0), Boolean, '答复轮开始');
    expect(reply.request.prompt).toContain('卡在哪了');
    await until(() => get(m.id).status, (s) => s === 'delivered', '开起来');
    expect(store.tasks.getSubtask(subtaskId)!.status).toBe('blocked');
  });

  it('这一步的工作目录已经清理掉了：答复轮改在项目目录里开，照常答复，不重建工作目录', async () => {
    await setup('claude');
    const { taskId, subtaskId, member, run } = await running();
    run.emit({ type: 'failed', message: 'boom' });
    await until(() => supervisor.liveRunOf(subtaskId), (r) => r === undefined, '这一轮结束');
    const dir = store.tasks.getSubtask(subtaskId)!.worktreePath!;
    rmSync(dir, { recursive: true, force: true });
    const m = say(taskId, member.id, '卡在哪了');
    const reply = await until(() => replyRun(0), Boolean, '答复轮开始');
    expect(reply.request.cwd).toBe(store.tasks.getWorkspace(store.tasks.getTask(taskId)!.workspaceId)!.rootPath);
    await until(() => get(m.id).status, (s) => s === 'delivered', '开起来');
    expect(existsSync(dir)).toBe(false);
  });

  it('答复轮到时没答完：停掉这一轮，不动节点，没答的记送达未知并写明超时', async () => {
    await setup('claude', {}, 300);
    const { taskId, subtaskId, member, run } = await running();
    run.emit({ type: 'completed', finalMessage: '做完了' });
    await until(() => supervisor.liveRunOf(subtaskId), (r) => r === undefined, '这一轮结束');
    const before = store.tasks.getSubtask(subtaskId)!.status;
    const m = say(taskId, member.id, '在吗');
    await until(() => get(m.id).status, (s) => s === 'unknown', '超时');
    expect(get(m.id).reason).toContain('没答完，已停掉');
    expect(store.tasks.getSubtask(subtaskId)!.status).toBe(before);
  });

  it('这一步在审阅：说明行写审完后开一轮答复；审阅让出后开答复轮', async () => {
    await setup('claude');
    const { taskId, subtaskId, member, run } = await running();
    run.emit({ type: 'completed', finalMessage: '做完了' });
    await until(() => supervisor.liveRunOf(subtaskId), (r) => r === undefined, '这一轮结束');
    const session = store.tasks.getSessionOfSubtask(subtaskId)!;
    supervisor.enqueue(subtaskId, { prompt: '审一下', review: { sessionId: session.id, role: 'reviewer' } });
    const review = await until(() => runtime.runs.find((r) => store.runs.getRun(r.request.runId)?.purpose === 'review'), Boolean, '审阅开始');
    const m = say(taskId, member.id, '审完告诉我');
    expect(get(m.id)).toMatchObject({ status: 'queued', reason: '这一步在审阅，审完后开一轮答复' });
    expect(review.steered).toEqual([]);
    await until(() => [...supervisor['live'].values()].some((l: { run: { id: string }; handle?: unknown }) => l.run.id === review.request.runId && l.handle), Boolean, '执行器开好');
    review.emit({ type: 'completed', finalMessage: '通过' });
    const reply = await until(() => replyRun(0), Boolean, '答复轮开始');
    expect(reply.request.prompt).toContain('审完告诉我');
  });

  it('reply_in_group（评估开关开着）：插话那句话改成用它答、带编号；两条没答时要用 mentionId 指明（Codex 2026-12-14 审 b2b38bf P1），只剩一条可以不指；一条只答一次；没有等答复的 @ 拒绝；超过 4000 字拒绝并说上限；答复轮只能用读任务和它', async () => {
    setCoordinatorEval(true);
    await setup('codex');
    const { taskId, member, run } = await running();
    const gateway = new McpGateway({ store, publish: () => {}, mentions: () => mentions });
    gateway.issue(run.request.runId, 'developer', 60_000);
    const caller = { runId: run.request.runId, role: 'developer' as const };
    expect(() => gateway.call(caller, 'reply_in_group', { text: '你好' })).toThrow(/没有等你答复的 @/);
    const a = say(taskId, member.id, '一');
    const b = say(taskId, member.id, '二');
    await until(() => [get(a.id).status, get(b.id).status], (s) => s.every((x) => x === 'delivered'), '都交到了');
    // 两条 @ 同一毫秒（d912c47 的 CI 47328638547 在 macOS 上就是这样）：报错里照样按说的先后列
    store.db.run(`UPDATE mentions SET created_at = '2026-12-04T00:00:00.000Z' WHERE id IN ('${a.id}', '${b.id}')`);
    expect(() => gateway.call(caller, 'reply_in_group', { text: '答' })).toThrow(new RegExp(`${a.id}「一」、${b.id}「二」`));
    expect(run.steered[0]!.text).toContain('用 reply_in_group 在任务群里答复用户');
    expect(() => gateway.call(caller, 'reply_in_group', { text: 'x'.repeat(4001) })).toThrow(/最多 4000 字/);
    expect(() => gateway.call(caller, 'reply_in_group', { text: '答一' })).toThrow(/有 2 条 @ 可以对应/);
    expect(run.steered[0]!.text).toContain(`（编号 ${a.id}，答复或登记时用 mentionId 指明）`);
    const first = gateway.call(caller, 'reply_in_group', { text: '答一', mentionId: a.id }) as { messageId: number; mentionId: string };
    expect(first.mentionId).toBe(a.id);
    expect(get(a.id)).toMatchObject({ stage: 'handled', replyMessageId: first.messageId });
    expect(store.messages.get(first.messageId)).toMatchObject({ body: '答一', speaker: `member:${member.id}`, taskId });
    expect((gateway.call(caller, 'reply_in_group', { text: '答二' }) as { mentionId: string }).mentionId).toBe(b.id);
    expect(() => gateway.call(caller, 'reply_in_group', { text: '再说一句' })).toThrow(/没有等你答复的 @/);

    // 答复轮里只能读任务、答复
    run.emit({ type: 'completed', finalMessage: '做完了' });
    await until(() => supervisor.liveRunOf(get(a.id).subtaskId), (r) => r === undefined, '这一轮结束');
    say(taskId, member.id, '三');
    const reply = await until(() => replyRun(0), Boolean, '答复轮开始');
    gateway.issue(reply.request.runId, 'developer', 60_000);
    const replyCaller = { runId: reply.request.runId, role: 'developer' as const };
    expect(() => gateway.call(replyCaller, 'submit_result', { summary: 'x', goalMet: true })).toThrow(/这是答复轮/);
  });

  it('评估开关关着：插话那句话是在这一轮的回复里答复，工具没有 reply_in_group', async () => {
    await setup('codex');
    const { taskId, member, run } = await running();
    const m = say(taskId, member.id, '一');
    await until(() => get(m.id).status, (s) => s === 'delivered', '交到了');
    expect(run.steered[0]!.text).toContain('在这一轮的回复里答复用户（会出现在执行记录里）');
    expect(run.steered[0]!.text).toContain('不要因为这句话自己改这一步的要求');
    expect(run.steered[0]!.text).not.toContain('（编号 ');
    const gateway = new McpGateway({ store, publish: () => {}, mentions: () => mentions });
    gateway.issue(run.request.runId, 'developer', 60_000);
    expect(() => gateway.call({ runId: run.request.runId, role: 'developer' }, 'reply_in_group', { text: '你好' })).toThrow(/没有工具 reply_in_group/);
  });
});

describe('执行器在 start 返回前就结束（AU-09 3b，CI 47321539899 之后补的）', () => {
  const cases = [
    { name: '马上答完', skipTurn: false, events: [{ type: 'completed', finalMessage: '马上答了' }], expect: 'answered' },
    { name: '还没报 turn 就答完', skipTurn: true, events: [{ type: 'completed', finalMessage: '马上答了' }], expect: 'answered' },
    { name: '立刻失败', skipTurn: false, events: [{ type: 'failed', message: 'boom' }], expect: 'unknown' },
    { name: '还没报 turn 就失败', skipTurn: true, events: [{ type: 'failed', message: 'boom' }], expect: 'unknown' },
  ] as const;
  for (const c of cases) {
    it(`答复轮${c.name}：${c.expect === 'answered' ? '答复记进群，@ 记处理了' : '@ 记送达未知'}`, async () => {
      await setup('claude');
      runtime.atStart = (request) => (request.prompt.includes('这是答复轮') ? { skipTurn: c.skipTurn, events: c.events as unknown as RuntimeEvent[] } : undefined);
      const { taskId, subtaskId, member, run } = await running();
      run.emit({ type: 'completed', finalMessage: '做完了' });
      await until(() => supervisor.liveRunOf(subtaskId), (r) => r === undefined, '这一轮结束');
      const m = say(taskId, member.id, '在吗');
      await until(() => get(m.id).status, (s) => s === 'delivered' || s === 'unknown' || s === 'undelivered', '有结果');
      await until(() => supervisor.liveRunOf(subtaskId), (r) => r === undefined, '答复轮让出');
      const reply = replyRun(0)!;
      if (c.expect === 'answered') {
        await until(() => get(m.id).replyMessageId, (id) => id !== null, '答复了');
        expect(get(m.id)).toMatchObject({ status: 'delivered', stage: 'handled', adoptedRunId: reply.request.runId });
        expect(store.messages.get(get(m.id).replyMessageId!)).toMatchObject({ body: '马上答了', speaker: `member:${member.id}` });
      } else {
        expect(get(m.id)).toMatchObject({ status: 'unknown', replyMessageId: null });
        expect(get(m.id).reason).toMatch(c.skipTurn ? /没开起来/ : /没正常结束/);
      }
    });
  }
});

describe('开工时带上（AU-09 3b）', () => {
  it('@ 的成员这一步排在并发上限后面：说明行写排着，开工时带在这一轮的开头，开起来记已读到，这一轮做完记处理了', async () => {
    await setup('claude', { maxConcurrentRuns: 1 });
    const first = await running();
    const detail = await tasks.createTask({ rootPath: repo, goal: '再加一行', idempotencyKey: 'second' } as Parameters<TaskService['createTask']>[0]);
    const subtaskId = detail.subtask!.id;
    await until(() => supervisor.queuedPurpose(subtaskId), (p) => p === 'work', '排在后面');
    const member = store.members.ofTask(detail.task.id).find((x) => x.role === 'developer')!;
    const m = say(detail.task.id, member.id, '顺便改一下标题');
    expect(get(m.id)).toMatchObject({ status: 'queued', reason: '这一步排着，开工时会带上' });

    first.run.emit({ type: 'completed', finalMessage: '做完了' });
    const run = await until(() => runtime.runs.find((r) => store.runs.getRun(r.request.runId)?.subtaskId === subtaskId), Boolean, '第二个任务开工');
    expect(run.request.prompt).toContain('开工前用户在任务群里 @ 了你');
    expect(run.request.prompt).toContain('顺便改一下标题');
    expect(run.request.prompt).toContain('在这一轮的回复里答复用户（会出现在执行记录里）');
    await until(() => get(m.id).status, (s) => s === 'delivered', '开起来');
    expect(get(m.id)).toMatchObject({ via: 'turn_start', stage: 'read', targetRunId: run.request.runId, adoptedRunId: run.request.runId, reason: '开工时带上了' });
    expect(run.steered).toEqual([]);
    run.emit({ type: 'completed', finalMessage: '做完了' });
    await until(() => get(m.id).stage, (s) => s === 'handled', '这一轮做完');
    expect(get(m.id).replyMessageId).toBeNull();
  });
});

describe('打断并纠偏（AU-09 第 6 条）', () => {
  for (const name of ['claude', 'codex'] as const) {
    it(`${name}：停这一轮、核实退出，这一步不取消；续用原会话开新一轮，纠偏原话带在开头，不往旧的那一轮里插`, async () => {
      await setup(name);
      const { taskId, subtaskId, member, run } = await running();
      const m = mentions.mention({ taskId, memberId: member.id, text: '不要动 README，改 docs/usage.md', idempotencyKey: `key-${++seq}`, interrupt: true });
      expect(store.messages.get(get(m.id).messageId!)!.body).toMatch(/^@\S+ （打断并纠偏）不要动 README，改 docs\/usage\.md$/);
      // @ 也会叫醒协调助手（同一个模拟执行器），按子任务找
      const next = await until(() => runtime.runs.find((r) => r !== run && store.runs.getRun(r.request.runId)?.subtaskId === subtaskId), Boolean, '新开一轮');
      const first = store.runs.getRun(run.request.runId)!;
      expect(first).toMatchObject({ status: 'cancelled', exitState: 'exited' });
      expect(run.steered).toEqual([]);
      expect(next.request.resumeThreadId).toBe(`thr_${run.request.runId}`);
      expect(next.request.prompt).toContain('用户打断了你上一轮');
      expect(next.request.prompt).toContain('用户的纠偏说明：');
      expect(next.request.prompt).toContain('不要动 README，改 docs/usage.md');
      expect(store.runs.getRun(next.request.runId)).toMatchObject({ resumesRunId: run.request.runId });
      await until(() => get(m.id).status, (s) => s === 'delivered', '送达');
      expect(get(m.id)).toMatchObject({ via: 'interrupt', targetRunId: next.request.runId, adoptedRunId: next.request.runId, reason: '打断了上一轮，续用原会话新开一轮，带上了这句' });
      expect(store.tasks.getSubtask(subtaskId)).toMatchObject({ status: 'running', reworkCount: 0 });
      next.emit({ type: 'completed', finalMessage: '改好了' });
      await until(() => store.tasks.getSubtask(subtaskId)?.status, (s) => s === 'review', '交付');
      expect(get(m.id).stage).toBe('handled');
    });
  }

  it('纠偏说明必填；它这一步没在干活时不用打断', async () => {
    await setup('claude');
    const { taskId, subtaskId, member, run } = await running();
    expect(() => mentions.mention({ taskId, memberId: member.id, text: '  ', idempotencyKey: 'blank-1', interrupt: true })).toThrow(/要写纠偏说明/);
    run.emit({ type: 'completed', finalMessage: '做完了' });
    await until(() => store.tasks.getSubtask(subtaskId)?.status, (s) => s === 'review', '交付');
    expect(() => mentions.mention({ taskId, memberId: member.id, text: '换个做法', idempotencyKey: 'idle-1', interrupt: true })).toThrow(/没有在干活/);
  });

  it('打断后核实不了退出：不开新一轮，这一步转阻塞写明原因；纠偏接着排、说明行写等你恢复时带上', async () => {
    await setup('claude', { exitWaitMs: 50 });
    let exit!: () => void;
    runtime.disposeGate = new Promise((resolve) => (exit = resolve));
    const { taskId, subtaskId, member, run } = await running();
    const m = mentions.mention({ taskId, memberId: member.id, text: '先停一下，换成只读检查', idempotencyKey: `key-${++seq}`, interrupt: true });
    await until(() => store.tasks.getSubtask(subtaskId)?.status, (s) => s === 'blocked', '转阻塞');
    expect(store.tasks.getSubtask(subtaskId)!.statusReason).toContain('没能核实上一轮的执行器已经退出');
    expect(store.runs.getRun(run.request.runId)!.exitState).toBe('unverified');
    await until(() => get(m.id).reason, (r) => r === '这一步转阻塞了，还没开新一轮：你点「恢复」或「重新开始」时带上这句', '说明行改了');
    expect(get(m.id)).toMatchObject({ status: 'queued', via: 'interrupt' });
    await new Promise((r) => setTimeout(r, 100));
    expect(runtime.runs.filter((r) => store.runs.getRun(r.request.runId)?.subtaskId === subtaskId)).toHaveLength(1);
    exit();
  });

  it('打断收尾时（这一轮已让出、还在核实退出）又 @ 它：不开答复轮、不插进停着的那一轮；纠偏开的新一轮把两句一起带上', async () => {
    await setup('claude', { exitWaitMs: 60_000 });
    let exit!: () => void;
    runtime.disposeGate = new Promise((resolve) => (exit = resolve));
    const { taskId, subtaskId, member, run } = await running();
    const fix = mentions.mention({ taskId, memberId: member.id, text: '改 docs/usage.md', idempotencyKey: `key-${++seq}`, interrupt: true });
    await until(() => store.runs.getRun(run.request.runId)?.status, (s) => s === 'cancelled', '这一轮记取消');
    const plain = say(taskId, member.id, '顺便说一下用的是哪个文件');
    await until(() => get(plain.id).reason, (r) => r === '它这一轮正在按你的打断停下，开新一轮时一起带上', '等打断收尾');
    await new Promise((r) => setTimeout(r, 100));
    expect(replyRun(0)).toBeUndefined();
    expect(run.steered).toEqual([]);
    runtime.disposeGate = undefined;
    exit();
    const next = await until(() => runtime.runs.find((r) => r !== run && store.runs.getRun(r.request.runId)?.purpose === 'work' && store.runs.getRun(r.request.runId)?.subtaskId === subtaskId), Boolean, '纠偏开的新一轮');
    expect(next.request.prompt).toContain('改 docs/usage.md');
    expect(next.request.prompt).toContain('顺便说一下用的是哪个文件');
    expect(get(fix.id)).toMatchObject({ targetRunId: next.request.runId });
    expect(get(plain.id)).toMatchObject({ targetRunId: next.request.runId });
    expect(replyRun(0)).toBeUndefined();
  });

  it('打断后核实不了、转阻塞时有等着的 @：开答复轮答它，纠偏那句不进答复轮、接着排等你恢复', async () => {
    await setup('claude', { exitWaitMs: 400 });
    runtime.disposeGate = new Promise(() => {});
    const { taskId, subtaskId, member, run } = await running();
    const fix = mentions.mention({ taskId, memberId: member.id, text: '改 docs/usage.md', idempotencyKey: `key-${++seq}`, interrupt: true });
    await until(() => store.runs.getRun(run.request.runId)?.status, (s) => s === 'cancelled', '这一轮记取消');
    const plain = say(taskId, member.id, '现在改到哪了');
    await until(() => get(plain.id).reason, (r) => r === '它这一轮正在按你的打断停下，开新一轮时一起带上', '等打断收尾');
    runtime.disposeGate = undefined;
    await until(() => store.tasks.getSubtask(subtaskId)?.status, (s) => s === 'blocked', '转阻塞');
    const reply = await until(() => replyRun(0), Boolean, '答复轮');
    expect(reply.request.prompt).toContain('现在改到哪了');
    expect(reply.request.prompt).not.toContain('改 docs/usage.md');
    expect(get(fix.id)).toMatchObject({ status: 'queued', via: 'interrupt', reason: '这一步转阻塞了，还没开新一轮：你点「恢复」或「重新开始」时带上这句' });
  });

  it('打断时还没有原生会话（续不上）：新一轮用整份节点提示词，不用「接着做」那句，纠偏原话照旧带在开头', async () => {
    await setup('claude');
    runtime.noThread = true;
    const { taskId, subtaskId, member, run } = await running();
    mentions.mention({ taskId, memberId: member.id, text: '改 docs/usage.md', idempotencyKey: `key-${++seq}`, interrupt: true });
    const next = await until(() => runtime.runs.find((r) => r !== run && store.runs.getRun(r.request.runId)?.purpose === 'work' && store.runs.getRun(r.request.runId)?.subtaskId === subtaskId), Boolean, '新开一轮');
    expect(next.request.resumeThreadId).toBeUndefined();
    expect(next.request.prompt).toContain('整份节点提示词：给 README 加一行');
    expect(next.request.prompt).not.toContain('用户打断了你上一轮');
    expect(next.request.prompt).toContain('用户的纠偏说明：');
    expect(next.request.prompt).toContain('改 docs/usage.md');
  });

  it('打断后核实退出时出错（记退出状态抛出）：照样收尾，按核实不了转阻塞，不停在执行中', async () => {
    await setup('claude');
    const { taskId, subtaskId, member } = await running();
    const setExitState = store.runs.setExitState.bind(store.runs);
    store.runs.setExitState = () => {
      throw new Error('磁盘写不进去');
    };
    const m = mentions.mention({ taskId, memberId: member.id, text: '先停一下', idempotencyKey: `key-${++seq}`, interrupt: true });
    await until(() => store.tasks.getSubtask(subtaskId)?.status, (s) => s === 'blocked', '转阻塞');
    store.runs.setExitState = setExitState;
    expect(store.tasks.getSubtask(subtaskId)!.statusReason).toContain('没能核实上一轮的执行器已经退出');
    expect(get(m.id)).toMatchObject({ status: 'queued', via: 'interrupt' });
  });

  it('打断收尾时重启：这一步停在阻塞、不自动开新一轮；纠偏不丢，说明行不卡在「正在打断」；点恢复后续用原会话，纠偏只带一次', async () => {
    await setup('claude', { exitWaitMs: 60_000 });
    let exit!: () => void;
    runtime.disposeGate = new Promise((resolve) => (exit = resolve));
    const { taskId, subtaskId, member, run } = await running();
    const words = '先别动 README，改 docs/usage.md';
    const m = mentions.mention({ taskId, memberId: member.id, text: words, idempotencyKey: `key-${++seq}`, interrupt: true });
    // 这一轮已记取消、还在核实退出（afterCorrection 还没跑）
    await until(() => store.runs.getRun(run.request.runId)?.status, (s) => s === 'cancelled', '这一轮记取消');
    expect(store.tasks.getSubtask(subtaskId)!.status).toBe('running');
    expect(get(m.id).reason).toBe('正在打断它这一轮，核实执行器退出后续用原会话开新一轮，带上这句');
    // 模拟重启：存储层收拾中间状态（事件不经过投递服务），再跑启动时的核对；旧的监管器退出核实收尾时这一步已不在执行中
    store.interruptActiveWork('服务重启');
    await mentions.recoverSending();
    exit();
    await new Promise((r) => setTimeout(r, 150));
    const blocked = store.tasks.getSubtask(subtaskId)!;
    expect(blocked.status).toBe('blocked');
    const ofStep = () => runtime.runs.filter((r) => store.runs.getRun(r.request.runId)?.subtaskId === subtaskId);
    expect(ofStep()).toHaveLength(1);
    expect(get(m.id)).toMatchObject({ status: 'queued', via: 'interrupt', reason: '这一步转阻塞了，还没开新一轮：你点「恢复」或「重新开始」时带上这句' });
    // 你点恢复：续用原会话，纠偏原话带在开头、只带一次
    runtime.disposeGate = undefined;
    tasks.recover(subtaskId, blocked.version, 'resume');
    const next = await until(() => ofStep()[1], Boolean, '恢复开的新一轮');
    expect(next.request.resumeThreadId).toBe(`thr_${run.request.runId}`);
    expect(next.request.prompt).toContain('用户的纠偏说明：');
    expect(next.request.prompt.split(words)).toHaveLength(2);
    await until(() => get(m.id).status, (s) => s === 'delivered', '送达');
    expect(get(m.id)).toMatchObject({ via: 'interrupt', adoptedRunId: next.request.runId });
    next.emit({ type: 'completed', finalMessage: '改好了' });
    await until(() => store.tasks.getSubtask(subtaskId)?.status, (s) => s === 'review', '交付');
    expect(store.mentions.open().some((x) => x.id === m.id)).toBe(false);
  });

  it('这一轮已经做完、检查命令还在跑时打断：不取消这一步，按普通的 @ 投；检查跑完照常进审阅', async () => {
    await setup('claude');
    const check = { executable: process.execPath, args: ['-e', 'setTimeout(() => {}, 1500)'] };
    const detail = await tasks.createTask({ rootPath: repo, goal: '给 README 加一行', check, checkConfirmed: true, idempotencyKey: `t-${Math.random()}` } as Parameters<TaskService['createTask']>[0]);
    const subtaskId = detail.subtask!.id;
    const run = await until(() => runtime.runs[0], Boolean, 'Run 开始');
    await until(() => supervisor.liveRunOf(subtaskId)?.ready, Boolean, '句柄拿到');
    const member = store.members.get(store.runs.getRun(run.request.runId)!.memberId!)!;
    run.emit({ type: 'completed', finalMessage: '做完了' });
    await until(() => store.runs.getRun(run.request.runId)?.status, (s) => s === 'succeeded', '这一轮做完、在跑检查');
    expect(supervisor.liveRunOf(subtaskId)).toBeDefined();
    const m = mentions.mention({ taskId: detail.task.id, memberId: member.id, text: '换个做法', idempotencyKey: `key-${++seq}`, interrupt: true });
    expect(get(m.id).via).not.toBe('interrupt');
    await until(() => store.tasks.getSubtask(subtaskId)?.status, (s) => s === 'review' || s === 'cancelled', '取证收尾');
    expect(store.tasks.getSubtask(subtaskId)!.status).toBe('review');
    expect(store.runs.getResult(run.request.runId)?.checkStatus).toBe('passed');
  });

  it('打断后马上叫停任务：照叫停处理，不开新一轮，纠偏记未送达', async () => {
    await setup('codex');
    const { taskId, subtaskId, member } = await running();
    const m = mentions.mention({ taskId, memberId: member.id, text: '换成按周', idempotencyKey: `key-${++seq}`, interrupt: true });
    tasks.cancelTask(taskId);
    await until(() => store.tasks.getSubtask(subtaskId)?.status, (s) => s === 'cancelled', '取消');
    await until(() => get(m.id).status, (s) => s === 'undelivered', '未送达');
    await new Promise((r) => setTimeout(r, 100));
    expect(runtime.runs.filter((r) => store.runs.getRun(r.request.runId)?.subtaskId === subtaskId)).toHaveLength(1);
  });
});
