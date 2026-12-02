import type { SubtaskStatus, TaskSummary } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';
import { RUN_LABEL, shortTime, taskLabel } from '../format.js';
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

/**
 * 任务页（P4-10，方案 A）：左栏任务列表（按「等你 / 进行中 / 已结束」筛选），右侧是选中任务的详情；
 * 没选任务时右侧给个提示。
 */
export async function tasksView(selected?: { taskId: string; detail: HTMLElement }): Promise<HTMLElement> {
  const tasks = await call('task.list', { limit: 200 });
  return h(
    'div',
    { class: 'split' },
    taskList(tasks, selected?.taskId),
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
    h('div', { class: 'section-head' }, h('h2', {}, '任务'), h('button', { type: 'button', onclick: () => navigate('#/new') }, '新建任务')),
    h('div', { class: 'chips', role: 'group', 'aria-label': '筛选' }, ...chips),
    shown.length === 0 ? h('p', { class: 'empty' }, '没有这一类的任务。') : list,
    h('div', { class: 'list-foot' }, backupButton()),
  );
}

function taskRow(summary: TaskSummary, current: boolean): HTMLElement {
  const { task, subtaskStatus, latestRunStatus, lastActivityAt, unmetClosed, waitingUnmet, waitingStuck } = summary;
  // 有「未达成、已由你关闭」的节点：中性色，不是绿色的已完成，也不再要你处理（AU-00）
  const closed = groupOf(summary) === 'done' && subtaskStatus === 'succeeded' && unmetClosed > 0;
  const pill = closed ? 'pill' : PILL[groupOf(summary)];
  return h(
    'a',
    { class: 'session-link', href: taskLink(task.id), 'aria-current': current ? 'page' : undefined, 'data-e2e': 'task-row', 'data-task-id': task.id },
    h('span', { class: 'name' }, task.title),
    h('span', { class: pill, 'data-e2e': 'task-row-status' }, taskLabel(subtaskStatus, unmetClosed, { unmet: waitingUnmet, stuck: waitingStuck })),
    h('span', { class: 'preview' }, `${shortTime(lastActivityAt)}${latestRunStatus ? ` · 最近执行${RUN_LABEL[latestRunStatus]}` : ''}${task.originConversationId ? ' · 外部渠道发起' : ''}`),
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
