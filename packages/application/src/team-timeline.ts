import type { AgentRequestRecord, ApprovalRecord, AuditEntry, DispatchRecord, PlanNodeView, RunDetail, RunHandoffRecord, RunReviewRecord, SubtaskRecord, TimelineEntry, TimelineNodeState } from '@paldock/contracts';
import { approvalStatusText, headline, WAITING_EARLIER } from '@paldock/domain';
import { capText, FRAME_CAPS } from './frame-caps.js';

/**
 * 团队动态的一个节点：计划节点，或单子任务的任务（P4-19，当成只有一个节点）。只用到这几项。
 */
export type TimelineUnit = Pick<PlanNodeView, 'subtask' | 'runs' | 'stopping' | 'asking'> & { node: Pick<PlanNodeView['node'], 'key' | 'role' | 'title' | 'goal'> };

/** 团队动态里的称呼：角色的显示名。 */
export type NameOf = (role: string) => string;

type Entry = Omit<TimelineEntry, 'nodeKey' | 'runId'>;

/** 一条等你决定的审批现在送到哪了；由调用方按问题记录算。 */
export interface DeliveryState {
  state: NonNullable<TimelineNodeState['delivery']>;
  text: string;
}

const COORDINATOR = '协调助手';
const HOST = 'PalDock';
const YOU = '你';

const DECIDED_BY: Record<string, string> = { coordinator: COORDINATOR, policy: HOST, desktop: YOU, feishu: `${YOU}（飞书）`, telegram: `${YOU}（Telegram）` };
const STATUS_TEXT: Record<string, string> = { approved: '批准', denied: '拒绝', expired: '过期未批（自动拒绝）', cancelled: '撤销' };
/** 派工记录里谁派的（P4-19）。 */
const DISPATCHED_BY: Record<DispatchRecord['origin'], string> = { coordinator: COORDINATOR, you: YOU, gate: `${HOST}（验收）`, restart: `${HOST}（重启后）` };
/** 宿主拦下的请求（approval.auto 的 deny 结果）：逐条列出，说明为什么拦。 */
const DENY_TEXT: Record<string, string> = {
  'deny:git_write': '拦下改仓库状态的 git 命令（提交、推送、合并要你在对话里指挥）',
  // 审阅副本里（review_copy）：只放查看用的 git
  'deny:copy_git': '副本里只放查看用的 git，别的拦下了',
  'deny:readonly': '拦下写文件：这个角色只读',
  // 2026-12-02 第 2 组实测：被拒的那一步团队动态里看不到，只看到「没有文件改动」的交付
  'deny:protected_path': '拒绝了：要动同仓库的主工作区、其他工作目录或 git 管理数据，只能经你确认后由 PalDock 处理',
};
/** 只读角色前后对比的审计（action readonly.changed，决定 83）的结果：`notice:readonly_changed:变了几个文件`；团队动态按它显示提醒。 */
export const READONLY_CHANGED = 'notice:readonly_changed';
/**
 * 审阅副本里改了东西的审计（action review_copy.changed，review_copy，评估开关后面）的结果：
 * `notice:review_copy_changed:tracked:N:added:M`（比不出来时 tracked:unknown）；target 里列文件名。闸门按 tracked 判，团队动态按它显示。
 */
export const REVIEW_COPY_CHANGED_RESULT = 'notice:review_copy_changed';
/** 审阅前后副本外面变了（action review_copy.escaped）：touched:N 不该变的（没比成是 touched:unknown），unclear:N 期间有别的写入方、说不清是谁改的，ignored:N 被 git 忽略的文件（太多没比是 ignored:unknown）。 */
export const REVIEW_COPY_ESCAPED_RESULT = 'notice:review_copy_escaped';
/** 日常放行：宿主按授权直接放行的改项目文件、跑命令和测试、读项目文件，只计数（旧数据里可能带 :high_only 这类审批严格度后缀，0.4.0 起不再写）；联网、装依赖等其余放行逐条列。 */
const ROUTINE = /^allow:(?:write_in_worktree|run_command_in_worktree|run_tests|read|read_own_output|grant:(?:read|write|run_commands))(?::[a-z_]+)?$/;

