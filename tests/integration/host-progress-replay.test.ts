/**
 * 离线回放（自主协作专项 AR-1，host_progress 组，评估开关后面）：按种子随机排出一串任务事件（步骤通过、第一次和第二次退回、审批被拒、
 * 交给用户、阻塞、收工），中间夹着用户说话、协调助手那一轮没跑成、服务重启、叫停，逐条喂给真的 CoordinatorService 和真的库。
 * 执行器那一层是假的（enqueue 只建 Run，成不成由回放定），不花额度。钉四件事：
 * 普通进度一轮都不多开；叫停以后不再开轮；一条进度都不丢（没跑成的那一轮带的，下一轮还在）；同一串事件比开关关着时少开轮。
 */
import { writeFileSync } from 'node:fs';
import { CARRIED_NOTE, CoordinatorService, PROGRESS_WAKE_MARK, setEvalGroups, type RunPlan } from '@paldock/application';
import type { PersistentEvent, SubtaskRecord, WakeRecord } from '@paldock/contracts';
import { taskRef } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { settleTask, succeedSubtask } from '../../packages/application/src/transitions.js';

const SEEDS = 40;
const STEPS = 60;

/** 可重复的随机数（mulberry32）。 */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

interface Round {
  wake: WakeRecord;
  prompt: string;
  runId: string;
  ok: boolean | null;
}

class Replay {
  readonly rounds: Round[] = [];
  /** 每条要带到的内容：唯一的字串，和它发生时已经开过几轮（只有之后开的、跑成的轮算带到）。 */
  readonly facts: { text: string; after: number; taskId: string }[] = [];
  readonly stopped = new Set<string>();
  /** 任务叫停以后还为它开的轮。 */
  readonly afterStop: Round[] = [];
  private coordinator!: CoordinatorService;
  private live: Round | undefined;
  private n = 0;

  private constructor(
    readonly store: Store,
    readonly sessionId: string,
    private readonly workspaceId: string,
    private readonly proposerRunId: string,
  ) {}

