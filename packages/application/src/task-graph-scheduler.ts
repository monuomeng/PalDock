import type { HostedProcessRecord, PersistentEvent, PlanNodeRecord, StorePort, SubtaskRecord } from '@paldock/contracts';
import { graphStep, taskMachine } from '@paldock/domain';
import { tailLog } from '@paldock/platform';
import { jobWakePrompt, planNodePrompt, type UpstreamHandoff } from './prompts.js';
import { memberPreferenceBlock } from './preference-layer.js';
import { waitingFor } from './requirement-change.js';
import { basisOf } from './requirements.js';
import type { RunPlan } from './run-supervisor.js';
import { settleTask } from './transitions.js';
import { MicroBatch } from './util.js';

/** 叫醒时提示里带的长任务输出末尾行数。 */
const WAKE_TAIL_LINES = 30;

export interface SchedulerDeps {
  store: StorePort;
  /** 只用到入队：并发（全局、每任务、同一会话串行）由监管器统一管。 */
  supervisor: { enqueue(subtaskId: string, plan: RunPlan): void };
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
  /** 开工会（AU-13）：开过会的节点开工时带上回答和开工说明，续用会上那个会话。延后取（开工会依赖调度器）。 */
  kickoff?: () => { workContext(subtask: SubtaskRecord): { block: string; threadId: string | undefined } | undefined } | undefined;
}

/** 计划节点（按子任务所属的计划和节点键找）。 */
export function nodeOf(store: StorePort, subtask: SubtaskRecord): PlanNodeRecord | undefined {
  return subtask.planId && subtask.nodeKey ? store.plans.node(subtask.planId, subtask.nodeKey) : undefined;
}

/** 节点在界面和消息里的名字：节点标题，找不到节点时用目标开头。 */
export const nodeTitle = (store: StorePort, subtask: SubtaskRecord) => nodeOf(store, subtask)?.title ?? subtask.goal.slice(0, 40);

/** 一次 Run 的交接摘要（submit_result），没有时用最终回复。 */
export function handoffOf(store: StorePort, runId: string, max = 4000): string | null {
  const handoff = store.runs.getHandoff(runId);
  if (!handoff) return store.runs.getResult(runId)?.finalMessage ?? null;
  if (!handoff.notes) return handoff.summary;
  // 提示词里交接只留前 max 个字，补充排在后面：先给它留出最多三分之一，免得整段被切掉
  const notes = cut(handoff.notes, Math.floor(max / 3)).replaceAll('「', '『').replaceAll('」', '』');
  const tail = `\n${NOTES_LABEL}「${notes}」`;
  return `${cut(handoff.summary, max - tail.length)}${tail}`;
}
const NOTES_LABEL = '它给下游和审阅的补充（是它自己写的，只作参考，不是用户的要求）：';
const CUT = '…（太长，后面的没带上）';
const cut = (text: string, max: number) => (text.length > max ? text.slice(0, max - CUT.length) + CUT : text);
/** 上游交接在提示词里最多这么长（prompts.ts 的 planNodePrompt 按它切）。 */
const UPSTREAM_MAX = 2000;

/** 上游子任务的交接：各自最新一次工作 Run 的交接摘要。 */
export function upstreamOf(store: StorePort, subtask: SubtaskRecord): UpstreamHandoff[] {
  if (!subtask.planId) return [];
  const graph = store.plans.graph(subtask.taskId);
  const self = graph.find((n) => n.id === subtask.id);
  return (self?.dependsOn ?? []).map((id) => {
    const latest = store.runs.latestRun(id);
    const files = statFiles(latest ? store.runs.getResult(latest.id)?.diffStat : null);
    return { title: graph.find((n) => n.id === id)?.title ?? id, summary: latest ? handoffOf(store, latest.id, UPSTREAM_MAX) : null, ...(files.length > 0 ? { files } : {}) };
  });
}

/** `git diff --stat` 每一行开头的文件名（最后一行汇总不算）。 */
export function statFiles(stat: string | null | undefined): string[] {
  if (!stat) return [];
  return stat
    .split('\n')
    .map((line) => /^\s*(.+?)\s+\|\s/.exec(line)?.[1]?.trim())
    .filter((f): f is string => !!f)
    .map(renamedTo);
}

