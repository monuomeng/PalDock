import type { CleanupRecord, ConversationDetail, GitOpRecord, MessageRecord, PlanDetail, QuestionRecord, TaskSummary, UserActionRecord } from '@paldock/contracts';
import { call } from '../api.js';
import { autoCode, h, richBlocks } from '../dom.js';
import { clearSent, keepDraft } from '../drafts.js';
import { agentText, fromChannel, noticeRef, PLAN_LABEL, streamTime, time } from '../format.js';
import { chatLink, navigate, taskLink } from '../router.js';
import { liveText } from '../live-output.js';
import { atBottom } from '../scroll-anchor.js';
import { newMessagesHint } from '../new-messages.js';
import { receiptStatus } from '../shared-receipt-status.js';
import { gitCard } from './git-card.js';
import { cleanupCard } from './cleanup-card.js';
import { userActionCard } from './user-action-card.js';
import { decideCard } from './decide-card.js';
import { questionView } from './question-card.js';
import { listCollapsed, sessionList } from './session-list.js';
import { approvalCard, speech, sysLine, sysText } from './task-group.js';
import { taskRow } from './tasks.js';
import { pickAndAddProject } from './add-project.js';
import { pausedBanner } from './paused.js';
import { briefCard } from './brief-card.js';
import { chatPlanCard } from './plan-card.js';
import { nodeDecisions, orderByDeps, planView, type Act } from './plan-view.js';
import { collapseButton, persistedFlag } from './collapse.js';

