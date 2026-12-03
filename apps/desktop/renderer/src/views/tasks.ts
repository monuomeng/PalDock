import type { SubtaskStatus, TaskSummary } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';
import { CHANNEL_NAME, RUN_LABEL, shortTime, taskLabel } from '../format.js';
import { navigate, taskLink } from '../router.js';

type Filter = 'all' | 'waiting' | 'active' | 'done';
const FILTERS: [Filter, string][] = [['all', '全部'], ['waiting', '等你'], ['active', '进行中'], ['done', '已结束']];
const GROUP: Record<SubtaskStatus, Exclude<Filter, 'all'>> = {
  draft: 'waiting',
  waiting_approval: 'waiting',
  review: 'waiting',
  blocked: 'waiting',
  queued: 'active',
  running: 'active',
  waiting_dependency: 'active',
  succeeded: 'done',
  failed: 'done',
  cancelled: 'done',
};
const PILL: Record<Exclude<Filter, 'all'>, string> = { waiting: 'pill waiting', active: 'pill', done: 'pill ok' };
/** 筛选只是这一页的显示偏好，换页后保留。 */
let filter: Filter = 'all';
/** 任务列表收起（AU-02，v2.1 稿）：收起后中间变宽；记在本机，重启后照旧。存不了（隐私模式等）就只在这次打开里有效。 */
const COLLAPSED_KEY = 'tasks.listCollapsed';
let collapsed = readCollapsed();

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

/** 收起、展开只换左栏，右边的详情不动，也不重新取数据。 */
function setCollapsed(value: boolean, tasks: TaskSummary[], selectedId: string | undefined, list: HTMLElement): void {
  collapsed = value;
  try {
    localStorage.setItem(COLLAPSED_KEY, value ? '1' : '0');
  } catch {
    // 存不下只影响下次打开
  }
  list.parentElement?.classList.toggle('collapsed', value);
  list.replaceWith(listColumn(tasks, selectedId));
}

const listColumn = (tasks: TaskSummary[], selectedId: string | undefined) => (collapsed ? collapsedList(tasks, selectedId) : taskList(tasks, selectedId));

/** 收起 «、展开 » 按钮。 */
function collapseToggle(collapse: boolean, tasks: TaskSummary[], selectedId: string | undefined): HTMLElement {
  const label = collapse ? '收起任务列表' : '展开任务列表';
  const button = h('button', { type: 'button', class: 'icon-button', title: collapse ? '收起任务列表，中间变宽' : label, 'aria-label': label, 'aria-expanded': String(!collapse), 'data-e2e': collapse ? 'list-collapse' : 'list-expand' }, collapse ? '«' : '»');
  button.addEventListener('click', () => setCollapsed(collapse, tasks, selectedId, button.closest('nav')!));
  return button;
}

/**
 * 任务页（P4-10；AU-02 方向 C）：左栏任务列表（按「等你 / 进行中 / 已结束」筛选，可以收起），右侧是选中任务的详情；
 * 没选任务时右侧给个提示。
 */
export async function tasksView(selected?: { taskId: string; detail: HTMLElement }): Promise<HTMLElement> {
  const tasks = await call('task.list', { limit: 200 });
  return h(
    'div',
    { class: collapsed ? 'split collapsed' : 'split' },
    listColumn(tasks, selected?.taskId),
    h('section', { class: 'split-main' }, selected?.detail ?? h('p', { class: 'empty' }, tasks.length === 0 ? '还没有任务。可以在对话里交代，或者点「新建任务」。' : '在左边选一个任务查看详情。')),
  );
}

/** 筛选分组：有节点交给你的算「等你」（AU-00）。 */
const groupOf = (t: TaskSummary): Exclude<Filter, 'all'> => (t.waitingUnmet + t.waitingStuck > 0 ? 'waiting' : GROUP[t.subtaskStatus]);

