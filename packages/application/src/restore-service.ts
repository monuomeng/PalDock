import { OPEN_TODO_STATUSES, type MemoryAfterRestore, type PersistentEvent, type RestoreNotice, type RestoreRecord, type RestoreSummary, type StorePort } from '@paldock/contracts';
import { dueFire, graphStep, INDEX_PAUSE, isIndexPause, memoryProjectOk, whenText } from '@paldock/domain';
import { REPLAY_LOOKBACK } from './coordinator.js';
import { lastSeen } from './old-runs.js';
import { settleTask } from './transitions.js';

/** 步骤停下来等他选的原因。 */
export const RESTORED = '数据换成了另一份（从备份恢复），没有自动接着做';
/** 旧审批、旧 Git 卡片作废的原因。 */
const ASK_AGAIN = '数据换过，这张作废了；要的话让助手重新提';
const ASK_AGAIN_INDEX = '数据换过，那张卡片作废了：请先看一下暂存区，再到「项目」页点继续';
/** 卡片上最多点几条的名。 */
const NAMED = 5;
const KEPT_IDS = 50;

/**
 * 数据换成了另一份（P6-02 第 3、9 节）：恢复那一刻之前欠下的事，花额度的、动他仓库的、往外发的，一律作废或交给他选，
 * 再记下一张给他看的卡片。各服务启动之前，由调用方放在一个事务里。没做完的也在这里中断：
 * 之后照常的那次中断就没有东西了，恢复程序不会把它们接着跑。
 * 写的事件不广播：这时还没有人连着，桌面连上来按事件号补；协调助手的游标直接推过去，不为它们叫醒。
 * lastRecordAt：刚打开时库里最后一条记录的时刻；from：从界面选了哪一份恢复的（那份备份的时刻），自己换的文件为空。
 * seen：调用方看到的：盘上找不到几个文件、选的那份和清单对不对得上、里面有几处互相对不上、是不是他说的旧备份。
 * memory：记忆文件那边看到的；给了就把要对的项目记下，记忆进程起来以后由 MemoryService 对。
 */
export function voidAfterRestore(store: StorePort, now: Date, lastRecordAt: string | null, from: string | null = null, seen: Pick<RestoreSummary, 'missingFiles' | 'altered' | 'brokenLinks' | 'oldCopy'> = {}, memory?: MemoryAfterRestore): RestoreRecord {
  // 那份里正跑着的，执行器这时也可能还在：起它的服务最晚到现在已经停了；它自己最后什么时候还在，这份数据说不出来
  const { until } = lastSeen(now.getTime());
  const blocked = store.interruptActiveWork(RESTORED, 'data_restored', { until, resume: false }).blockedSubtasks;
  // 上次没退干净的执行器锁着的目录照样锁着，停下以后不自动续做（P6-03）
  for (const { runId, lock } of store.runs.oldLocks()) store.runs.setOldLock(runId, { ...lock, resume: false });
  expireApprovals(store);
  const queues = store.restores.voidQueues(RESTORED);
  const steps = handOverSteps(store) + blocked.filter((s) => store.tasks.getSubtask(s.id)?.planId).length;
  const todoIds = stopReminders(store, now);
  const { notStarted, notAsked } = settleProcesses(store);
  const gitOps = dropGitCards(store);
  for (const q of store.questions.allOpen()) store.questions.close(q.id, q.version, 'void', ASK_AGAIN, q.items.map((i) => i.ref));
  dropMentions(store);
  store.briefs.dropOpen();
  store.memory.holdWrites();
  const forgotten = store.memory.adoptForgotten(memory?.forgotten ?? []);
  if (memory) store.restores.checkMemory(memoryProjects(store, memory.projects));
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
    messages: messages.length + queues.inbound + queues.held,
    steps,
    plans: queues.plans,
    processIds: notStarted.slice(0, KEPT_IDS),
    processes: notStarted.length,
    approvals: notAsked,
    gitOps,
    buttons: queues.buttons,
    exceptions: queues.exceptions,
    inspections: queues.inspections,
    accounts: queues.accounts,
    clients: queues.clients,
    ...seen,
    ...(memory ? { memory: { forgotten, unsure: memory.unsure, strangers: strangers(store, memory.projects) } } : {}),
  });
  store.restores.skipEvents(REPLAY_LOOKBACK);
  return record;
}

