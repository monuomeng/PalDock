import type { SubtaskStatus, TaskSummary } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';
import { fromChannel, kickoffTaskLabel, RUN_LABEL, shortTime, taskLabel } from '../format.js';
import { navigate, taskLink, tasksLink } from '../router.js';
import { collapseButton, persistedFlag } from './collapse.js';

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
/** 结束了但不是做成的：失败用红字，取消的、「未达成，已由你关闭」用中性色，都不用绿的（AU-00）。 */
const endedPill = (status: SubtaskStatus, unmetClosed: number): string => (status === 'failed' ? 'pill failed' : status === 'cancelled' || unmetClosed > 0 ? 'pill' : PILL.done);
/** 筛选只是这一页的显示偏好，换页后保留。 */
let filter: Filter = 'all';
/** 按项目筛（地址里 ws=，AU-19 项目现况点过来）：列表只列这个项目的，行的链接带上它，「×」去掉。 */
let scope: { id: string; name: string } | null = null;
/** 任务列表收起（AU-02，v2.1 稿）：收起后中间变宽；记在本机（collapse.ts）。 */
const collapsed = persistedFlag('tasks.listCollapsed', () => false);

/** 收起、展开只换左栏，右边的详情不动，也不重新取数据。 */
function setCollapsed(value: boolean, tasks: TaskSummary[], selectedId: string | undefined, list: HTMLElement): void {
  collapsed.set(value);
  list.parentElement?.classList.toggle('collapsed', value);
  list.replaceWith(listColumn(tasks, selectedId));
}

const listColumn = (tasks: TaskSummary[], selectedId: string | undefined) => (collapsed.get() ? collapsedList(tasks, selectedId) : taskList(tasks, selectedId));

/** 收起 «、展开 » 按钮。 */
const collapseToggle = (collapse: boolean, tasks: TaskSummary[], selectedId: string | undefined) =>
  collapseButton({ collapse, label: collapse ? '收起任务列表' : '展开任务列表', ...(collapse ? { title: '收起任务列表，中间变宽' } : {}), arrow: '«', e2e: collapse ? 'list-collapse' : 'list-expand', onclick: (b) => setCollapsed(collapse, tasks, selectedId, b.closest('nav')!) });

/**
 * 任务页（P4-10；AU-02 方向 C）：左栏任务列表（按「等你 / 进行中 / 已结束」筛选，可以收起），右侧是选中任务的详情；
 * 没选任务时右侧给个提示。
 */
export async function tasksView(selected?: { taskId: string; detail: HTMLElement }, workspaceId?: string): Promise<HTMLElement> {
  const [tasks, workspaces] = await Promise.all([call('task.list', { limit: 200, ...(workspaceId ? { workspaceId } : {}) }), workspaceId ? call('workspace.list', {}) : Promise.resolve([])]);
  const workspace = workspaces.find((w) => w.id === workspaceId);
  scope = workspace ? { id: workspace.id, name: workspace.name } : null;
  return h(
    'div',
    { class: collapsed.get() ? 'split collapsed' : 'split' },
    listColumn(tasks, selected?.taskId),
    h('section', { class: 'split-main' }, selected?.detail ?? h('p', { class: 'empty' }, tasks.length === 0 ? (scope ? `「${scope.name}」还没有任务。` : '还没有任务。可以在对话里交代，或者点「新建任务」。') : '在左边选一个任务查看详情。')),
  );
}

/** 筛选分组：有节点交给你的、开工会等你答的算「等你」（AU-00、AU-13）。 */
const groupOf = (t: TaskSummary): Exclude<Filter, 'all'> => (t.waitingUnmet + t.waitingStuck > 0 || t.kickoff === 'waiting_user' ? 'waiting' : GROUP[t.subtaskStatus]);

function taskList(tasks: TaskSummary[], selectedId: string | undefined): HTMLElement {
  const count = (f: Filter) => (f === 'all' ? tasks.length : tasks.filter((t) => groupOf(t) === f).length);
  const shown = filter === 'all' ? tasks : tasks.filter((t) => groupOf(t) === filter);
  const list = h('div', { class: 'session-group' }, ...shown.map((t) => taskRow(t, t.task.id === selectedId, scope?.id)));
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
    scope ? h('p', { class: 'list-scope' }, h('span', { class: 'tag', 'data-e2e': 'tasks-scope' }, h('span', { class: 'scope-name' }, `项目：${scope.name}`), h('a', { href: tasksLink(), class: 'scope-clear', 'aria-label': '不按项目筛', title: '不按项目筛' }, ' ×'))) : null,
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
      { class: `mini-task ${groupOf(t)}`, href: taskLink(t.task.id, undefined, undefined, scope?.id), title: t.task.title, 'aria-current': t.task.id === selectedId ? 'page' : undefined },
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
export function taskRow(summary: TaskSummary, current: boolean, workspaceId?: string): HTMLElement {
  const { task, subtaskStatus, latestRunStatus, lastActivityAt, unmetClosed, waitingUnmet, waitingStuck, activeAgent, originChannel, kickoff } = summary;
  const group = groupOf(summary);
  const waiting = { unmet: waitingUnmet, stuck: waitingStuck };
  const who = activeAgent && WHO_VERB[group] ? `${activeAgent}${WHO_VERB[group]}` : latestRunStatus ? `最近执行${RUN_LABEL[latestRunStatus]}` : '';
  const meta = [shortTime(lastActivityAt), who, originChannel ? fromChannel(originChannel) : ''].filter(Boolean).join(' · ');
  return h(
    'a',
    { class: 'task-link', href: taskLink(task.id, undefined, undefined, workspaceId), 'aria-current': current ? 'page' : undefined, 'data-e2e': 'task-row', 'data-task-id': task.id },
    h('span', { class: 'name' }, task.title),
    h('span', { class: group === 'done' ? endedPill(subtaskStatus, unmetClosed) : PILL[group], 'data-e2e': 'task-row-status' }, kickoffTaskLabel(kickoff, waiting) ?? taskLabel(subtaskStatus, unmetClosed, waiting)),
    h('span', { class: 'preview' }, meta),
  );
}

/** 备份数据库、证据文件、项目记忆和桌面设置到数据目录的 backups/ 下（不含 worktree 与执行器会话，见运维说明）。 */
function backupButton(): HTMLElement {
  const status = h('p', { class: 'hint', role: 'status', 'aria-live': 'polite' });
  const backup = async () => {
    status.textContent = '正在备份，做完会检查一遍，数据多时要等一会儿…';
    status.textContent = await call('maintenance.backup', {}).then(
      (r) => `已备份到 ${r.path}（数据库、证据文件${r.memory > 0 ? `、${r.memory} 个项目的记忆` : ''}${r.desktopSettings ? '、桌面设置' : ''}）${r.memoryFailed > 0 ? `。有 ${r.memoryFailed} 个项目的记忆没备份成，别的都在` : ''}${r.named ? '' : '。内容是全的，只是文件夹改名没成，名字还带着 .partial：下次备份时会再改，也可以自己把 .partial 去掉'}`,
      (e: Error) => `备份失败：${e.message}`,
    );
  };
  return h('div', {}, h('button', { type: 'button', onclick: backup }, '备份数据'), status);
}
