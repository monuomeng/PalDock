import type { AttentionItem, StorePort } from '@paldock/contracts';
import { reviewUnfinished } from '@paldock/domain';
import { nodeTitle } from './task-graph-scheduler.js';
import { resumePlan } from './task-service.js';

/**
 * 正常退出 PalDock 的记号和重开后的那一句（0.6.0-p6.2）：退出时记一条，下次启动看到它、又没有别的迹象，才算正常退出。
 * macOS、Linux 上关机、注销时来得及正常收尾的也有这一条，和他自己退出一样。Windows 上关机、注销只来得及关库，和断电、被结束、
 * 老版本退出的一样没有这一条，按崩溃后重启的老办法走。
 */
const QUIT = 'app.quit';
const OPENED = 'app.opened';

/** 正常退出收尾时记下，at 是开始收尾的时候：在这之后停下的都算这次退出停的。 */
export const noteQuit = (store: StorePort, at: Date): void => store.audit.append('host', QUIT, 'app', at.toISOString());

/** 每次启动调一次：上次是正常退出的返回那时候，并记下已经打开过；否则 undefined。 */
export function takeQuit(store: StorePort): Date | undefined {
  const last = store.audit.ofTarget('host', [QUIT, OPENED], 'app', '', 1)[0];
  store.audit.append('host', OPENED, 'app', last?.action === QUIT ? 'after quit' : 'no clean quit');
  const at = last?.action === QUIT ? new Date(last.result) : undefined;
  return at && !Number.isNaN(at.getTime()) ? at : undefined;
}

/** 停下的一件事：在哪个对话里说（没有对话的只进那句提醒）、叫什么、怎么接着。 */
export interface StoppedItem {
  sessionId: string | null;
  name: string;
  how: string;
}

/**
 * 重开后还停着的：退出那时打断的步骤和单个任务、没审完的审阅、没回完的话、改回等他确认的计划。
 * since：退出开始的时候，更早就停着的不算。
 */
export function stoppedAtQuit(store: StorePort, since: Date, deps: { sessionOfTask(taskId: string): string | undefined; heldAsks: readonly { sessionId: string; handOver: boolean }[]; plans: readonly string[] }): StoppedItem[] {
  const steps = store.attention.list({ judging: false }).flatMap((item: AttentionItem): StoppedItem[] => {
    const subtask = item.subtaskId ? store.tasks.getSubtask(item.subtaskId) : undefined;
    if (!subtask || Date.parse(subtask.updatedAt) < since.getTime()) return [];
    const review = subtask.gateStage === 'human' && reviewUnfinished(subtask.statusReason);
    if (subtask.status !== 'blocked' && !review) return [];
    const title = subtask.planId ? nodeTitle(store, subtask) : (store.tasks.getTask(subtask.taskId)?.title ?? subtask.goal);
    const how = review ? '点「再审一次」，做完的不重做' : resumePlan(store.runs.latestRun(subtask.id)) ? '点「继续」接着做' : '点「重新开始」';
    return [{ sessionId: deps.sessionOfTask(subtask.taskId) ?? null, name: review ? `「${title}」的审阅` : `「${title}」`, how }];
  });
  const plans = deps.plans.flatMap((id): StoppedItem[] => {
    const task = store.tasks.getTask(store.plans.getPlan(id)?.taskId ?? '');
    return task ? [{ sessionId: deps.sessionOfTask(task.id) ?? null, name: `计划「${task.title}」`, how: '本来会自动开始，现在等你确认' }] : [];
  });
  const asks = deps.heldAsks.map(({ sessionId, handOver }): StoppedItem =>
    handOver ? { sessionId, name: '你点的「交给助手看看」', how: '还没看完，在这里说一声就接着看' } : { sessionId, name: '你最后说的那句话', how: '还没回完，在这里说一声就一起处理' },
  );
  return [...steps, ...plans, ...asks];
}

const SHOWN = 3;
/** 电脑上弹的那一句。 */
export const stoppedText = (items: readonly StoppedItem[]): { title: string; body: string } => ({
  title: `上次退出时停下了 ${items.length} 件事`,
  body: `${items.slice(0, SHOWN).map((i) => i.name).join('、')}${items.length > SHOWN ? '等' : ''}。都停在原处，没有自己接着做，要接着做由你点`,
});
/** 写进那段对话的。 */
export const stoppedLines = (items: readonly StoppedItem[]): string => `上次退出 PalDock 时停下了这几件，没有自己接着做：\n${items.map((i) => `- ${i.name}：${i.how}`).join('\n')}`;
