import type { MainSessionRecord, SessionOverview, WorkspaceRecord } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';
import { CHANNEL_NAME, shortTime } from '../format.js';
import { chatLink, navigate } from '../router.js';
import { collapseButton, persistedFlag } from './collapse.js';

/**
 * 对话页左栏（2026-11-30 会话管理，仿 Claude 侧边栏；AU-17 改成只列当前项目、顶上切项目）：置顶的在前、其余按最近活跃；
 * 每行悬停出现「⋯」（右键同一个菜单）：置顶、重命名、归档、删除。归档的收在底部「已归档」里，删除先弹应用内确认。
 */

/** 会话名最长 60 字（与 contracts 的 SESSION_TITLE_MAX 一致；页面只引类型，不引 contracts 的运行时代码）。 */
const SESSION_TITLE_MAX = 60;

/** 每个项目里：置顶的在前（按置顶先后），其余按最后一条消息的时间（没有消息的按创建时间），新的在前。 */
export function orderSessions(rows: readonly SessionOverview[]): SessionOverview[] {
  const at = (r: SessionOverview) => r.last?.at ?? r.session.createdAt;
  const pinned = rows.filter((r) => r.session.pinnedAt).sort((a, b) => a.session.pinnedAt!.localeCompare(b.session.pinnedAt!));
  const rest = rows.filter((r) => !r.session.pinnedAt).sort((a, b) => at(b).localeCompare(at(a)));
  return [...pinned, ...rest];
}

/**
 * 正在改名的会话：页面重绘（来了新消息、事件）会换掉整个左栏，重绘后按这里恢复输入框、内容和光标。
 * 改名结束（保存或取消）时清空。
 */
export interface RenameState {
  sessionId: string;
  value: string;
  start: number;
  end: number;
}
let renaming: RenameState | null = null;

/**
 * 上一次单击的会话名。点别的会话时第一下就切过去并重绘，第二下落在新画出来的行上，浏览器不再报 dblclick；
 * 所以自己认：同一个会话名两次单击间隔不超过 DOUBLE_CLICK_MS 就算双击。
 */
let lastClick: { sessionId: string; at: number } | null = null;
export const DOUBLE_CLICK_MS = 500;

export function isDoubleClick(last: { sessionId: string; at: number } | null, sessionId: string, now: number): boolean {
  return last !== null && last.sessionId === sessionId && now - last.at >= 0 && now - last.at <= DOUBLE_CLICK_MS;
}

interface Ctx {
  current: MainSessionRecord;
  refresh: () => void;
  fail: (message: string) => void;
}

/** 对话列表收起（AU-17，对话 v2 稿）：收起后中间变宽；记在本机（collapse.ts）。对话页按它给整页加类名。 */
export const listCollapsed = persistedFlag('chat.listCollapsed', () => false);

/**
 * 对话页左栏（AU-17，对话 v2 稿）：顶上切项目（写「别的项目还有几个对话在等你」），下面只列这个项目的对话；
 * 每行标题最多两行，下面一行时间、「来自飞书」、有事等你的橙点。「新对话」在列表头，可以收起（只放数字，等你的排最前）。
 */
