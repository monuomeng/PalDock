import type { PersistentEvent } from '@paldock/contracts';
import { bridge, call, type HostStatus } from './api.js';
import { h } from './dom.js';
import { appendLive, clearLive } from './live-output.js';
import { focusText, shortTime } from './format.js';
import { nextPaint, perf, perfOn } from './perf.js';
import { showRecovery } from './recovery.js';
import { captureAnchor, restoreAnchor, revealAndFlash } from './scroll-anchor.js';
import { currentRoute, navigate, settingsLink, type Route } from './router.js';
import { installSwitcher } from './switcher.js';
import { attentionView } from './views/attention.js';
import { countCards, grouped } from './views/attention-counts.js';
import { autoDecisionsView } from './views/auto-decisions.js';
import { usageView } from './views/usage.js';
import { chatView } from './views/chat.js';
import { newTaskView } from './views/new-task.js';
import { forgetPageResults, projectView } from './views/project.js';
import { BOARD_ID } from './views/steward.js';
import { forgetIssuedToken, settingsView } from './views/settings.js';
import { promptsView } from './views/prompts.js';
import { taskDetailView } from './views/task-detail.js';
import { tasksView } from './views/tasks.js';
import { todosView } from './views/todos.js';
import { preferencesView } from './views/preferences.js';

const $ = (id: string) => document.getElementById(id)!;
let connected = false;
/** 连接断过（重连中、服务重启中）：这时打开的页面写「连接断了」，不写刚启动时的「等待连接」。 */
let dropped = false;
/** 任务详情页涉及的聚合 ID；为空表示当前页不是详情页。 */
let detailScope = new Set<string>();
/** 对话页当前的会话。 */
let chatSession: string | null = null;

function statusText(status: HostStatus): string {
  switch (status.state) {
    case 'starting':
      if (status.restoring) return '正在从备份恢复，数据多时要等几分钟…';
      if (status.rebuilding) return '正在重建搜索索引，数据多时要等几分钟…';
      return status.checking ? '正在检查数据，数据多时要等一会儿…' : '本地服务启动中…';
    case 'ready':
      return '本地服务已就绪，连接中…';
    case 'connected':
      return '已连接';
    case 'restarting':
      return `本地服务已退出，${Math.round(status.inMs / 1000)} 秒后重启`;
    case 'reconnecting':
      return '和本地服务的连接断了，正在重连…（后台的任务不受影响）';
    case 'stopped':
      // 怎么回事、怎么办都在恢复页上
      return `本地服务已停止（${status.recovery?.title ?? status.message ?? status.reason}）`;
  }
}

/** 连接状态：图标栏底的小圆点（悬停看原因）；没连上时顶上的细横幅写原因，用 aria-live 播报。 */
function showStatus(status: HostStatus): void {
  connected = status.state === 'connected';
  if (status.state === 'reconnecting' || status.state === 'restarting') dropped = true;
  if (connected) dropped = false;
  const banner = $('connection');
  banner.textContent = statusText(status);
  banner.className = connected ? 'ok' : 'down';
  banner.dataset.state = status.state;
  const dot = $('connection-dot');
  dot.className = connected ? 'rail-conn ok' : 'rail-conn';
  dot.title = banner.textContent;
  showRecovery(status.state === 'stopped' ? status.recovery : undefined);
  if (connected) {
    scheduleRender();
    void updateFocus();
  }
}

/**
 * 页面取数据失败。连接断了（2026-12-04 以前整页只剩一句「IPC 未连接」）：说清是连接断了、正在重连、
 * 连上后这一页自动重画（showStatus），后台的事不受影响；其他错误照旧显示原因。
 */
function renderError(error: Error & { code?: string }): HTMLElement {
  return error.code === 'unavailable' ? disconnectedPanel() : h('p', { class: 'error', role: 'alert' }, error.message);
}

