import type { AttentionItem, FocusView, SessionOverview, TaskSummary } from '@paldock/contracts';
import type { PetPoseName } from '../api.js';
import { needsYou } from './bubble.js';

/**
 * 桌宠的姿态（P4-03）。至少六种，和服务端状态一一对应：
 * - error：服务没连上，或有执行状态待确认的 Run；
 * - dnd：免打扰中（期间不因为「等你处理」换姿态，免得像在催你）；
 * - waiting：有等你处理的事（审批、阻塞、待命、协调助手的问题）；
 * - thinking：协调助手正在处理某个会话；
 * - busy：有任务在跑或排队；
 * - idle：什么都没有。
 */
export type PetPose = PetPoseName;

export interface PetSnapshot {
  connected: boolean;
  attention: Pick<AttentionItem, 'kind'>[];
  tasks: Pick<TaskSummary, 'subtaskStatus'>[];
  sessions: (Pick<SessionOverview, 'thinking' | 'waiting'> & Partial<Pick<SessionOverview, 'asks'>>)[];
  focus: Pick<FocusView, 'active'> | undefined;
  /** 刚弹了到点提醒、你还没收起气泡（P5）：举着「等你」。 */
  reminding?: boolean;
}

export const POSE_LABEL: Record<PetPose, string> = {
  error: '出问题了',
  dnd: '免打扰中',
  waiting: '有事等你处理',
  thinking: '协调助手在想',
  busy: '有任务在跑',
  idle: '空闲',
};

/** 到点提醒和错过提醒的汇总（宿主 todo-service 的事项键）。 */
export const isReminder = (matterKey: string) => matterKey.startsWith('todo:') || matterKey.startsWith('todo-missed:');
/** 到点提醒以后最多举着「等你」多久。 */
export const REMINDING_MS = 10 * 60_000;

/** 「在跑」和托盘一样只算执行中、排队中（任务页的「进行中」还含等依赖）。 */
const isRunning = (t: Pick<TaskSummary, 'subtaskStatus'>) => t.subtaskStatus === 'running' || t.subtaskStatus === 'queued';

export function poseOf(s: PetSnapshot): PetPose {
  if (!s.connected || s.attention.some((a) => a.kind === 'unconfirmed_run')) return 'error';
  if (s.focus?.active) return 'dnd';
  if (s.reminding || s.attention.length > 0 || s.sessions.some(needsYou)) return 'waiting';
  if (s.sessions.some((x) => x.thinking)) return 'thinking';
  return s.tasks.some(isRunning) ? 'busy' : 'idle';
}

/** 「你在忙什么」（P4-04）：由宿主按当前状态汇总回答，不经模型。 */
export interface BusyInput extends PetSnapshot {
  tasks: Pick<TaskSummary, 'subtaskStatus' | 'task'>[];
  focus: Pick<FocusView, 'active' | 'until'> | undefined;
}

export function busySummary(s: BusyInput, clock: (iso: string) => string): string {
  if (!s.connected) return '本地服务没连上，我现在看不到任务。';
  const active = s.tasks.filter(isRunning);
  const lines: string[] = [];
  lines.push(active.length > 0 ? `在跑 ${active.length} 个任务：${active.slice(0, 3).map((t) => `「${t.task.title}」`).join('、')}${active.length > 3 ? ' 等' : ''}。` : '现在没有任务在跑。');
  if (s.sessions.some((x) => x.thinking)) lines.push('协调助手正在处理一条消息。');
  lines.push(s.attention.length > 0 ? `有 ${s.attention.length} 件事等你处理。` : '没有等你处理的事。');
  if (s.focus?.active && s.focus.until) lines.push(`免打扰到 ${clock(s.focus.until)}。`);
  return lines.join('');
}

/** 「你在忙什么」一类的问题在桌宠里直接回答。 */
export const asksWhatsUp = (text: string) => /^(你)?(在)?(忙(什么|啥|些什么)|干(什么|啥)呢?|在做什么|状态如何|现在怎么样)[?？]?$/.test(text.trim().replace(/\s+/g, ''));
