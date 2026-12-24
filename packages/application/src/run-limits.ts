import type { ApprovalRecord, RunRecord, StepStanding, StorePort, SubtaskRecord, TaskRecord } from '@paldock/contracts';
import { idleRounds, isUnmetClosed, LIMIT_REACHED, limitsClose, limitsHit, spendOf, stepStanding, STANDING_LABEL, type TaskLimits, type TaskSpend } from '@paldock/domain';
import { evalOn } from './coordinator-eval.js';
import { titleForModel } from './handover.js';
import { nodeTitle } from './task-graph-scheduler.js';

/**
 * 没人看着时的护栏（自主协作专项 AR-5，run_limits 组，评估开关后面）：任务用了多少、到没到上限、做到哪、有没有进展。
 * 停执行器在 run-supervisor.ts，没有进展在 review-gate.ts 判。到过上限、收尾、再给一份都记在审计里，重启后还认得，不加表。
 */

const LIMIT_ACTION = 'task.limit';
const actorOf = (taskId: string) => `task:${taskId}`;

export interface LimitState {
  /** 从这时起算（你上次说接着做的时候）；没有过为空串，从头算。 */
  since: string;
  /** 已经请助手收尾过。 */
  closing: boolean;
  /** 到上限停下了：到了哪几样；没停为 null。 */
  stopped: string | null;
}

export function limitState(store: StorePort, taskId: string): LimitState {
  const state: LimitState = { since: '', closing: false, stopped: null };
  for (const e of store.audit.ofActor(actorOf(taskId), LIMIT_ACTION)) {
    if (e.result === 'extend') Object.assign(state, { since: e.at, closing: false, stopped: null });
    else if (e.result === 'closing') state.closing = true;
    else if (e.result === 'stop') state.stopped = e.target ?? '';
  }
  return state;
}

export const markLimit = (store: StorePort, taskId: string, mark: 'closing' | 'stop' | 'extend', what: string | null = null): void => store.audit.append(actorOf(taskId), LIMIT_ACTION, what, mark);

/** 这个任务到上限停下了、你还没说接着做（组关着时一律不是）。 */
export const stoppedAtLimit = (store: StorePort, taskId: string): boolean => evalOn('run_limits') && limitState(store, taskId).stopped !== null;

/** 这个任务从 since 起用了多少；live 是正在跑的那几轮到现在的用量（库里要等一轮结束才有）。 */
export function taskSpend(store: StorePort, taskId: string, since: string, live: ReadonlyMap<string, number>, nowMs = Date.now()): TaskSpend {
  const { runs, waits } = store.runs.spendOfTask(taskId, since);
  const ms = (at: string | null) => (at === null ? nowMs : Date.parse(at));
  return spendOf(
    runs.map((r) => ({
      from: Date.parse(r.startedAt),
      to: ms(r.endedAt),
      tokens: Math.max(r.tokens, live.get(r.id) ?? 0),
      endCode: r.endCode,
      waits: waits.filter((w) => w.runId === r.id).map((w) => ({ from: Date.parse(w.from), to: ms(w.to) })),
    })),
  );
}

export const limitHits = (spend: TaskSpend, limits: TaskLimits, starting: boolean): string | null => limitsHit(spend, limits, starting).join('、') || null;
export const nearLimit = limitsClose;

/** 停下的那一步写的原因。 */
export const limitReason = (hits: string): string => `${LIMIT_REACHED}：${hits}。要接着做就点恢复或重新开始，会再给一份同样的上限`;

/** 快到上限时跟助手说的话：开工时接在说明后面，正在跑的插一句。 */
export const CLOSING_NOTE = '（PalDock：这个任务的额度、时间或轮数快用完了，请收尾：把手上这一小块做完、能交的先交，不要再铺开新的；没做完的在交接里写清楚做到哪、还差什么。到了上限 PalDock 会直接停下。）';

/** 到上限停下时在对话里说的话：到了哪样、每一步做到哪、怎么接着做。在停之前算，看得到哪几步正在做。 */
export function limitNote(store: StorePort, task: TaskRecord, hits: string): string {
  const steps = store.tasks.listSubtasks(task.id);
  const passed = steps.filter((s) => s.status === 'succeeded' && !isUnmetClosed(s)).length;
  const left = steps.flatMap((s) => {
    const at = whereabouts(s);
    return at ? [`- ${s.planId ? `「${nodeTitle(store, s)}」` : '这个任务'}：${at}`] : [];
  });
  const progress = steps.some((s) => s.planId) ? `${steps.length} 步里 ${passed} 步通过。` : '';
  return [`「${titleForModel(store, task)}」${LIMIT_REACHED}了：${hits}。`, `做到哪：${progress}`, ...left, '要接着做，在任务里那几步上点「恢复」「重新开始」或写下怎么做，会再给一份同样的上限；不做了就说结束这个任务。'].join('\n');
}

