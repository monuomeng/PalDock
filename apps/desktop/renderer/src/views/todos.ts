import type { TodoAction, TodoBoard, TodoBoardItem, TodoBoardMissed, WorkspaceRecord } from '@paldock/contracts';
import { call } from '../api.js';
import { h, type Child } from '../dom.js';
import { taskLink } from '../router.js';

/**
 * 待办页（P5-01）：个人空间看全部待办。今天、接下来、没定日期、已完成四栏，上面是快速输入和错过的提醒。
 * 今天那一栏的次序和每条的依据、时刻和周期的写法都由宿主给（todo.board），页面不自己排、不自己算。
 * 你在这里点的就是你本人改的：完成、取消不再问。周期提醒没有「完成」，只有「停掉」。
 */

const TASK_ENDED = ['succeeded', 'failed', 'cancelled'];

/** 回执多久后收起（下一次操作也会换掉它）。 */
const NOTICE_MS = 8000;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
/** 展开了「更多」的那几条、点开了交办的那几条（重画后保持）。 */
const expanded = new Set<string>();
const delegating = new Set<string>();
/** 跨天时重取（页头的日子、今天那一栏都跟着变）。 */
let midnight: ReturnType<typeof setTimeout> | undefined;
let refocus: (() => void) | undefined;

export async function todosView(rerender: () => void): Promise<HTMLElement> {
  const [board, workspaces] = await Promise.all([call('todo.board', {}), call('workspace.list', {})]);
  const projects = workspaces.filter((w) => w.kind === 'project');
  const run = async (work: () => Promise<{ receipt: string }>) => {
    try {
      showNotice((await work()).receipt, false);
    } catch (error) {
      showNotice((error as Error).message, true);
    }
    rerender();
  };
  const ctx: Ctx = { projects, run };
  watchDay(rerender);
  const empty = !board.today.length && !board.confirm.length && !board.upcoming.length && !board.parked.length && !board.closed.length;
  return h(
    'article',
    { class: 'todo-page', 'aria-labelledby': 'todo-title' },
    h('div', { class: 'todo-head' }, h('h2', { id: 'todo-title' }, '待办'), h('span', { class: 'hint', 'data-e2e': 'todo-date' }, `今天 ${board.dateText}`)),
    quickAdd(ctx),
    missedBlock(board.missed),
    empty
      ? h('p', { class: 'empty todo-empty', 'data-e2e': 'todo-empty' }, '还没有待办。在上面写一句，或在对话、飞书里说「提醒我明早九点交报告」「记一下买牛奶」，就会记在这里。')
      : h(
          'div',
          { class: 'todo-board' },
          column('今天', 'today', board.today.length + board.confirm.length, todayBody(board, ctx), '排好了次序，每条都写了为什么排这儿。'),
          column('接下来', 'upcoming', board.upcoming.length, list(board.upcoming, ctx), '以后哪天的，按最早的日子排。'),
          column('先放着', 'parked', board.parked.length, list(board.parked, ctx), '暂缓的和等别人的。到了日子或你说要做，才回到今天。'),
          column('已完成', 'closed', board.closed.length, list(board.closed, ctx), '最近 14 天完成和取消的。'),
        ),
  );
}

/**
 * 回执（出错的也一样）固定在窗口底部：往下翻着点完成、停掉时也看得见；留到下一次操作或约 8 秒。
 * 挂在页面外面，页面跟着事件重画不会把它冲掉。
 */
function showNotice(text: string, error: boolean): void {
  let el = document.getElementById('todo-toast');
  if (!el) {
    el = h('div', { id: 'todo-toast', role: 'status', 'aria-live': 'polite', 'data-e2e': 'todo-notice' });
    document.body.append(el);
  }
  el.textContent = text;
  el.className = error ? 'todo-toast error' : 'todo-toast';
  el.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (el.hidden = true), NOTICE_MS);
}

interface Ctx {
  projects: WorkspaceRecord[];
  run: (work: () => Promise<{ receipt: string }>) => Promise<void>;
}

/** 正在记的那一条还没有结果。 */
let adding = false;

