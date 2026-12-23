import type { MemoryKind, MemoryPage, MemoryPageCandidate, MemoryPageItem, WorkspaceRecord } from '@paldock/contracts';
import { call } from '../api.js';
import { h, type Child } from '../dom.js';
import { dayMinute } from '../format.js';
import { chatLink } from '../router.js';
import { showNotice } from './preferences.js';

/** 「改」点开着的、「忘掉」问着的：事件重绘时不丢。 */
const editing = new Set<string>();
const confirmingForget = new Set<string>();

const KIND_TEXT: Record<MemoryKind, string> = { Decision: '决定', Fact: '事实' };
const EMPTY_NOTE = '这个项目还没有记忆。在这个项目的对话里说「记住，…」就会记在这里；个人空间里说的进偏好，不进这里；接了群的对话这一版不读也不写记忆。';
/** 清掉以后还留在哪儿（设计 Q3、Q10），和偏好清除的说法一致。 */
const NOT_CLEARED_NOTE = '对话里你说的原话和 PalDock 的回执不清（要清就删那个对话）；已经发到手机上的卡片、助手自己的会话记录里已经读到的、PalDock 记下的发给助手的内容里已经发过的也不清。';
/** PalDock 自己的数据库备份里可能有排队时的原文和候选（监督审 V21）。 */
const DB_BACKUP_NOTE = 'PalDock 自动留的数据库备份（backups 目录）里，可能还有当时排队等写的原文和候选，不在这次清除范围内。你手动做的备份里有当时的记忆，也不清，要清就删那份备份。';

/** 换版本时留的记忆库备份里还有这条（备份晚于这条记下）：哪天自动清掉（V20）。 */
function backupNote(page: MemoryPage, createdAt: string): string {
  const later = page.backups.filter((b) => b.at > createdAt).map((b) => b.deleteAt).sort();
  if (!later.length) return '';
  const d = new Date(later.at(-1)!);
  return `换版本时留的记忆库备份里还有，${d.getMonth() + 1} 月 ${d.getDate()} 日自动清掉。`;
}

interface Ctx {
  workspace: WorkspaceRecord;
  page: MemoryPage;
  run: (work: () => Promise<{ receipt: string }>) => () => void;
  rerender: () => void;
}

/** 读不到这一块的数据（例如本地服务是旧的）：不挡项目页别的块。 */
export async function memoryPage(workspaceId: string): Promise<MemoryPage | null> {
  return call('memory.page', { workspaceId }).catch(() => null);
}

/**
 * 项目页「记忆」块（P5-12，设计 Q4 草图）：生效的按决定在前、新的在前列出，来源一行带「去原消息」，每条能改、能忘掉；
 * 改口前的收在「已改口 N 条」里；候选（助手猜的）确认了才算；底部「清掉这个项目的记忆…」两步确认，第二步输入项目名。
 * 记忆进程用不了时按钮灰掉，读不到时列上次读到的。
 */
export function memoryBlock(workspace: WorkspaceRecord, page: MemoryPage, rerender: () => void): (HTMLElement | null)[] {
  const run = (work: () => Promise<{ receipt: string }>) => () =>
    void (async () => {
      try {
        showNotice((await work()).receipt, false);
      } catch (error) {
        showNotice((error as Error).message, true);
      }
      rerender();
    })();
  const ctx: Ctx = { workspace, page, run, rerender };
  // 用不了（macOS、组件不全、旧写法的项目编号）：只写原因
  if (!page.writable && !page.stale) return [h('p', { class: 'hint', 'data-e2e': 'memory-unavailable' }, `${page.stateText}。`)];
  const current = page.items.filter((i) => i.status !== 'superseded');
  const old = page.items.filter((i) => i.status === 'superseded');
  const empty = current.length === 0 && old.length === 0 && page.candidates.length === 0;
  return [
    stateLine(ctx),
    page.unclean ? h('p', { class: 'todo-task attention', 'data-e2e': 'memory-unclean' }, `有 ${page.unclean} 条记下要忘了、还没清干净，PalDock 会再清；清干净了会在对话里告诉你。这几条已经不显示，也不再给助手。`) : null,
    empty ? h('p', { class: 'hint', 'data-e2e': 'memory-empty' }, EMPTY_NOTE) : null,
    current.length ? h('div', { class: 'todo-list', 'data-e2e': 'memory-items' }, ...current.map((i) => itemCard(i, ctx))) : null,
    old.length ? oldItems(old) : null,
    page.candidates.length ? candidates(page.candidates, ctx) : null,
    addForm(ctx),
    h('div', { class: 'todo-actions' }, h('span', { class: 'hint' }, '助手查记忆只能查这个项目的。'), h('button', { type: 'button', class: 'danger', disabled: !page.writable, 'data-e2e': 'memory-clear', onclick: () => clearDialog(ctx) }, '清掉这个项目的记忆…')),
  ];
}