export function sessionList(all: SessionOverview[], current: MainSessionRecord, workspaces: readonly WorkspaceRecord[], refresh: () => void): HTMLElement {
  // 菜单挂在 body 上：页面重绘（换会话、来了事件）时收掉上一个
  document.querySelector('.session-menu')?.remove();
  const error = h('p', { class: 'error', role: 'alert' });
  const ctx: Ctx = { current, refresh, fail: (message) => (error.textContent = message) };
  const mine = all.filter((r) => r.session.workspaceId === current.workspaceId);
  const live = orderSessions(mine.filter((r) => !r.session.archivedAt));
  const archived = mine.filter((r) => r.session.archivedAt);
  const toggle = (collapse: boolean) =>
    collapseButton({
      collapse,
      label: collapse ? '收起对话列表' : '展开对话列表',
      ...(collapse ? { title: '收起对话列表，中间变宽' } : {}),
      arrow: '«',
      e2e: collapse ? 'chat-collapse' : 'chat-expand',
      onclick: (button) => {
        listCollapsed.set(collapse);
        const nav = button.closest('nav')!;
        nav.parentElement?.classList.toggle('list-collapsed', collapse);
        nav.replaceWith(sessionList(all, current, workspaces, refresh));
      },
    });
  if (listCollapsed.get()) {
    const waitingFirst = [...live.filter((r) => r.waiting), ...live.filter((r) => !r.waiting)];
    return h(
      'nav',
      { class: 'chat-sessions', 'aria-label': '对话列表（已收起）' },
      toggle(false),
      h('span', { class: 'mini-count', title: `${live.length} 个对话` }, String(live.length)),
      h(
        'div',
        { class: 'mini-dots' },
        ...waitingFirst.map((r) =>
          h('a', { class: `mini-task ${r.waiting ? 'waiting' : 'active'}`, href: chatLink({ sessionId: r.session.sessionId }), title: r.session.title, 'aria-current': r.session.sessionId === current.sessionId ? 'page' : undefined }, h('span', { class: 'dot', 'aria-hidden': 'true' })),
        ),
      ),
    );
  }
  // 按名字筛这个项目的对话（重绘后保留筛选词，data-keep）
  const filter = h('input', { type: 'search', placeholder: '搜索对话', 'aria-label': '搜索对话', 'data-keep': 'chat-filter' }) as HTMLInputElement;
  const apply = () => {
    const q = filter.value.trim().toLowerCase();
    for (const row of document.querySelectorAll<HTMLElement>('.chat-sessions .session-row')) row.hidden = q !== '' && !row.dataset.name!.includes(q);
  };
  filter.addEventListener('input', apply);
  queueMicrotask(apply);
  const create = async () => {
    const created = await call('chat.newSession', { workspaceId: current.workspaceId });
    navigate(chatLink({ sessionId: created.sessionId }));
  };
  return h(
    'nav',
    { class: 'chat-sessions', 'aria-label': '对话列表' },
    h('div', { class: 'section-head' }, h('h2', {}, '对话'), h('button', { type: 'button', class: 'list-new', onclick: () => void create() }, '新对话'), toggle(true)),
    projectSwitch(all, current, workspaces),
    live.length > 0 ? filter : null,
    error,
    live.length === 0 ? h('p', { class: 'empty' }, '这个项目还没有对话。在旁边的输入框里说要做什么，就开始第一个对话。') : h('div', { class: 'session-group' }, ...live.map((row) => sessionRow(row, ctx))),
    archived.length > 0
      ? h(
          'details',
          { class: 'archived-sessions' },
          h('summary', {}, `已归档（${archived.length}）`),
          ...archived.map((row) =>
            h(
              'div',
              { class: 'archived-row' },
              h('a', { href: chatLink({ sessionId: row.session.sessionId }), class: 'name' }, row.session.title),
              h('button', { type: 'button', class: 'link', onclick: () => void run(ctx, () => call('chat.archive', { sessionId: row.session.sessionId, archived: false })) }, '取消归档'),
            ),
          ),
        )
      : null,
  );
}

/** 切项目：真下拉，每个项目写几个对话在等你；下面一行写别的项目还有几个对话在等你。 */
function projectSwitch(all: readonly SessionOverview[], current: MainSessionRecord, workspaces: readonly WorkspaceRecord[]): HTMLElement {
  const waitingIn = (workspaceId: string) => all.filter((r) => r.session.workspaceId === workspaceId && r.waiting && !r.session.archivedAt).length;
  const select = h(
    'select',
    { class: 'project-switch', 'aria-label': '切换项目', 'data-e2e': 'chat-project' },
    ...workspaces.map((w) => {
      const n = waitingIn(w.id);
      return h('option', { value: w.id, selected: w.id === current.workspaceId }, n ? `${w.name}（${n} 个对话等你）` : w.name);
    }),
  ) as HTMLSelectElement;
  select.addEventListener('change', () => navigate(chatLink({ workspaceId: select.value })));
  const others = workspaces.filter((w) => w.id !== current.workspaceId).reduce((n, w) => n + waitingIn(w.id), 0);
  return h('div', { class: 'project-switch-wrap' }, select, others ? h('span', { class: 'hint' }, `别的项目还有 ${others} 个对话在等你`) : null);
}