/**
 * 团队动态（P4-16，2026-11-27 已定）：从计划节点的真实记录拼出「谁对谁、做了什么、为什么」，每个节点给出谁负责、在等谁、下一步。
 * - 派单：协调助手 → 角色：做什么（节点目标）；
 * - 申请：角色 → 协调助手 / 你：为什么需要权限（第一屏说明），带审批编号；
 * - 决定：谁批准了（你、协调助手及其依据、PalDock 按例外放行）；
 * - 交付：角色 → 协调助手：改了什么、检查结果；审阅：通过或退回及原因；
 * - 停止：叫停后撤销的审批、中断的 Run。
 * 只读：不改任何状态。auditOf 按 Run 取宿主的放行记录。
 */
export interface TimelineSources {
  nameOf: NameOf;
  /** 按 Run 取宿主的放行、拦下和叫停记录。 */
  auditOf: (runId: string) => AuditEntry[];
  /** 等你决定的审批送到哪了。 */
  deliveryOf?: (approval: ApprovalRecord) => DeliveryState;
  /** 节点里助手之间的请示和回复。 */
  requestsOf?: (subtaskId: string) => AgentRequestRecord[];
  /** 这次执行用 submit_result 交的交接记录（只读调研的报告也在这里）。 */
  handoffOf?: (runId: string) => RunHandoffRecord | undefined;
  /** 节点的派工记录（P4-19）：派工行只从这里来；迁移 030 之前的老任务没有，退回按计划推断并注明。 */
  dispatchesOf?: (subtaskId: string) => DispatchRecord[];
}

export function teamTimeline(nodes: readonly TimelineUnit[], sources: TimelineSources): { entries: TimelineEntry[]; states: TimelineNodeState[] } {
  const { nameOf, auditOf } = sources;
  const deliveryOf = sources.deliveryOf ?? (() => ({ state: 'waiting_you' as const, text: '' }));
  const requestsOf = sources.requestsOf ?? (() => []);
  const handoffOf = sources.handoffOf ?? (() => undefined);
  const dispatchesOf = sources.dispatchesOf ?? (() => []);
  const entries: TimelineEntry[] = [];
  const states: TimelineNodeState[] = [];
  for (const view of nodes) {
    const { node, subtask } = view;
    if (!subtask) continue;
    const role = nameOf(node.role);
    const add = (e: Entry, runId: string | null) => entries.push({ ...e, runId, nodeKey: node.key });
    const dispatches = dispatchesOf(subtask.id);
    for (const d of dispatches) add(dispatchEntry(d, node, nameOf), d.runId);
    // 迁移 030 之前开始的节点没有第一次派工的记录：干过活的按计划推断一行，并注明（计划节点是协调助手派的，单子任务是你）；
    // 还没派过的（在等前面的步骤、开工会还没开完）不写，免得看着像已经派了
    const firstRun = view.runs.find((d) => d.run.purpose === 'work')?.run;
    if (firstRun && !dispatches.some((d) => d.kind === 'work')) {
      const from = subtask.planId ? COORDINATOR : YOU;
      add({ at: firstRun.startedAt, kind: 'dispatch', from, to: role, text: `做什么：${node.title}。${firstLine(node.goal)}（早期任务没有派工记录，按计划推断）`, ref: subtask.id }, firstRun.id);
    }
    for (const detail of view.runs) {
      const worker = detail.run.purpose === 'review' ? nameOf('reviewer') : role;
      const here = (e: Entry) => add(e, detail.run.id);
      for (const approval of detail.approvals) approvalEntries(approval, worker).forEach(here);
      hostEntries(auditOf(detail.run.id), worker, detail.run.id).forEach(here);
      deliveryEntries(detail, worker, role, handoffOf(detail.run.id), nameOf).forEach(here);
      if (detail.run.status === 'cancelled') here({ at: detail.run.endedAt ?? detail.run.startedAt, kind: 'stop', from: HOST, to: worker, text: `已停止这次执行${detail.run.failureReason ? `：${headline(detail.run.failureReason)}` : ''}`, ref: detail.run.id });
    }
    // 全部闸门都过了（检查、审阅、合并）：节点完成，协调助手会据此判断要不要告诉你
    if (subtask.planId && subtask.status === 'succeeded') add({ at: subtask.updatedAt, kind: 'gate', from: HOST, to: COORDINATOR, text: `${role}这一步通过验收，节点完成`, ref: subtask.id }, view.runs.at(-1)?.run.id ?? null);
    const requests = requestsOf(subtask.id);
    for (const r of requests) {
      const asker = view.runs.find((d) => d.run.id === r.runId)?.run.purpose === 'review' ? nameOf('reviewer') : role;
      add({ at: r.createdAt, kind: 'ask', from: asker, to: COORDINATOR, text: `请示 ${r.id}：${r.body}`, ref: r.id }, r.runId);
      if (r.escalatedAt) add({ at: r.escalatedAt, kind: 'route', from: COORDINATOR, to: YOU, text: `转给你决定请示 ${r.id}：${r.escalation ?? ''}`, ref: r.id }, r.runId);
      // 转给你之后是你答的（answeredByRun 为空）
      const replier = r.escalatedAt && !r.answeredByRun ? YOU : COORDINATOR;
      if (r.status === 'answered') add({ at: r.answeredAt ?? r.createdAt, kind: 'reply', from: replier, to: asker, text: `回复 ${r.id}：${r.answer ?? ''}`, ref: r.id }, r.runId);
      else if (r.status === 'cancelled') add({ at: r.answeredAt ?? r.createdAt, kind: 'stop', from: HOST, to: asker, text: `请示 ${r.id} 没有回复就结束了：${r.answer ?? '任务已结束'}`, ref: r.id }, r.runId);
    }
    states.push(nodeState(view, role, nameOf, deliveryOf, requests));
  }
  entries.sort((a, b) => a.at.localeCompare(b.at));
  return { entries, states };
}