/** 快速输入：和对话里一样的认法，宿主直接记（不叫模型）；时间说不准的不记，回执里说。 */
function quickAdd(ctx: Ctx): HTMLElement {
  const input = h('input', { type: 'text', 'data-keep': 'todo-add', 'aria-label': '记一件事', placeholder: '例如：提醒我明天下午三点交报告；记一下买牛奶', maxlength: 200, 'data-e2e': 'todo-add' }) as HTMLInputElement;
  const submit = (event: Event) => {
    event.preventDefault();
    const text = input.value.trim();
    // 还在记就不再记：双击「记下」不会记两条
    if (!text || adding) return;
    adding = true;
    void ctx
      .run(async () => {
        const r = await call('todo.add', { text });
        if (r.added) input.value = '';
        return r;
      })
      .finally(() => (adding = false));
  };
  return h('form', { class: 'todo-add', onsubmit: submit }, input, h('button', { type: 'submit', class: 'primary' }, '记下'));
}

/** 跨天（过了零点）、切回这个窗口时重取；离开这一页就不管了。 */
function watchDay(rerender: () => void): void {
  const onPage = () => location.hash.startsWith('#/todos');
  clearTimeout(midnight);
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
  midnight = setTimeout(() => onPage() && rerender(), next.getTime() - now.getTime());
  if (refocus) window.removeEventListener('focus', refocus);
  refocus = () => onPage() && rerender();
  window.addEventListener('focus', refocus);
}

function column(title: string, key: string, count: number, body: Child, hint: string): HTMLElement {
  return h(
    'section',
    { class: `todo-col todo-col-${key}`, 'aria-labelledby': `todo-col-${key}`, 'data-e2e': `todo-col-${key}` },
    h('h3', { id: `todo-col-${key}` }, title, h('span', { class: 'todo-count' }, String(count))),
    h('p', { class: 'hint todo-col-hint' }, hint),
    body,
  );
}

function todayBody(board: TodoBoard, ctx: Ctx): HTMLElement {
  const confirm = board.confirm.length ? h('div', { class: 'todo-confirm', 'data-e2e': 'todo-confirm' }, h('h4', {}, '等你确认'), list(board.confirm, ctx)) : null;
  const ordered = board.today.length ? h('ol', { class: 'todo-list todo-ordered' }, ...board.today.map((t) => h('li', {}, card(t, ctx)))) : h('p', { class: 'empty' }, '今天没有要做的待办。');
  return h('div', {}, confirm, ordered);
}

function list(items: TodoBoardItem[], ctx: Ctx): HTMLElement {
  return items.length ? h('ul', { class: 'todo-list' }, ...items.map((t) => h('li', {}, card(t, ctx)))) : h('p', { class: 'empty' }, '没有。');
}

/** 一条待办：标题、标记、时刻（宿主写好的）、交办的任务，下面是操作。 */
function card(t: TodoBoardItem, ctx: Ctx): HTMLElement {
  const closed = t.closedText !== null;
  const marks = [
    t.pinned ? h('span', { class: 'tag' }, '置顶') : null,
    t.importance === 3 ? h('span', { class: 'tag warn' }, '重要') : null,
    t.project ? h('span', { class: 'tag quiet', title: `项目「${t.project}」` }, t.project) : null,
    // 待办、等你确认（有自己的小标题）不再标
    !closed && t.status !== 'todo' && t.status !== 'waiting_confirm' ? h('span', { class: 'tag quiet' }, t.statusText) : null,
  ];
  const facts: Child[] = [
    t.reasons.length ? h('li', { class: 'todo-reason' }, t.reasons.join('，')) : null,
    t.plannedText ? h('li', {}, `${t.plannedText}做`) : null,
    // 依据里已经写了「已过截止」的，这里不再写一遍
    t.dueText ? h('li', { class: t.overdue ? 'todo-overdue' : '' }, t.overdue && !t.reasons.some((r) => r.startsWith('已过截止')) ? `已过截止：${t.dueText}` : `截止 ${t.dueText}`) : null,
    t.repeatText ? h('li', {}, `${t.repeatText} 提醒`) : null,
    t.remindText ? h('li', {}, `下次提醒 ${t.remindText}${t.ringing ? '，免打扰里也响' : ''}`) : null,
    t.heldText ? h('li', { 'data-e2e': 'todo-held' }, t.heldText) : null,
    t.waitingOn ? h('li', {}, `等 ${t.waitingOn}`) : null,
    t.nextStep ? h('li', {}, `下一步：${t.nextStep}`) : null,
    t.closedText ? h('li', {}, t.closedText) : null,
  ];
  return h(
    'div',
    { class: closed ? 'todo-card closed' : 'todo-card', id: `todo-${t.id}`, 'data-e2e': 'todo-card', 'data-todo': t.id },
    h('div', { class: 'todo-title-row' }, h('span', { class: 'todo-title' }, t.title), ...marks),
    t.note ? h('p', { class: 'todo-note' }, t.note) : null,
    h('ul', { class: 'todo-facts' }, ...facts),
    t.task ? taskLine(t) : null,
    closed ? h('div', { class: 'todo-actions' }, actButton(t, ctx, 'reopen', '重新打开', {}, 'primary')) : actions(t, ctx),
  );
}