function whereabouts(subtask: SubtaskRecord): string | undefined {
  switch (subtask.status) {
    case 'running':
    case 'waiting_approval':
      return '做到一半停下的，改动留在它的工作目录里，没有验收';
    case 'review':
      return '交付了，还没验收完';
    case 'blocked':
      return '之前就停着';
    case 'succeeded':
    case 'failed':
    case 'cancelled':
      return undefined;
    default:
      return '还没开始这一轮';
  }
}

/**
 * 这一步末尾连着几轮没有新东西。只往回看自动接着做的那几轮（闸门退回、重启续做）：你说了接着做、协调助手新派的，从那一轮重新数。
 * 没取到证据的（失败、被打断）说不清，不算在里面。
 */
export function idleTail(store: StorePort, subtaskId: string, same: (a: string, b: string) => boolean): number {
  const origin = new Map(store.dispatches.ofSubtask(subtaskId).map((d) => [d.runId, d.origin]));
  const rounds = store.runs.runDetails(subtaskId, { messages: false }).filter((r) => r.run.purpose === 'work');
  const from = rounds.findLastIndex((r) => !['gate', 'restart'].includes(origin.get(r.run.id) ?? 'gate'));
  const traces = rounds
    .slice(Math.max(from, 0))
    .filter((r) => r.result)
    .map((r) => {
      const handoff = store.runs.getHandoff(r.run.id);
      return { diffStat: r.result!.diffStat, commitSha: r.result!.commitSha, handoff: handoff?.summary ?? null, goalMet: handoff ? handoff.goalMet === null ? null : !!handoff.goalMet : null };
    });
  return idleRounds(traces, same);
}

/** 批准过、但结果没核实到的远程变更：后来同一条做成了的不算。 */
function unclearChanges(store: StorePort, taskId: string): ApprovalRecord[] {
  const all = store.runs.remoteChangesOfTask(taskId);
  return all.filter((a, i) => a.outcome === 'unreported' && !all.slice(i + 1).some((b) => b.summary === a.summary && b.outcome === 'succeeded'));
}

/** 这一步开工时带上：上几轮批准过、不知道做成没有的远程变更，先核实，不要直接再做一遍。 */
export function unclearChangesNote(store: StorePort, subtask: SubtaskRecord): string | undefined {
  const mine = unclearChanges(store, subtask.taskId).filter((a) => store.runs.getRun(a.runId)?.subtaskId === subtask.id);
  if (mine.length === 0) return undefined;
  const lines = [...new Set(mine.map((a) => a.summary))].slice(-10).map((s) => `- ${s}`);
  return `（PalDock：下面这些对外的操作之前批准过，但没有收到结果，可能已经做过了。先用只读的办法核实，确认没做成再重新提出，不要直接再做一遍：\n${lines.join('\n')}）`;
}

/** 又来问同一条远程变更：在审批里先说清楚上一次怎么样了。 */
export function repeatedChange(store: StorePort, taskId: string, summary: string): string | undefined {
  const last = store.runs.remoteChangesOfTask(taskId).findLast((a) => a.summary === summary && a.outcome !== 'failed');
  if (!last) return undefined;
  return last.outcome === 'succeeded' ? '注意：同一条在这个任务里已经批准并做成过一次，再批就会再做一遍。' : '注意：同一条之前批准过，结果没有核实到，可能已经做过了。先核实再决定。';
}

/** 一步现在算哪种（六种之一）；组关着、还没轮到、已经通过的没有。asksYou：有审批或卡片在等你。 */
export function standingOf(store: StorePort, task: TaskRecord, subtask: SubtaskRecord, asksYou: boolean): { kind: StepStanding; text: string } | undefined {
  if (!evalOn('run_limits')) return undefined;
  const last: RunRecord | undefined = store.runs.latestRun(subtask.id);
  const settled = subtask.status === 'blocked' || subtask.status === 'review';
  const kind = stepStanding({
    status: subtask.status,
    human: subtask.gateStage === 'human',
    statusReason: subtask.statusReason,
    taskStopped: !!task.stopRequestedAt,
    asksYou,
    waitingJob: store.processes.jobsWaiting(subtask.id).some((j) => j.outcome === null),
    lastEnd: last?.endCode ?? null,
    exitUnclear: !!last && settled && (last.exitState === 'unverified' || last.status === 'unconfirmed' || store.runs.oldLocks().some((l) => l.runId === last.id)),
    changeUnclear: !!last && settled && unclearChanges(store, task.id).some((a) => a.runId === last.id),
  });
  return kind && { kind, text: STANDING_LABEL[kind] };
}