/** 要对记忆的项目：库里记着有的，和有记忆文件的。 */
const memoryProjects = (store: StorePort, withFile: readonly string[]) =>
  store.tasks.listWorkspaces().filter((w) => w.kind !== 'personal' && memoryProjectOk(w.id) && (withFile.includes(w.id) || store.memory.itemsOf(w.id).length > 0)).map((w) => w.id);

/** 有记忆文件、这份数据里没有的项目：多半是备份以后加的。文件留着不动。 */
function strangers(store: StorePort, withFile: readonly string[]): number {
  const known = new Set(store.tasks.listWorkspaces().map((w) => w.id));
  return withFile.filter((id) => !known.has(id)).length;
}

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

/**
 * 还没启动的常驻进程和长任务：批准过的不启动，等他批的作废，都记成没启动。返回批准过的是哪几个、作废了几张审批
 * （到这里还能批的只有这一种，别的跟着执行器断了）。
 */
function settleProcesses(store: StorePort): { notStarted: string[]; notAsked: number } {
  const notStarted: string[] = [];
  let notAsked = 0;
  const reason = '数据换成了另一份（从备份恢复），没有启动；要用时再让助手提一次';
  for (const p of store.processes.active()) {
    const approval = p.status === 'asking' && p.approvalId ? store.runs.getApproval(p.approvalId) : undefined;
    if (approval?.status !== 'approved' && approval?.status !== 'pending') continue;
    store.processes.update(p.id, p.version, 'denied', { outcome: 'unmet', outcomeText: reason, endedAt: new Date().toISOString() });
    if (approval.status === 'approved') {
      store.runs.settleApproval(approval.id, 'failed', reason);
      notStarted.push(p.id);
    } else {
      store.runs.decideApproval(approval.id, approval.version, 'cancelled', 'policy');
      notAsked++;
    }
  }
  return { notStarted, notAsked };
}