/** 派工（P4-19）：谁派给谁、做什么；返工写原因，审阅写审什么，重启后写续做。说明原文放在详情里。 */
function dispatchEntry(d: DispatchRecord, node: TimelineUnit['node'], nameOf: NameOf): Entry {
  const what =
    d.kind === 'work'
      ? `做什么：${node.title}。${firstLine(node.goal)}`
      : d.kind === 'review'
        ? `安排审阅：${node.title} 的这次交付`
        : d.kind === 'resume'
          ? `续做：${node.title}（接着上次没做完的）`
          : `退回重做：${node.title}`;
  return { at: d.dispatchedAt, kind: 'dispatch', from: DISPATCHED_BY[d.origin], to: nameOf(d.role), text: [what, ...clipLines(`交给助手的说明：${d.brief}`, PROSE_LINES)].join('\n'), ref: d.id };
}

/**
 * 一条审批的来龙去脉：申请（为什么要、执行器怎么说）→ 交给谁 →（拿不准、超时时）协调助手转给你及原因 → 谁按什么批了。
 * 决定的依据只记协调助手给的（decided_via = coordinator）；你决定的不借用协调助手拿不准时的话（P4-19 修正）。
 */
function approvalEntries(a: ApprovalRecord, worker: string): Entry[] {
  const handedBack = a.routedAt !== null;
  const to = a.routedTo === 'coordinator' || a.decidedVia === 'coordinator' || handedBack ? COORDINATOR : YOU;
  const why = [a.purpose, a.reason ? `${worker}说：${a.reason}` : null].filter(Boolean).map((l) => `\n${l}`).join('');
  const out: Entry[] = [{ at: a.requestedAt, kind: 'request', from: worker, to, text: `申请：${a.summary}${why}`, ref: a.id }];
  if (handedBack) out.push({ at: a.routedAt!, kind: 'route', from: COORDINATOR, to: YOU, text: `转给你决定 ${a.id}：${a.routeReason ?? '协调助手没有给出决定'}`, ref: a.id });
  if (a.status !== 'pending') {
    const by = a.status === 'cancelled' ? HOST : (DECIDED_BY[a.decidedVia ?? ''] ?? YOU);
    const note = a.decidedVia === 'coordinator' && a.decisionNote ? `；依据：${a.decisionNote}` : a.status === 'cancelled' ? '（任务已叫停或执行器收回了请求）' : '';
    // 批准后的结果（AU-06 两层）：主对话和任务群看的是同一条记录，这里跟着改
    const outcome = a.outcome ? `\n现在：${approvalStatusText(a)}` : '';
    out.push({ at: a.decidedAt ?? a.requestedAt, kind: 'decision', from: by, to: worker, text: `${STATUS_TEXT[a.status] ?? a.status}了 ${a.id}${note}${outcome}`, ref: a.id });
  }
  return out;
}