function taskList(tasks: TaskSummary[], selectedId: string | undefined): HTMLElement {
  const count = (f: Filter) => (f === 'all' ? tasks.length : tasks.filter((t) => groupOf(t) === f).length);
  const shown = filter === 'all' ? tasks : tasks.filter((t) => groupOf(t) === filter);
  const list = h('div', { class: 'session-group' }, ...shown.map((t) => taskRow(t, t.task.id === selectedId)));
  const chips = FILTERS.map(([f, label]) => {
    const chip = h('button', { type: 'button', class: 'chip', 'aria-pressed': String(f === filter) }, `${label} ${count(f)}`);
    chip.addEventListener('click', () => {
      filter = f;
      navigate(location.hash); // 重绘这一页
    });
    return chip;
  });
  return h(
    'nav',
    { class: 'split-list', 'aria-label': '任务列表' },
    h(
      'div',
      { class: 'section-head' },
      h('h2', {}, '任务'),
      h('button', { type: 'button', class: 'list-new', onclick: () => navigate('#/new') }, '新建任务'),
      collapseToggle(true, tasks, selectedId),
    ),
    h('div', { class: 'chips', role: 'group', 'aria-label': '筛选' }, ...chips),
    shown.length === 0 ? h('p', { class: 'empty' }, '没有这一类的任务。') : list,
    h('div', { class: 'list-foot' }, backupButton()),
  );
}

/** 收起后的窄栏：展开按钮、下面只放任务数；每个任务一个状态点（等你的排最前，悬停看标题，点了进任务），任务多时这一栏自己滚动。 */
function collapsedList(tasks: TaskSummary[], selectedId: string | undefined): HTMLElement {
  const waiting = (t: TaskSummary) => groupOf(t) === 'waiting';
  const waitingFirst = [...tasks.filter(waiting), ...tasks.filter((t) => !waiting(t))];
  const dots = waitingFirst.map((t) =>
    h(
      'a',
      { class: `mini-task ${groupOf(t)}`, href: taskLink(t.task.id), title: t.task.title, 'aria-current': t.task.id === selectedId ? 'page' : undefined },
      h('span', { class: 'dot', 'aria-hidden': 'true' }),
    ),
  );
  return h(
    'nav',
    { class: 'split-list', 'aria-label': '任务列表（已收起）' },
    collapseToggle(false, tasks, selectedId),
    h('span', { class: 'mini-count', title: `${tasks.length} 个任务` }, String(tasks.length)),
    h('div', { class: 'mini-dots' }, ...dots),
  );
}

/** 等你的写「谁等你」，进行中的写「谁在做」，结束的不写人。 */
const WHO_VERB: Record<Exclude<Filter, 'all'>, string> = { waiting: '等你', active: '在做', done: '' };

/** 一行（v2.1 稿）：标题最多两行；状态标签另起一行；下面一行时间和谁在做。 */
function taskRow(summary: TaskSummary, current: boolean): HTMLElement {
  const { task, subtaskStatus, latestRunStatus, lastActivityAt, unmetClosed, waitingUnmet, waitingStuck, activeAgent, originChannel } = summary;
  const group = groupOf(summary);
  // 有「未达成、已由你关闭」的节点：中性色，不是绿色的已完成，也不再要你处理（AU-00）
  const closed = group === 'done' && subtaskStatus === 'succeeded' && unmetClosed > 0;
  const who = activeAgent && WHO_VERB[group] ? `${activeAgent}${WHO_VERB[group]}` : latestRunStatus ? `最近执行${RUN_LABEL[latestRunStatus]}` : '';
  const meta = [shortTime(lastActivityAt), who, originChannel ? `来自${CHANNEL_NAME[originChannel]}` : ''].filter(Boolean).join(' · ');
  return h(
    'a',
    { class: 'task-link', href: taskLink(task.id), 'aria-current': current ? 'page' : undefined, 'data-e2e': 'task-row', 'data-task-id': task.id },
    h('span', { class: 'name' }, task.title),
    h('span', { class: closed ? 'pill' : PILL[group], 'data-e2e': 'task-row-status' }, taskLabel(subtaskStatus, unmetClosed, { unmet: waitingUnmet, stuck: waitingStuck })),
    h('span', { class: 'preview' }, meta),
  );
}

/** 备份数据库与证据文件到数据目录的 backups/ 下（不含 worktree 与执行器会话，见运维说明）。 */
function backupButton(): HTMLElement {
  const status = h('p', { class: 'hint', role: 'status', 'aria-live': 'polite' });
  const backup = async () => {
    status.textContent = '正在备份…';
    status.textContent = await call('maintenance.backup', {}).then(
      (r) => `已备份到 ${r.path}`,
      (e: Error) => `备份失败：${e.message}`,
    );
  };
  return h('div', {}, h('button', { type: 'button', onclick: backup }, '备份数据'), status);
}