/** 顶上一行：记忆进程的状态；停了给「再试一次」；读不到时说列的是上次读到的。 */
function stateLine(ctx: Ctx): HTMLElement {
  const { page } = ctx;
  return h(
    'p',
    { class: page.writable ? 'hint' : 'todo-task attention', 'data-e2e': 'memory-state' },
    `记忆进程：${page.stateText}。`,
    page.stale ? '这会儿读不到，下面列的是上次读到的；先不能改。' : '',
    page.canRetry ? h('button', { type: 'button', 'data-e2e': 'memory-retry', onclick: ctx.run(() => call('memory.retry', {})) }, '再试一次') : null,
  );
}

/** 来源一行：谁记的 · 时间 · 去原消息。 */
function sourceLine(i: MemoryPageItem): HTMLElement {
  const parts: Child[] = [`${i.sourceText} · ${dayMinute(i.createdAt)}`];
  if (i.sessionId && i.sourceMessageId !== null) parts.push(' · ', h('a', { href: chatLink({ sessionId: i.sessionId, message: i.sourceMessageId }), 'data-e2e': 'memory-source-link' }, '去原消息'));
  return h('li', {}, ...parts);
}

function itemCard(i: MemoryPageItem, ctx: Ctx): HTMLElement {
  const pending = i.status === 'pending';
  return h(
    'div',
    { class: 'todo-card', 'data-e2e': 'memory-item', 'data-memory': i.id },
    h('div', { class: 'todo-title-row' }, h('span', { class: 'tag quiet' }, KIND_TEXT[i.kind]), editing.has(i.id) ? null : h('span', { class: 'todo-title' }, i.text), pending ? h('span', { class: 'tag warn' }, '还在写') : null),
    editing.has(i.id) ? editForm(i, ctx) : null,
    h('ul', { class: 'todo-facts' }, sourceLine(i)),
    editing.has(i.id) || pending ? null : itemActions(i, ctx),
  );
}

/** 改 / 忘掉；忘掉多问一句。 */
function itemActions(i: MemoryPageItem, ctx: Ctx): HTMLElement {
  const off = !ctx.page.writable;
  if (confirmingForget.has(i.id))
    return h(
      'div',
      { class: 'todo-actions', 'data-e2e': 'memory-forget-confirm' },
      h('span', { class: 'hint' }, `忘掉了找不回来，助手也查不到了。对话里的原话、已经发给助手的内容不清。你手动做的备份里有的也不清。${backupNote(ctx.page, i.createdAt)}`),
      h('button', { type: 'button', class: 'danger', disabled: off, 'data-act': 'forget', onclick: () => (confirmingForget.delete(i.id), ctx.run(() => call('memory.forget', { workspaceId: ctx.workspace.id, ids: [i.id] }))()) }, '确定忘掉'),
      h('button', { type: 'button', 'data-act': 'keep', onclick: () => (confirmingForget.delete(i.id), ctx.rerender()) }, '不忘'),
    );
  return h(
    'div',
    { class: 'todo-actions' },
    h('button', { type: 'button', disabled: off, 'data-act': 'edit', onclick: () => (editing.add(i.id), ctx.rerender()) }, '改'),
    h('button', { type: 'button', class: 'danger', disabled: off, 'data-act': 'ask-forget', onclick: () => (confirmingForget.add(i.id), ctx.rerender()) }, '忘掉'),
  );
}