/** 等他确认的 Git 卡片作废（批过、做到一半的由恢复程序记失败）；暂存区那张连着项目的暂停，换成在「项目」页继续的说法。返回几张。 */
function dropGitCards(store: StorePort): number {
  const cards = store.tasks.listWorkspaces().flatMap((w) => store.git.openOps(w.id)).filter((op) => !op.confirmedAt);
  for (const op of cards) {
    store.git.finishOp(op.id, op.version, 'stale', ASK_AGAIN);
    if (op.request.kind === 'index' && isIndexPause(store.tasks.getWorkspace(op.workspaceId)?.pausedReason)) {
      store.tasks.setPaused(op.workspaceId, `${INDEX_PAUSE}，${ASK_AGAIN_INDEX}`);
    }
  }
  return cards.length;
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

/** 「待我处理」最上面那张卡：没恢复过、点过「知道了」又没有账号在等确认的为 null。标题现查，已经删掉的不写。 */
export function restoreNotice(store: StorePort): RestoreNotice | null {
  const [latest] = store.restores.list();
  if (!latest) return null;
  const accounts = store.restores.waitingAccounts();
  if (latest.acknowledgedAt) return accounts.length ? { seq: latest.seq, at: latest.at, lines: [], accounts } : null;
  return { seq: latest.seq, at: latest.at, accounts, lines: [...noticeLines(store, latest.summary, new Date(latest.at)), ...(latest.summary.memory ? memoryLines(store, latest.summary.memory) : []), '项目仓库和分支没有动，个别任务的状态可能和代码对不上。'] };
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
  const voided = [s.approvals && `${s.approvals} 张等你批的审批`, s.gitOps && `${s.gitOps} 张等你确认的 Git 卡片`].filter(Boolean).join('、');
  return [
    `${s.from ? `数据是从 ${whenText(new Date(s.from), at)} 的备份恢复的` : s.oldCopy ? '这份数据你说是旧备份' : '这份数据和上次用的不是同一份'}${s.lastRecordAt ? `，最后一条记录在 ${whenText(new Date(s.lastRecordAt), at)}` : ''}。`,
    s.reminders && `有 ${s.reminders} 条提醒的时间已过，没有补发${named(s.todoIds.map((id) => store.todos.get(id)?.title), s.reminders)}。`,
    dropped && `${dropped}。`,
    s.steps && `${s.steps} 步计划里的活停下来等你选，没有自动接着做。续做会接着执行器那边现在的会话，那边可能比这份数据新。`,
    s.plans && `${s.plans} 份计划取消了自动开始，等你确认。`,
    s.processes && `${s.processes} 个批准过的进程没有启动，要用时再让助手提一次${named(s.processIds.map((id) => store.processes.get(id)?.name), s.processes)}。`,
    voided && `${voided}作废了，要的话让助手重新提。`,
    s.exceptions && `${s.exceptions} 条「这个任务里都允许」撤掉了，再用到时会重新问你。`,
    s.buttons && '手机上以前那些卡片的按钮都失效了。',
    s.clients && `对外接口的 ${s.clients} 个令牌都作废了，还要用就到「设置 → 高级 → 对外接口」重新生成。`,
    s.accounts !== undefined && '项目的授权、手机上能批到哪、能用的群，也回到了这份数据当时的样子。后来收紧过的要再改一次：前两样在「项目」页「授权」，群在「设置 → 高级 → 外部渠道」。',
    s.inspections && '巡检重新打底，这之前的变化不再报。',
    s.missingFiles && `有 ${s.missingFiles} 个文件找不到了（检查的输出、助手存下的文件），点开时会说文件不在，别的不受影响。`,
    s.brokenLinks && `这份数据里有 ${s.brokenLinks} 处记录互相对不上（指着已经没有的记录），个别地方可能显示不全。`,
    s.altered && '这份备份和它自己的清单对不上，做完以后可能被动过，里面的内容可能不全。',
  ].filter((line): line is string => !!line);
}

/** 项目记忆和记忆文件对得怎么样了：补回几条、去掉几条、读不出来几条，还有几个项目没对完、几个不认识。 */
function memoryLines(store: StorePort, { forgotten, unsure, strangers }: NonNullable<RestoreSummary['memory']>): string[] {
  const done = store.restores.memoryResults();
  const added = done.reduce((sum, r) => sum + r.added, 0);
  const removed = done.reduce((sum, r) => sum + r.removed, forgotten);
  const unreadable = done.reduce((sum, r) => sum + (r.unreadable ?? 0), 0);
  const waiting = store.restores.memoryToCheck().length;
  return [
    added && `有 ${added} 条项目记忆这份数据里没有、记忆文件里有，补回来了，在「项目」页「记忆」里写着是恢复时补的。`,
    added && unsure && `补回来的这 ${added} 条分不清之前有没有忘掉过，到「项目」页「记忆」里看一眼。`,
    removed && `有 ${removed} 条项目记忆后来忘掉了、或者记忆文件里已经没有了，去掉了。`,
    unreadable && `记忆文件里有 ${unreadable} 条读不出来，没补，文件没有动。`,
    waiting && `还有 ${waiting} 个项目的记忆没和记忆文件对完，对完之前助手先不用这几个项目的记忆。`,
    strangers && `盘上还有 ${strangers} 个项目的记忆文件，这份数据里没有这几个项目，多半是备份以后加的。文件没有动，助手不会用。`,
  ].filter((line): line is string => !!line);
}
