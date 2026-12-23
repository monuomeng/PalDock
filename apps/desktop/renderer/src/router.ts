/**
 * 基于 hash 的路由：#/attention[?ws=&type=&focus=unconfirmed]、#/todos、#/chat[?ws=|session=|task=][&action=<卡片>]、#/tasks[?ws=]、#/new[?from=<taskId>]、#/settings[?tier=advanced|/prompts]、#/task/<id>?run=<runId>&approval=<approvalId>&ws=<项目>。
 * 重启或刷新后同一个地址仍能定位到同一对象（对象都在服务端持久化）。
 */
export type Route =
  | { view: 'attention'; workspaceId: string | undefined; filter: string | undefined; focus: string | undefined }
  | { view: 'auto'; workspaceId: string | undefined }
  | { view: 'chat'; workspaceId: string | undefined; sessionId: string | undefined; taskId: string | undefined; reply?: number | undefined; action?: string | undefined; message?: number | undefined }
  | { view: 'tasks'; workspaceId: string | undefined }
  | { view: 'todos' }
  | { view: 'new'; fromTaskId: string | undefined }
  | { view: 'settings'; page: SettingsPage; advanced?: boolean; place?: string | undefined }
  | { view: 'project'; workspaceId: string | undefined }
  | ({ view: 'usage' } & UsageRoute)
  | { view: 'task'; taskId: string; runId: string | undefined; approvalId: string | undefined; workspaceId: string | undefined };

/** 设置的分页：常用设置、偏好（P5-04）、系统提示词。 */
export type SettingsPage = 'main' | 'prefs' | 'prompts';

/** 用量页（AU-11）：时间范围（自定义时带起止日期）、按什么拆、按模型筛（「-」= 执行器默认、没回报模型的）。 */
export interface UsageRoute {
  range: 'today' | '7d' | '30d' | 'custom';
  from?: string | undefined;
  to?: string | undefined;
  by: 'project' | 'task' | 'member' | 'role' | 'executor' | 'model';
  model?: string | undefined;
}

const USAGE_RANGES = ['today', '7d', '30d', 'custom'] as const;
const USAGE_BY = ['project', 'task', 'member', 'role', 'executor', 'model'] as const;