  static async open(): Promise<Replay> {
    let clock = Date.parse('2026-12-24T00:00:00.000Z');
    const store = await openStore(':memory:', () => new Date((clock += 1000)));
    const ws = store.tasks.ensureWorkspace('demo', '/repo/demo');
    const main = store.coordinator.createMainSession(ws.id, '默认会话').record;
    const proposer = store.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'claude' }).record;
    store.runs.transitionRun(proposer.id, proposer.version, 'cancelled');
    const replay = new Replay(store, main.sessionId, ws.id, proposer.id);
    replay.boot();
    return replay;
  }

  /** 起一个新的协调服务（内存里的都没了）；上次没跑完的那一轮由 start() 放回队列。 */
  boot(): void {
    const { store } = this;
    this.coordinator = new CoordinatorService({
      store,
      supervisor: {
        enqueue: (subtaskId: string, plan: RunPlan) => {
          const run = store.runs.createRun({ subtaskId, sessionId: this.sessionId, runtime: 'claude' });
          this.live = { wake: store.coordinator.runningWake(this.sessionId)!, prompt: plan.prompt, runId: run.record.id, ok: null };
          this.rounds.push(this.live);
          const taskId = this.taskOf(this.live);
          if (taskId && this.stopped.has(taskId)) this.afterStop.push(this.live);
          this.publish(run.events);
          this.publish(store.runs.transitionRun(run.record.id, run.record.version, 'running').events);
        },
        isActive: () => this.live !== undefined,
        cancel: () => false,
        forwardDecision: () => {},
      },
      publish: (events) => this.publish(events),
      log: (message) => {
        throw new Error(message);
      },
      limits: { eventWakeMinIntervalMs: 0, eventWakesPerDay: 100_000 },
    });
  }

  publish(events: PersistentEvent[]): void {
    this.coordinator.onEvents(events);
  }

  readonly settle = () => new Promise<void>((r) => setImmediate(r));

  /** 正在跑的那一轮结束。 */
  finish(ok: boolean): void {
    const round = this.live;
    if (!round) return;
    this.live = undefined;
    round.ok = ok;
    const run = this.store.runs.getRun(round.runId)!;
    this.publish(this.store.runs.transitionRun(run.id, run.version, ok ? 'succeeded' : 'failed', ok ? undefined : '执行器断了').events);
  }

  restart(): void {
    const round = this.live;
    this.coordinator.stop();
    if (round) {
      this.live = undefined;
      round.ok = false;
      const run = this.store.runs.getRun(round.runId)!;
      this.store.runs.transitionRun(run.id, run.version, 'interrupted');
    }
    this.boot();
    this.coordinator.start();
  }

  say(text: string): void {
    this.coordinator.send(this.sessionId, text, `k${++this.n}`);
  }

  addTask(steps: number): string {
    const nodes = Array.from({ length: steps }, (_, i) => ({ key: `n${i}`, role: 'developer', title: `步骤${i}`, goal: '做', paths: [], dependsOn: [] }));
    const plan = this.store.plans.propose({ workspaceId: this.workspaceId, title: `任务${++this.n}`, goal: 'g', nodes, proposedByRunId: this.proposerRunId }).record;
    this.store.plans.confirm(plan.id, 0);
    return plan.taskId;
  }

  /** 这一步交付一次：新的工作 Run，走到验收。 */
  private deliver(subtask: SubtaskRecord): { subtask: SubtaskRecord; runId: string } {
    const { store } = this;
    const session = store.tasks.getSessionOfSubtask(subtask.id)!;
    const run = store.runs.createRun({ subtaskId: subtask.id, sessionId: session.id, runtime: 'claude' }).record;
    const running = subtask.status === 'running' ? subtask : store.tasks.transitionSubtask(subtask.id, subtask.version, 'running').record;
    return { subtask: store.tasks.transitionSubtask(running.id, running.version, 'review').record, runId: run.id };
  }

  private fact(text: string, taskId: string): void {
    this.facts.push({ text, after: this.rounds.length, taskId });
  }

  pass(target: SubtaskRecord): void {
    const { subtask, runId } = this.deliver(target);
    const text = `交接${++this.n}号`;
    this.store.runs.submitHandoff(runId, text, null, true);
    this.fact(text, subtask.taskId);
    this.publish(this.store.transaction(() => succeedSubtask(this.store, subtask, { stage: 'review', outcome: 'passed', runId })));
  }

  rework(target: SubtaskRecord): void {
    const { subtask, runId } = this.deliver(target);
    const text = `退回理由${++this.n}号`;
    this.fact(text, subtask.taskId);
    this.store.runs.addReview(runId, 'rework', text, undefined, 'host');
    this.publish(
      this.store.transaction(() => [
        this.store.tasks.gateDecided(subtask.id, { stage: 'check', outcome: 'rework', runId, reason: text }),
        ...this.store.tasks.transitionSubtask(subtask.id, subtask.version, 'queued', text).events,
        ...settleTask(this.store, subtask.taskId),
      ]),
    );
  }

  handToUser(target: SubtaskRecord): void {
    const { subtask, runId } = this.deliver(target);
    this.publish(this.store.tasks.setGateStage(subtask.id, subtask.version, 'human', { stage: 'review', outcome: 'human', runId, reason: '拿不准', kind: 'stuck' }).events);
  }

  deny(target: SubtaskRecord): void {
    const { store } = this;
    const session = store.tasks.getSessionOfSubtask(target.id)!;
    const run = store.runs.createRun({ subtaskId: target.id, sessionId: session.id, runtime: 'claude' }).record;
    const text = `审批${++this.n}号`;
    const asked = store.runs.requestApproval({ runId: run.id, kind: 'command', riskLevel: 'medium', summary: text, detail: null, cwd: null, nativeRequestId: null, ttlMs: 60_000 }).record;
    this.fact(text, target.taskId);
    this.publish(store.runs.decideApproval(asked.id, asked.version, 'denied', 'desktop').events);
  }

  stopTask(taskId: string): void {
    this.publish(this.store.transaction(() => [...this.store.tasks.requestStop(taskId, 'desktop', this.sessionId), ...this.store.coordinator.dropTaskWakes(taskId, '叫停了')]));
    this.stopped.add(taskId);
  }

  taskOf(round: Round): string | undefined {
    return round.wake.trigger === 'task_event' ? this.store.coordinator.wakeTask(round.wake.id) : undefined;
  }
}

/** 一个种子排一串动作；同一个种子在开关开着、关着时动作完全一样（只看步骤的状态，不看开了几轮）。 */
async function play(seed: number): Promise<Replay> {
  const pick = random(seed);
  const replay = await Replay.open();
  const tasks = [replay.addTask(3), replay.addTask(5), replay.addTask(4)];
  const reworks = new Map<string, number>();
  for (let i = 0; i < STEPS; i++) {
    const taskId = tasks[Math.floor(pick() * tasks.length)]!;
    const dice = pick();
    const which = pick();
    const ok = pick() > 0.3;
    if (dice < 0.62) {
      const open = replay.stopped.has(taskId) ? [] : replay.store.tasks.listSubtasks(taskId).filter((s) => s.status === 'queued');
      const step = open[Math.floor(which * open.length)];
      if (step && dice < 0.3) replay.pass(step);
      else if (step && dice < 0.45 && (reworks.get(step.id) ?? 0) < 2) {
        reworks.set(step.id, (reworks.get(step.id) ?? 0) + 1);
        replay.rework(step);
      } else if (step && dice < 0.55) replay.deny(step);
      else if (step && dice >= 0.55 && which < 0.4) replay.handToUser(step);
    } else if (dice < 0.7) replay.say(`第 ${i} 句`);
    else if (dice < 0.93) replay.finish(ok);
    else if (dice < 0.97) replay.restart();
    else if (which < 0.3 && !replay.stopped.has(taskId)) replay.stopTask(taskId);
    if (pick() < 0.7) await replay.settle();
  }
  // 收尾：把排着的跑完；再说几句话，把攒着的都带走
  for (let i = 0; i < 40; i++) {
    await replay.settle();
    replay.finish(true);
  }
  for (let i = 0; i < 5; i++) {
    replay.say(`最后第 ${i} 句`);
    await replay.settle();
    replay.finish(true);
    await replay.settle();
  }
  return replay;
}