function disconnectedPanel(): HTMLElement {
  return h(
    'div',
    { class: 'panel warning', role: 'alert', 'data-e2e': 'disconnected' },
    h('p', {}, '和本地服务的连接断了，正在重连。连上后这一页会自动刷新。'),
    h('p', { class: 'hint' }, '后台在做的任务不受影响。刚才点的操作如果没看到结果，等页面刷新后看状态再决定要不要再点。'),
  );
}

/** 上一次看到的免打扰开没开：变了才播报（刚打开窗口时不播）。 */
let focusWasActive: boolean | undefined;

/**
 * 图标栏最下面的免打扰（P4-09，AU-02 从页头挪来）：按钮上写到几点；点开（popover）是完整说明和「结束免打扰」，误点不会直接结束。
 * 开始、结束都在读屏的状态区播报一句。
 */
async function updateFocus(): Promise<void> {
  const view = await call('focus.get', {}).catch(() => undefined);
  const active = view?.active === true;
  // 取不到（服务断了）时和以前一样先收起，不留着旧的「到几点」
  if (view && focusWasActive !== undefined && focusWasActive !== active) $('focus-live').textContent = active ? `已开始${focusText(view)}` : '免打扰已结束';
  if (view) focusWasActive = active;
  const el = $('focus-state');
  el.hidden = !active;
  if (!view || !active) return $('focus-pop').hidePopover();
  // 偏好里的通知规则在管时写来由，按钮是「这次先关掉」（只关这一段，下次照常，P5-04）
  const byRule = view.rules.length > 0;
  const text = byRule ? view.rules.join('；') : focusText(view);
  el.querySelector('.focus-until')!.textContent = view.until ? `到 ${shortTime(view.until)}` : '';
  el.title = `${text}。点开看说明`;
  el.setAttribute('aria-label', el.title);
  $('focus-pop').querySelector('.focus-detail')!.textContent = byRule
    ? `${text}。期间普通进展只留在对话和任务群里；这段结束后把压住的一起告诉你。「这次先关掉」只关这一段，下次照常。`
    : `${text}。期间普通进展只留在对话和任务群里；结束后照常提醒你。`;
  $('focus-end').textContent = byRule ? '这次先关掉' : '结束免打扰';
}


async function updateAttentionCount(): Promise<void> {
  const [items, restored, held, oldRuns] = await Promise.all([call('attention.list', {}).catch(() => undefined), call('restore.notice', {}).catch(() => null), call('restore.held', {}).catch(() => []), call('oldRun.list', {}).catch(() => [])]);
  if (!items) return;
  // 和待我处理目录「全部项目」的等你数一致（同一组审批算一件、通知不算）；只有通知、只有恢复备份的说明时只放一个小点
  const { wait, notices } = countCards(grouped(items));
  const badge = $('attention-count');
  badge.textContent = wait > 0 ? String(wait) : '';
  badge.toggleAttribute('data-dot', wait === 0 && (notices > 0 || restored !== null || held.length > 0 || oldRuns.length > 0));
  badge.setAttribute('aria-label', wait > 0 ? `等你 ${wait} 件` : notices > 0 ? `${notices} 条通知` : oldRuns.length > 0 ? '上次的执行器没退干净' : held.length > 0 ? '有恢复数据以前发的话等你看' : restored ? '有一张从备份恢复的说明' : '没有要你处理的');
  $('executor-warning').hidden = !items.some((i) => i.kind === 'unconfirmed_run');
}

type Kept = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
/** 有没有这一项可选：下拉框里已经没有了的（成员撤了）不硬塞，留默认的。 */
const canHold = (el: Kept, value: string) => !(el instanceof HTMLSelectElement) || [...el.options].some((o) => o.value === value && !o.disabled);

/**
 * 重新渲染时保留还没提交的内容和焦点（标了 data-keep 的输入框、勾选框、下拉框）。带过去以后，值和默认的不一样就发一个 kept 事件：
 * 跟着它显示的东西（还能写几个字、「打断并纠偏」）自己更新。不发 input / change，有的控件一 change 就存。
 * 键要写全：卡片上的选择带卡片编号、版本和条目（format.ts keepSig），内容换了就对不上，回到默认。
 */
