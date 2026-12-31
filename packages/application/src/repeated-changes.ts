import type { ApprovalRecord, StorePort, SubtaskRecord } from '@paldock/contracts';

/**
 * 对外的操作（远程变更，决定 85）批准过、没收到结果就断了：做没做成 PalDock 说不清。续做、重新开始时在开工说明里提醒先核实，
 * 又来问同一条时在审批里写明可能已经做过（0.6.0-p6.2，默认生效）。
 */

/** 批准过、但结果没核实到的远程变更：后来同一条做成了的不算。 */
export function unclearChanges(store: StorePort, taskId: string): ApprovalRecord[] {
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