afterEach(() => setEvalGroups([]));

const isOrdinary = (w: WakeRecord) => /交付并通过验收|的审批被拒绝|交给用户处理/.test(w.summary);

describe('普通进度由宿主记：离线回放', { timeout: 120_000 }, () => {
  it.each([[[]], [['host_progress']]] as EvalGroup[][][])('固定的一串（%j）：正为任务开着一轮时叫停它、接着重启，连着两次，都不再为它开一轮；没叫停的照旧重开', async (groups) => {
    for (const stop of [true, false]) {
      setEvalGroups(groups);
      const replay = await Replay.open();
      const taskId = replay.addTask(2);
      const first = () => replay.store.tasks.listSubtasks(taskId).find((s) => s.status === 'queued')!;
      // 第二次退回，开关开着也照样开一轮
      for (let i = 0; i < 2; i++) {
        replay.rework(first());
        await replay.settle();
        if (i === 0) replay.finish(true);
        await replay.settle();
      }
      const before = replay.rounds.length;
      expect(replay.rounds.at(-1)!.ok).toBeNull();
      expect(replay.taskOf(replay.rounds.at(-1)!)).toBe(taskId);
      if (stop) replay.stopTask(taskId);
      for (let i = 0; i < 2; i++) {
        replay.restart();
        await replay.settle();
      }
      expect(replay.afterStop).toEqual([]);
      expect(replay.rounds.length - before).toBe(stop ? 0 : 2);
      replay.store.close();
    }
  });

  it(`${SEEDS} 个种子：普通进度不多开一轮、叫停后不开轮、进度不丢；同一串事件比关着时少开轮`, async () => {
    const total = { on: 0, off: 0, facts: 0, retried: 0, stopped: 0 };
    for (let seed = 1; seed <= SEEDS; seed++) {
      setEvalGroups([]);
      const off = await play(seed);
      expect(off.store.coordinator.wakesNoted(off.sessionId, CARRIED_NOTE, 500), `种子 ${seed}：关着时不该有只记进度的`).toEqual([]);
      expect(off.rounds.some((r) => r.prompt.includes('PalDock 记下的进度')), `种子 ${seed}：关着时提示词里不该有`).toBe(false);
      total.off += off.rounds.filter((r) => r.wake.trigger === 'task_event').length;
      off.store.close();

      setEvalGroups(['host_progress']);
      const on = await play(seed);
      const events = on.rounds.filter((r) => r.wake.trigger === 'task_event');
      total.on += events.length;
      expect(events.filter((r) => isOrdinary(r.wake)).map((r) => r.wake.summary), `种子 ${seed}：普通进度开了轮`).toEqual([]);
      for (const r of events.filter((x) => x.wake.summary.startsWith(PROGRESS_WAKE_MARK))) {
        expect(r.wake.summary, `种子 ${seed}`).toContain('被退回重做');
        expect(r.prompt, `种子 ${seed}：第二次退回要带上次数和理由`).toContain('自动退回过 2 次');
      }
      expect(on.afterStop.map((r) => r.wake.summary), `种子 ${seed}：叫停后还为它开轮`).toEqual([]);
      // 不丢：每一条都在它发生以后开的、跑成的某一轮提示词里
      const good = (after: number) => on.rounds.slice(after).filter((r) => r.ok);
      for (const f of on.facts) {
        expect(good(f.after).some((r) => r.prompt.includes(f.text)), `种子 ${seed}：任务 #${taskRef(f.taskId)} 的「${f.text}」没带到`).toBe(true);
      }
      expect(on.store.coordinator.wakesNoted(on.sessionId, CARRIED_NOTE, 500), `种子 ${seed}：还攒着没带的`).toEqual([]);
      total.facts += on.facts.length;
      total.retried += on.rounds.filter((r) => !r.ok && r.prompt.includes('PalDock 记下的进度')).length;
      total.stopped += on.stopped.size;
      on.store.close();
    }
    // 回放真的走到了要考的地方：带着进度没跑成的轮、叫停过的任务都不少
    expect(total.retried, JSON.stringify(total)).toBeGreaterThan(SEEDS);
    expect(total.stopped, JSON.stringify(total)).toBeGreaterThan(5);
    expect(total.on, JSON.stringify(total)).toBeLessThan(total.off / 2);
    if (process.env.PALDOCK_REPLAY_REPORT) writeFileSync(process.env.PALDOCK_REPLAY_REPORT, `${JSON.stringify({ seeds: SEEDS, ...total })}\n`);
  });
});
