import type {
  QuestionRecord,
  Card,
  CardButton,
  CardTone,
  EscalationCandidate,
  RiskLevel,
  RunResultRecord,
  SubtaskStatus,
  TaskDetail,
  TaskRecord,
  TaskSummary,
  WorkspaceRecord,
  NoticeRecord,
  FocusView,
  SessionOverview,
  UserActionRecord,
} from '@paldock/contracts';
import { noticeRef } from '@paldock/contracts';
import { approvalView, headline, plainFromMarkdown, REMOTE_RAW_MAX, sizeText, taskRef, waitingText } from '@paldock/domain';

/** 卡片里的时间：这台电脑的本地时间，写法和桌面一致（桌面 format.ts 的 time，月/日 时:分:秒）。 */
const localTimeFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const localTime = (iso: string): string => localTimeFormat.format(new Date(iso));

/**
 * 发到外部渠道的卡片文案。内容一律当纯文本（适配器不解析标记）；任务目标、执行器回复等都会截断，
 * 不把检查输出、命令全文以外的执行细节发到手机上。
 */

export const SUBTASK_LABEL: Record<SubtaskStatus, string> = {
  draft: '草稿',
  queued: '排队中',
  running: '执行中',
  waiting_approval: '等待审批',
  waiting_dependency: '等待依赖',
  blocked: '阻塞',
  review: '待命中',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

/** 你接受了没达成的节点（AU-00）：任务和节点都不写「已完成」。 */
export const UNMET_CLOSED = '未达成，已由你关闭';

/** 任务状态：成功但有「未达成、已由你关闭」的节点时写 UNMET_CLOSED。 */
export const taskLabel = (status: SubtaskStatus, unmetClosed: boolean): string => (status === 'succeeded' && unmetClosed ? UNMET_CLOSED : SUBTASK_LABEL[status]);

const RISK_LABEL: Record<RiskLevel, string> = { low: '低风险', medium: '中风险', high: '高风险' };

/** 任务在渠道里显示的状态：单子任务用子任务的，按计划拆分的任务用任务自己的（渠道里的任务图入口随 P3-10）。 */
export const statusOf = ({ task, subtask }: TaskDetail): SubtaskStatus => subtask?.status ?? task.status;

export function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/** 任务的短编号：taskKey 的前 6 位，命令里用 `#a1b2c3` 引用。 */
export { taskRef };

/** 改动统计的最后一行（「n files changed, …」）。 */
const diffSummary = (result: RunResultRecord | null | undefined, max: number) =>
  result?.diffStat ? clip(result.diffStat.split('\n').at(-1) ?? '', max) : undefined;

const card = (title: string, tone: CardTone, lines: string[], buttons: CardButton[] = []): Card => ({ title, tone, lines, buttons });

export const button = (label: string, token: string, style: CardButton['style'] = 'default'): CardButton => ({ label, token, style });

export const notice = (title: string, ...lines: string[]) => card(title, 'info', lines);
export const warning = (title: string, ...lines: string[]) => card(title, 'warning', lines);

/** 明确回复了一个问题但没送达（2026-12-01 Willem 定）：说明原因、保留原话，按钮把这句话原样发给协调助手。 */
/** 到点提醒的卡片标题都一样，列给他看时带上是哪一条；别的只写标题（外部文字不带出来）。 */
export const unsureTitle = ({ subject, card }: { subject: string | null; card: Card }): string =>
  subject?.startsWith('delivery:todo:') && card.lines[0] ? `${card.title}：${card.lines[0].slice(0, 60)}` : card.title;

export const undeliveredCard = (title: string, why: string, text: string, token: string): Card =>
  card(title, 'warning', [why, `你的原话：「${clip(text, 300)}」`], [button('把这句话发给协调助手', token)]);

export const heldCard = (text: string, token: string): Card =>
  card('这句没有照做', 'warning', ['这是恢复数据以前发的，不知道当时做过没有。', `你的原话：「${clip(text, 300)}」`], [button('再交给协调助手', token)]);

/** 数据换过，账号停用着等他确认：每次恢复只回一次。 */
export const waitingCard = (): Card =>
  card('请先在电脑上确认这个账号', 'warning', [
    '数据恢复过，请先在电脑上确认这个账号：打开 PalDock 的「待我处理」，点「都还是我的，继续用」。',
    '确认之前从这里发的话、点的按钮都没有处理，也不会补上，要的话确认以后再发一次。',
  ]);

export const keptCard = (): Card => card('账号确认好了', 'success', ['可以接着用了。之前没处理的话，要的话再发一次。']);

export function pairingCard(code: string): Card {
  return card('请在电脑上确认绑定', 'warning', [
    '这个账号还没有绑定到 PalDock。',
    `配对码：${code.slice(0, 4)}-${code.slice(4)}`,
    '请在电脑上打开 PalDock「设置 → 高级 → 外部渠道」，在「待确认的配对」里核对配对码后确认。配对码 1 小时内有效。',
  ]);
}

export function pairedCard(): Card {
  return card('绑定成功', 'success', ['现在可以在这里查看任务、新建任务和处理审批。', '发送 /help 查看可用命令。']);
}

export function helpCard(group: boolean): Card {
  const shared = ['/new <目标> 新建任务', '/projects 列出项目，/use <编号> 设置默认项目', '/tasks 最近的任务，/status #编号 查看一个任务'];
  if (group) {
    return card('PalDock 可用命令', 'info', [
      '@我 说一句话：交给默认项目的协调助手，它在这里回复；群里还没设项目时先发 /use <编号>。',
      ...shared,
      '/sessions [页码] 列出会话，/switch <项目名> [编号] 把这个群切到那个会话（只有已绑定的账号能切）',
      '群里不能继续、结束、取消任务或审批，请到单聊或电脑上处理。',
    ]);
  }
  return card('PalDock 可用命令', 'info', [
    '直接发一句话：当前任务待命中时就是它的下一步指令；否则交给协调助手，它在这里回复（没设默认项目时在个人空间里答复）。',
    '/continue 列出最近的任务，选一个作为当前任务；/continue #编号 <指令> 直接继续它',
    '/done 结束当前任务（改动提交到任务分支，不合并）',
    ...shared,
    '/cancel #编号 取消任务；不带编号的命令都指当前任务',
    '/sessions [页码] 列出会话，/switch <编号> 切换这里连着的会话',
    '/dnd 2h 免打扰两小时（/dnd 2h 项目名：这个项目里卡住了照样告诉你）；/dnd off 结束；/dnd 查看',
    '/stop 名字 停掉 PalDock 托管的一个常驻进程或长任务；不带名字列出在运行的',
  ]);
}

/** /sessions（P4-07）：可以切换的会话，编号给 /switch 用；当前的标出来。 */
/**
 * /sessions 卡片：编号就是 /switch 用的编号（群里只有本群项目的会话，编号在这个列表里算）；前 5 个会话各带一个按钮，按钮绑定会话 ID。
 * groupProject 非空表示在群里。
 */
export function sessionsCard(sessions: SessionOverview[], currentId: string | null, groupProject: string | null, tokenOf: (sessionId: string) => string, pagination: { offset: number; pages: number; page: number }): Card {
  const { offset, pages, page } = pagination;
  // 和实际一致（2026-12-01 核对）：/sessions 不列已归档的；电脑上打开项目的对话页会进入最近活跃的会话，一个未归档的都没有时新建一个空会话
  if (sessions.length === 0) return notice('没有可以切换的会话', '已归档的会话不在这里列出。在电脑上的 PalDock 里打开这个项目的对话页，会进入最近活跃的会话；一个未归档的都没有时会新建一个空会话。');
  const lines = sessions.map((s, i) => {
    const last = s.last ? `：${clip(s.last.body.replace(/\s+/g, ' '), 30)}` : '';
    return `${offset + i + 1}. ${s.workspaceName} · ${s.session.title}${s.session.sessionId === currentId ? '（当前）' : ''}${s.waiting ? '（在等你回答）' : ''}${last}`;
  });
  if (pages > 1) {
    const links = [];
    if (page > 1) links.push(`上一页 /sessions ${page - 1}`);
    if (page < pages) links.push(`下一页 /sessions ${page + 1}`);
    lines.push(`第 ${page}/${pages} 页 · ${links.join(' · ')}`);
  }
  lines.push(groupProject ? `发送 /switch ${groupProject} <编号> 切换，或点下面的按钮。` : '发送 /switch <编号> 切换，或点下面的按钮；之后的消息进那个会话，回复也回到这里。');
  const buttons = sessions.flatMap((s, i) =>
    s.session.sessionId === currentId ? [] : [button(`切到 ${offset + i + 1}`, tokenOf(s.session.sessionId))],
  );
  return card('会话', 'info', lines, buttons);
}

/** /dnd 的回复：现在的免打扰（到几点、例外），或结束时的摘要。 */
/** ended：这张卡片是 /dnd off 关掉之后的（没出摘要时写「期间没有压住的事」，不拿上一次的摘要，L4）。 */
export function focusCard(view: FocusView, ended = false): Card {
  if (!view.active || !view.until) return card('免打扰已关闭', 'info', view.lastSummary ? view.lastSummary.split('\n') : [ended ? '期间没有压住的事。' : '现在没有设免打扰。发送 /dnd 2h 开始。']);
  const until = new Date(view.until).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const lines = [`到 ${until} 结束。期间要你决定的事和任务完成都留在原对话里，不另外提醒；审批照常到期。`];
  lines.push(view.mode === 'silent' ? '完全静音：例外也不打断。' : view.exceptions.length ? `${view.exceptions.map((e) => e.label).join('、')} 里卡住了会告诉你一次。` : '没有设例外：等于完全静音。');
  // 偏好里的通知规则在管（P5-04）：写来由，/dnd off 只关这一段
  if (view.rules.length) return card('免打扰中', 'info', [...view.rules, ...lines.slice(1), '发送 /dnd off 这次先关掉，下次照常。']);
  lines.push('发送 /dnd off 提前结束。');
  return card('免打扰中', 'info', lines);
}

export function projectsCard(workspaces: WorkspaceRecord[], defaultId: string | null): Card {
  if (workspaces.length === 0) return notice('还没有项目', '请先在电脑上的 PalDock 里新建一次任务，选择项目目录。');
  return card(
    '项目',
    'info',
    workspaces.map((w, i) => `${i + 1}. ${w.name}${w.id === defaultId ? '（默认）' : ''}`).concat('发送 /use <编号> 设置默认项目。'),
  );
}

export function confirmCreateCard(workspace: WorkspaceRecord, goal: string, confirm: string, dismiss: string): Card {
  return card(
    '新建任务？',
    'info',
    [`项目：${workspace.name}`, `目标：${clip(goal, 500)}`, '确认后会在电脑上新建任务并开始执行；10 分钟内有效。'],
    [button('新建并开始', confirm, 'primary'), button('不用了', dismiss)],
  );
}

/** 列表里的一行：编号（当前任务加标记）、状态、[多久之前]、目标摘要。 */
function taskLine({ task, subtaskStatus, lastActivityAt, unmetClosed, waitingUnmet, waitingStuck }: TaskSummary, currentId: string | null, now?: Date): string {
  const when = now ? ` · ${ago(lastActivityAt, now)}` : '';
  // 有节点交给你时写在等你什么；有「未达成、已由你关闭」的节点时不写「已完成」（AU-00）
  const status = waitingText(waitingUnmet, waitingStuck) ?? taskLabel(subtaskStatus, unmetClosed > 0);
  return `#${taskRef(task.id)}${task.id === currentId ? '（当前）' : ''} ${status}${when} · ${clip(task.title, 40)}`;
}

export function tasksCard(tasks: TaskSummary[], currentId: string | null): Card {
  if (tasks.length === 0) return notice('还没有任务');
  return card('最近的任务', 'info', tasks.map((t) => taskLine(t, currentId)));
}

/** 相对时间，手机上不用换算时区。 */
function ago(iso: string, now: Date): string {
  const minutes = Math.floor((now.getTime() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / (24 * 60))} 天前`;
}

/** /continue 的列表：按最近活动排序，每个任务一个按钮，点了设为当前任务并显示它做过什么。 */
export function recentTasksCard(tasks: TaskSummary[], currentId: string | null, now: Date, select: (taskId: string) => string): Card {
  if (tasks.length === 0) return notice('还没有任务', '直接发一句话就能新建任务。');
  const lines = tasks.map((t) => taskLine(t, currentId, now));
  lines.push('点编号查看这个任务做过什么，并把它设为当前任务。');
  return card('最近的任务', 'info', lines, tasks.map(({ task }) => button(`#${taskRef(task.id)}`, select(task.id))));
}

/** 每一轮收到的指令：第一轮是任务目标；之后是上一轮待命时用户给的下一步指令；中断后恢复、重新开始没有新指令。 */
function instructionOf(detail: TaskDetail, index: number): string {
  if (index === 0) return detail.task.goal;
  const previous = detail.runs[index - 1]!;
  const next = previous.reviews.find((r) => r.decision === 'rework')?.note;
  if (next) return next;
  return detail.runs[index]!.run.resumesRunId ? '（中断后恢复）' : '（重新开始）';
}

/** 下一步能做什么：按服务端给出的可用操作，与单聊里普通文字的处理一致。 */
function nextStep({ actions }: TaskDetail): string {
  if (actions.review) return '直接回复就是下一步指令；/done 结束任务。';
  if (actions.continueFrom) return '任务已结束。回复一句话会基于它新建任务接着做。';
  if (actions.restart) return '任务被阻塞，请到电脑上恢复、重新开始或放弃。';
  if (!actions.cancel) return '任务已结束。回复一句话会交给协调助手。';
  return '正在执行，停下后再发指令。';
}

/** 一个任务做过什么：每一轮的指令、AI 的说明和改动，只列最近几轮。 */
export function taskHistoryCard(detail: TaskDetail, now: Date, maxRounds = 5): Card {
  const { task, subtask, workspace, runs } = detail;
  const lines = [`项目：${workspace.name} · 状态：${SUBTASK_LABEL[statusOf(detail)]}`];
  if (subtask?.branch) lines.push(`分支：${subtask.branch}`);
  if (task.continuedFromTaskId) lines.push(`接续自 #${taskRef(task.continuedFromTaskId)}`);
  const first = Math.max(0, runs.length - maxRounds);
  if (first > 0) lines.push(`（共 ${runs.length} 轮，只显示最近 ${maxRounds} 轮）`);
  if (runs.length === 0) lines.push(`目标：${clip(task.goal, 300)}`, '还没有开始执行。');
  runs.forEach((run, index) => {
    if (index < first) return;
    lines.push('', `第 ${index + 1} 轮 · ${ago(run.run.startedAt, now)}`, `指令：${clip(instructionOf(detail, index), 200)}`);
    if (run.result?.finalMessage) lines.push(`说明：${clip(run.result.finalMessage, 300)}`);
    const diff = diffSummary(run.result, 120);
    if (diff) lines.push(`改动：${diff}`);
    if (run.run.failureReason) lines.push(`原因：${clip(headline(run.run.failureReason), 120)}`);
  });
  lines.push('', nextStep(detail));
  return card(`#${taskRef(task.id)} ${clip(task.title, 60)}`, 'info', lines);
}

export function confirmDoneCard(task: TaskRecord, confirm: string, dismiss: string): Card {
  return card(`结束 #${taskRef(task.id)}？`, 'info', [clip(task.title, 200), '改动会提交到任务分支（不合并），任务结束。'], [
    button('结束任务', confirm, 'primary'),
    button('先不结束', dismiss),
  ]);
}

export function taskCard(task: TaskRecord, workspace: WorkspaceRecord, status: SubtaskStatus, reason: string | null): Card {
  const lines = [`项目：${workspace.name}`, `状态：${SUBTASK_LABEL[status]}${reason ? `（${clip(headline(reason), 200)}）` : ''}`];
  return card(`#${taskRef(task.id)} ${clip(task.title, 60)}`, 'info', lines);
}

export function confirmCancelCard(task: TaskRecord, confirm: string, dismiss: string): Card {
  return card(`取消 #${taskRef(task.id)}？`, 'warning', [clip(task.title, 200), '执行中的 Codex 会被中断。'], [
    button('确认取消', confirm, 'danger'),
    button('不取消', dismiss),
  ]);
}

/** 从外部建的任务进入关键节点时发回来源会话；待命中时单聊里可以直接继续或结束。 */
export function taskProgressCard(
  task: TaskRecord,
  status: SubtaskStatus,
  reason: string | null,
  result: RunResultRecord | undefined,
  review?: { end: string; next: string },
  dm = review !== undefined,
): Card {
  const head = `#${taskRef(task.id)} ${clip(task.title, 60)}`;
  switch (status) {
    case 'running':
      return card(head, 'info', ['开始执行。']);
    case 'review': {
      const lines = ['这一轮做完了，待命中。'];
      const diff = diffSummary(result, 200);
      if (diff) lines.push(`改动：${diff}`);
      if (result?.finalMessage) lines.push(`说明：${clip(result.finalMessage, 600)}`);
      lines.push(review ? '直接回复就是下一步指令；/new 另起新任务。' : '请到单聊或电脑上继续或结束。');
      const buttons = review ? [button('继续', review.next), button('结束任务', review.end, 'primary')] : [];
      return card(head, 'success', lines, buttons);
    }
    case 'blocked':
      return card(head, 'warning', [`阻塞：${clip(reason ? headline(reason) : '原因未知', 200)}`, '请到电脑上选择恢复、重新开始或放弃。']);
    case 'failed':
      return card(head, 'danger', [`失败：${clip(reason ? headline(reason) : '原因未知', 200)}`]);
    case 'succeeded':
      return card(head, 'success', [
        '任务已结束，改动已提交到 PalDock 分支（未合并）。',
        dm ? `想接着做：/continue #${taskRef(task.id)} <指令>` : '想接着做请到单聊或电脑上。',
      ]);
    case 'cancelled':
      return card(head, 'info', ['已取消。']);
    default:
      return card(head, 'info', [`状态：${SUBTASK_LABEL[status]}`]);
  }
}

/**
 * 升级到外部单聊的审批。不允许远程批准（等级或类别不允许）时不放按钮，只提醒到桌面处理。
 */
/** 协调助手在主会话里的回复，发回这个外部会话。 */
/** PalDock 自己发到对话里的话（停止回执、确认计划的回执等）。 */
export function hostReplyCard(body: string): Card {
  return card('PalDock', 'info', [clip(plainFromMarkdown(body), 3000)]);
}

export function coordinatorReplyCard(body: string): Card {
  // 渠道按纯文本发：协调助手写的 **粗体**、`代码` 去掉记号（2026-11-27 实测 Q18 原样显示了记号）
  return card('协调助手', 'info', [clip(plainFromMarkdown(body), 3000)]);
}

/** 任务改用了共享当前分支（AU-00）：计划卡片和任务详情上都写，和把项目切成共享时的提醒一样。 */
export const SHARED_OVERRIDE = '这个任务用共享当前分支（项目默认是独立工作目录）：助手会直接在你的项目目录里改文件。';

/** 「交给助手看看」那一轮提的计划（审 477e50d）：桌面和单聊的计划卡片都写这一行，他回「好的」拿到回执时知道去哪点。 */
export const HANDOVER_PLAN_NOTE = '这份计划是助手看了外面来的资料以后提的，只能在计划卡片上点确认，回话确认不算。';

export type PlanCardNode = { title: string; role: string; executor: string; dependsOn: string[]; check: string | null };

/** 计划卡片的节点行：每个节点一行（角色、执行器、依赖），检查命令原样列出。 */
function planLines(nodes: PlanCardNode[]): string[] {
  const lines = nodes.map((n) => `· ${clip(n.title, 60)}（${n.role} · ${n.executor}${n.dependsOn.length ? ` · 依赖 ${n.dependsOn.join('、')}` : ''}）`);
  const checks = nodes.filter((n) => n.check);
  if (checks.length > 0) lines.push('', '检查命令（以你的账户权限运行）：', ...checks.map((n) => `· ${clip(n.title, 40)}：${n.check}`));
  return lines;
}

/**
 * 计划确认卡片（P3-10）：buttons 为空时只提醒（L1 遇到带检查命令的计划），why 说明原因。修改只能在电脑上做。
 * auto：简单计划会自动确认（2026-12-02），标题写「马上开始」，按钮是「现在开始」，和协调助手说的「无需手动确认」一致。
 */
export function planCard(title: string, revision: number, nodes: PlanCardNode[], buttons: { confirm: string; reject: string } | undefined, why: string | null, auto = false): Card {
  const lines = planLines(nodes);
  lines.push('', auto ? '改执行器、检查命令或删节点请到电脑上；这里可以现在开始，或退回拦下。' : '改执行器、检查命令或删节点请到电脑上；这里只能确认或退回。');
  if (why) lines.push(why);
  const head = auto ? `计划马上开始 · ${clip(title, 40)}（第 ${revision} 版）` : `计划待确认 · ${clip(title, 40)}（第 ${revision} 版）`;
  return card(head, 'warning', lines, buttons ? [button(auto ? '现在开始' : '确认', buttons.confirm, 'primary'), button('退回', buttons.reject, 'danger')] : []);
}

/** 开工预检有问题时的计划卡片（AU-00）：问题说明和选项按钮在同一张卡片上，不另发编号说明；第一个按钮是首选，「放弃」标红。 */
export function planPreflightCard(title: string, revision: number, nodes: PlanCardNode[], preflight: string[], buttons: { label: string; token: string }[], why: string | null): Card {
  const lines = [...planLines(nodes), '', ...preflight, ...(why ? [why] : [])];
  return card(`计划开工前要你选 · ${clip(title, 40)}（第 ${revision} 版）`, 'warning', lines, buttons.map((b, i) => button(b.label, b.token, i === 0 ? 'primary' : b.label === '放弃' ? 'danger' : 'default')));
}

export function planDecidedCard(title: string, status: 'confirmed' | 'rejected' | 'superseded', via: string | null): Card {
  const text = status === 'confirmed' ? '已确认' : status === 'rejected' ? '已退回' : '已被新一版取代';
  return card(`计划${text} · ${clip(title, 40)}`, 'info', [`${VIA_TEXT[via ?? ''] ?? ''}${text}`]);
}

/** 问题卡片上「回复这个问题」按钮的有效期：问题可能等上几个小时（过期后引用或带 Q 编号照样能答）。 */
export const QUESTION_REPLY_TTL_MS = 24 * 60 * 60 * 1000;

/** 通知卡片；问题带「回复这个问题」按钮（replyToken，2026-12-01）：不点、不引用、不带编号的消息照旧交给协调助手。 */
export function noticeCard(notice: NoticeRecord, replyToken?: string): Card {
  const ref = noticeRef(notice.id);
  const question = notice.kind === 'question';
  const lines = [clip(plainFromMarkdown(notice.body), 1500)];
  if (question) lines.push('', `回答它：点「回复这个问题」、引用这条消息回复，或以 ${ref} 开头；也可以到电脑上的 PalDock 对话里回答。`);
  const buttons = question && replyToken ? [button('回复这个问题', replyToken, 'primary')] : [];
  return card(question ? `协调助手的问题 · ${ref}` : `协调助手 · ${ref}`, question ? 'warning' : 'info', lines, buttons);
}

export function approvalCard(c: EscalationCandidate, buttons: { approve?: string; deny: string } | undefined, why: string | null): Card {
  const { approval } = c;
  // 三段的精简版（AU-06）：先按渠道裁剪（敏感路径只写「需到桌面确认」），再生成
  const view = approvalView(approval, 'external');
  const lines = [`项目：${c.workspaceName}`, `任务：#${taskRef(c.taskId)} ${clip(c.taskTitle, 60)}`, `${RISK_LABEL[approval.riskLevel]}：${clip(view.change, 200)}`];
  if (view.background) lines.push(clip(view.background, 400));
  if (view.impact) lines.push(`影响：${clip(view.impact, 200)}`);
  if (view.reason) lines.push(`执行器说：${clip(view.reason, 300)}`);
  if (approval.routedAt) lines.push(`协调助手转给你：${clip(view.askWhy ?? '它没有给出决定', 200)}`);
  else if (view.askWhy) lines.push(`为什么要你决定：${clip(view.askWhy, 200)}`);
  if (view.suggestion) lines.push(`建议：${clip(view.suggestion, 200)}`);
  if (view.raw) lines.push(clip(view.raw, REMOTE_RAW_MAX));
  lines.push(`过期时间：${localTime(approval.expiresAt)}`);
  if (why) lines.push(why);
  const actions = buttons ? [...(buttons.approve ? [button('批准本次', buttons.approve, 'primary')] : []), button('拒绝', buttons.deny, 'danger')] : [];
  return card('电脑上有一个审批等你处理', approval.riskLevel === 'high' ? 'danger' : 'warning', lines, actions);
}

/** 同一次 Run 短时间内的几个审批合成一条消息：逐项列出；按钮只在电脑上（全部允许 / 全部拒绝 / 逐项处理）。 */
export function approvalGroupCard(cs: readonly EscalationCandidate[]): Card {
  const first = cs[0]!;
  const lines = [
    `项目：${first.workspaceName}`,
    `任务：#${taskRef(first.taskId)} ${clip(first.taskTitle, 60)}`,
    ...cs.map((c, i) => `${i + 1}. ${RISK_LABEL[c.approval.riskLevel]}：${clip(approvalView(c.approval, 'external').change, 160)}`),
    `共 ${cs.length} 项，请到电脑上一起或逐项处理（各项独立过期，最早 ${localTime(cs.map((c) => c.approval.expiresAt).sort()[0]!)}）。`,
  ];
  return card(`电脑上有 ${cs.length} 个审批等你处理`, cs.some((c) => c.approval.riskLevel === 'high') ? 'danger' : 'warning', lines, []);
}

export function approvalGroupDecidedCard(c: EscalationCandidate, group: readonly { status: string }[]): Card {
  const count = (s: string) => group.filter((a) => a.status === s).length;
  return card('这组审批已处理', 'info', [
    `任务：#${taskRef(c.taskId)} ${clip(c.taskTitle, 60)}`,
    `共 ${group.length} 项：批准 ${count('approved')}、拒绝 ${count('denied')}、过期 ${count('expired')}、取消 ${count('cancelled')}`,
  ]);
}

const DECIDED_TEXT = { approved: '已批准', denied: '已拒绝', expired: '已过期（自动拒绝）', cancelled: '已取消' } as const;
const VIA_TEXT: Record<string, string> = { desktop: '在电脑上', feishu: '在飞书', telegram: '在 Telegram', policy: '', coordinator: '由协调助手' };

export function approvalDecidedCard(c: EscalationCandidate, status: keyof typeof DECIDED_TEXT, via: string | null): Card {
  const view = approvalView(c.approval, 'external');
  return card(`审批${DECIDED_TEXT[status]}`, 'info', [
    `任务：#${taskRef(c.taskId)} ${clip(c.taskTitle, 60)}`,
    clip(view.change, 200),
    `${VIA_TEXT[via ?? ''] ?? ''}${DECIDED_TEXT[status]}`,
    // 批准后的实际结果（AU-06 两层）：收到结果再写，没收到写等待执行
    ...(status === 'approved' && view.outcome ? [`结果：${clip(view.outcome, 300)}`] : []),
    // 协调助手代批的写依据（P4-19）；你决定的不借用别人的话
    ...(via === 'coordinator' && c.approval.decisionNote ? [`依据：${clip(c.approval.decisionNote, 200)}`] : []),
  ]);
}

/**
 * 协调助手在对话里问你的问题（0.3.8）：问题原文、各项；有敏感路径时不写原文和路径，只说要到电脑上确认。
 * 按钮：按建议处理、都不要、带目标的单项；渠道权限不够的项写明原因。
 */
export function questionCard(
  q: QuestionRecord,
  buttons: { accept: string | null; reject: string; items: { label: string; token: string }[] },
  blocked: readonly string[],
): Card {
  const sensitive = q.items.some((i) => i.sensitive);
  const lines = sensitive ? [`协调助手在等你决定 ${q.items.length} 项，其中有敏感路径。`] : [clip(plainFromMarkdown(q.text), 800)];
  if (!sensitive && q.items.length > 1) lines.push(...q.items.map((i, n) => `${n + 1}. ${clip(i.label, 160)}`));
  lines.push(...blocked);
  const actions = [
    ...(buttons.accept ? [button(q.author === 'host' ? '允许' : '按建议处理', buttons.accept, 'primary')] : []),
    ...buttons.items.map((b) => button(clip(b.label, 30), b.token, 'default')),
    button(q.author === 'host' ? '拒绝' : '都不要', buttons.reject, 'danger'),
  ];
  return card('协调助手在等你决定', q.items.some((i) => i.highImpact) ? 'danger' : 'warning', lines, actions);
}

export function questionClosedCard(q: QuestionRecord): Card {
  const text = q.items.some((i) => i.sensitive) ? `${q.items.length} 项（含敏感路径）` : clip(plainFromMarkdown(q.text), 300);
  // 作废的原因按问题结束时记的（撤销、过期、在别处处理），标题跟着写，不笼统说「已在别处处理」
  const voided = q.result?.startsWith('已撤销') ? '已撤销' : q.result?.startsWith('已过期') ? '已过期' : '已在别处处理';
  const how = q.status === 'replaced' ? '已被新的问题取代' : q.status === 'void' ? voided : '已处理';
  return card(`问题${how}`, 'info', [text, ...(q.result ? [clip(q.result, 300)] : [])]);
}

/** 卡片上的内容在渠道里最多摆多少（行、字）：再多就只写大小，全文在桌面上看。 */
const ACTION_INLINE_LINES = 20;
const ACTION_INLINE_CHARS = 1500;

/**
 * 「需要你做」卡片发到飞书 / Telegram（E1 3.3.1）：标题、步骤、做完发回什么；内容长的（另存了的）只写文件名和大小，写明全文在桌面上看。
 * here：卡片就出在这个聊天连着的对话里，做完直接在这里回；否则是桌面对话的卡片升级到单聊，回复要到电脑上的那个对话里。
 * reminder：等了 24 小时还没回的那次提醒。
 */
export function userActionCard(action: UserActionRecord, here: boolean, reminder = false): Card {
  const lines = action.steps.map((step, i) => `${i + 1}. ${clip(step, 300)}`);
  const content = action.content;
  if (action.contentPath) lines.push('', `内容另存为 ${action.contentPath.split(/[\\/]/).pop()}（${sizeText(action.contentBytes)}），全文在桌面上看。`);
  else if (content && content.length <= ACTION_INLINE_CHARS && content.split('\n').length <= ACTION_INLINE_LINES) lines.push('', content);
  else if (content) lines.push('', `内容 ${content.split('\n').length} 行（${sizeText(action.contentBytes)}），全文在桌面上看。`);
  lines.push('', `做完发回：${clip(action.sendBack, 300)}`, here ? '做完直接在这里回复；不做了也在这里说一声。' : '做完到电脑上 PalDock 的那个对话里回复（卡片上也能点「我发回来了」）。');
  // 等了 24 小时的那次提醒（只一次）：标题写明
  return card(`${reminder ? '还在等你做（已经 24 小时）' : '需要你做'} · ${clip(action.title, 40)}`, 'warning', lines);
}

/**
 * 交给你决定的一步（AU-00 未达成、卡住，3.7）：和「需要你做」同一种卡片，没有 Q 编号。原因只放第一句（细节在桌面任务群里展开看）。
 * 没有按钮时（群里、合并没成要在电脑上处理）写明到哪里处理。
 */
export function decisionCard(head: string, task: string | null, why: string | null, choices: string, buttons: CardButton[], where: string | null): Card {
  const lines = [...(task ? [`任务：${clip(task, 60)}`] : []), ...(why ? [`原因：${clip(why, 300)}`] : []), `可以：${choices}`];
  if (where) lines.push(where);
  return card(clip(head, 80), 'warning', lines, buttons);
}

export function decisionClosedCard(head: string, result: string): Card {
  return card(clip(head, 80), 'info', [`已处理：${result}`]);
}

export function confirmAbandonCard(title: string, confirm: string, dismiss: string): Card {
  return card(`放弃「${clip(title, 40)}」？`, 'warning', ['这一步记为失败，后面依赖它的步骤会停下。'], [button('确认放弃', confirm, 'danger'), button('先不放弃', dismiss)]);
}

const ACTION_CLOSED_TEXT = { answered: '你发回来了', declined: '你不做了', void: '已作废（等它的那一步已经不在了）' } as const;

export function userActionClosedCard(action: UserActionRecord): Card {
  const text = action.status === 'open' ? '' : ACTION_CLOSED_TEXT[action.status];
  return card(`需要你做 · ${clip(action.title, 40)}`, 'info', [`已处理：${text}`]);
}