export function currentRoute(): Route {
  const [path = '', query = ''] = location.hash.replace(/^#/, '').split('?');
  const parts = path.split('/').filter(Boolean);
  if (parts[0] === 'task' && parts[1]) {
    const q = new URLSearchParams(query);
    return { view: 'task', taskId: decodeURIComponent(parts[1]), runId: q.get('run') ?? undefined, approvalId: q.get('approval') ?? undefined, workspaceId: q.get('ws') ?? undefined };
  }
  if (parts[0] === 'auto') return { view: 'auto', workspaceId: new URLSearchParams(query).get('ws') ?? undefined };
  if (parts[0] === 'usage') {
    const q = new URLSearchParams(query);
    const pick = <T extends string>(list: readonly T[], value: string | null, fallback: T): T => (list.includes(value as T) ? (value as T) : fallback);
    return { view: 'usage', range: pick(USAGE_RANGES, q.get('range'), '7d'), from: q.get('from') ?? undefined, to: q.get('to') ?? undefined, by: pick(USAGE_BY, q.get('by'), 'project'), model: q.get('model') ?? undefined };
  }
  if (parts[0] === 'project') return { view: 'project', workspaceId: new URLSearchParams(query).get('ws') ?? undefined };
  if (parts[0] === 'chat') {
    const q = new URLSearchParams(query);
    const reply = Number(q.get('reply'));
    const action = q.get('action');
    const message = Number(q.get('msg'));
    return {
      view: 'chat',
      workspaceId: q.get('ws') ?? undefined,
      sessionId: q.get('session') ?? undefined,
      taskId: q.get('task') ?? undefined,
      ...(Number.isInteger(reply) && reply > 0 ? { reply } : {}),
      ...(action ? { action } : {}),
      ...(Number.isInteger(message) && message > 0 ? { message } : {}),
    };
  }
  if (parts[0] === 'new') return { view: 'new', fromTaskId: new URLSearchParams(query).get('from') ?? undefined };
  if (parts[0] === 'todos') return { view: 'todos' };
  if (parts[0] === 'tasks') return { view: 'tasks', workspaceId: new URLSearchParams(query).get('ws') ?? undefined };
  if (parts[0] === 'settings') {
    const q = new URLSearchParams(query);
    const page: SettingsPage = parts[1] === 'prompts' || parts[1] === 'prefs' ? parts[1] : 'main';
    return { view: 'settings', page, ...(q.get('tier') === 'advanced' ? { advanced: true } : {}), ...(page === 'prefs' && q.get('place') ? { place: q.get('place')! } : {}) };
  }
  const q = new URLSearchParams(query);
  return { view: 'attention', workspaceId: q.get('ws') ?? undefined, filter: q.get('type') ?? undefined, focus: q.get('focus') ?? undefined };
}

/** approvalId（P4-16）：打开后定位到这条审批（对话里找你决定时点「在任务记录里看」）。 */
/** 任务页；workspaceId：左边的任务列表按这个项目筛（AU-19）。 */
export function taskLink(taskId: string, runId?: string | null, approvalId?: string, workspaceId?: string): string {
  const q = new URLSearchParams();
  if (runId) q.set('run', runId);
  if (approvalId) q.set('approval', approvalId);
  if (workspaceId) q.set('ws', workspaceId);
  const s = q.toString();
  return `#/task/${encodeURIComponent(taskId)}${s ? `?${s}` : ''}`;
}

/** 对话页：指定项目（取它的第一个会话）、会话，或对话任务（「待我处理」里的通知）。 */
export function chatLink(target: { workspaceId?: string; sessionId?: string; taskId?: string; reply?: number; action?: string; message?: number } = {}): string {
  const q = new URLSearchParams();
  if (target.workspaceId) q.set('ws', target.workspaceId);
  if (target.sessionId) q.set('session', target.sessionId);
  if (target.taskId) q.set('task', target.taskId);
  // 打开时直接进入「正在回复 Qn」（桌宠气泡的问题行，2026-12-01）
  if (target.reply) q.set('reply', String(target.reply));
  // 打开时滚到这张「需要你做」卡片并闪一下（待我处理、任务详情点进来，E1）
  if (target.action) q.set('action', target.action);
  // 打开时滚到你说的那句并闪一下（偏好页「去原消息」，P5-04）
  if (target.message) q.set('msg', String(target.message));
  const s = q.toString();
  return `#/chat${s ? `?${s}` : ''}`;
}

export const todosLink = () => '#/todos';
/** 任务页的列表；workspaceId：只列这个项目的。 */
export const tasksLink = (workspaceId?: string) => `#/tasks${workspaceId ? `?ws=${encodeURIComponent(workspaceId)}` : ''}`;
/** 「项目 → 助手」页。 */
export const projectLink = (workspaceId?: string) => `#/project${workspaceId ? `?ws=${encodeURIComponent(workspaceId)}` : ''}`;

/** 用量页；默认近 7 天、按项目。 */
export function usageLink(route: Partial<UsageRoute> = {}): string {
  const q = new URLSearchParams();
  if (route.range && route.range !== '7d') q.set('range', route.range);
  if (route.range === 'custom' && route.from) q.set('from', route.from);
  if (route.range === 'custom' && route.to) q.set('to', route.to);
  if (route.by && route.by !== 'project') q.set('by', route.by);
  if (route.model) q.set('model', route.model);
  const s = q.toString();
  return `#/usage${s ? `?${s}` : ''}`;
}

/** 自动处理记录，可按项目筛选。 */
export const autoLink = (workspaceId?: string) => `#/auto${workspaceId ? `?ws=${encodeURIComponent(workspaceId)}` : ''}`;

/** 基于一个已结束的任务新建任务。 */
export const continueLink = (taskId: string) => `#/new?from=${encodeURIComponent(taskId)}`;

export function navigate(hash: string): void {
  if (location.hash === hash) window.dispatchEvent(new HashChangeEvent('hashchange'));
  else location.hash = hash;
}

/** 待我处理：选中的项目和筛选记在地址里（切页回来还在），默认全部项目、全部类别。 */
export function attentionLink(workspaceId?: string, filter?: string): string {
  const q = new URLSearchParams();
  if (workspaceId) q.set('ws', workspaceId);
  if (filter) q.set('type', filter);
  const query = q.toString();
  return `#/attention${query ? `?${query}` : ''}`;
}

/** 设置的分页（AU-20）：常用设置、系统提示词。 */
/** advanced：常用设置的「高级」档（AU-07）。 */
export function settingsLink(page: SettingsPage = 'main', advanced = false): string {
  return page === 'prompts' ? '#/settings/prompts' : page === 'prefs' ? prefsLink() : advanced ? '#/settings?tier=advanced' : '#/settings';
}

/** 偏好页；place：只看个人空间（personal）或某个项目（工作区编号）。 */
export const prefsLink = (place?: string) => `#/settings/prefs${place ? `?place=${encodeURIComponent(place)}` : ''}`;