/** 写字的框：最多 300 字，空的不能存。 */
function textArea(label: string, value: string, key: string): { area: HTMLTextAreaElement; left: HTMLElement; filled: () => boolean } {
  const area = h('textarea', { class: 'pref-edit', rows: 2, maxlength: 300, 'aria-label': label, 'data-keep': key }, value) as HTMLTextAreaElement;
  const left = h('span', {}, '');
  const count = () => (left.textContent = `还能写 ${300 - [...area.value].length} 字。`);
  for (const type of ['input', 'kept']) area.addEventListener(type, count);
  count();
  return { area, left, filled: () => area.value.trim() !== '' };
}

function editForm(i: MemoryPageItem, ctx: Ctx): HTMLElement {
  const { area, left, filled } = textArea('改成', i.text, `memory-edit-${i.id}`);
  const save = h('button', { type: 'button', class: 'primary', 'data-e2e': 'memory-edit-save' }, '保存') as HTMLButtonElement;
  const ready = () => (save.disabled = !filled() || !ctx.page.writable);
  for (const type of ['input', 'kept']) area.addEventListener(type, ready);
  ready();
  // 存成了才收起：没存成（记忆进程正忙、停了）写的字还在框里，能再点一次
  const correct = async () => {
    const r = await call('memory.correct', { workspaceId: ctx.workspace.id, id: i.id, text: area.value });
    editing.delete(i.id);
    return r;
  };
  save.addEventListener('click', ctx.run(correct));
  return h(
    'div',
    { class: 'pref-form' },
    area,
    h('p', { class: 'hint pref-edit-hint' }, '保存后新的一条顶掉这条，这条收进「已改口」。', left),
    h('div', { class: 'todo-actions' }, save, h('button', { type: 'button', onclick: () => (editing.delete(i.id), ctx.rerender()) }, '不改')),
  );
}

/** 改口前的：默认收起，只看。 */
function oldItems(old: MemoryPageItem[]): HTMLElement {
  return h(
    'details',
    { class: 'pref-old', 'data-e2e': 'memory-old' },
    h('summary', {}, h('strong', {}, `已改口 ${old.length} 条`), h('span', { class: 'hint' }, '留作历史，不给助手')),
    h('ul', { class: 'todo-facts' }, ...old.map((i) => h('li', {}, `${KIND_TEXT[i.kind]}  ${i.text}（${i.sourceText} · ${dayMinute(i.createdAt)}）`))),
  );
}

/** 候选：助手猜的，确认了才记，「不要」就删。 */
function candidates(list: MemoryPageCandidate[], ctx: Ctx): HTMLElement {
  const off = !ctx.page.writable;
  return h(
    'div',
    { class: 'memory-candidates', 'data-e2e': 'memory-candidates' },
    h('h4', {}, '候选（助手猜的，你确认了才算）'),
    ...list.map((c) =>
      h(
        'div',
        { class: 'todo-card', 'data-e2e': 'memory-candidate', 'data-memory': c.id },
        h('div', { class: 'todo-title-row' }, h('span', { class: 'tag quiet' }, KIND_TEXT[c.kind]), h('span', { class: 'todo-title' }, c.text), h('span', { class: 'tag warn' }, '候选')),
        h('ul', { class: 'todo-facts' }, h('li', {}, `依据：「${c.quote}」 · ${dayMinute(c.createdAt)}`)),
        h(
          'div',
          { class: 'todo-actions' },
          h('button', { type: 'button', class: 'primary', disabled: off, 'data-act': 'confirm', onclick: ctx.run(() => call('memory.candidate', { id: c.id, action: 'confirm' })) }, '确认'),
          h('button', { type: 'button', 'data-act': 'reject', onclick: ctx.run(() => call('memory.candidate', { id: c.id, action: 'reject' })) }, '不要'),
        ),
      ),
    ),
  );
}