function hostEntries(audit: readonly AuditEntry[], worker: string, runId: string): Entry[] {
  const out: Entry[] = [];
  const routine = audit.filter((e) => ROUTINE.test(e.result));
  if (routine.length > 0) out.push({ at: routine[0]!.at, kind: 'auto', from: HOST, to: worker, text: `按授权直接放行 ${routine.length} 次（改项目文件、运行构建和测试），没有问你`, ref: runId });
  for (const e of audit) {
    // 只读角色这一轮前后工作区变了（决定 83 的兜底，评估开关后面）：只提醒，不算失败
    if (e.result.startsWith(REVIEW_COPY_CHANGED_RESULT)) out.push({ at: e.at, kind: 'auto', from: HOST, to: worker, text: `${worker}在副本里审阅，副本里有文件被改了（副本已丢掉，不进交付）：${e.target ?? ''}`, ref: runId });
    else if (e.result.startsWith(`${REVIEW_COPY_ESCAPED_RESULT}:unclear`)) out.push({ at: e.at, kind: 'auto', from: HOST, to: worker, text: `${worker}审阅期间项目目录里有文件变了，同时有别的步骤在写，说不清是谁改的：${e.target ?? ''}`, ref: runId });
    else if (e.result.startsWith(`${REVIEW_COPY_ESCAPED_RESULT}:ignored`)) out.push({ at: e.at, kind: 'auto', from: HOST, to: worker, text: `${worker}审阅期间副本外面被 git 忽略的文件变了（缓存、日志常会这样，只是提醒）：${e.target ?? ''}`, ref: runId });
    else if (e.result.startsWith(REVIEW_COPY_ESCAPED_RESULT)) out.push({ at: e.at, kind: 'auto', from: HOST, to: worker, text: `${worker}审阅期间副本外面有文件变了：${e.target ?? ''}`, ref: runId });
    else if (e.result.startsWith(READONLY_CHANGED)) out.push({ at: e.at, kind: 'auto', from: HOST, to: worker, text: `${worker}只读，但这一轮开始到结束之间工作区里有文件变了（可能是同时在跑的其他步骤改的；只是提醒，不算失败）：${e.target ?? ''}`, ref: runId });
    else if (e.result.endsWith(':exception')) out.push({ at: e.at, kind: 'auto', from: HOST, to: worker, text: `${worker}申请${e.target ?? ''}；产物和范围与上次批准一致，由 PalDock 放行`, ref: runId });
    else if (e.result === 'allow:grant:inventory_worktrees') out.push({ at: e.at, kind: 'auto', from: HOST, to: worker, text: `只读盘点已登记的工作目录，直接放行：${e.target ?? ''}`, ref: runId });
    else if (e.result === 'allow:coordinator_readonly') out.push({ at: e.at, kind: 'auto', from: HOST, to: worker, text: `只读查看项目，直接放行：${e.target ?? ''}`, ref: runId });
    else if (e.result.startsWith('allow:') && !ROUTINE.test(e.result)) out.push({ at: e.at, kind: 'auto', from: HOST, to: worker, text: `按授权放行（${e.result.slice('allow:'.length)}）：${e.target ?? ''}`, ref: runId });
    else if (DENY_TEXT[e.result]) out.push({ at: e.at, kind: 'auto', from: HOST, to: worker, text: `${DENY_TEXT[e.result]}：${e.target ?? ''}`, ref: runId });
    else if (e.result === 'deny:cancelled') out.push({ at: e.at, kind: 'stop', from: HOST, to: worker, text: `任务已叫停，拒绝了新的请求：${e.target ?? ''}`, ref: runId });
    else if (e.result.startsWith('stop:requested')) out.push({ at: e.at, kind: 'stop', from: YOU, to: worker, text: e.result.endsWith(':starting') ? '叫停：执行器还在启动，不再启动它' : '叫停：正在中断执行（还在等的审批一并撤销，撤销了哪些见审批记录）', ref: runId });
  }
  return out;
}

const CHECK_TEXT: Record<string, string> = { passed: '检查通过', failed: '检查没通过', error: '检查出错', timed_out: '检查超时', cancelled: '检查被中止', not_confirmed: '检查命令没确认，没有跑' };