function preserveInputs(target: HTMLElement, next: HTMLElement, source: Element = target): void {
  const isBox = (el: Kept): el is HTMLInputElement => el.type === 'checkbox';
  const valueOf = (el: Kept) => (isBox(el) ? String(el.checked) : el.value);
  const all = (root: Element) => [...root.querySelectorAll<Kept>('[data-keep]')];
  // 同一个控件一页里可能画两处（发言流里的计划和右边的计划面板）：同一个键的按出现次序各对各的
  const numbered = (els: Kept[]) => {
    const seen = new Map<string, number>();
    return els.map((el) => {
      const key = el.dataset.keep!;
      const nth = seen.get(key) ?? 0;
      seen.set(key, nth + 1);
      return { el, slot: `${nth}:${key}` };
    });
  };
  const old = numbered(all(source));
  const kept = new Map(old.map(({ el, slot }) => [slot, valueOf(el)]));
  const active = document.activeElement as HTMLInputElement | null;
  const focused = active?.dataset?.keep === undefined ? undefined : (old.find(({ el }) => el === active)?.slot ?? `0:${active.dataset.keep}`);
  // 光标位置也带过去（日期框之类没有光标，读出来是 null）
  const caret = focused ? [active!.selectionStart, active!.selectionEnd] : null;
  const fresh = numbered(all(next));
  for (const { el, slot } of fresh) {
    const value = kept.get(slot);
    if (value === undefined || value === valueOf(el) || !canHold(el, value)) continue;
    if (isBox(el)) el.checked = value === 'true';
    else el.value = value;
    el.dispatchEvent(new Event('kept'));
  }
  target.replaceChildren(next);
  const refocus = focused ? (fresh.find(({ slot }) => slot === focused)?.el as HTMLInputElement | undefined) : undefined;
  refocus?.focus();
  if (refocus && caret?.[0] != null && caret[1] != null) refocus.setSelectionRange(caret[0], caret[1]);
}

/** 画好的页面和它关心的范围（详情页涉及的计划、任务、子任务、Run 的编号；对话页的会话）。 */
interface BuiltView {
  element: HTMLElement;
  scope: Set<string>;
  session: string | null;
}

async function buildView(route: Route): Promise<BuiltView> {
  const plain = async (element: Promise<HTMLElement> | HTMLElement): Promise<BuiltView> => ({ element: await element, scope: new Set(), session: null });
  switch (route.view) {
    case 'attention':
      return plain(attentionView(route, scheduleRender));
    case 'auto':
      return plain(autoDecisionsView(route.workspaceId));
    case 'usage':
      return plain(usageView(route));
    case 'chat': {
      const { element, sessionId, ids } = await chatView(route, scheduleRender);
      return { element, scope: ids, session: sessionId };
    }
    case 'tasks':
      return plain(tasksView(undefined, route.workspaceId));
    case 'new':
      return plain(newTaskView(route.fromTaskId));
    case 'todos':
      return plain(todosView(scheduleRender));
    case 'settings':
      return plain(route.page === 'prompts' ? promptsView(scheduleRender) : route.page === 'prefs' ? preferencesView(scheduleRender, route.place) : settingsView(scheduleRender, route.advanced));
    case 'project':
      return plain(projectView(route.workspaceId, scheduleRender));
    case 'task': {
      // 带审批定位的链接只定位到审批卡，不打开宽的执行记录（会盖住要批的那张卡）
      const { element, ids } = await taskDetailView(route.taskId, route.approvalId ? undefined : route.runId, scheduleRender);
      return { element: await tasksView({ taskId: route.taskId, detail: element }, route.workspaceId), scope: ids, session: null };
    }
  }
}

