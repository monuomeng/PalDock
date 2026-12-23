import { OPEN_TODO_STATUSES, type PersistentEvent, type RestoreNotice, type RestoreRecord, type RestoreSummary, type StorePort } from '@paldock/contracts';
import { dueFire, graphStep, whenText } from '@paldock/domain';
import { REPLAY_LOOKBACK } from './coordinator.js';
import { settleTask } from './transitions.js';

/** 步骤停下来等他选的原因。 */
export const RESTORED = '数据换成了另一份（从备份恢复），没有自动接着做';
/** 卡片上最多点几条的名。 */
const NAMED = 5;
const KEPT_IDS = 50;

/**
 * 数据换成了另一份（P6-02 第 3、9 节）：恢复那一刻之前欠下的事，花额度的、动他仓库的、往外发的，一律作废或交给他选，
 * 再记下一张给他看的卡片。各服务启动之前，由调用方放在一个事务里。没做完的也在这里中断：
 * 之后照常的那次中断就没有东西了，恢复程序不会把它们接着跑。
 * 写的事件不广播：这时还没有人连着，桌面连上来按事件号补；协调助手的游标直接推过去，不为它们叫醒。
 * lastRecordAt：刚打开时库里最后一条记录的时刻；from：从界面选了哪一份恢复的（那份备份的时刻），自己换的文件为空。
 */
export function voidAfterRestore(store: StorePort, now: Date, lastRecordAt: string | null, from: string | null = null): RestoreRecord {
  const blocked = store.interruptActiveWork(RESTORED).blockedSubtasks;
  expireApprovals(store);
  const queues = store.restores.voidQueues(RESTORED);
  const steps = handOverSteps(store) + blocked.filter((s) => store.tasks.getSubtask(s.id)?.planId).length;
  const todoIds = stopReminders(store, now);
  const processIds = settleProcesses(store);
  dropMentions(store);
  store.briefs.dropOpen();
  const focus = store.focus.current();
  if (focus && Date.parse(focus.until) <= now.getTime()) store.focus.clear();
  const messages = queues.wakes.filter((w) => w.byUser);
  noteDropped(store, messages.map((w) => w.sessionId));
  const record = store.restores.record({
    from,
    lastRecordAt,
    todoIds: todoIds.slice(0, KEPT_IDS),
    reminders: todoIds.length,
    cards: queues.cards,
    messages: messages.length + queues.inbound,
    steps,
    plans: queues.plans,
    processIds: processIds.slice(0, KEPT_IDS),
    processes: processIds.length,
    approvals: waitingApprovals(store),
    inspections: queues.inspections,
  });
  store.restores.skipEvents(REPLAY_LOOKBACK);
  return record;
}

/** 等着启动常驻进程、长任务的审批：换过以后还能批的只有这一种（别的跟着执行器断了）。 */
const waitingApprovals = (store: StorePort): number =>
  store.processes.active().filter((p) => p.status === 'asking' && p.approvalId && store.runs.getApproval(p.approvalId)?.status === 'pending').length;

/** 已经过期的审批当场记过期：留给定时器去记，会叫醒协调助手。 */
function expireApprovals(store: StorePort): void {
  for (const a of store.runs.expiredApprovals()) store.runs.decideApproval(a.id, a.version, 'expired', 'policy');
}

/**
 * 计划里会自己往下走的步骤都停下来等他选，返回停了几步：没开完的开工会停掉；没结束的合并记成没合成；
 * 交付了还没判完的交给他；马上要放行的、等长任务叫醒的标成阻塞，再把图推到不会自己变为止（以后正常重启也没有就绪的）。
 */
function handOverSteps(store: StorePort): number {
  for (const k of store.kickoffs.open()) store.kickoffs.setStatus(k.id, k.version, 'stopped', { note: RESTORED });
  const merging = new Set(store.merges.open().map((m) => store.merges.advance(m.id, 'check_failed', { detail: RESTORED }).subtaskId));
  let count = 0;
  for (const taskId of store.plans.openPlanTasks()) {
    if (store.tasks.getTask(taskId)?.stopRequestedAt) continue; // 叫停过的由恢复程序收拾成取消
    for (const s of store.tasks.listSubtasks(taskId)) {
      if (!s.planId || s.status !== 'review' || (s.gateStage === 'human' && !merging.has(s.id))) continue;
      store.tasks.setGateStage(s.id, s.version, 'human', { stage: merging.has(s.id) ? 'merge' : 'review', outcome: 'human', runId: store.runs.latestRun(s.id)!.id, reason: RESTORED });
      count++;
    }
    const block = (id: string, reason: string) => void store.tasks.transitionSubtask(id, store.tasks.getSubtask(id)!.version, 'blocked', reason);
    for (const node of store.plans.graph(taskId)) {
      if (node.status !== 'waiting_dependency' || store.processes.jobsWaiting(node.id).length === 0) continue;
      block(node.id, RESTORED);
      count++;
    }
    const asking = (id: string) => store.userActions.openOfSubtask(id).length > 0;
    for (let changes = steps(store, taskId, asking); changes.length > 0; changes = steps(store, taskId, asking)) {
      for (const c of changes) {
        if (c.from === 'blocked') store.tasks.transitionSubtask(c.id, store.tasks.getSubtask(c.id)!.version, 'waiting_dependency');
        block(c.id, c.to === 'queued' ? RESTORED : c.reason!);
        if (c.to === 'queued') count++;
      }
    }
    settleTask(store, taskId, RESTORED);
  }
  return count;
}

