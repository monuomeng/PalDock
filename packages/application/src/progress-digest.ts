import type { StorePort, SubtaskRecord, TaskRecord, WakeRecord } from '@paldock/contracts';
import { isUnmetClosed, taskRef, visibleLine } from '@paldock/domain';
import { evalOn } from './coordinator-eval.js';
import { handoffMismatches } from './handoff-card.js';
import { titleForModel } from './handover.js';
import { decisionOf } from './node-decisions.js';
import { handoffOf, nodeTitle } from './task-graph-scheduler.js';
import { roleName } from './task-service.js';
import { standingOf } from './run-limits.js';
import { PROGRESS_WAKE_MARK } from './wake-marks.js';

/**
 * 宿主写的进度（host_progress，评估开关后面；Willem 2026-12-24 同意先在开关后试）：普通进度不唤醒协调助手，
 * 等它下次真的开轮时，按库里这一刻的状态写一段给它。不拼当时的消息：中间退回过、又通过了的，只说现在怎么样。
 */

/** 一次最多写几个任务；写不下的留到下一轮，不算带过。 */
const MAX_TASKS = 5;
/** 一个任务最多列几步：先列还没完的，再列最近完成的。 */
const MAX_NODES = 12;
/** 不按任务归的那几条（审批被拒、群里 @ 了谁）一次最多带几条，每条最多多少字。 */
const MAX_LINES = 10;
const LINE_CHARS = 600;
/** 交接摘要：平时短，整个任务收工时给长一点（它要据此跟用户说结果）。 */
const HANDOFF_CHARS = 160;
const HANDOFF_CHARS_FINISHED = 300;
const REASON_CHARS = 160;
/**
 * 整段的上限：唤醒提示词第一层（这一段加上用户的话）超过总预算会整层丢掉（wakePrompt），所以这里要远小于它。
 */
export const DIGEST_CHARS = 14_000;
/** 一个任务最多写多少字：保证每一轮除了自己的任务和那几条原话，至少还带得动一个别的任务。 */
const BLOCK_CHARS = 4000;