/**
 * 页面在取数据、还没画好的这段时间里来的事件先留着，画好后按新页面再判断一次，相关就补画——取数据时读到的可能是事件之前的状态
 * （冒烟里抓到过：计划卡片停在「预检中」，「预检有问题」的事件正好在对话页取数据时到达，以前画之前先清空范围，这条事件被当成无关丢了）。
 * 切到别的页的这段时间里，旧页面的事件也只留着、不触发重画，免得一次次顶掉正在取数据的新页面。
 */
let building = 0;
const held: PersistentEvent[] = [];

let renderSeq = 0;
/** 已经定位过的地址：之后事件触发的重绘不再滚动。 */
let located = '';
/** 定位一次；返回找没找到（这个地址已经定位过的不算，返回 undefined）。 */
function locateOnce(...ids: string[]): boolean | undefined {
  if (located === location.hash) return undefined;
  located = location.hash;
  const el = ids.map((id) => document.getElementById(id)).find((e) => e);
  if (!el) return false;
  el.closest('details')?.setAttribute('open', '');
  revealAndFlash(el);
  return true;
}
/** 详情已经带到眼前的那个任务：同一个任务重画、换标签、开面板不再滚。 */
let broughtTask = '';
/** 窗口窄、列表和详情上下排时（style.css 的 .split）：新点开一个任务就滚到它的详情，不然看着像没反应。左右排时详情本来就在旁边，不动。 */
function bringDetail(taskId: string): void {
  if (broughtTask === taskId) return;
  broughtTask = taskId;
  const list = document.querySelector('.split-list');
  const detail = document.querySelector('.split-main');
  if (list && detail && detail.getBoundingClientRect().top >= list.getBoundingClientRect().bottom) detail.scrollIntoView({ block: 'start' });
}
/** 偏好页「去原消息」找不到那句（比最近 500 条还早）：说一声，不是没反应（J10）。 */
function messageTooOld(): void {
  const toast = document.getElementById('msg-toast') ?? document.body.appendChild(h('div', { id: 'msg-toast', class: 'todo-toast', role: 'status', 'aria-live': 'polite', 'data-e2e': 'msg-missing' }));
  toast.textContent = '原消息比较早，这里翻不到了；原话在偏好页那张卡片上。';
  toast.hidden = false;
  setTimeout(() => (toast.hidden = true), 8000);
}
/** 切页时数据超过这么久还没到就先换上骨架（AU-01②）：慢请求不会让页面停在旧页上不动。 */
const SKELETON_AFTER_MS = 100;
/** 换上骨架时收起来的旧页面：下一次画好的页面从这里取 data-keep 的输入（同一页内跳转、期间事件重绘都不丢草稿）。 */
let displaced: HTMLElement | undefined;
/** 上一次画好的地址：同一地址重画时按你正看着的内容留在原处（scroll-anchor.ts）。 */
let renderedHash = '';
const skeleton = () =>
  h('div', { class: 'skeleton', role: 'status', 'aria-label': '正在打开' }, h('div', { class: 'skeleton-line wide' }), h('div', { class: 'skeleton-line' }), h('div', { class: 'skeleton-line' }));

