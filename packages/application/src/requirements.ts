import type { StorePort, TaskRecord, TaskRequirementRecord } from '@paldock/contracts';

/**
 * 任务要求（AU-00）：验收以你的原话为准。协调助手写的任务目标、节点目标只是执行说明。
 * 原话在两个时刻记下：建任务时填写的目标（桌面表单、/new）；按计划做的任务在计划第一次确认时，从对话里取。
 */

/** 原话最长保留多少字（太长的截断，提示里写明）。 */
const MAX_BODY = 8000;

const clip = (text: string) => (text.length > MAX_BODY ? `${text.slice(0, MAX_BODY)}…（后面截断）` : text);

/** 建任务时填写的目标就是原话。 */
export function recordFormRequirement(store: StorePort, task: TaskRecord): TaskRequirementRecord {
  return store.requirements.current(task.id) ?? store.requirements.add({ taskId: task.id, kind: 'original', source: 'task_form', body: clip(task.goal) });
}

/**
 * 计划第一次确认时记下原话：对话里提这个任务计划前后你说的话，加上你确认 / 退回计划时写的意见。
 * 找不到你的消息（计划由任务事件触发）时记一条 none，验收按任务目标，提示里写明。已有要求的不再重记。
 */
export function recordPlanRequirement(store: StorePort, task: TaskRecord): void {
  if (store.requirements.current(task.id)) return;
  const messages = store.requirements.planSourceMessages(task.id);
  const notes = store.requirements.planNotes(task.id);
  if (messages.length === 0 && notes.length === 0) {
    store.requirements.add({ taskId: task.id, kind: 'original', source: 'none', body: clip(task.goal) });
    return;
  }
  const section = (title: string, lines: string[]) => (lines.length > 0 ? [`${title}\n${lines.join('\n\n')}`] : []);
  const body = [
    ...section('主要原话（让协调助手提出这个计划的话）：', messages.filter((m) => m.primary).map((m) => m.body)),
    ...section('规划期间的补充（同一对话里，可能有和这个任务无关的话）：', messages.filter((m) => !m.primary).map((m) => m.body)),
    ...section('确认 / 退回计划时的意见：', notes),
  ].join('\n\n');
  store.requirements.add({ taskId: task.id, kind: 'original', source: 'message', body: clip(body), sourceMessageIds: messages.map((m) => m.id) });
}

/** 给审阅和测试看的验收依据：你的原话（标版本），和派单说明分开。 */
export function acceptanceBasis(requirement: TaskRequirementRecord | undefined, taskGoal: string): string {
  if (!requirement || requirement.source === 'none') {
    return `验收依据：没有找到用户的原话，按任务目标验收：\n${requirement?.body ?? taskGoal}`;
  }
  return [
    `验收依据（用户的原话，v${requirement.version}）：`,
    requirement.body,
    '以上是验收依据：子任务目标和派单说明只是执行说明，两者不一致时以用户的原话为准。只对照和这个任务有关的句子，并在结论里写出你对照的是哪几句。',
  ].join('\n');
}

/** 这个子任务当前的验收依据。 */
export function basisOf(store: StorePort, task: TaskRecord, subtaskId: string): string {
  return acceptanceBasis(store.requirements.current(task.id, subtaskId), task.goal);
}

/** get_task 里给助手看的要求：版本、来源和原话；没找到原话时写明按任务目标。 */
export function requirementView(requirement: TaskRequirementRecord | undefined) {
  if (!requirement) return null;
  return { version: requirement.version, source: requirement.source, text: requirement.body };
}