function sessionRow(row: SessionOverview, ctx: Ctx): HTMLElement {
  const { session } = row;
  const isCurrent = session.sessionId === ctx.current.sessionId;
  const name = h('span', { class: 'name' }, session.pinnedAt ? h('span', { class: 'star', 'aria-label': '已置顶' }, '★ ') : null, session.title);
  const { channel } = row;
  const link = h(
    'a',
    { class: 'session-link', href: chatLink({ sessionId: session.sessionId }), 'aria-current': isCurrent ? 'page' : undefined },
    name,
    h(
      'span',
      { class: 'session-meta' },
      h('span', { class: 'hint' }, shortTime(row.last?.at ?? session.createdAt)),
      channel ? h('span', { class: 'from-tag' }, `来自${CHANNEL_NAME[channel]}`) : null,
      row.waiting ? h('span', { class: 'wait-dot', title: '有事等你', 'aria-label': '有事等你' }) : row.unread > 0 ? h('span', { class: 'dot', 'aria-label': `${row.unread} 条未读` }) : null,
    ),
  );
  const more = h('button', { type: 'button', class: 'session-more', 'aria-label': `「${session.title}」的更多操作`, 'aria-haspopup': 'menu', title: '更多操作' }, '⋯') as HTMLButtonElement;
  const el = h('div', { class: 'session-row', 'data-name': session.title.toLowerCase(), 'data-session': session.sessionId }, link, more);
  const rename = () => startRename(el, session, ctx);
  const open = (at?: { x: number; y: number }) => openMenu(el, more, session, ctx, rename, at);
  more.addEventListener('click', (e) => {
    e.preventDefault();
    open();
  });
  link.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    open({ x: e.clientX, y: e.clientY });
  });
  // 双击名字改名：两次单击自己认（见 lastClick），点别的会话切过去之后第二下也算
  name.addEventListener('click', (e) => {
    const now = Date.now();
    if (isDoubleClick(lastClick, session.sessionId, now)) {
      e.preventDefault();
      lastClick = null;
      rename();
    } else lastClick = { sessionId: session.sessionId, at: now };
  });
  // 重绘前正在改这个会话的名字：接着改
  if (renaming?.sessionId === session.sessionId) startRename(el, session, ctx, renaming);
  return el;
}

async function run(ctx: Ctx, action: () => Promise<unknown>): Promise<boolean> {
  ctx.fail('');
  try {
    await action();
  } catch (e) {
    ctx.fail((e as Error).message);
    return false;
  }
  ctx.refresh();
  return true;
}