/** cause：切页还是事件触发的重绘（只用于 AU-01 计时）。 */
async function renderRoute(route: Route, cause: 'route' | 'event' = 'route'): Promise<void> {
  const seq = ++renderSeq;
  const at = performance.now();
  const main = $('content');
  main.dataset.view = route.view;
  for (const link of document.querySelectorAll<HTMLAnchorElement>('nav a')) {
    link.toggleAttribute('aria-current', link.dataset.view === (route.view === 'task' ? 'tasks' : route.view));
  }
  if (!connected && route.view !== 'new') return main.replaceChildren(dropped ? disconnectedPanel() : h('p', { class: 'empty' }, '等待本地服务连接…'));
  const waiting =
    cause === 'route'
      ? setTimeout(() => {
          if (seq !== renderSeq) return;
          // 旧页面先收到页面外（输入框的值还在）；已经是骨架时不再收
          if (!displaced) displaced = h('div', {}, ...main.childNodes);
          main.replaceChildren(skeleton());
        }, SKELETON_AFTER_MS)
      : undefined;
  building++;
  try {
    const { element: view, scope, session } = await buildView(route).finally(() => (clearTimeout(waiting), building--));
    const built = performance.now();
    // 期间有更新的渲染时丢弃这次结果；换过骨架的，data-keep 的输入从收起来的旧页面里取
    if (seq === renderSeq) {
      detailScope = scope;
      chatSession = session;
      // 留着的事件按刚画好的页面判断过了：相关就补画，然后清掉
      if (held.some(isRelevant)) scheduleRender();
      held.length = 0;
      const anchor = !displaced && renderedHash === location.hash ? captureAnchor(main) : undefined;
      preserveInputs(main, view, displaced);
      if (anchor) restoreAnchor(main, anchor);
      displaced = undefined;
      renderedHash = location.hash;
      // 页面真的换成了这个地址（不是切页取数据期间还留着的旧页面）：测试脚本按它等
      main.dataset.shown = renderedHash;
    }
    if (seq === renderSeq && route.view === 'task') bringDetail(route.taskId);
    else if (seq === renderSeq) broughtTask = '';
    if (seq === renderSeq && route.view === 'task' && route.approvalId) locateOnce(`approval-${route.approvalId}`, `timeline-${route.approvalId}`);
    if (seq === renderSeq && route.view === 'chat' && route.action) locateOnce(`action-${route.action}`);
    if (seq === renderSeq && route.view === 'chat' && route.message && locateOnce(`msg-${route.message}`) === false) messageTooOld();
    if (perfOn) {
      const swapped = performance.now();
      const discarded = seq !== renderSeq;
      void nextPaint().then((p) => perf({ kind: 'render', view: route.view, cause, at, build: built - at, swap: swapped - built, paint: p.at - at, painted: p.painted, discarded }));
    }
  } catch (error) {
    if (seq === renderSeq) main.replaceChildren(renderError(error as Error & { code?: string }));
  }
  // 没有页面在取数据了：最新那次画好之后才到、又被留下的事件（例如慢的旧页面还在取数据时），按现在的页面判断一次再清
  if (building === 0 && held.length > 0) {
    if (held.some(isRelevant)) scheduleRender();
    held.length = 0;
  }
}

// 同一轮内的多个事件合并为一次渲染；新建任务表单不随事件重绘
let renderQueued = false;
function scheduleRender(): void {
  if (renderQueued) return;
  renderQueued = true;
  queueMicrotask(() => {
    renderQueued = false;
    const route = currentRoute();
    if (route.view !== 'new') void renderRoute(route, 'event');
    void updateAttentionCount();
  });
}

/** 这些事件会改变「待我处理」或任务列表；其余（消息、证据、提示）只影响详情页。 */
const LIST_EVENTS = new Set<PersistentEvent['type']>([
  'data.restored',
  'data.restore_seen',
  'channel.account_changed',
  'data.held_changed',
  'data.memory_checked',
  'run.old_checked',
  'task.created',
  'task.status_changed',
  'subtask.status_changed',
  'run.created',
  'run.status_changed',
  'approval.requested',
  'approval.decided',
  'review.decided',
  'notice.created',
  'notice.read',
  'kickoff.changed',
  // 「需要你做」卡片出现、回了、作废（E1 3.3.1）：待我处理和角标跟着变
  'user_action.changed',
]);

/** 设置页关心的事件：渠道设置、配对、账号、群白名单、项目远程审批等级。 */
const isSettingsEvent = (event: PersistentEvent) =>
  (event.type.startsWith('channel.') && event.type !== 'channel.inbound_rejected') || event.type === 'workspace.settings_changed' || event.type === 'workspace.prepare_command_changed' || event.type === 'workspace.auto_policy_changed';

