import { noticeRef, type MainSessionRecord, type StorePort } from '@paldock/contracts';
import { taskMachine, taskRef, visibleLine } from '@paldock/domain';
import { taskBlock } from './progress-digest.js';

/**
 * 协调助手换新会话时宿主写的一段（自主协作专项 AR-3，context_budget 组，评估开关后面）：没结束的任务、它们按的要求、等用户答的问题。
 * 都从库里现取，摘要和记忆说得不一样时以这一段为准。
 */

const MAX_TASKS = 5;
const REQUIREMENT_CHARS = 500;
const NOTE_CHARS = 200;
const MAX_QUESTIONS = 5;
const QUESTION_CHARS = 300;
/** 整段的上限（唤醒提示词按层装，太长会把后面的偏好、记忆挤掉）。 */
export const HOST_FACTS_CHARS = 6000;

const clip = (text: string, max: number): string => {
  const line = visibleLine(text.replace(/\s+/g, ' '));
  return line.length > max ? `${line.slice(0, max)}…（全文 ${line.length} 字）` : line;
};

/** shown：这一轮已经写过现状的任务，只补要求，不再列步骤。没有可写的返回 undefined。 */
export function hostFacts(store: StorePort, session: MainSessionRecord, shown: ReadonlySet<string> = new Set()): string | undefined {
  const open = store.tasks.tasksFromConversation(session.taskId, 50).map((t) => t.task).filter((t) => !taskMachine.isTerminal(t.status) && !t.stopRequestedAt);
  const lines: string[] = [];
  let used = 0;
  let left = 0;
  for (const task of open) {
    const requirement = store.requirements.current(task.id);
    const notes = store.requirements.planNotes(task.id);
    const block = [
      shown.has(task.id) ? `- 任务 #${taskRef(task.id)}` : taskBlock(store, task),
      ...(requirement ? [`  要求（第 ${requirement.version} 版${requirement.source === 'none' ? '，没有找到用户原话' : '，用户原话'}）：${clip(requirement.body, REQUIREMENT_CHARS)}`] : []),
      ...notes.slice(-3).map((n) => `  用户对计划的意见：${clip(n, NOTE_CHARS)}`),
    ].join('\n');
    if (lines.length >= MAX_TASKS || (used > 0 && used + block.length > HOST_FACTS_CHARS)) {
      left += 1;
      continue;
    }
    used += block.length;
    lines.push(block);
  }
  const questions = store.coordinator.openQuestions(session.sessionId);
  if (lines.length === 0 && questions.length === 0) return undefined;
  return [
    '这是新开的会话。下面是 PalDock 记录里的事实，和摘要、记忆不一样时以这里为准：',
    ...(lines.length > 0 ? ['没结束的任务：', ...lines] : []),
    ...(left > 0 ? [`还有 ${left} 个没结束的任务没列，要看用 get_status`] : []),
    ...(questions.length > 0 ? ['等用户答的问题：', ...questions.slice(-MAX_QUESTIONS).map((q) => `- ${noticeRef(q.id)}：${clip(q.body, QUESTION_CHARS)}`)] : []),
  ].join('\n');
}
