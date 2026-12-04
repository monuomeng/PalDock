import type { PlanNodeView } from '@paldock/contracts';
import { h } from '../dom.js';
import { isUnmetClosed, nodeLabel, statusClass } from '../format.js';
import type { Act } from './approval-card.js';
import { nodeDecisions } from './plan-view.js';
import { reasonView } from './reason.js';

/**
 * 交给你决定的一步（AU-00 的未达成、卡住）：状态、原因（第一句，细节展开看）和能做的决定。
 * 任务群发言流和对话里用同一张（research-task-analysis.md 3.7：对话里不再是带 Q 编号的系统消息）；没有能做的决定时不出。
 * label 写在标题旁边（任务群里「第 N 步 · 开发助手」，对话里任务名）。
 */
export function decideCard(view: PlanNodeView, act: Act, label: string, inChat = false): HTMLElement | null {
  const buttons = nodeDecisions(view, act);
  const { subtask } = view;
  if (!subtask || buttons.length === 0) return null;
  const unmet = subtask.outcome === 'unmet';
  // 对话里写成要你做什么（和「需要你做」卡片一样一句话说清），任务群里照旧写状态
  const head = inChat ? (unmet ? '这一步没有达成，要你决定' : '这一步卡住了，要你处理') : nodeLabel(subtask);
  return h(
    'section',
    { id: `decide-${subtask.id}`, class: 's-card decide', 'aria-label': `${label}等你决定`, 'data-e2e': 'decide-card' },
    h('div', { class: 's-card-head' }, h('span', { class: statusClass(subtask.status, isUnmetClosed(subtask)) }, head), h('span', { class: 'hint' }, label), h('strong', {}, view.node.title)),
    subtask.statusReason ? h('div', { class: 'why' }, reasonView(subtask.statusReason)) : null,
    h('div', { class: 'actions' }, ...buttons),
  );
}