/** 只在事件涉及当前页面时重绘；流式输出的检查点只清空临时缓冲（文字已在屏幕上）。 */
function stewardShown(workspaceId: string): boolean {
  const route = currentRoute();
  return route.view === 'project' && (!route.workspaceId || route.workspaceId === BOARD_ID || route.workspaceId === workspaceId);
}

function isRelevant(event: PersistentEvent): boolean {
  const route = currentRoute();
  // 对话页：这个会话的消息、唤醒、通知、摘要，新提出的计划，以及页面上计划卡片涉及的计划、任务、子任务
  if (route.view === 'chat') {
    return (
      event.aggregateId === chatSession ||
      // 会话改名、置顶、归档、删除：左栏要跟着变
      event.type.startsWith('main_session.') ||
      (event.type === 'message.created' && event.payload.sessionId === chatSession) ||
      event.type === 'plan.proposed' ||
      (event.type === 'git.proposed' && event.payload.sessionId === chatSession) ||
      (event.type === 'cleanup.changed' && event.payload.sessionId === chatSession) ||
      (event.type === 'user_action.changed' && event.payload.sessionId === chatSession) ||
      ((event.type === 'question.created' || event.type === 'question.closed') && event.payload.sessionId === chatSession) ||
      // 简报出了、并进了别的时机（只有个人空间的对话插简报卡片；事件不带会话，出了就重画，次数很少）
      (event.type === 'brief.changed' && event.payload.status === 'shown') ||
      // 「今天先到这」那张卡记下了（P5-10）
      event.type === 'day_end.saved' ||
      detailScope.has(event.aggregateId)
    );
  }
  if (event.type === 'message.created' && route.view !== 'task') return false;
  // 系统提示词页不跟事件重绘：正在改的使用者档案不能被打断
  // 设置首页（AU-07）还要跟着免打扰、项目授权、助手的执行器变（别处改的，比如托盘开了免打扰）
  // 偏好页（P5-04）跟着偏好改了（对话里记的、别处删的）和项目增删（筛选的选项）重画；正在改的字、时段有 data-keep
  if (route.view === 'settings' && route.page === 'prefs') return event.type === 'preference.changed' || event.type.startsWith('workspace.');
  if (route.view === 'settings') return route.page === 'main' && (isSettingsEvent(event) || event.type === 'focus.changed' || event.type === 'preference.changed' || event.type === 'project.settings_changed' || event.type === 'agent.profile_changed');
  if (route.view === 'project') return isSettingsEvent(event) || event.type === 'todo.changed' || event.type === 'todo.reminded' || event.type === 'cleanup.changed' || event.type === 'process.changed' || event.type === 'project.settings_changed' || event.type === 'workspace.agent_override_changed' || event.type === 'agent.profile_changed' || event.type === 'workspace.mode_changed';
  if (route.view === 'auto') return event.type === 'auto.decided';
  // 待办页（P5-01）：待办改了、提醒到点了、交办的任务状态变了
  if (route.view === 'todos') return event.type === 'todo.changed' || event.type === 'todo.reminded' || event.type === 'task.status_changed';
  // 用量页不跟事件重绘：看着的数字不跳，切范围或重新打开时取最新的
  if (route.view === 'usage') return false;
  if (route.view !== 'task') return LIST_EVENTS.has(event.type);
  return (
    detailScope.has(event.aggregateId) ||
    (event.type === 'run.created' && detailScope.has(event.payload.subtaskId)) ||
    (event.type === 'approval.requested' && detailScope.has(event.payload.runId)) ||
    (event.type === 'plan.proposed' && detailScope.has(event.payload.taskId)) ||
    // 开工会（AU-13）：每次变化都带任务 ID
    (event.type === 'kickoff.changed' && detailScope.has(event.payload.taskId)) ||
    // 托管进程卡（AU-14）
    (event.type === 'process.changed' && detailScope.has(event.payload.taskId)) ||
    // 任务群（AU-02 b 段）：记到这个任务上的话
    (event.type === 'message.created' && detailScope.has(event.payload.taskId ?? ''))
  );
}

