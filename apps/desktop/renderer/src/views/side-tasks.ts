import type { PlanDetail, TaskStatus } from '@paldock/contracts';
import { h } from '../dom.js';
import { taskLink } from '../router.js';

/**
 * 对话页右栏「这个对话的任务」（2026-11-30 实测：已取消的任务仍显示「已确认」）。
 * 计划确认后一直是「已确认」，所以状态看任务本身；结束了的（完成、取消、失败、退回）收进「已结束」。
 */
export interface SideTaskState {
  label: string;
  /** 状态文字的样式：waiting 橙、bad 红、ok 绿、空为默认。 */
  tone: 'waiting' | 'bad' | 'ok' | 'active' | '';
  ended: boolean;
}

const TASK_STATE: Record<TaskStatus, SideTaskState> = {
  draft: { label: '进行中', tone: 'active', ended: false },
  queued: { label: '进行中', tone: 'active', ended: false },
  running: { label: '进行中', tone: 'active', ended: false },
  waiting_dependency: { label: '进行中', tone: 'active', ended: false },
  waiting_approval: { label: '等你批准', tone: 'waiting', ended: false },
  blocked: { label: '阻塞', tone: 'bad', ended: false },
  succeeded: { label: '已完成', tone: 'ok', ended: true },
  failed: { label: '失败', tone: 'bad', ended: true },
  cancelled: { label: '已取消', tone: '', ended: true },
};

export function sideTaskState({ plan, taskStatus }: Pick<PlanDetail, 'plan' | 'taskStatus'>): SideTaskState {
  const state = TASK_STATE[taskStatus];
  if (plan.status === 'rejected') return { label: '已退回', tone: '', ended: true };
  if (plan.status === 'proposed' && !state.ended) return { label: '等你确认', tone: 'waiting', ended: false };
  return state;
}

/** 进度条每一格：取消的节点不算完成，单独淡显。 */
const PROGRESS: Partial<Record<string, string>> = { succeeded: 'done', waiting_approval: 'waiting', review: 'waiting', blocked: 'bad', failed: 'bad', running: 'active', queued: 'active', cancelled: 'off' };

function sideTask(detail: PlanDetail): HTMLElement {
  const { plan, nodes } = detail;
  const state = sideTaskState(detail);
  const title = nodes.length === 1 ? nodes[0]!.node.title : `${nodes[0]?.node.title ?? '任务'} 等 ${nodes.length} 步`;
  return h(
    'a',
    { class: `side-task${state.ended ? ' ended' : ''}`, href: taskLink(plan.taskId) },
    h('span', {}, title),
    h('span', { class: `side-state ${state.tone}` }, state.label),
    h('span', { class: 'progress', 'aria-hidden': 'true' }, ...nodes.map((n) => h('span', { class: PROGRESS[n.subtask?.status ?? ''] ?? '' }))),
  );
}

/** 每个任务取最新一版计划；进行中和等你确认的在上面，结束了的默认收起。 */
export function sideTasksView(plans: readonly PlanDetail[]): HTMLElement {
  const latest = new Map<string, PlanDetail>();
  for (const p of plans) latest.set(p.plan.taskId, p);
  if (latest.size === 0) return h('p', { class: 'empty' }, '还没有任务。');
  const all = [...latest.values()];
  const open = all.filter((p) => !sideTaskState(p).ended);
  const ended = all.filter((p) => sideTaskState(p).ended);
  return h(
    'div',
    { class: 'session-group' },
    open.length === 0 ? h('p', { class: 'empty' }, '没有进行中的任务。') : null,
    ...open.map(sideTask),
    ended.length > 0 ? h('details', { class: 'ended-tasks' }, h('summary', {}, `已结束（${ended.length}）`), ...ended.map(sideTask)) : null,
  );
}
