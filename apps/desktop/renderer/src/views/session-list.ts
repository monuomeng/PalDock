import type { MainSessionRecord, SessionOverview, WorkspaceRecord } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';
import { CHANNEL_NAME, fromChannel, shortTime } from '../format.js';
import { chatLink, navigate } from '../router.js';
import { collapseButton, persistedFlag, persistedSet } from './collapse.js';

/**
 * 对话页左栏（2026-11-30 会话管理，仿 Claude 侧边栏；2026-12-04 改成按项目分组）：每组里置顶的在前、其余按最近活跃；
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

/** 折叠了的项目分组（2026-12-04 Willem：左栏按项目分组、默认全部展开）；记在本机。 */
const collapsedGroups = persistedSet('chat.collapsedGroups');
/** 每组先显示几条；点过「再显示」的组这次打开里一直全显示。 */
const GROUP_SHOWN = 10;
const shownAll = new Set<string>();

/**
 * 对话页左栏（AU-17 定稿，2026-12-04 Willem：要像 Claude 那样，不要项目下拉）：每个项目一组，顺序同项目页，默认全部展开；
 * 点组名只折叠 / 展开，点对话才切到那个项目；折叠着的组写几个对话在等你。搜索跨所有项目，搜索时不管折叠。
 * 每条对话一行：标题单行省略，右边来源、时间、有事等你的橙点；对话多的组先显示最近 10 条。可以收起整栏（只放当前项目的数字，等你的排最前）。
 */
export function sessionList(all: SessionOverview[], current: MainSessionRecord, workspaces: readonly WorkspaceRecord[], refresh: () => void): HTMLElement {
  // 菜单挂在 body 上：页面重绘（换会话、来了事件）时收掉上一个
  document.querySelector('.session-menu')?.remove();
  const error = h('p', { class: 'error', role: 'alert' });
  const ctx: Ctx = { current, refresh, fail: (message) => (error.textContent = message) };
  const live = all.filter((r) => !r.session.archivedAt);
  const archived = all.filter((r) => r.session.archivedAt);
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
    const mine = orderSessions(live.filter((r) => r.session.workspaceId === current.workspaceId));
    const waitingFirst = [...mine.filter((r) => r.waiting), ...mine.filter((r) => !r.waiting)];
    return h(
      'nav',
      { class: 'chat-sessions', 'aria-label': '对话列表（已收起）' },
      toggle(false),
      h('span', { class: 'mini-count', title: `${mine.length} 个对话` }, String(mine.length)),
      h(
        'div',
        { class: 'mini-dots' },
        ...waitingFirst.map((r) =>
          h('a', { class: `mini-task ${r.waiting ? 'waiting' : 'active'}`, href: chatLink({ sessionId: r.session.sessionId }), title: r.session.title, 'aria-current': r.session.sessionId === current.sessionId ? 'page' : undefined }, h('span', { class: 'dot', 'aria-hidden': 'true' })),
        ),
      ),
    );
  }
  const create = async (workspaceId: string) => {
    ctx.fail('');
    try {
      const created = await call('chat.newSession', { workspaceId });
      navigate(chatLink({ sessionId: created.sessionId }));
    } catch (e) {
      ctx.fail((e as Error).message);
    }
  };
  const groups = workspaces.map((w) => projectGroup(w, orderSessions(live.filter((r) => r.session.workspaceId === w.id)), ctx, () => void create(w.id), () => apply()));
  // 按名字筛所有项目的对话（重绘后保留筛选词，data-keep）：搜索时分组全展开、没命中的组不显示
  const filter = h('input', { type: 'search', placeholder: '搜索对话', 'aria-label': '搜索所有项目的对话', 'data-keep': 'chat-filter' }) as HTMLInputElement;
  const apply = () => {
    const q = filter.value.trim().toLowerCase();
    for (const group of groups) group.show(q);
  };
  filter.addEventListener('input', apply);
  queueMicrotask(apply);
  return h(
    'nav',
    { class: 'chat-sessions', 'aria-label': '对话列表' },
    h('div', { class: 'section-head' }, h('h2', {}, '对话'), h('button', { type: 'button', class: 'list-new', title: '在当前对话所在的项目里新建', onclick: () => void create(current.workspaceId) }, '新对话'), toggle(true)),
    live.length > 0 ? filter : null,
    error,
    h('div', { class: 'session-groups' }, ...groups.map((g) => g.el)),
    archived.length > 0
      ? h(
          'details',
          { class: 'archived-sessions' },
          h('summary', {}, `已归档（${archived.length}）`),
          ...archived.map((row) =>
            h(
              'div',
              { class: 'archived-row' },
              h('a', { href: chatLink({ sessionId: row.session.sessionId }), class: 'name', title: row.workspaceName }, row.session.title),
              h('button', { type: 'button', class: 'link', onclick: () => void run(ctx, () => call('chat.archive', { sessionId: row.session.sessionId, archived: false })) }, '取消归档'),
            ),
          ),
        )
      : null,
  );
}

