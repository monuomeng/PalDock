import type { CleanupRecord, ConversationDetail, GitOpRecord, MessageRecord, PlanDetail, QuestionRecord, WakeRecord } from '@paldock/contracts';
import { call } from '../api.js';
import { autoCode, h, richBlocks } from '../dom.js';
import { noticeRef, time } from '../format.js';
import { chatLink } from '../router.js';
import { liveText } from '../live-output.js';
import { receiptStatus } from '../shared-receipt-status.js';
import { gitCard } from './git-card.js';
import { cleanupCard } from './cleanup-card.js';
import { questionView } from './question-card.js';
import { sessionList } from './session-list.js';
import { sideTasksView } from './side-tasks.js';
import { pickAndAddProject } from './add-project.js';
import { pausedBanner } from './paused.js';
import { planView, type Act } from './plan-view.js';

const CHANNEL_NAME = { feishu: '飞书', telegram: 'Telegram' } as const;
const WAKE_LABEL: Record<WakeRecord['status'], string> = { pending: '排队', running: '进行中', done: '完成', failed: '失败', dropped: '已跳过' };
const TRIGGER_LABEL: Record<WakeRecord['trigger'], string> = { user_message: '你的消息', task_event: '任务事件' };

export interface RenderedChat {
  element: HTMLElement;
  /** 这个页面关心的会话 ID（事件的聚合 ID 或 message.created 的 sessionId）。 */
  sessionId: string | null;
  /** 页面上计划卡片涉及的计划、任务和子任务 ID：这些对象的事件也要重绘。 */
  ids: Set<string>;
}

/**
 * 对话：和协调助手的长期会话，每个项目一个或多个。你在这里说需求，它读项目和任务，经 propose_plan 提计划；
 * 它的通知（带编号）也在这里。打开这一页即把通知标为已读（桌面已看过，不再外发到手机）。
 */