/** 右栏「这个对话里的任务」收起（AU-17）：记在本机（collapse.ts）；没设过时窗口窄于 1280 默认收起。 */
/** chat.get 缺省读最近 100 条；从偏好页「去原消息」来的读 500 条。 */
const CHAT_LIMIT = 100;
const LONG_LIMIT = 500;
const sideCollapsed = persistedFlag('chat.sideCollapsed', () => window.innerWidth < 1280);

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
export async function chatView(route: { workspaceId: string | undefined; sessionId: string | undefined; taskId: string | undefined; reply?: number | undefined; message?: number | undefined }, refresh: () => void): Promise<RenderedChat> {
  const error = h('p', { class: 'error', role: 'alert' });
  const workspaces = await call('workspace.list', {});
  if (workspaces.length === 0) {
    const pick = async () => {
      try {
        const added = await pickAndAddProject();
        if (!added) return;
        // 加好后进新项目的对话（2026-12-04：以前留在原处，接着做的事落到了别的地方）
        navigate(chatLink({ workspaceId: added.id }));
      } catch (e) {
        // 出错时不重绘：重绘会换掉这个提示
        error.textContent = (e as Error).message;
      }
    };
    return {
      element: h(
        'article',
        { class: 'chat-noproj' },
        h('h2', {}, '对话'),
        h('p', { class: 'empty' }, '还没有项目。对话挂在项目下：项目就是助手干活的那个文件夹（一个 git 仓库），它们在里面读代码、改文件、跑测试。先选一个项目文件夹。'),
        h(
          'ul',
          { class: 'add-ways' },
          h('li', {}, h('strong', {}, '已有的 git 仓库'), '：直接加成项目。'),
          h('li', {}, h('strong', {}, '普通文件夹'), '：PalDock 先列出要做的初始化步骤（初始化 git、第一次提交、忽略规则），你确认后才做；取消就什么都不动。'),
        ),
        error,
        h('button', { type: 'button', class: 'primary', 'data-e2e': 'chat-add-project', onclick: () => void pick() }, '选择项目目录…'),
      ),
      sessionId: null,
      ids: new Set(),
    };
  }
  let detail: ConversationDetail;
  if (route.sessionId || route.taskId) {
    // 从偏好页「去原消息」来的：多取一些，原话稍早一点也在页面上（监督审 f35801d J10）
    const limit = route.message ? { limit: LONG_LIMIT } : {};
    detail = await call('chat.get', route.sessionId ? { sessionId: route.sessionId, ...limit } : { taskId: route.taskId!, ...limit });
  } else {
    // 没指定项目：落在第一个代码项目，一个都没有时落在个人空间（AU-16）
    const workspace = workspaces.find((w) => w.id === route.workspaceId) ?? workspaces.find((w) => w.kind === 'project') ?? workspaces[0]!;
    const [first] = await call('chat.sessions', { workspaceId: workspace.id });
    detail = await call('chat.get', { sessionId: first!.sessionId });
  }
  const { session } = detail;
  const personal = workspaces.find((w) => w.id === session.workspaceId)?.kind === 'personal';
  // 简报卡片只出在个人空间的对话里（P5-07 / P5-08）
  const [overview, briefs] = await Promise.all([call('chat.overview', { includeArchived: true }), personal ? call('briefs.ofSession', { sessionId: session.sessionId }) : Promise.resolve([])]);
  // 对话长、只读出了最近的几条时，比最早那条还早的简报不往最上面堆
  const firstAt = detail.messages.length >= (route.message ? LONG_LIMIT : CHAT_LIMIT) ? detail.messages[0]?.createdAt : undefined;
  const briefItems = briefs.filter((b) => !firstAt || b.at >= firstAt).map((b) => ({ at: b.at, el: briefCard(b, refresh) }));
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
  const draftKey = `chat-${session.sessionId}`;
  const box = h('textarea', {
    id: 'chat-input',
    rows: 2,
    'data-keep': draftKey,
    placeholder: replyTo !== undefined ? `回复 ${noticeRef(replyTo)}…（Enter 发送，Shift+Enter 换行）` : '和协调助手说…（Enter 发送，Shift+Enter 换行）',
  }) as HTMLTextAreaElement;
  const input = keepDraft(box, draftKey);
  const send = async () => {
    const text = input.value.trim();
    if (!text) return input.focus();
    if (sending.has(session.sessionId)) return;
    sending.add(session.sessionId);
    error.textContent = '';
    try {
      if (replyTo !== undefined) {
        const result = await call('chat.reply', { noticeId: replyTo, text, idempotencyKey: `reply-${crypto.randomUUID()}` });
        replying.delete(session.sessionId);
        if (result.status !== 'delivered') undelivered.set(session.sessionId, { noticeId: result.noticeId, text: result.text, status: result.status });
      } else await call('chat.send', { sessionId: session.sessionId, text, idempotencyKey: `chat-${crypto.randomUUID()}` });
      clearSent(draftKey, input, text);
    } catch (e) {
      error.textContent = (e as Error).message;
      return;
    } finally {
      sending.delete(session.sessionId);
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
  const live = running?.runId ? liveText(running.runId) : '';
  const workspace = workspaces.find((w) => w.id === session.workspaceId);

  const own = detail.tasks ?? [];
  const titles = new Map(own.map((t) => [t.task.id, t.task.title]));
  const { origin } = detail;
  const meta = [own.length ? `${own.length} 个任务` : '', origin ? `开始于 ${streamTime(origin.at)}` : '', origin ? (origin.channel ? fromChannel(origin.channel) : '在桌面发起') : ''].filter(Boolean).join(' · ');
  // 还在问、但那句话不在这次读出的消息里（对话很长）：钉在发言流最后，按钮照样能点
  const shown = new Set(detail.messages.map((m) => m.id));
  const pinned = detail.questions.filter((q) => q.status === 'open' && (q.messageId === null || !shown.has(q.messageId)));
  const element = h(
    'article',
    { class: `chat${listCollapsed.get() ? ' list-collapsed' : ''}${sideCollapsed.get() ? ' side-collapsed' : ''}`, 'aria-labelledby': 'chat-title' },
    sessionList(overview, session, workspaces, refresh),
    h(
      'section',
      { class: 'chat-main', 'aria-label': '消息' },
      h(
        'header',
        { class: 'chat-head' },
        h('h2', { id: 'chat-title' }, session.title),
        h(
          'div',
          { class: 'tags' },
          workspace ? h('span', { class: 'tag' }, workspace.name) : null,
          // 谁在回你（2026-12-04：他以为在用 Claude，实际全是 Codex）
          detail.coordinator ? agentTag(detail.coordinator) : null,
          meta ? h('span', { class: 'hint', title: meta }, meta) : null,
        ),
      ),
      pausedBanner(workspace, act),
      workspace?.kind === 'personal' ? personalBanner(workspaces.some((w) => w.kind === 'project'), error) : null,
      error,
      h(
        'div',
        { class: 'messages tg-stream', 'data-session': session.sessionId },
        detail.messages.length === 0 && detail.plans.length === 0 && detail.gitOps.length === 0 && !briefItems.length
          ? workspace?.kind === 'personal'
            ? h('div', { class: 'empty chat-empty' }, h('p', {}, h('strong', {}, '想聊什么都可以')), h('p', { class: 'hint' }, '问问题、查资料都行，它只读不改。读这个文件夹以外的文件：用 Claude Code 时每次先问你；用 Codex 时在它的只读沙箱里直接读，不会先问。'))
            : h('div', { class: 'empty chat-empty' }, h('p', {}, h('strong', {}, '跟协调助手说要做什么')), h('p', { class: 'hint' }, '它会先问清楚，再拆成任务、派给开发、测试、审阅这些助手。计划、审批和要你决定的事都作为卡片出现在对话里；每个任务另有自己的任务群。'))
          : null,
        ...[
          ...timeline(detail).map((item) => ({
            // 确认过、退回的计划收成一行，排在决定的那一刻（和任务群一样）
            at: 'plan' in item && !item.actions.confirm ? (item.plan.decidedAt ?? item.plan.createdAt) : atOf(item),
            el:
              'plan' in item
                ? planItem(item, act, titles)
                : 'request' in item
                  ? h('div', { class: 's-card message message-plan' }, gitCard(item, act))
                  : 'scan' in item
                    ? h('div', { class: 's-card message message-plan' }, cleanupCard(item, act))
                    : 'sendBack' in item
                      ? h('div', { class: 'message message-plan' }, userActionCard(item, act))
                    : questionOf(item.id)
                      ? questionMessage(item, questionOf(item.id)!, act, detail.gitOps)
                      : withReply(messageView(item, detail.runAgents), item, openQuestions, startReply),
          })),
          ...approvalItems(detail.plans, titles, act),
          ...decideItems(detail.plans, titles, act),
          ...briefItems,
        ]
          // 同一时刻的按放进来的顺序（sort 是稳定的）
          .sort((a, b) => a.at.localeCompare(b.at))
          .map((i) => {
            // 「有 N 条新消息」按它比（new-messages.ts）
            i.el.dataset.at = i.at;
            return i.el;
          }),
        ...pinned.map((q) => questionCard(q, act, detail.gitOps)),
        live || detail.receipt
          ? h(
              'div',
              { class: 'message live' },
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
    sidePanel(own, workspace?.kind === 'personal'),
  );
  // 打开时停在最新的消息；本来就在底部的重绘后跟到最新。你在往上翻时，由整页重绘按你正看着的那条留在原处（scroll-anchor.ts）
  const old = document.querySelector<HTMLElement>(`.messages[data-session="${CSS.escape(session.sessionId)}"]`);
  if (!old || atBottom(old)) requestAnimationFrame(() => element.querySelector('.messages')?.scrollTo({ top: Number.MAX_SAFE_INTEGER }));
  // 往上翻着时来了新消息：不跳，底部出「有 N 条新消息」（AU-01）
  const messages = element.querySelector<HTMLElement>('.messages');
  if (messages) newMessagesHint(messages, `chat:${session.sessionId}`, old);
  const ids = new Set([
    ...detail.plans.flatMap((p) => [p.plan.id, p.plan.taskId, ...p.nodes.flatMap((n) => (n.subtask ? [n.subtask.id] : []))]),
    // 计划卡片和团队动态里的审批：结果回来（approval.outcome）时跟着重画
    ...detail.plans.flatMap((p) => p.nodes.flatMap((n) => n.runs.flatMap((r) => r.approvals.map((a) => a.id)))),
    ...detail.gitOps.map((op) => op.id),
    ...(detail.userActions ?? []).map((a) => a.id),
    ...detail.questions.map((q) => q.id),
    ...detail.questions.flatMap((q) => q.items.map((i) => i.ref)),
    session.workspaceId,
  ]);
  return { element, sessionId: session.sessionId, ids };
}

/** 消息和计划卡片按时间排在一起：计划卡片出现在协调助手提出它的那一刻。 */
type StreamItem = MessageRecord | PlanDetail | GitOpRecord | CleanupRecord | UserActionRecord;
const atOf = (item: StreamItem) => ('plan' in item ? item.plan.createdAt : item.createdAt);
function timeline({ messages, plans, gitOps, cleanups, userActions }: ConversationDetail): StreamItem[] {
  return [...messages, ...plans, ...gitOps, ...(cleanups ?? []), ...(userActions ?? [])];
}

/** 这个对话里开工了的任务的审批：和任务群一样，一张卡说的是哪个任务第几步、谁要做什么（卡在计划确认后收成一行，审批另起）。 */
function approvalItems(plans: readonly PlanDetail[], titles: ReadonlyMap<string, string>, act: Act): { at: string; el: HTMLElement }[] {
  const seen = new Set<string>();
  return plans
    .filter((p) => !p.actions.confirm)
    .flatMap((p) => {
      const stepNo = new Map(orderByDeps(p.nodes).map(({ view }, i) => [view.node.key, i + 1]));
      const title = titles.get(p.plan.taskId);
      return p.nodes.flatMap((n) =>
        n.runs.flatMap((r) =>
          r.approvals.flatMap((a) => {
            if (seen.has(a.id)) return [];
            seen.add(a.id);
            const who = r.run.purpose === 'review' ? '审阅助手' : n.roleName;
            return [{ at: a.requestedAt, el: approvalCard(a, who, `${title ? `${title} · ` : ''}第 ${stepNo.get(n.node.key)} 步`, act) }];
          }),
        ),
      );
    });
}

/** 交给你决定的步骤（AU-00 未达成、卡住）：和任务群同一张卡片，写成要你决定什么（3.7，不再是带 Q 编号的系统消息）。 */
function decideItems(plans: readonly PlanDetail[], titles: ReadonlyMap<string, string>, act: Act): { at: string; el: HTMLElement }[] {
  return plans.flatMap((p) =>
    p.nodes.flatMap((n) => {
      const card = n.subtask && decideCard(n, act, titles.get(p.plan.taskId) ?? '', true);
      return card ? [{ at: n.subtask!.updatedAt, el: h('div', { class: 'message message-plan' }, card) }] : [];
    }),
  );
}

/** 每个对话正在回复哪个问题（点「回复这个问题」后设置，发出或取消后清掉）。 */
const replying = new Map<string, number>();

/** 主窗口现在在你眼前：页面可见、窗口拿着焦点。 */
export const seen = () => document.visibilityState === 'visible' && document.hasFocus();
/** 每个对话最近一次没送达的回复：原话留着，可以一键转给协调助手。 */
const undelivered = new Map<string, { noticeId: number; text: string; status: 'undelivered' | 'closed' }>();
/** 正在发的对话：发出去之前不再发，双击「发送」、连按 Enter 不会说两遍（发送途中重画过也算）。 */
const sending = new Set<string>();

/** PalDock 转来的编号问题（「Q24 …问你：…」）还在等答时，消息下面加「回复这个问题」。 */
function withReply(view: HTMLElement, m: MessageRecord, open: ReadonlyMap<number, unknown>, startReply: (noticeId: number) => void): HTMLElement {
  const ref = m.role === 'system' ? /^Q(\d+)\s/.exec(m.body) : null;
  const id = ref ? Number(ref[1]) : NaN;
  if (ref && open.has(id)) view.append(h('button', { type: 'button', class: 'reply-question', onclick: () => startReply(id) }, '回复这个问题'));
  return view;
}

/** 顶上「协调助手：执行器 · 模型」；窄窗口里放不下时省略，悬停看全。 */
function agentTag(c: NonNullable<ConversationDetail['coordinator']>): HTMLElement {
  const text = `${c.solo ? '单人助手' : '协调助手'}：${agentText(c.executor, c.model)}`;
  return h('span', { class: 'tag agent-tag', 'data-e2e': 'chat-agent', title: text }, text);
}

function messageView(m: MessageRecord, runAgents: ConversationDetail['runAgents'] = {}): HTMLElement {
  // 协调助手和记录不符的说法（AU-00）：折叠在 PalDock 按记录说的那句下面
  if (m.source === 'mismatch') {
    return h('details', { class: 'message message-mismatch' }, h('summary', { class: 'hint' }, `协调助手原话（与记录不符） · ${time(m.createdAt)}`), h('pre', {}, ...richBlocks(m.body)));
  }
  if (m.role === 'system') return sysLine(...sysText(m.body), ` · ${time(m.createdAt)}`);
  const mine = m.role === 'user';
  const from = m.channel ? fromChannel(m.channel) : m.source && mine ? `来自 ${m.source}` : '';
  // 你的话原样显示；协调助手写的认粗体、行内代码和 ``` 代码段
  // 时间上悬停写这条用的执行器和模型（取自那次运行的记录；中途换过执行器时和顶上写的不一样）
  const agent = m.runId ? runAgents[m.runId] : undefined;
  // 成员在任务群里的答复（AU-09 3b）：对话里没有成员名单，写「任务成员」，去任务群里看是谁
  const member = m.speaker?.startsWith('member:') && m.taskId;
  const meta = [from ? h('span', { class: 'from-tag' }, from) : null, member ? h('a', { class: 'from-tag', href: taskLink(m.taskId!) }, '在任务群里答复的') : null];
  const view = speech(mine ? '你' : member ? '任务成员' : '协调助手', mine, meta, mine ? [m.body] : richBlocks(m.body), m.createdAt, null, agent ? `用 ${agentText(agent.executor, agent.model)}` : undefined);
  // 偏好页「去原消息」按这个找（P5-04）
  if (mine) view.id = `msg-${m.id}`;
  return view;
}

/** 计划：等你确认时整张卡；确认过、退回、被取代的收成一行，带「在任务群里看」。 */
function planItem(detail: PlanDetail, act: Act, titles: ReadonlyMap<string, string>): HTMLElement {
  const { plan, nodes, actions, preflight } = detail;
  const title = titles.get(plan.taskId) ?? nodes[0]?.node.title ?? '';
  // 开工预检有问题、还没选的：完整的计划卡（那是你必须选的）；其余等确认的用轻卡（稿 a3）
  if (actions.confirm && preflight?.status === 'issues' && !preflight.choice) return h('div', { class: 's-card plan-card message message-plan' }, planView(detail, act, { inChat: true }));
  if (actions.confirm) return chatPlanCard(detail, title, act);
  // 有一步交给你决定（未达成、卡住、合并冲突）：这一行写出来，决定在任务群里做
  const waiting = nodes.some((n) => nodeDecisions(n, act).length > 0);
  return sysLine(
    `计划第 ${plan.revision} 版${title ? `「${title}」` : ''} · ${detail.folded?.steps ?? nodes.length} 步 · ${PLAN_LABEL[plan.status]} · ${streamTime(plan.decidedAt ?? plan.createdAt)} · `,
    waiting ? h('span', { class: 'warn' }, '有一步等你决定 · ') : null,
    h('a', { href: taskLink(plan.taskId) }, '在任务群里看'),
  );
}

/** 右栏：这个对话提出的任务（AU-17），每个一行，点了进任务群；可以收起。个人空间里不派任务（AU-16），只写一句说明。 */
function sidePanel(tasks: readonly TaskSummary[], personal = false): HTMLElement {
  const toggle = (collapse: boolean) =>
    collapseButton({
      collapse,
      label: collapse ? '收起这一栏' : '展开这个对话里的任务',
      arrow: '»',
      e2e: collapse ? 'chat-side-collapse' : 'chat-side-expand',
      onclick: (button) => {
        sideCollapsed.set(collapse);
        const side = button.closest('aside')!;
        side.parentElement?.classList.toggle('side-collapsed', collapse);
        side.replaceWith(sidePanel(tasks, personal));
      },
    });
  if (sideCollapsed.get()) return h('aside', { class: 'chat-side', 'aria-label': '这个对话里的任务（已收起）' }, toggle(false), h('span', { class: 'mini-count', title: `${tasks.length} 个任务` }, String(tasks.length)));
  return h(
    'aside',
    { class: 'chat-side', 'aria-label': '这个对话里的任务' },
    h('div', { class: 'section-head' }, h('h2', {}, personal && tasks.length === 0 ? '任务' : `这个对话里的任务 ${tasks.length}`), toggle(true)),
    personal && tasks.length === 0
      ? h('p', { class: 'empty', 'data-e2e': 'personal-side' }, '个人空间里不提计划、不派任务。要让助手改代码，到项目的对话里说。')
      : tasks.length === 0 ? h('p', { class: 'empty' }, '协调助手在这个对话里提出的任务会列在这里，点一行进那个任务的任务群。') : h('div', { class: 'session-group' }, ...tasks.map((t) => taskRow(t, false))),
  );
}

/** 问题那条消息：按钮就挂在问题下面（还在问时点按钮或直接回复，结束后显示结果）。 */
function questionMessage(m: MessageRecord, q: QuestionRecord, act: Act, gitOps: readonly GitOpRecord[]): HTMLElement {
  // PalDock 代问的（单人模式的审批）存成系统消息：也画成一条发言，按钮才有地方放
  return speech(q.author === 'host' ? 'PalDock' : '协调助手', false, [], richBlocks(m.body), m.createdAt, questionView(q, act, gitOps));
}

/** 还在问、那句话不在这次读出的消息里：单独一张，问题原文加按钮。 */
function questionCard(q: QuestionRecord, act: Act, gitOps: readonly GitOpRecord[]): HTMLElement {
  return h('section', { class: 's-card decide', 'aria-label': '还在等你回答的问题' }, h('p', {}, ...autoCode(q.text)), questionView(q, act, gitOps));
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

/**
 * 个人空间的对话顶上一条（AU-16）：这里只聊天、查东西，不改代码；还没有项目时给「添加项目」，有项目时说去项目里。
 */
function personalBanner(hasProjects: boolean, error: HTMLElement): HTMLElement {
  const pick = async () => {
    try {
      const added = await pickAndAddProject();
      if (added) navigate(chatLink({ workspaceId: added.id }));
    } catch (e) {
      error.textContent = (e as Error).message;
    }
  };
  return h(
    'section',
    { class: 'panel personal-note', 'aria-label': '个人空间', 'data-e2e': 'personal-note' },
    h('p', {}, h('strong', {}, '个人空间：'), '陪你说话、回答问题、查东西，也能记待办、到点提醒你、记住你的偏好；不改文件、不派开发和测试、不起进程。'),
    hasProjects
      ? h('p', { class: 'hint' }, '要让助手改代码，在左边对话列表里点那个项目下的对话，或点项目名旁的「+」新建一个再说。')
      : h(
          'p',
          { class: 'hint' },
          '要让助手改代码，先添加一个项目：项目就是助手干活的那个文件夹（一个 git 仓库）。 ',
          h('button', { type: 'button', 'data-e2e': 'chat-add-project', onclick: () => void pick() }, '添加项目…'),
        ),
  );
}