function onEvent(event: PersistentEvent): void {
  if (perfOn) perf({ kind: 'event', type: event.type, at: performance.now() });
  // 规则改了也重查（服务那边也会发 focus.changed，P5-04 K4）
  if (event.type === 'focus.changed' || event.type === 'preference.changed') void updateFocus();
  if (event.type === 'message.created' && event.payload.runId) clearLive(event.payload.runId);
  // 正在切到别的页（新页面还没画好）时，旧页面的事件不触发重画，免得一次次顶掉正在取数据的新页面
  const switching = building > 0 && location.hash !== renderedHash;
  if (!switching && isRelevant(event)) return scheduleRender();
  if (building > 0 && held.length < 1000) held.push(event);
  if (LIST_EVENTS.has(event.type)) void updateAttentionCount();
}

window.addEventListener('hashchange', () => {
  // 换页面：上一页「做成了 / 没做成」那一句不跟过来（审 6dc39c6 U2）
  forgetPageResults();
  if (location.hash !== renderedHash) forgetIssuedToken();
  // 底部的回执也一样；同一页里换筛选、点开一条的不收
  const pageOf = (hash: string) => hash.split('?')[0];
  if (pageOf(location.hash) !== pageOf(renderedHash)) for (const toast of document.querySelectorAll<HTMLElement>('.todo-toast')) toast.hidden = true;
  void renderRoute(currentRoute());
});
// 回到主窗口：正在看的对话里的通知这时才算看过（不在眼前时不标，见 chat.ts）
window.addEventListener('focus', () => {
  if (chatSession) void call('notice.ack', { sessionId: chatSession }).catch(() => {});
});
installSwitcher(() => {
  const route = currentRoute();
  return 'workspaceId' in route ? route.workspaceId : undefined;
});
bridge().onStatus(showStatus);
bridge().onNavigate((hash) => {
  // 地址没变也重新渲染（桌宠里再点同一行「回复这个问题」也能再进入回复状态）
  if (typeof hash === 'string' && hash.startsWith('#/')) navigate(hash);
});
$('focus-pop').addEventListener('toggle', (event) => {
  if ((event as ToggleEvent).newState === 'open') $('focus-end').focus();
});
$('focus-end').addEventListener('click', () => void call('focus.end', {}).then(updateFocus).catch(() => {}));
bridge().onEvent(onEvent);
bridge().onEphemeral((event) => {
  if (perfOn) perf({ kind: 'event', type: event.type, at: performance.now() });
  if (event.type === 'run.output_delta') appendLive(event.runId, event.text);
  else if (event.type === 'channel.status' && currentRoute().view === 'settings' && location.hash !== settingsLink('prompts')) scheduleRender();
  // 执行器连不上模型服务、在自己重试（P6-14）：只在它内存里，没有持久事件，正看着对话或任务时重查一次；很少有，不分是哪一个
  else if (event.type === 'run.retrying' && ['chat', 'task'].includes(currentRoute().view)) scheduleRender();
  // 有持久事件过不了契约没发过来（服务记了日志）：页面靠事件补画，丢了一条就可能停在旧状态，重查一次
  else if (event.type === 'events.skipped') scheduleRender();
  // 项目管家变了：看板，或正开着的就是那个项目（没指定项目时落在哪个页面不知道，也重查）才重查（审 cc2f131 N1）；
  // 别的项目变了不重画这一页，左列「全部项目」那行的数字等下次打开再更新。正在填的字、打开的编辑框重画后照旧（data-keep、steward.ts）
  else if (event.type === 'steward.changed' && stewardShown(event.workspaceId)) scheduleRender();
});
void bridge().status().then((status) => status && showStatus(status));
void renderRoute(currentRoute());