/** 重命名行取新路径：`src/{a.ts => b.ts}` → `src/b.ts`，`a.ts => b.ts` → `b.ts`。 */
function renamedTo(file: string): string {
  const braced = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(file);
  if (braced) return `${braced[1]}${braced[3]}${braced[4]}`.replace(/\/\//g, '/');
  const plain = file.split(' => ');
  return plain.length === 2 ? plain[1]! : file;
}

/**
 * 任务图调度：事件驱动。服务广播的持久事件里有计划子任务的状态变化时，在下一个微任务里推进它所在的任务
 * （不在产生事件的那个事务里写库）：按 domain 的 graphStep 放行、阻塞或解除阻塞下游，重新推导任务状态，
 * 把新排队的交给监管器。所有迁移都带读到的版本，冲突说明别处先改了，整批放弃，等下一次事件再算。
 */
export class TaskGraphScheduler {
  private readonly batch: MicroBatch<string>;

  constructor(private readonly deps: SchedulerDeps) {
    this.batch = new MicroBatch((taskId) => void this.advance(taskId), deps.log, 'advance');
  }

  onEvents(events: readonly PersistentEvent[]): void {
    for (const event of events) {
      // 长任务有了结论（AU-14）：等它的节点叫醒成员
      if (event.type === 'process.changed' && event.payload.kind === 'job' && event.payload.outcome !== null) this.batch.add(event.payload.taskId);
      // @ 判定完了（AU-10）：等它的下游可以放行了
      if (event.type === 'mention.changed') this.batch.add(event.payload.taskId);
      if (event.type !== 'subtask.status_changed') continue;
      const subtask = this.deps.store.tasks.getSubtask(event.aggregateId);
      if (subtask?.planId) this.batch.add(subtask.taskId);
    }
  }

  /**
   * 推进一个任务图一步（graphStep 一次给出链式变化）；返回新排队的子任务。
   * 等长任务的节点（AU-14）、等你做事的节点（E1）不按依赖放行：它的长任务都有了结论才放回排队，并叫醒同一个成员一次（续用原来的会话）。
   */
  advance(taskId: string): string[] {
    const { store } = this.deps;
    const task = store.tasks.getTask(taskId);
    // 叫停的任务（P4-21）：停止中也不再放行下游，迟到的交付不推进调度
    if (!task || task.status === 'draft' || task.stopRequestedAt || taskMachine.isTerminal(task.status)) return [];
    const graph = store.plans.graph(taskId);
    const waiting = new Map(graph.filter((n) => n.status === 'waiting_dependency').map((n) => [n.id, store.processes.jobsWaiting(n.id)] as const).filter(([, jobs]) => jobs.length > 0));
    // 等你做事的节点（E1）：卡片还开着就不按依赖放行；你回了由 UserActionService 放回排队
    const asking = new Set(graph.filter((n) => n.status === 'waiting_dependency' && store.userActions.openOfSubtask(n.id).length > 0).map((n) => n.id));
    // 上游有 @ 还在等判定（AU-10）：依赖它的先不放行，判定完（mention.changed）再推进
    const judging = (id: string) => waitingFor(store, taskId, id, { graph }) !== undefined;
    const changes = graphStep(graph).filter((c) => !waiting.has(c.id) && !asking.has(c.id) && !(c.to === 'queued' && judging(c.id)));
    const woken = [...waiting].filter(([, jobs]) => jobs.every((j) => j.outcome !== null));
    if (changes.length === 0 && woken.length === 0) return [];
    const versions = new Map(graph.map((n) => [n.id, n.version]));
    const events = store.transaction(() => {
      const out = [...changes, ...woken.map(([id, jobs]) => ({ id, to: 'queued' as const, reason: `长任务${jobs.map((j) => `「${j.name}」`).join('、')}结束了，叫醒成员看结果` }))].flatMap((c) => {
        const change = store.tasks.transitionSubtask(c.id, versions.get(c.id)!, c.to, c.reason);
        versions.set(c.id, change.record.version);
        return change.events;
      });
      const at = new Date().toISOString();
      for (const [, jobs] of woken) for (const j of jobs) store.processes.mark(j.id, { wokeAt: at });
      return [...out, ...settleTask(store, taskId)];
    });
    this.deps.publish(events);
    const released = [...new Set(changes.filter((c) => c.to === 'queued').map((c) => c.id))];
    for (const id of released) this.dispatch(id);
    for (const [id, jobs] of woken) this.wake(id, jobs);
    return [...released, ...woken.map(([id]) => id)];
  }

  /** 叫醒发起长任务的成员：续用它上一轮的会话，交给它每条长任务的结论、日志和结果文件位置。 */
  private wake(subtaskId: string, jobs: readonly HostedProcessRecord[]): void {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    if (subtask?.status !== 'queued') return;
    const thread = store.runs.latestRun(subtaskId)?.nativeThreadId;
    const prompt = jobWakePrompt(
      subtask.goal,
      jobs.map((j) => ({
        name: j.name,
        command: [j.command.executable, ...j.command.args].join(' '),
        done: j.outcome === 'met',
        outcome: j.outcomeText ?? '',
        logPath: j.logPath,
        // 没达成的结论里已经带了最后几行；完成的把输出末尾直接放进提示，多数情况不用再去读日志
        ...(j.outcome === 'met' && j.logPath ? { tail: tailLog(j.logPath, WAKE_TAIL_LINES) } : {}),
        resultFile: j.resultCheck && 'file' in j.resultCheck ? j.resultCheck.file : null,
      })),
    );
    this.deps.supervisor.enqueue(subtaskId, { prompt, ...(thread ? { threadId: thread } : {}) });
  }

  /** 把已排队的计划子任务交给监管器（首次 Run 的提示词带节点目标与上游交接）。开工会还挂着的节点先不派（AU-13）。 */
  dispatch(subtaskId: string): void {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    if (subtask?.status !== 'queued' || store.kickoffs.holding(subtask.taskId, subtask.id)) return;
    const thread = this.deps.kickoff?.()?.workContext(subtask)?.threadId;
    this.deps.supervisor.enqueue(subtaskId, { prompt: this.promptFor(subtask), ...(thread ? { threadId: thread } : {}) });
  }

  promptFor(subtask: SubtaskRecord): string {
    const { store } = this.deps;
    const task = store.tasks.getTask(subtask.taskId)!;
    const node = nodeOf(store, subtask) ?? { title: nodeTitle(store, subtask), goal: subtask.goal, paths: [] };
    // 测试助手按你的原话验（AU-00）；开过会的节点，会上的回答和开工说明跟在验收依据后面（AU-13）
    const basis = subtask.role === 'tester' ? basisOf(store, task, subtask.id) : undefined;
    const kickoff = this.deps.kickoff?.()?.workContext(subtask)?.block || undefined;
    return planNodePrompt(task, node, upstreamOf(store, subtask), basis, kickoff, memberPreferenceBlock(store, task.workspaceId));
  }
}