/** 交办出去的任务：点了去任务页；失败、卡住、叫停的标出来等你定。 */
function taskLine(t: TodoBoardItem): HTMLElement {
  const task = t.task!;
  return h(
    'p',
    { class: task.attention ? 'todo-task attention' : 'todo-task', 'data-e2e': 'todo-task' },
    '交办的任务：',
    h('a', { href: taskLink(task.id) }, task.title),
    ` · ${task.text}`,
  );
}

function actButton(t: TodoBoardItem, ctx: Ctx, action: TodoAction, label: string, extra: { at?: string; to?: string } = {}, cls = ''): HTMLElement {
  return h('button', { type: 'button', class: cls, 'data-act': action, onclick: () => void ctx.run(() => call('todo.act', { todoId: t.id, expectedVersion: t.version, action, ...extra })) }, label);
}

/** 主按钮：最常点的那个。周期提醒今天还要响时是「这次做了」，不在今天就不放；等你确认的是「确认完成」加「还没好」。 */
function mainButtons(t: TodoBoardItem, ctx: Ctx): (HTMLElement | null)[] {
  if (t.status === 'waiting_confirm') return [actButton(t, ctx, 'done', '确认完成', {}, 'primary'), actButton(t, ctx, 'not_yet', '还没好')];
  if (t.repeatText) return [t.occurrenceToday ? actButton(t, ctx, 'done_once', '这次做了', {}, 'primary') : null];
  return [actButton(t, ctx, 'done', '完成', {}, 'primary')];
}

function actions(t: TodoBoardItem, ctx: Ctx): HTMLElement {
  const more = h(
    'details',
    { class: 'todo-more', open: expanded.has(t.id) },
    h('summary', {}, '更多'),
    postponeForm(t, ctx),
    t.heldText ? h('div', { class: 'todo-more-row' }, actButton(t, ctx, 'ring', '到点照响')) : t.ringing ? h('div', { class: 'todo-more-row' }, actButton(t, ctx, 'no_ring', '免打扰里先不响')) : null,
    // 周期提醒没有「取消这条」，不用再提醒就「停掉」（= 取消，以后不再响）
    h('div', { class: 'todo-more-row' }, actButton(t, ctx, 'pause', '暂缓'), t.pinned ? actButton(t, ctx, 'unpin', '取消置顶') : actButton(t, ctx, 'pin', '置顶'), actButton(t, ctx, 'cancel', t.repeatText ? '停掉' : '取消这条', {}, 'danger')),
    delegateForm(t, ctx),
  );
  more.addEventListener('toggle', () => (more.open ? expanded.add(t.id) : expanded.delete(t.id)));
  return h('div', { class: 'todo-actions' }, ...mainButtons(t, ctx), snoozeSelect(t, ctx), more);
}