export async function chatView(route: { workspaceId: string | undefined; sessionId: string | undefined; taskId: string | undefined; reply?: number | undefined }, refresh: () => void): Promise<RenderedChat> {
  const error = h('p', { class: 'error', role: 'alert' });
  const workspaces = await call('workspace.list', {});
  if (workspaces.length === 0) {
    const pick = async () => {
      try {
        if (!(await pickAndAddProject())) return;
      } catch (e) {
        // 出错时不重绘：重绘会换掉这个提示
        error.textContent = (e as Error).message;
        return;
      }
      refresh();
    };
    return {
      element: h('article', {}, h('h2', {}, '对话'), h('p', { class: 'empty' }, '还没有项目。对话挂在项目下：项目就是助手干活的那个文件夹（一个 git 仓库），它们在里面读代码、改文件、跑测试。先选一个项目文件夹。'), error, h('button', { type: 'button', class: 'primary', onclick: () => void pick() }, '选择项目目录…')),
      sessionId: null,
      ids: new Set(),
    };
  }
  let detail: ConversationDetail;
  if (route.sessionId || route.taskId) {
    detail = await call('chat.get', route.sessionId ? { sessionId: route.sessionId } : { taskId: route.taskId! });
  } else {
    const workspace = workspaces.find((w) => w.id === route.workspaceId) ?? workspaces[0]!;
    const [first] = await call('chat.sessions', { workspaceId: workspace.id });
    detail = await call('chat.get', { sessionId: first!.sessionId });
  }
  const { session } = detail;
  const overview = await call('chat.overview', { includeArchived: true });
  // 只有窗口真的在你眼前（可见、拿着焦点）才算看过；窗口停在这里人走开了，新通知照常发到手机。拿回焦点时 main.ts 再补标
  if (detail.notices.some((n) => n.status === 'open') && seen()) void call('notice.ack', { sessionId: session.sessionId }).catch(() => {});

  // 待答问题的路由（2026-12-01 Willem 定）：普通输入一律交给协调助手；点问题上的「回复这个问题」后，下一句话才交给提问的助手
  const openQuestions = new Map(detail.notices.filter((n) => n.kind === 'question' && !n.answeredAt).map((n) => [n.id, n] as const));
  // 从桌宠气泡的问题行点进来（地址带 reply=Qn 的编号）：进入「正在回复」，再把地址里的 reply 去掉，取消后重绘不会又回到回复状态
  if (route.reply !== undefined) {
    if (detail.notices.some((n) => n.id === route.reply && n.kind === 'question' && !n.answeredAt)) replying.set(session.sessionId, route.reply);
    history.replaceState(null, '', chatLink({ sessionId: session.sessionId }));
  }
  // 回复到一半问题结束了（提问的执行结束、被叫停）：不悄悄改成发给协调助手，提示留着并说明，发出后给「没送达 + 转给协调助手」（2026-12-01 实机验收发现）
  const replyTo = replying.get(session.sessionId);
  const replyClosed = replyTo !== undefined && !openQuestions.has(replyTo);
  const input = h('textarea', {
    id: 'chat-input',
    rows: 2,
    'data-keep': `chat-${session.sessionId}`,
    placeholder: replyTo !== undefined ? `回复 ${noticeRef(replyTo)}…（Enter 发送，Shift+Enter 换行）` : '和协调助手说…（Enter 发送，Shift+Enter 换行）',
  }) as HTMLTextAreaElement;
  const send = async () => {
    const text = input.value.trim();
    if (!text) return input.focus();
    error.textContent = '';
    try {
      if (replyTo !== undefined) {
        const result = await call('chat.reply', { noticeId: replyTo, text, idempotencyKey: `reply-${crypto.randomUUID()}` });
        replying.delete(session.sessionId);
        if (result.status !== 'delivered') undelivered.set(session.sessionId, { noticeId: result.noticeId, text: result.text, status: result.status });
      } else await call('chat.send', { sessionId: session.sessionId, text, idempotencyKey: `chat-${crypto.randomUUID()}` });
      input.value = '';
    } catch (e) {
      error.textContent = (e as Error).message;
      return;
    }
    refresh();
  };
  const startReply = (noticeId: number) => {
    replying.set(session.sessionId, noticeId);
    refresh();
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('#chat-input')?.focus());
  };
  const missed = undelivered.get(session.sessionId);
  const replyBar =
    replyTo !== undefined
      ? h(
          'div',
          { class: 'reply-hint', role: 'status' },
          replyClosed ? `正在回复 ${noticeRef(replyTo)}（这个问题已经结束，发出后不会送达，可以转给协调助手）` : `正在回复 ${noticeRef(replyTo)}`,
          h('button', { type: 'button', 'aria-label': `取消回复 ${noticeRef(replyTo)}`, title: '取消，改为发给协调助手', onclick: () => (replying.delete(session.sessionId), refresh()) }, '×'),
        )
      : null;
  const missedBar = missed
    ? h(
        'div',
        { class: 'undelivered', role: 'alert' },
        `${noticeRef(missed.noticeId)} ${missed.status === 'undelivered' ? '没送达：提问的那次执行已经结束' : '已经答过或已结束'}。你的原话：「${missed.text.length > 200 ? `${missed.text.slice(0, 200)}…` : missed.text}」`,
        h(
          'button',
          {
            type: 'button',
            class: 'primary',
            // 原话当普通消息交给协调助手，不用重新输入
            onclick: async () => {
              error.textContent = '';
              try {
                await call('chat.send', { sessionId: session.sessionId, text: missed.text, idempotencyKey: `forward-${crypto.randomUUID()}` });
              } catch (e) {
                error.textContent = (e as Error).message;
                return;
              }
              undelivered.delete(session.sessionId);
              refresh();
            },
          },
          '把这句话发给协调助手',
        ),
        h('button', { type: 'button', onclick: () => (undelivered.delete(session.sessionId), refresh()) }, '关闭'),
      )
    : null;
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void send();
    }
  });
  const act: Act = (action) => async () => {
    error.textContent = '';
    try {
      await action();
    } catch (e) {
      error.textContent = (e as Error).message;
      return;
    }
    refresh();
  };
  const running = detail.wakes.find((w) => w.status === 'running');
  const questionOf = (messageId: number) => detail.questions.find((q) => q.messageId === messageId);
  const asking = detail.questions.find((q) => q.status === 'open');
  const live = running?.runId ? liveText(running.runId) : '';
  const workspace = workspaces.find((w) => w.id === session.workspaceId);

  const element = h(
    'article',
    { class: 'chat', 'aria-labelledby': 'chat-title' },
    sessionList(overview, session, refresh),
    h(
      'section',
      { class: 'chat-main', 'aria-label': '消息' },
      h(
        'header',
        { class: 'chat-head' },
        h('h2', { id: 'chat-title' }, session.title),
        h('span', { class: 'hint' }, workspace?.name ?? ''),
      ),
      pausedBanner(workspace, act),
      error,
      h(
        'div',
        { class: 'messages', 'data-session': session.sessionId },
        detail.messages.length === 0 && detail.plans.length === 0 && detail.gitOps.length === 0 ? h('p', { class: 'empty' }, '还没有消息。说说你想做什么，例如：给登录页加「记住我」并补测试。') : null,
        ...timeline(detail).map((item) =>
          'plan' in item
            ? h('div', { class: 'message message-plan' }, planView(item, act, { inChat: true }))
            : 'request' in item
              ? h('div', { class: 'message message-plan' }, gitCard(item, act))
              : 'scan' in item
                ? h('div', { class: 'message message-plan' }, cleanupCard(item, act))
                : questionOf(item.id)
                  ? questionMessage(item, questionOf(item.id)!, act, detail.gitOps)
                  : withReply(messageView(item), item, openQuestions, startReply),
        ),
        live || detail.receipt
          ? h(
              'div',
              { class: 'message message-assistant live' },
              statusLine(detail.receipt),
              // 有 Run 就留好输出框：之后流式到的片段直接接上（还没有输出时不占地方，见 data-empty）
              running?.runId ? h('pre', { 'data-live-run': running.runId, ...(live ? {} : { 'data-empty': true }) }, live) : null,
            )
          : null,
      ),
      missedBar,
      replyBar,
      h(
        'div',
        { class: 'composer' },
        h('label', { for: 'chat-input', class: 'visually-hidden' }, '你的消息'),
        input,
        h('button', { type: 'button', class: 'primary', onclick: () => void send() }, '发送'),
      ),
    ),
    sidePanel(detail, asking, act),
  );
  // 打开时停在最新的消息；本来就在底部的重绘后跟到最新。你在往上翻时，由整页重绘按你正看着的那条留在原处（scroll-anchor.ts）
  const old = document.querySelector<HTMLElement>(`.messages[data-session="${CSS.escape(session.sessionId)}"]`);
  if (!old || old.scrollHeight - old.scrollTop - old.clientHeight <= 80) requestAnimationFrame(() => element.querySelector('.messages')?.scrollTo({ top: Number.MAX_SAFE_INTEGER }));
  const ids = new Set([
    ...detail.plans.flatMap((p) => [p.plan.id, p.plan.taskId, ...p.nodes.flatMap((n) => (n.subtask ? [n.subtask.id] : []))]),
    // 计划卡片和团队动态里的审批：结果回来（approval.outcome）时跟着重画
    ...detail.plans.flatMap((p) => p.nodes.flatMap((n) => n.runs.flatMap((r) => r.approvals.map((a) => a.id)))),
    ...detail.gitOps.map((op) => op.id),
    ...detail.questions.map((q) => q.id),
    ...detail.questions.flatMap((q) => q.items.map((i) => i.ref)),
    session.workspaceId,
  ]);
  return { element, sessionId: session.sessionId, ids };
}

