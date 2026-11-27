import type { ConversationDetail, GitOpRecord, MainSessionRecord, MessageRecord, PlanDetail, QuestionRecord, SessionOverview, WakeRecord } from '@paldock/contracts';
import { bridge, call } from '../api.js';
import { h, rich } from '../dom.js';
import { PLAN_LABEL, noticeRef, shortTime, time } from '../format.js';
import { liveText } from '../live-output.js';
import { chatLink, navigate, taskLink } from '../router.js';
import { gitCard } from './git-card.js';
import { questionView } from './question-card.js';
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
export async function chatView(route: { workspaceId: string | undefined; sessionId: string | undefined; taskId: string | undefined }, refresh: () => void): Promise<RenderedChat> {
  const error = h('p', { class: 'error', role: 'alert' });
  const workspaces = await call('workspace.list', {});
  if (workspaces.length === 0) {
    const pick = async () => {
      const path = await bridge().pickProject();
      if (!path) return;
      try {
        await call('workspace.add', { rootPath: path });
      } catch (e) {
        // 出错时不重绘：重绘会换掉这个提示
        error.textContent = (e as Error).message;
        return;
      }
      refresh();
    };
    return {
      element: h('article', {}, h('h2', {}, '对话'), h('p', { class: 'empty' }, '还没有项目。先选一个项目目录（git 仓库根目录）。'), error, h('button', { type: 'button', class: 'primary', onclick: () => void pick() }, '选择项目目录…')),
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
  const overview = await call('chat.overview', {});
  if (detail.notices.some((n) => n.status === 'open')) void call('notice.ack', { sessionId: session.sessionId }).catch(() => {});

  const input = h('textarea', { id: 'chat-input', rows: 2, 'data-keep': `chat-${session.sessionId}`, placeholder: '和协调助手说…（Enter 发送，Shift+Enter 换行）' }) as HTMLTextAreaElement;
  const send = async () => {
    const text = input.value.trim();
    if (!text) return input.focus();
    error.textContent = '';
    try {
      await call('chat.send', { sessionId: session.sessionId, text, idempotencyKey: `chat-${crypto.randomUUID()}` });
      input.value = '';
    } catch (e) {
      error.textContent = (e as Error).message;
      return;
    }
    refresh();
  };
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
    sessionList(overview, session),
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
              : questionOf(item.id)
                ? questionMessage(item, questionOf(item.id)!, act, detail.gitOps)
                : messageView(item),
        ),
        live ? h('div', { class: 'message message-assistant live' }, h('span', { class: 'hint' }, '协调助手 · 正在回复'), h('pre', { 'data-live-run': running!.runId! }, live)) : null,
      ),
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
  // 打开时停在最新的消息；重绘时你在往上翻就留在原处，本来就在底部才跟到最新
  const old = document.querySelector<HTMLElement>(`.messages[data-session="${CSS.escape(session.sessionId)}"]`);
  const keep = old && old.scrollHeight - old.scrollTop - old.clientHeight > 80 ? old.scrollTop : undefined;
  requestAnimationFrame(() => element.querySelector('.messages')?.scrollTo({ top: keep ?? Number.MAX_SAFE_INTEGER }));
  const ids = new Set([
    ...detail.plans.flatMap((p) => [p.plan.id, p.plan.taskId, ...p.nodes.flatMap((n) => (n.subtask ? [n.subtask.id] : []))]),
    ...detail.gitOps.map((op) => op.id),
    ...detail.questions.map((q) => q.id),
    ...detail.questions.flatMap((q) => q.items.map((i) => i.ref)),
    session.workspaceId,
  ]);
  return { element, sessionId: session.sessionId, ids };
}

/** 消息和计划卡片按时间排在一起：计划卡片出现在协调助手提出它的那一刻。 */
function timeline({ messages, plans, gitOps }: ConversationDetail): (MessageRecord | PlanDetail | GitOpRecord)[] {
  const at = (item: MessageRecord | PlanDetail | GitOpRecord) => ('plan' in item ? item.plan.createdAt : item.createdAt);
  return [...messages, ...plans, ...gitOps].sort((a, b) => at(a).localeCompare(at(b)));
}

function messageView(m: MessageRecord): HTMLElement {
  return h(
    'div',
    { class: `message message-${m.role}` },
    h('span', { class: 'hint' }, `${m.role === 'user' ? '你' : m.role === 'system' ? 'PalDock' : '协调助手'}${m.channel ? `（来自${CHANNEL_NAME[m.channel]}）` : m.source && m.role === 'user' ? `（来自 ${m.source}）` : ''} · ${time(m.createdAt)}`),
    // 你的话原样显示；协调助手和 PalDock 写的认粗体和行内代码
    h('pre', {}, ...(m.role === 'user' ? [m.body] : rich(m.body))),
  );
}