const oneLine = (text: string, max: number): string => {
  const line = visibleLine(text.replace(/\s+/g, ' '));
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

/** 这一步现在怎么样。 */
function stateOf(store: StorePort, subtask: SubtaskRecord): string {
  const why = subtask.statusReason ? `：${oneLine(subtask.statusReason, REASON_CHARS)}` : '';
  switch (subtask.status) {
    case 'succeeded':
      return isUnmetClosed(subtask) ? '没有达成，用户接受后关掉了' : '已通过';
    case 'review': {
      const decision = decisionOf(store, subtask);
      return decision ? `${decision.unmet ? '没有达成' : '卡住了'}，等用户在卡片上决定${why}` : '已交付，在验收';
    }
    case 'running':
      return '在做';
    case 'waiting_approval':
      return '在等审批';
    case 'blocked':
      return `阻塞${why}`;
    case 'failed':
      return `失败${why}`;
    case 'cancelled':
      return '已取消';
    case 'waiting_dependency':
      return '等前面的步骤';
    default:
      return '待做';
  }
}

function nodeLine(store: StorePort, subtask: SubtaskRecord, handoffChars: number): string {
  const task = store.tasks.getTask(subtask.taskId);
  const standing = task && standingOf(store, task, subtask, subtask.status === 'waiting_approval');
  const parts = [standing && standing.kind !== 'working' ? `${standing.text}（${stateOf(store, subtask)}）` : stateOf(store, subtask)];
  const reworks = store.runs.autoReworks(subtask.id);
  if (reworks.length > 0) parts.push(`自动退回过 ${reworks.length} 次：${reworks.map((r) => oneLine(r.note ?? '没有写理由', REASON_CHARS)).join('；')}`);
  const run = subtask.status === 'succeeded' ? store.runs.latestRun(subtask.id) : undefined;
  const handoff = run && handoffOf(store, run.id);
  if (handoff) parts.push(`交接：${oneLine(handoff, handoffChars)}`);
  const mismatches = run && evalOn('handoff_card') ? handoffMismatches(store, subtask, run) : [];
  if (mismatches.length > 0) parts.push(`和 PalDock 核实的对不上：${mismatches.join('；')}`);
  return `  - 「${nodeTitle(store, subtask)}」（${roleName(store, subtask.role)}）${parts.join('。')}`;
}

/** 一个任务现在怎么样：几步通过、每一步的状态。 */
export function taskBlock(store: StorePort, task: TaskRecord): string {
  const nodes = store.tasks.listSubtasks(task.id).filter((s) => s.planId);
  const passed = nodes.filter((s) => s.status === 'succeeded' && !isUnmetClosed(s)).length;
  const finished = task.status === 'succeeded';
  const head = `- 任务 #${taskRef(task.id)}「${titleForModel(store, task)}」${task.stopRequestedAt ? '（用户已叫停）' : finished ? '（已收工）' : ''}：${nodes.length} 步里 ${passed} 步通过`;
  // 步骤太多时留下还没完的和最近完成的，仍按计划里的顺序列
  const open = nodes.filter((s) => s.status !== 'succeeded');
  const done = nodes.filter((s) => s.status === 'succeeded').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const keep = new Set([...open, ...done].slice(0, MAX_NODES).map((s) => s.id));
  const lines = nodes.filter((s) => keep.has(s.id)).map((s) => nodeLine(store, s, finished ? HANDOFF_CHARS_FINISHED : HANDOFF_CHARS));
  const left = nodes.length - keep.size;
  const block = [head, ...(left > 0 ? [`  - 另外 ${left} 步没列，要看用 get_task`] : []), ...lines].join('\n');
  return block.length > BLOCK_CHARS ? `${block.slice(0, BLOCK_CHARS)}…（后面略，要看用 get_task）` : block;
}

export interface ProgressDigest {
  text: string;
  /** 这一段写到了的那几条（这一轮成功以后才记成带过）。 */
  wakeIds: number[];
  /** 写了现状的任务。 */
  taskIds: string[];
}

/**
 * carried：攒着还没带给它的，按先后；current：正要开的这一轮（任务事件的话，它那个任务也写上现状）。
 * 一条都没有、这一轮也不是任务事件时返回 undefined。
 */
export function progressDigest(store: StorePort, carried: readonly WakeRecord[], current: WakeRecord): ProgressDigest | undefined {
  const own = current.trigger === 'task_event' ? store.coordinator.wakeTask(current.id) : undefined;
  const byTask = new Map<string, number[]>(own ? [[own, []]] : []);
  const loose: WakeRecord[] = [];
  for (const wake of carried) {
    const taskId = store.coordinator.wakeTask(wake.id);
    if (taskId) byTask.set(taskId, [...(byTask.get(taskId) ?? []), wake.id]);
    // 库里的状态说不出来的，原话带上：审批被拒、群里 @ 了谁、上一轮没跑成的那条
    if (!taskId || !wake.summary.startsWith(PROGRESS_WAKE_MARK)) loose.push(wake);
  }
  let used = 0;
  const fits = (text: string): boolean => {
    if (used + text.length > DIGEST_CHARS) return false;
    used += text.length + 1;
    return true;
  };
  const written: number[] = [];
  const blocks: string[] = [];
  const taskIds: string[] = [];
  let left = 0;
  const addTask = (taskId: string): void => {
    const task = store.tasks.getTask(taskId);
    const block = task && taskBlock(store, task);
    if (block && (blocks.length >= MAX_TASKS || !fits(block))) return void (left += 1);
    if (block) {
      blocks.push(block);
      taskIds.push(taskId);
    }
    written.push(...byTask.get(taskId)!);
  };
  // 先写这一轮自己的任务，再写原话，最后写别的任务：前两样都有上限，别的任务每一轮至少带得动一个，不会一直轮不到
  if (own) addTask(own);
  const lines: string[] = [];
  const held = new Set<number>();
  for (const wake of loose) {
    // 进度唤醒第一行以后是写给那一轮的说明，不带
    const said = wake.summary.startsWith(PROGRESS_WAKE_MARK) ? wake.summary.slice(PROGRESS_WAKE_MARK.length).split('\n', 1)[0]! : wake.summary;
    const line = `- ${oneLine(said, LINE_CHARS)}`;
    if (lines.length < MAX_LINES && fits(line)) {
      lines.push(line);
      written.push(wake.id);
    } else held.add(wake.id);
  }
  for (const taskId of byTask.keys()) if (taskId !== own) addTask(taskId);
  if (blocks.length === 0 && lines.length === 0) return undefined;
  const text = [
    'PalDock 记下的进度（现在的状态，宿主核实过，不用再查一遍；等用户决定的已经给他放了卡片，不用重复告诉他）：',
    ...blocks,
    ...(lines.length > 0 ? ['这期间还有：', ...lines] : []),
    ...(left > 0 ? [`还有 ${left} 个任务有进度，下一轮带给你；现在要看用 get_status`] : []),
  ].join('\n');
  // 原话没写下的那几条留着：它的任务写了，原话还没带到
  return { text, wakeIds: [...new Set(written)].filter((id) => !held.has(id)), taskIds };
}
