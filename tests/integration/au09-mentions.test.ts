/**
 * 群里 @ 成员（AU-09 第 3 条 3a）：投递记录先落盘再发；成员这一步正在跑就插话，回执落到三态和说明行；
 * 送达未知不自动重发，「再发一次」新开一行、「不发了」记未送达；没有在跑的 Run 先排着，Run 开好了再投；叫停的任务里排着的都记未投递。
 * 离线，模拟执行器（插话的回执由测试代它给），真实 git 仓库。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoordinatorService, MentionService, RunSupervisor, TaskService } from '@paldock/application';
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
  constructor(readonly name: string) {}
  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const run: FakeRun = { request, emit: onEvent, steered: [] };
    this.runs.push(run);
    onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
    onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    return {
      respondApproval: () => {},
      cancel: async () => onEvent({ type: 'interrupted' }),
      dispose: async () => {},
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

async function setup(name: 'claude' | 'codex') {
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
  });
  coordinator = new CoordinatorService({ store, supervisor, publish, log });
  mentions = new MentionService({ store, supervisor, publish, poke: (s) => coordinator.poke(s), log });
  tasks = new TaskService({ store, supervisor, dataRoot: join(root, 'data'), publish } as ConstructorParameters<typeof TaskService>[0]);
}

beforeEach(() => {
  logs.length = 0;
});

afterEach(async () => {
  coordinator?.stop();
  await supervisor?.stop();
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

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
  it('成员这一步没有在跑的 Run：先排着；任务叫停后排着的记未投递，之后再 @ 直接拒绝', async () => {
    await setup('claude');
    const { taskId, subtaskId, member, run } = await running();
    run.emit({ type: 'completed', finalMessage: '做完了' });
    await until(() => supervisor.liveRunOf(subtaskId), (r) => r === undefined, '这一轮结束');
    const m = say(taskId, member.id, '还有一处');
    expect(get(m.id)).toMatchObject({ status: 'queued', targetRunId: null });
    mentions.onEvents(store.transaction(() => store.tasks.requestStop(taskId, 'desktop')));
    expect(get(m.id)).toMatchObject({ status: 'undelivered', reason: '任务已叫停' });
    expect(() => say(taskId, member.id, '再说一句')).toThrow(/任务已叫停/);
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
    const fake = { liveRunOf: () => undefined, steer: async () => 'not_sent' as const, adapter: () => adapter as unknown as RuntimeAdapter };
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
