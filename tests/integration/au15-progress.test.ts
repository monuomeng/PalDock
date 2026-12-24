/**
 * 什么算「有进展」（research-task-analysis.md 4.7 第 2 条）：宿主这边按执行器报的推理、工具调用开始 / 有输出 / 结束记最近的动静，
 * 记下正在跑的命令；在等批准、等回答问题时写在等什么。离线，模拟执行器（事件由测试代它发出）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoordinatorService, RunSupervisor } from '@paldock/application';
import type { MainSessionRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalRequest, RuntimeEvent } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';

interface FakeRun {
  request: RunStartRequest;
  emit(event: RuntimeEvent): void;
  ask(request: Omit<RuntimeApprovalRequest, 'nativeRequestId'>): Promise<string>;
  answers: string[];
}

class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  readonly runs: FakeRun[] = [];
  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const decisions = new Map<string, (decision: string) => void>();
    onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
    onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    const run: FakeRun = {
      request,
      emit: onEvent,
      ask: (what) =>
        new Promise<string>((resolve) => {
          const id = `perm_${Math.random()}`;
          decisions.set(id, resolve);
          onEvent({ type: 'approval_request', request: { ...what, nativeRequestId: id } });
        }),
      answers: [],
    };
    this.runs.push(run);
    return {
      respondApproval: (id: string, decision: string) => decisions.get(id)?.(decision),
      answerQuestion: (_id: string, answer: string | null) => void run.answers.push(answer ?? ''),
      cancel: async () => onEvent({ type: 'interrupted' }),
      dispose: async () => {},
    };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

let root: string;
let store: Store;
let runtime: FakeRuntime;
let supervisor: RunSupervisor;
/** 告诉页面的「在重试」「又有回应了」（P6-14）。 */
let told: boolean[];
let coordinator: CoordinatorService;
let main: MainSessionRecord;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'paldock-progress-'));
  store = await openStore(':memory:');
  runtime = new FakeRuntime();
  const publish = (events: PersistentEvent[]) => coordinator.onEvents(events);
  told = [];
  supervisor = new RunSupervisor({ store, runtimes: { claude: runtime }, dataRoot: root, publish, publishEphemeral: (e) => void (e.type === 'run.retrying' && told.push(e.retrying)), log: () => {}, askUser: () => true });
  coordinator = new CoordinatorService({ store, supervisor, publish, log: () => {} });
  main = store.coordinator.createMainSession(store.tasks.ensureWorkspace('demo', root).id, '主会话').record;
});

afterEach(async () => {
  coordinator.stop();
  await supervisor.stop();
  store.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

async function turn(): Promise<FakeRun> {
  coordinator.send(main.sessionId, '看看最近的提交', `k-${Math.random()}`);
  const deadline = Date.now() + 10_000;
  while (supervisor.progress(main.subtaskId)?.state !== 'running') {
    if (Date.now() > deadline) throw new Error('协调助手没开始');
    await new Promise((r) => setTimeout(r, 10));
  }
  return runtime.runs.at(-1)!;
}

const running = () => {
  const p = supervisor.progress(main.subtaskId);
  if (p?.state !== 'running') throw new Error(`不在跑：${JSON.stringify(p)}`);
  return p;
};

it('推理、命令开始 / 有输出 / 结束都算进展；记下正在跑的命令，结束后清掉', async () => {
  const run = await turn();
  run.emit({ type: 'reasoning' });
  expect(running().last?.kind).toBe('reasoning');
  run.emit({ type: 'tool_activity', phase: 'start', kind: 'command' });
  expect(running()).toMatchObject({ last: { kind: 'command' }, command: { outputMs: null }, waitingFor: null });
  run.emit({ type: 'tool_activity', phase: 'output', kind: 'command' });
  expect(running().command?.outputMs).toEqual(expect.any(Number));
  run.emit({ type: 'tool_activity', phase: 'end', kind: 'command' });
  expect(running().command).toBeNull();
  run.emit({ type: 'tool_activity', phase: 'start', kind: 'read' });
  expect(running()).toMatchObject({ last: { kind: 'read' }, command: null });
  run.emit({ type: 'tool_activity', phase: 'start', kind: 'paldock' });
  expect(running().last?.kind).toBe('tool');
});

it('在等批准、在等你回答问题：写在等什么；拒绝的命令不再算在跑；答了以后不再等', async () => {
  const run = await turn();
  run.emit({ type: 'tool_activity', phase: 'start', kind: 'command' });
  // 协调助手那一轮跑测试由宿主直接拒绝（评估开关开着时，不出审批），这里用一条要问的命令
  const decided = run.ask({ kind: 'command', summary: '运行：node scripts/build.mjs', command: 'node scripts/build.mjs', cwd: root });
  const deadline = Date.now() + 5_000;
  while (running().waitingFor?.kind !== 'approval') {
    if (Date.now() > deadline) throw new Error(`没在等批准：${JSON.stringify(running())}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(running().waitingFor).toMatchObject({ kind: 'approval', label: null, sinceMs: expect.any(Number) });
  const pending = store.db.get<{ id: string }>(`SELECT id FROM approvals WHERE status = 'pending'`)!;
  const approval = store.runs.getApproval(pending.id)!;
  supervisor.forwardDecision(store.runs.decideApproval(approval.id, approval.version, 'denied', 'desktop').record, 'deny');
  expect(await decided).toBe('deny');
  expect(running()).toMatchObject({ command: null, waitingFor: null });

  run.emit({ type: 'user_question', nativeRequestId: 'q1', questions: [{ question: '用哪个分支？', options: [{ label: 'main' }, { label: 'dev' }] }] });
  expect(running().waitingFor).toMatchObject({ kind: 'question', label: null });
  expect(supervisor.answerQuestion(run.request.runId, 'q1', 'main')).toBe(true);
  expect(running()).toMatchObject({ waitingFor: null, last: { kind: 'reply' } });
});

it('P6-14：执行器在自己重试不算进展，记下从什么时候起、哪种原因；模型服务又有回应了就清掉，工具自己的输出和结束、边跑边报的用量不清', async () => {
  const run = await turn();
  run.emit({ type: 'tool_activity', phase: 'start', kind: 'command' });
  const last = running().last;
  run.emit({ type: 'retrying', kind: 'network', delayMs: 0 });
  const first = running().retry!;
  expect(first).toMatchObject({ kind: 'network', sinceMs: expect.any(Number) });
  run.emit({ type: 'retrying', kind: 'quota', delayMs: 60_000 });
  expect(running().retry).toMatchObject({ kind: 'quota', sinceMs: first.sinceMs });
  expect(running().retry!.nextMs - Date.now()).toBeGreaterThan(50_000);
  expect(running().last).toEqual(last);
  run.emit({ type: 'tool_activity', phase: 'output', kind: 'command' });
  run.emit({ type: 'tool_activity', phase: 'end', kind: 'command' });
  run.emit({ type: 'usage', usage: { inputTokens: 1000, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } });
  expect(running().retry).toMatchObject({ kind: 'quota' });
  expect(running().last?.kind).toBe('command');
  run.emit({ type: 'reasoning' });
  run.emit({ type: 'output_delta', text: '好' });
  expect(running().retry).toBeNull();
  // 每试一次告诉页面一次，好了只说一次
  expect(told).toEqual([true, true, false]);
});