/** 消息和计划卡片按时间排在一起：计划卡片出现在协调助手提出它的那一刻。 */
function timeline({ messages, plans, gitOps, cleanups }: ConversationDetail): (MessageRecord | PlanDetail | GitOpRecord | CleanupRecord)[] {
  const at = (item: MessageRecord | PlanDetail | GitOpRecord | CleanupRecord) => ('plan' in item ? item.plan.createdAt : item.createdAt);
  return [...messages, ...plans, ...gitOps, ...(cleanups ?? [])].sort((a, b) => at(a).localeCompare(at(b)));
}

/** 每个对话正在回复哪个问题（点「回复这个问题」后设置，发出或取消后清掉）。 */
const replying = new Map<string, number>();

/** 主窗口现在在你眼前：页面可见、窗口拿着焦点。 */
export const seen = () => document.visibilityState === 'visible' && document.hasFocus();
/** 每个对话最近一次没送达的回复：原话留着，可以一键转给协调助手。 */
const undelivered = new Map<string, { noticeId: number; text: string; status: 'undelivered' | 'closed' }>();

/** PalDock 转来的编号问题（「Q24 …问你：…」）还在等答时，消息下面加「回复这个问题」。 */
function withReply(view: HTMLElement, m: MessageRecord, open: ReadonlyMap<number, unknown>, startReply: (noticeId: number) => void): HTMLElement {
  const ref = m.role === 'system' ? /^Q(\d+)\s/.exec(m.body) : null;
  const id = ref ? Number(ref[1]) : NaN;
  if (ref && open.has(id)) view.append(h('button', { type: 'button', class: 'reply-question', onclick: () => startReply(id) }, '回复这个问题'));
  return view;
}