/** 自己写一条（来源记「你在项目页写的」）。 */
function addForm(ctx: Ctx): HTMLElement {
  const { area, left, filled } = textArea('写一条记忆', '', `memory-add-${ctx.workspace.id}`);
  area.placeholder = '例如：发布前先跑 npm run report';
  const add = h('button', { type: 'button', 'data-e2e': 'memory-add' }, '记下') as HTMLButtonElement;
  const ready = () => (add.disabled = !filled() || !ctx.page.writable);
  for (const type of ['input', 'kept']) area.addEventListener(type, ready);
  ready();
  // 记下了才清空，不然重画时又带回来，像没记上
  const write = async () => {
    const r = await call('memory.add', { workspaceId: ctx.workspace.id, text: area.value });
    area.value = '';
    return r;
  };
  add.addEventListener('click', ctx.run(write));
  return h('details', { class: 'pref-old', 'data-e2e': 'memory-add-form' }, h('summary', {}, '自己写一条'), h('div', { class: 'pref-form' }, area, h('p', { class: 'hint pref-edit-hint' }, left), h('div', { class: 'todo-actions' }, add)));
}

/** 清掉：第一步说清楚清什么、不清什么；第二步输入项目名才能点。 */
function clearDialog(ctx: Ctx): void {
  const name = ctx.workspace.name;
  const count = ctx.page.items.length + ctx.page.candidates.length;
  const typed = h('input', { type: 'text', 'aria-label': '输入项目名', autocomplete: 'off', 'data-e2e': 'memory-clear-name' }) as HTMLInputElement;
  const go = h('button', { type: 'button', class: 'danger', disabled: true, 'data-e2e': 'memory-clear-go' }, '清掉') as HTMLButtonElement;
  go.hidden = true;
  const next = h('button', { type: 'button', class: 'danger', 'data-e2e': 'memory-clear-next' }, '继续') as HTMLButtonElement;
  const message = h('p', { class: 'hint', role: 'status' });
  const second = h('div', { hidden: true, 'data-e2e': 'memory-clear-second' }, h('p', {}, `确认清掉：在下面输入项目名「${name}」。`), typed);
  const dialog = h(
    'dialog',
    { class: 'confirm', 'aria-labelledby': 'memory-clear-title', 'data-e2e': 'memory-clear-dialog' },
    h('h2', { id: 'memory-clear-title' }, `清掉「${name}」的记忆`),
    h('p', {}, `会清掉这个项目的全部记忆（生效的、已改口的、候选，共 ${count} 条）和还没写完的操作。清了找不回来，助手也查不到了。别的项目和你的偏好不动。`),
    h('p', { class: 'hint' }, NOT_CLEARED_NOTE),
    h('p', { class: 'hint' }, ctx.page.backups.length ? '换版本时留的记忆库备份里这个项目的文件一起删。' : null, DB_BACKUP_NOTE),
    second,
    message,
    h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => dialog.close() }, '不清了'), next, go),
  ) as HTMLDialogElement;
  next.addEventListener('click', () => {
    second.hidden = false;
    next.hidden = true;
    go.hidden = false;
    typed.focus();
  });
  typed.addEventListener('input', () => (go.disabled = typed.value.trim() !== name));
  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      const { receipt } = await call('memory.clear', { workspaceId: ctx.workspace.id, confirmName: typed.value });
      dialog.close();
      dialog.remove();
      showNotice(receipt, false);
      ctx.rerender();
    } catch (error) {
      message.textContent = (error as Error).message;
      go.disabled = false;
    }
  });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  dialog.querySelector<HTMLButtonElement>('.actions button')?.focus();
}