/** 「⋯」菜单：方向键移动、Enter 执行、Esc 关闭并回到「⋯」；点外面关闭。 */
function openMenu(row: HTMLElement, anchor: HTMLButtonElement, session: MainSessionRecord, ctx: Ctx, rename: () => void, at?: { x: number; y: number }): void {
  document.querySelector('.session-menu')?.remove();
  const close = (back = false) => {
    menu.remove();
    document.removeEventListener('mousedown', outside, true);
    row.classList.remove('menu-open');
    if (back) anchor.focus();
  };
  const item = (label: string, onPick: () => void, extra: Record<string, string | boolean | undefined> = {}) =>
    h('button', { type: 'button', role: 'menuitem', tabindex: -1, ...extra, onclick: () => (close(), onPick()) }, label);
  const menu = h(
    'div',
    { class: 'session-menu', role: 'menu', 'aria-label': `「${session.title}」的操作` },
    item(session.pinnedAt ? '取消置顶' : '置顶', () => void run(ctx, () => call('chat.pin', { sessionId: session.sessionId, pinned: !session.pinnedAt }))),
    item('重命名', rename),
    item('归档', () => void run(ctx, () => call('chat.archive', { sessionId: session.sessionId, archived: true }))),
    h('div', { class: 'menu-sep', role: 'separator' }),
    item('删除', () => confirmDelete(session, ctx), { class: 'danger' }),
  );
  const items = () => [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
  menu.addEventListener('keydown', (e) => {
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      list[(i + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length]?.focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      (e.key === 'Home' ? list[0] : list.at(-1))?.focus();
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      close(true);
    }
  });
  const outside = (e: MouseEvent) => {
    if (!menu.contains(e.target as Node) && e.target !== anchor) close();
  };
  document.addEventListener('mousedown', outside, true);
  row.classList.add('menu-open');
  // 菜单挂在页面上，按「⋯」或右键的位置摆放，不被左栏的滚动裁掉
  const box = anchor.getBoundingClientRect();
  menu.style.setProperty('--x', `${Math.round(at?.x ?? box.left)}px`);
  menu.style.setProperty('--y', `${Math.round(at?.y ?? box.bottom + 4)}px`);
  document.body.append(menu);
  items()[0]?.focus();
}

/** 行内改名：Enter 或点外面保存，Esc 取消；空名、没改不保存。resume 是重绘前的输入内容和光标。 */
function startRename(row: HTMLElement, session: MainSessionRecord, ctx: Ctx, resume?: RenameState): void {
  const input = h('input', { type: 'text', class: 'session-rename', value: resume?.value ?? session.title, maxlength: SESSION_TITLE_MAX, 'aria-label': '会话名' }) as HTMLInputElement;
  const link = row.querySelector('.session-link')!;
  const remember = () => (renaming = { sessionId: session.sessionId, value: input.value, start: input.selectionStart ?? input.value.length, end: input.selectionEnd ?? input.value.length });
  let done = false;
  const finish = (save: boolean) => {
    if (done) return;
    done = true;
    renaming = null;
    const title = input.value.replace(/\s+/g, ' ').trim();
    input.replaceWith(link);
    if (save && title && title !== session.title) void run(ctx, () => call('chat.rename', { sessionId: session.sessionId, title }));
  };
  for (const type of ['input', 'keyup', 'mouseup', 'select']) input.addEventListener(type, remember);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  });
  // 失焦即保存；但重绘把输入框整个换掉时也会失焦，那时它已不在页面上，留着状态给新画出来的输入框
  input.addEventListener('blur', () => setTimeout(() => input.isConnected && finish(true), 0));
  link.replaceWith(input);
  remember();
  const focus = () => {
    if (!input.isConnected) return;
    input.focus();
    if (resume) input.setSelectionRange(resume.start, resume.end);
    else input.select();
  };
  // 重绘时这一行还没挂到页面上，等下一帧再聚焦
  if (input.isConnected) focus();
  else requestAnimationFrame(focus);
}

/** 删除前的应用内确认：写明删什么、不能恢复、任务记录留着；不能删时就地说明原因，给「改为归档」。 */
function confirmDelete(session: MainSessionRecord, ctx: Ctx): void {
  const message = h('p', { class: 'error', role: 'alert' });
  const archive = h('button', { type: 'button', hidden: true }, '改为归档') as HTMLButtonElement;
  const remove = h('button', { type: 'button', class: 'primary danger-fill' }, '删除') as HTMLButtonElement;
  const dialog = h(
    'dialog',
    { class: 'confirm', 'aria-labelledby': 'confirm-title' },
    h('h2', { id: 'confirm-title' }, `删除「${session.title}」？`),
    h('p', {}, '会删掉这个会话里的全部消息、通知和问题，删除后不能恢复。'),
    h('p', { class: 'hint' }, '这个会话里提出的任务记录会留在「任务」页；连着它的飞书 / Telegram 聊天之后会接到项目里最近活跃的会话。删的是项目里最后一个会话时会新建一个空会话。'),
    message,
    h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => dialog.close() }, '取消'), archive, remove),
  ) as HTMLDialogElement;
  remove.addEventListener('click', async () => {
    remove.disabled = true;
    try {
      const { nextSessionId } = await call('chat.delete', { sessionId: session.sessionId });
      dialog.close();
      if (session.sessionId === ctx.current.sessionId) navigate(nextSessionId ? chatLink({ sessionId: nextSessionId }) : chatLink({}));
      else ctx.refresh();
    } catch (e) {
      message.textContent = (e as Error).message;
      archive.hidden = false;
      remove.disabled = false;
    }
  });
  archive.addEventListener('click', () => {
    dialog.close();
    void run(ctx, () => call('chat.archive', { sessionId: session.sessionId, archived: true }));
  });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  dialog.querySelector<HTMLButtonElement>('button')?.focus();
}