/**
 * 交付（P4-16「完成要有对应证据」）：第一行是摘要，证据放在展开的详情里，大输出只给前几十行。
 * 改了文件的看 diff、提交和检查；没改文件的看交接记录（只读调研的报告、审阅结论）或检查结论；什么证据都没有时明说。
 */
function deliveryEntries(detail: RunDetail, worker: string, role: string, handoff: RunHandoffRecord | undefined, nameOf: NameOf): Entry[] {
  const out: Entry[] = [];
  const { result, run } = detail;
  if (result && run.purpose === 'work') {
    const check = CHECK_TEXT[result.checkStatus] ?? null;
    const changed = result.diffStat ? statSummary(result.diffStat) : null;
    const parts = [
      changed ? `改动 ${changed}` : handoff ? `报告：${firstLine(handoff.summary)}` : '没有文件改动',
      result.commitSha && changed ? `提交 ${result.commitSha.slice(0, 7)}` : null,
      check,
      result.outOfScope?.length ? `越出交付范围 ${result.outOfScope.length} 个文件` : null,
      result.outsideWrites?.length ? `实际还写到了工作目录以外 ${result.outsideWrites.length} 处` : null,
      !changed && !handoff && !check ? '这一轮没有交接记录，看不到结论' : null,
    ].filter(Boolean);
    const details = [
      ...(result.diffStat ? clipLines(result.diffStat, 30) : []),
      ...(result.outOfScope?.length ? [`越出交付范围：${result.outOfScope.join('，')}`] : []),
      // 写到别处（P4-20）：看得到的写明实际位置；这个执行器挡不住、也看不到的明说无法核实，不说「没有写到别处」
      ...(result.outsideWrites?.length ? [`实际写到了（不在 ${detail.binding?.cwd ?? '工作目录'} 里）：${result.outsideWrites.join('，')}`] : []),
      ...(detail.binding?.writeCheck === 'unverifiable'
        ? [
            `有没有写到工作目录以外：文件工具和命令里写明的路径 PalDock 看得到，${result.outsideWrites?.length ? '已列在上面' : '没发现'}；脚本内部的写入这个执行器在这台机器上挡不住、也看不到，无法核实`,
          ]
        : []),
      ...(handoff ? clipLines(`交接：${handoff.summary}${handoff.notes ? `\n${handoff.notes}` : ''}`, PROSE_LINES) : []),
      ...(result.checkOutputRef ? [`检查输出：${result.checkOutputRef}`] : []),
      ...(result.finalMessage ? clipLines(`最后说明：${result.finalMessage}`, PROSE_LINES) : []),
    ];
    out.push({ at: result.collectedAt, kind: 'delivery', from: worker, to: COORDINATOR, text: [`交付：${parts.join('，')}`, ...details].join('\n'), ref: run.id });
  }
  for (const review of detail.reviews) {
    out.push({ at: review.decidedAt, kind: 'review', from: reviewFrom(review, nameOf), to: role, text: reviewText(review), ref: review.reviewerRunId ?? run.id });
  }
  return out;
}

/** 验收结论是谁做的（3.8）：按记下的来源写；迁移 060 之前的没有来源，不按有没有审阅 Run 去猜。 */
function reviewFrom(review: RunReviewRecord, nameOf: NameOf): string {
  if (review.decidedBy === 'reviewer') return nameOf('reviewer');
  if (review.decidedBy === 'coordinator') return COORDINATOR;
  if (review.decidedBy === 'host') return HOST;
  return review.decidedBy === 'user' ? YOU : '来源没有记录';
}

/** 你的「继续」写成你选了继续，不写「退回」：免得看起来像审阅助手退的。 */
function reviewText(review: RunReviewRecord): string {
  const note = review.note ? firstLine(review.note) : '';
  if (review.decidedBy === 'user') return review.decision === 'accept' ? `你选了通过${note ? `：${note}` : ''}` : `你选了继续：${note || '没写下一步'}`;
  if (review.decidedBy === 'host') return `${note || '检查没过'}，自动退回`;
  return review.decision === 'accept' ? `通过${note ? `：${note}` : ''}` : `退回：${note || '没写原因'}`;
}