/** 这张图现在会自己变的几步：要放行的，和要跟着上游阻塞的。他还有卡片没回的步骤不动（回了由他那一下往下走）。 */
const steps = (store: StorePort, taskId: string, asking: (id: string) => boolean) =>
  graphStep(store.plans.graph(taskId)).filter((c) => c.to !== 'waiting_dependency' && !asking(c.id));

/** 过了点的提醒停掉（周期的推到下一次），等投、错过的不再说；返回是哪几条待办。 */
function stopReminders(store: StorePort, now: Date): string[] {
  const { todos } = store;
  const ids = new Set<string>();
  for (const t of todos.dueTriggers(now.toISOString())) {
    const { next } = dueFire({ kind: t.kind, rule: t.rule, activeFrom: t.activeFrom, activeTo: t.activeTo, nextFireAt: new Date(t.nextFireAt!) }, now);
    todos.advance({ triggerId: t.id, fireAt: null, status: 'missed', nextFireAt: next?.toISOString() ?? null });
    ids.add(t.todoId);
  }
  const fires = [...todos.pendingFires(), ...todos.missedFires()];
  for (const f of fires) ids.add(f.todoId);
  todos.markFires(fires, 'summarized');
  return [...ids].filter((id) => {
    const todo = todos.get(id);
    return todo && OPEN_TODO_STATUSES.includes(todo.status);
  });
}

/** 批准了、还没启动的常驻进程和长任务：不启动，记成没启动；返回是哪几个。 */
function settleProcesses(store: StorePort): string[] {
  return store.processes.active().flatMap((p) => {
    if (p.status !== 'asking' || !p.approvalId || store.runs.getApproval(p.approvalId)?.status !== 'approved') return [];
    const reason = '数据换成了另一份（从备份恢复），没有启动；要用时再让助手提一次';
    store.processes.update(p.id, p.version, 'denied', { outcome: 'unmet', outcomeText: reason, endedAt: new Date().toISOString() });
    store.runs.settleApproval(p.approvalId, 'failed', reason);
    return [p.id];
  });
}

/** 排着、正在交的 @：不再交（交出去要开一轮）。没交到的不用再判是不是改要求；可能交到了的记不清楚。 */
function dropMentions(store: StorePort): void {
  for (const m of store.mentions.open()) {
    store.mentions.update(m.id, { status: m.status === 'queued' ? 'undelivered' : 'unknown', reason: '数据换成了另一份（从备份恢复），没有再投' });
    if (m.status === 'queued' && m.judgement === 'pending') store.mentions.judge(m.id, null, null);
  }
}

/** 他说过、没接着处理的话：每个对话里留一行。不带来源，渠道不转发。 */
function noteDropped(store: StorePort, sessionIds: readonly string[]): void {
  const counts = new Map<string, number>();
  for (const id of sessionIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const [sessionId, n] of counts) {
    if (store.coordinator.getMainSession(sessionId)?.lane !== 'chat') continue;
    store.messages.append(sessionId, 'system', `从备份恢复后，${n > 1 ? `最后 ${n} 句话` : '最后这句话'}没有接着处理，需要的话再说一次。`, null, null, null, 'paldock');
  }
}

/** 「待我处理」最上面那张卡：点过「知道了」、没恢复过为 null。标题现查，已经删掉的不写。 */
export function restoreNotice(store: StorePort): RestoreNotice | null {
  const [latest] = store.restores.list();
  if (!latest || latest.acknowledgedAt) return null;
  return { seq: latest.seq, at: latest.at, lines: noticeLines(store, latest.summary, new Date(latest.at)) };
}

export function acknowledgeRestore(store: StorePort, publish: (events: PersistentEvent[]) => void, seq: number): void {
  publish(store.restores.acknowledge(seq));
}

/** 「：「甲」「乙」等」；一条都查不到就不写。 */
function named(titles: (string | undefined)[], total: number): string {
  const known = titles.filter((t): t is string => !!t).slice(0, NAMED);
  return known.length ? `：${known.map((t) => `「${t}」`).join('')}${total > known.length ? '等' : ''}` : '';
}

function noticeLines(store: StorePort, s: RestoreSummary, at: Date): string[] {
  const dropped = [s.cards && `${s.cards} 张没发出的卡片作废了`, s.messages && `${s.messages} 句没处理完的话没有接着处理`].filter(Boolean).join('；');
  return [
    `${s.from ? `数据是从 ${whenText(new Date(s.from), at)} 的备份恢复的` : '这份数据和上次用的不是同一份'}${s.lastRecordAt ? `，最后一条记录在 ${whenText(new Date(s.lastRecordAt), at)}` : ''}。`,
    s.reminders && `有 ${s.reminders} 条提醒的时间已过，没有补发${named(s.todoIds.map((id) => store.todos.get(id)?.title), s.reminders)}。`,
    dropped && `${dropped}。`,
    s.steps && `${s.steps} 步计划里的活停下来等你选，没有自动接着做。续做会接着执行器那边现在的会话，那边可能比这份数据新。`,
    s.plans && `${s.plans} 份计划取消了自动开始，等你确认。`,
    s.processes && `${s.processes} 个批准过的进程没有启动，要用时再让助手提一次${named(s.processIds.map((id) => store.processes.get(id)?.name), s.processes)}。`,
    s.approvals && `下面 ${s.approvals} 张审批是备份时等你批的，批之前看一眼还要不要。`,
    s.inspections && '巡检重新打底，这之前的变化不再报。',
    '项目仓库和分支没有动，个别任务的状态可能和代码对不上。',
  ].filter((line): line is string => !!line);
}