/** 左栏：全部项目的会话，按项目分组，标出在等你和未读；可以按名字筛选、新建会话。 */
function sessionList(rows: SessionOverview[], current: MainSessionRecord): HTMLElement {
  const filter = h('input', { type: 'search', placeholder: '搜索会话', 'aria-label': '搜索会话', 'data-keep': 'chat-filter' }) as HTMLInputElement;
  const links = rows.map((row) => {
    const link = h(
      'a',
      { class: 'session-link', href: chatLink({ sessionId: row.session.sessionId }), 'aria-current': row.session.sessionId === current.sessionId ? 'page' : undefined, 'data-name': `${row.workspaceName} ${row.session.title}`.toLowerCase() },
      h('span', { class: 'name' }, row.session.title),
      row.waiting ? h('span', { class: 'pill waiting' }, '在等你') : row.unread > 0 ? h('span', { class: 'dot', 'aria-label': `${row.unread} 条未读` }) : row.last ? h('span', { class: 'hint' }, shortTime(row.last.at)) : null,
      h('span', { class: 'preview' }, row.last?.body ?? '还没有消息'),
    );
    return link;
  });
  const groups = new Map<string, { name: string; links: HTMLElement[] }>();
  rows.forEach((row, i) => {
    const group = groups.get(row.session.workspaceId) ?? { name: row.workspaceName, links: [] };
    group.links.push(links[i]!);
    groups.set(row.session.workspaceId, group);
  });
  const sections = [...groups.values()].map((g) => h('div', { class: 'session-group' }, h('div', { class: 'group-name' }, g.name), ...g.links));
  const apply = () => {
    const q = filter.value.trim().toLowerCase();
    links.forEach((l) => (l.hidden = q !== '' && !l.dataset.name!.includes(q)));
    sections.forEach((s) => (s.hidden = [...s.querySelectorAll<HTMLElement>('.session-link')].every((l) => l.hidden)));
  };
  filter.addEventListener('input', apply);
  queueMicrotask(apply); // 重绘后保留的筛选词
  const create = async () => {
    const created = await call('chat.newSession', { workspaceId: current.workspaceId });
    navigate(chatLink({ sessionId: created.sessionId }));
  };
  return h(
    'nav',
    { class: 'chat-sessions', 'aria-label': '会话' },
    h('div', { class: 'section-head' }, h('h2', {}, '对话'), h('button', { type: 'button', onclick: () => void create() }, '新对话')),
    filter,
    ...sections,
  );
}

/** 右栏：正在问你的问题（固定可见），以及这个对话里提出的任务。 */
function sidePanel(detail: ConversationDetail, asking: QuestionRecord | undefined, act: Act): HTMLElement {
  const latest = new Map<string, PlanDetail>();
  for (const p of detail.plans) latest.set(p.plan.taskId, p);
  return h(
    'aside',
    { class: 'chat-side', 'aria-label': '正在问你与任务' },
    h('h2', {}, '正在问你'),
    asking
      ? h('section', { class: 'asking', 'aria-label': '等你决定的问题' }, h('span', { class: 'kind-line' }, asking.author === 'host' ? 'PalDock 代问' : '协调助手'), h('p', {}, asking.text), questionView(asking, act, detail.gitOps))
      : h('p', { class: 'empty' }, '现在没有要你决定的事。'),
    h('h2', {}, '这个对话的任务'),
    latest.size === 0
      ? h('p', { class: 'empty' }, '还没有任务。')
      : h('div', { class: 'session-group' }, ...[...latest.values()].map(sideTask)),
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
            h('p', {}, h('strong', {}, `${noticeRef(n.id)}${n.kind === 'question' ? ' · 问题' : ''}：`), ...rich(n.body), h('span', { class: 'hint' }, ` ${time(n.createdAt)}${n.escalatedAt ? ' · 已发到手机' : ''}${n.answeredAt ? ' · 已答' : ''}`)),
          ),
        )
      : null,
  );
}

const PROGRESS: Partial<Record<string, string>> = { succeeded: 'done', waiting_approval: 'waiting', review: 'waiting', blocked: 'bad', failed: 'bad', running: 'active', queued: 'active' };

function sideTask({ plan, nodes }: PlanDetail): HTMLElement {
  const title = nodes.length === 1 ? nodes[0]!.node.title : `${nodes[0]?.node.title ?? '任务'} 等 ${nodes.length} 步`;
  return h(
    'a',
    { class: 'side-task', href: taskLink(plan.taskId) },
    h('span', {}, title),
    h('span', { class: `status plan-${plan.status}` }, PLAN_LABEL[plan.status]),
    h('span', { class: 'progress', 'aria-hidden': 'true' }, ...nodes.map((n) => h('span', { class: PROGRESS[n.subtask?.status ?? ''] ?? '' }))),
  );
}

/** 问题那条消息：还在问时按钮在右栏，这里只提示；结束后显示结果。 */
function questionMessage(m: MessageRecord, q: QuestionRecord, act: Act, gitOps: readonly GitOpRecord[]): HTMLElement {
  const view = messageView(m);
  view.append(q.status === 'open' ? h('span', { class: 'question-note' }, '等你决定 · 在右侧点按钮，或直接回复') : questionView(q, act, gitOps));
  return view;
}