const pad = (n: number) => String(n).padStart(2, '0');
const localDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localMinute = (d: Date) => `${localDay(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** 稍后提醒的几个常用时刻（本机时间）；已经过了的不列。 */
export function snoozeChoices(now: Date): { label: string; at: string }[] {
  const at = (days: number, hour: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour, 0);
  const hourLater = new Date(now.getTime() + 3_600_000);
  return [
    { label: '1 小时后', at: localMinute(hourLater) },
    ...(now < at(0, 20) ? [{ label: '今晚 20:00', at: localMinute(at(0, 20)) }] : []),
    { label: '明早 09:00', at: localMinute(at(1, 9)) },
  ];
}

/** 稍后提醒：下拉选一个常用时刻，或「自己选时间…」再填。 */
function snoozeSelect(t: TodoBoardItem, ctx: Ctx): HTMLElement {
  const choices = snoozeChoices(new Date());
  const select = h(
    'select',
    { 'aria-label': `「${t.title}」稍后提醒`, 'data-e2e': 'todo-snooze' },
    h('option', { value: '' }, '稍后提醒…'),
    ...choices.map((c) => h('option', { value: c.at }, c.label)),
    h('option', { value: 'pick' }, '自己选时间…'),
  ) as HTMLSelectElement;
  // 选了「自己选时间…」才放上时间框（页面的输入框样式会盖过 hidden）
  const picker = h('input', { type: 'datetime-local', 'aria-label': '提醒时间', 'data-e2e': 'todo-snooze-pick' }) as HTMLInputElement;
  const box = h('span', { class: 'todo-snooze' }, select);
  const send = (at: string) => void ctx.run(() => call('todo.act', { todoId: t.id, expectedVersion: t.version, action: 'snooze', at }));
  select.addEventListener('change', () => {
    if (select.value !== 'pick') return picker.remove(), select.value && send(select.value);
    box.append(picker);
    picker.focus();
  });
  picker.addEventListener('change', () => picker.value && send(picker.value.replace('T', ' ')));
  return box;
}

/** 推到哪天：默认明天。 */
function postponeForm(t: TodoBoardItem, ctx: Ctx): HTMLElement {
  const now = new Date();
  const day = h('input', { type: 'date', 'aria-label': `「${t.title}」推到哪天`, value: localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)), min: localDay(now) }) as HTMLInputElement;
  const go = h('button', { type: 'button', 'data-act': 'postpone', onclick: () => day.value && void ctx.run(() => call('todo.act', { todoId: t.id, expectedVersion: t.version, action: 'postpone', to: day.value })) }, '推到这天');
  return h('div', { class: 'todo-more-row' }, day, go);
}

/** 交办：选项目、写清要做什么（先填上标题和备注），走新建任务的同一个入口。 */
function delegateForm(t: TodoBoardItem, ctx: Ctx): HTMLElement | null {
  // 关联的任务还没结束（宿主也不收）：不给交办
  if (t.task && !TASK_ENDED.includes(t.task.status)) return null;
  if (!ctx.projects.length) return h('p', { class: 'hint' }, '还没有项目，交办不了。');
  // 默认收着，点了再展开项目和目标
  if (!delegating.has(t.id)) return h('div', { class: 'todo-more-row' }, h('button', { type: 'button', class: 'link', 'data-e2e': 'todo-delegate-open', onclick: (e: Event) => (delegating.add(t.id), (e.currentTarget as HTMLElement).closest('.todo-more-row')!.replaceWith(delegateForm(t, ctx)!)) }, '交给助手做…'));
  // 项目里的待办默认交给自己的项目
  const project = h('select', { 'aria-label': '交办到哪个项目', 'data-keep': `todo-project-${t.id}`, 'data-e2e': 'todo-delegate-project' }, ...ctx.projects.map((p) => h('option', { value: p.id, selected: p.id === t.projectId }, p.name))) as HTMLSelectElement;
  const goal = h('textarea', { rows: 2, 'aria-label': '要做什么', 'data-keep': `todo-goal-${t.id}` }, t.note ? `${t.title}：${t.note}` : t.title) as HTMLTextAreaElement;
  const key = `todo-${t.id}-${t.version}`;
  const go = h('button', { type: 'button', 'data-act': 'delegate', onclick: () => goal.value.trim() && void ctx.run(() => call('todo.delegate', { todoId: t.id, expectedVersion: t.version, workspaceId: project.value, goal: goal.value.trim(), idempotencyKey: key })) }, t.task ? '重新交办' : '交办');
  return h('div', { class: 'todo-delegate' }, h('p', { class: 'hint' }, t.needsConfirm ? '交给项目里的助手去做；做成了这条进「等你确认」。' : '交给项目里的助手去做；做成了这条跟着完成。'), project, goal, go);
}

function missedBlock(missed: TodoBoardMissed[]): HTMLElement | null {
  if (!missed.length) return null;
  return h(
    'details',
    { class: 'panel todo-missed', 'data-e2e': 'todo-missed', open: missed.some((m) => m.important && m.open) },
    h('summary', {}, `错过的提醒（最近 30 天，${missed.length} 条）`),
    h(
      'ul',
      {},
      ...missed.map((m) =>
        h('li', { class: m.open ? '' : 'done' }, m.important ? h('span', { class: 'tag warn' }, '重要') : null, h('span', { class: 'todo-missed-title' }, m.title), h('span', { class: 'hint' }, `${m.text}${m.open ? '' : '，已了结'}`)),
      ),
    ),
  );
}