/** 一个项目的分组：组名是折叠按钮（aria-expanded），右边「+」在这个项目里新建对话。show(q) 按搜索词和折叠状态显示。 */
function projectGroup(w: WorkspaceRecord, rows: readonly SessionOverview[], ctx: Ctx, create: () => void, changed: () => void): { el: HTMLElement; show: (q: string) => void } {
  const waiting = rows.filter((r) => r.waiting).length;
  const count = h('span', { class: 'group-waiting' }, `${waiting} 个在等你`);
  const head = h('button', { type: 'button', class: 'group-toggle', title: w.name, 'data-e2e': 'chat-group-toggle' }, h('span', { class: 'arrow', 'aria-hidden': 'true' }), h('span', { class: 'group-name' }, w.name), count) as HTMLButtonElement;
  head.addEventListener('click', () => {
    collapsedGroups.set(w.id, !collapsedGroups.has(w.id));
    changed();
  });
  const items = rows.map((row) => sessionRow(row, ctx));
  const empty = rows.length === 0 ? h('p', { class: 'empty' }, '还没有对话') : null;
  // 对话多的组先显示最近 GROUP_SHOWN 条（当前对话排得更后时显示到它），其余点「再显示 N 条」；搜索时不受限
  const limit = Math.max(GROUP_SHOWN, rows.findIndex((r) => r.session.sessionId === ctx.current.sessionId) + 1);
  const more = h('button', { type: 'button', class: 'link group-more', onclick: () => (shownAll.add(w.id), changed()) }, `再显示 ${rows.length - limit} 条`);
  const body = h('div', { class: 'group-body' }, ...items, empty, rows.length > limit ? more : null);
  const add = h('button', { type: 'button', class: 'group-new', title: '在这个项目里新建对话', 'aria-label': `在「${w.name}」里新建对话`, onclick: create }, '+');
  const el = h('section', { class: 'session-group', 'data-ws': w.id, 'data-e2e': 'chat-group' }, h('div', { class: 'group-head' }, head, add), body);
  const show = (q: string) => {
    const collapsed = q === '' && collapsedGroups.has(w.id);
    const all = q !== '' || shownAll.has(w.id);
    let hits = 0;
    items.forEach((item, i) => (hits += Number(!(item.hidden = q !== '' ? !item.dataset.name!.includes(q) : !all && i >= limit))));
    more.hidden = all;
    el.hidden = q !== '' && hits === 0;
    el.classList.toggle('collapsed', collapsed);
    body.hidden = collapsed;
    count.hidden = !collapsed || waiting === 0;
    head.setAttribute('aria-expanded', String(!collapsed));
  };
  show('');
  return { el, show };
}

function sessionRow(row: SessionOverview, ctx: Ctx): HTMLElement {
  const { session } = row;
  const isCurrent = session.sessionId === ctx.current.sessionId;
  const name = h('span', { class: 'name' }, session.pinnedAt ? h('span', { class: 'star', 'aria-label': '已置顶' }, '★ ') : null, session.title);
  const { channel } = row;
  // 一行（2026-12-04 Willem：默认全部展示，要一屏看得到几个项目）：标题单行省略，右边灰色小字是来源和时间，再是等你 / 未读的点
  const link = h(
    'a',
    { class: 'session-link', href: chatLink({ sessionId: session.sessionId }), title: session.title, 'aria-current': isCurrent ? 'page' : undefined },
    name,
    h(
      'span',
      { class: 'session-meta' },
      channel ? h('span', { class: 'from-tag', title: fromChannel(channel) }, CHANNEL_NAME[channel]) : null,
      h('span', { class: 'hint' }, shortTime(row.last?.at ?? session.createdAt)),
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
