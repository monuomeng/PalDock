import type { StorePort } from '@paldock/contracts';
import { claimsDone, eventTaskOf, isUnmetClosed } from '@paldock/domain';
import { taskLabel } from './channels/cards.js';

/** 协调助手那句和记录不符的原话：存下来，桌面折叠在宿主那句下面，渠道不转发。 */
export const MISMATCH_SOURCE = 'mismatch';

/**
 * 协调助手在任务事件之后说「完成 / 成功」，而那些任务实际上没完成（或有「未达成、已由你关闭」的节点）：
 * 返回宿主按记录说的一句；对得上、不是任务事件唤醒的、不是这种说法、或这次 Run 已经核对过时返回 undefined。
 */
export function claimMismatch(store: StorePort, runId: string, text: string): string | undefined {
  if (!claimsDone(text)) return undefined;
  const ids = new Set(store.coordinator.eventWakeKeysOfRun(runId).map(eventTaskOf).filter((id) => id !== undefined));
  if (ids.size === 0 || store.messages.ofRun(runId).some((m) => m.source === MISMATCH_SOURCE)) return undefined;
  const off = [...ids].flatMap((id) => {
    const task = store.tasks.getTask(id);
    if (!task) return [];
    const unmet = task.status === 'succeeded' && store.tasks.listSubtasks(id).some(isUnmetClosed);
    return task.status === 'succeeded' && !unmet ? [] : [`任务「${task.title}」现在是「${taskLabel(task.status, unmet)}」`];
  });
  return off.length > 0 ? `PalDock 核对记录：${off.join('；')}，不是已完成。协调助手刚才的说法和记录不符，以这里为准。` : undefined;
}