function messageView(m: MessageRecord): HTMLElement {
  // 协调助手和记录不符的说法（AU-00）：折叠在 PalDock 按记录说的那句下面
  if (m.source === 'mismatch') {
    return h('details', { class: 'message message-mismatch' }, h('summary', { class: 'hint' }, `协调助手原话（与记录不符） · ${time(m.createdAt)}`), h('pre', {}, ...richBlocks(m.body)));
  }
  return h(
    'div',
    { class: `message message-${m.role}` },
    h('span', { class: 'hint' }, `${m.role === 'user' ? '你' : m.role === 'system' ? 'PalDock' : '协调助手'}${m.channel ? `（来自${CHANNEL_NAME[m.channel]}）` : m.source && m.role === 'user' ? `（来自 ${m.source}）` : ''} · ${time(m.createdAt)}`),
    // 你的话原样显示；协调助手和 PalDock 写的认粗体和行内代码
    // 协调助手消息里的 ``` 代码段显示成统一代码块，行内代码保持行内（2026-11-30）
    h('pre', {}, ...(m.role === 'user' ? [m.body] : richBlocks(m.body))),
  );
}

/** 左栏：全部项目的会话，按项目分组，标出在等你和未读；可以按名字筛选、新建会话。 */
/** 右栏：正在问你的问题（固定可见），以及这个对话里提出的任务。 */
function sidePanel(detail: ConversationDetail, asking: QuestionRecord | undefined, act: Act): HTMLElement {
  return h(
    'aside',
    { class: 'chat-side', 'aria-label': '正在问你与任务' },
    h('h2', {}, '正在问你'),
    asking
      ? h('section', { class: 'asking', 'aria-label': '等你决定的问题' }, h('span', { class: 'kind-line' }, asking.author === 'host' ? 'PalDock 代问' : '协调助手'), h('p', {}, ...autoCode(asking.text)), questionView(asking, act, detail.gitOps))
      : h('p', { class: 'empty' }, '现在没有要你决定的事。'),
    h('h2', {}, '这个对话的任务'),
    sideTasksView(detail.plans),
    h(
      'details',
      {},
      h('summary', {}, `最近的唤醒（${detail.wakes.length}）`),
      ...detail.wakes.map((w) => h('p', { class: 'hint' }, `${time(w.createdAt)} · ${TRIGGER_LABEL[w.trigger]} · ${WAKE_LABEL[w.status]} · 请求 ${w.requests} 次 · ${w.summary.slice(0, 120)}${w.note ? `（${w.note}）` : ''}`)),
      detail.summary ? h('p', { class: 'hint' }, `滚动摘要第 ${detail.summary.version} 版：${detail.summary.body.slice(0, 300)}`) : null,
    ),
    detail.notices.length > 0
      ? h(
          'details',
          {},
          h('summary', {}, `通知（${detail.notices.length}）`),
          ...detail.notices.map((n) =>
            h('p', {}, h('strong', {}, `${noticeRef(n.id)}${n.kind === 'question' ? ' · 问题' : ''}：`), ...richBlocks(n.body), h('span', { class: 'hint' }, ` ${time(n.createdAt)}${n.escalatedAt ? ' · 已发到手机' : ''}${n.answeredAt ? ' · 已答' : ''}`)),
          ),
        )
      : null,
  );
}

/** 问题那条消息：还在问时按钮在右栏，这里只提示；结束后显示结果。 */
function questionMessage(m: MessageRecord, q: QuestionRecord, act: Act, gitOps: readonly GitOpRecord[]): HTMLElement {
  const view = messageView(m);
  view.append(q.status === 'open' ? h('span', { class: 'question-note' }, '等你决定 · 在右侧点按钮，或直接回复') : questionView(q, act, gitOps));
  return view;
}

/** 「处理中」那一行（AU-15）：和飞书 / Telegram 回执同一句状态，每秒按本地时间重算「已用多久」；离开页面就停。 */
function statusLine(receipt: ConversationDetail['receipt']): HTMLElement {
  const label = h('span', { class: 'hint' }, '协调助手 · 正在回复');
  if (!receipt) return label;
  const render = () => {
    label.textContent = receiptStatus({ ...receipt, nowMs: Date.now() }).text;
  };
  render();
  // 页面可能晚一点才挂上去：挂上过又被换掉了、或者 10 秒都没挂上（被更新的一次重绘顶掉了）就停
  const since = Date.now();
  let shown = false;
  const timer = setInterval(() => {
    if (label.isConnected) (shown = true), render();
    else if (shown || Date.now() - since > 10_000) clearInterval(timer);
  }, 1000);
  return label;
}