function nodeState(view: TimelineUnit, role: string, nameOf: NameOf, deliveryOf: (approval: ApprovalRecord) => DeliveryState, requests: readonly AgentRequestRecord[]): TimelineNodeState {
  const { subtask, node } = view;
  const pending = view.runs.flatMap((r) => r.approvals).find((a) => a.status === 'pending');
  const base = { nodeKey: node.key, owner: role };
  // 叫停了、执行器还没退出：显示「正在停止」，晚到的审批和回复都不会让它继续
  if (view.stopping) return { ...base, waitingOn: HOST, next: '正在停止：等执行器退出' };
  const asking = requests.find((r) => r.status === 'open');
  if (pending) {
    if (pending.routedTo === 'coordinator') return { ...base, waitingOn: COORDINATOR, next: `${COORDINATOR}决定 ${pending.id}：${pending.summary}` };
    const delivery = deliveryOf(pending);
    return { ...base, waitingOn: YOU, next: `${YOU}决定 ${pending.id}：${pending.summary}${delivery.text ? `（${delivery.text}）` : ''}`, delivery: delivery.state };
  }
  // 交接时要你做事（E1）：等你，卡片在对话里
  if (view.asking) return { ...base, waitingOn: YOU, next: `${YOU}做：${view.asking.title}` };
  if (asking && subtask!.status === 'running') {
    return asking.escalatedAt
      ? { ...base, waitingOn: YOU, next: `${YOU}回复请示 ${asking.id}：${asking.escalation ?? ''}` }
      : { ...base, waitingOn: COORDINATOR, next: `${COORDINATOR}回复请示 ${asking.id}` };
  }
  switch (subtask!.status) {
    case 'running':
    case 'queued':
      return { ...base, waitingOn: role, next: `${role}执行中` };
    case 'review':
      if (waitsForYou(subtask!)) return { ...base, waitingOn: YOU, next: reviewNext(subtask!) };
      return { ...base, owner: nameOf('reviewer'), waitingOn: nameOf('reviewer'), next: '审阅这次交付' };
    case 'waiting_dependency':
      return { ...base, waitingOn: WAITING_EARLIER, next: `${WAITING_EARLIER}通过后开始` };
    case 'blocked':
      return { ...base, waitingOn: YOU, next: subtask!.statusReason ? `处理：${headline(subtask!.statusReason)}` : '需要你看一下' };
    case 'succeeded':
      return { ...base, waitingOn: null, next: '已完成' };
    case 'failed':
    case 'cancelled':
      return { ...base, waitingOn: null, next: subtask!.status === 'cancelled' ? '已取消' : `失败${subtask!.statusReason ? `：${headline(subtask!.statusReason)}` : ''}` };
    default:
      return { ...base, waitingOn: COORDINATOR, next: '等协调助手派单' };
  }
}

/** 交付后在等你、不是在等审阅助手：验收把这一步交给了你（未达成、卡住），或单个子任务做完一轮（没有审阅，由你说继续还是结束）。 */
const waitsForYou = (subtask: SubtaskRecord): boolean => !subtask.planId || subtask.gateStage === 'human';

function reviewNext({ planId, outcome, statusReason }: SubtaskRecord): string {
  if (!planId) return `${YOU}决定：继续还是结束`;
  const why = statusReason ? headline(statusReason) : null;
  return outcome === 'unmet' ? `${YOU}决定：${why ?? '这一步没有达成'}` : `${YOU}处理：${why ?? '这一步卡住了'}`;
}

/** git diff --stat 的最后一行（「3 files changed, …」）；只有一行时就是它。 */
function statSummary(stat: string): string {
  const last = stat.trim().split('\n').at(-1) ?? '';
  return firstLine(last);
}

/**
 * 说明、交接、最后说明给全文（2026-12-04：截成前 20 行时交接里的 SQL 只剩半截，点不开也复制不了；页面按 markdown 显示，代码块收起、能复制）。
 * 只防极端的长文把整个任务详情撑过一帧的上限：超过 PROSE_LINES 行才截，并说全文在哪。
 */
const PROSE_LINES = 400;

/** 大输出只给前 n 行，其余说一句还有多少行；行很长时再按字节封顶（一帧上限 1 MiB）。 */
function clipLines(text: string, n: number): string[] {
  const all = text.trimEnd().split('\n');
  const lines = all.length <= n ? all : [...all.slice(0, n), `……还有 ${all.length - n} 行，全文在这一步的执行记录里`];
  return capText(lines.join('\n'), FRAME_CAPS.prose, '在这一步的执行记录里').split('\n');
}

function firstLine(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
}
