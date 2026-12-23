import type { AttentionItem, FocusView, SessionOverview, TimelineNodeState } from '@paldock/contracts';
import { clip } from '../format.js';
import { WAITING_EARLIER } from '../shared-waiting-text.js';
import { pendingCount, type TodoPending } from './bubble.js';

/**
 * 状态气泡（P4-22）：身体上方一行小字，说团队此刻在干什么。全部来自宿主已有的状态，不调模型：
 * 在等你的事、在跑任务的团队动态（谁负责、在等谁、下一步）、协调助手在想、待办等你看（P5 第五片）、免打扰。
 * 锁屏时只说「有事」，不露标题（和 P4-04 的锁屏规则一致）。大气泡打开时页面不显示它。
 */
export interface RunningTask {
  title: string;
  /** 团队动态里每个节点现在的情况；单子任务的老任务可能没有。 */
  states: Pick<TimelineNodeState, 'owner' | 'waitingOn' | 'next'>[];
  /** 子任务最后一次变化的时间，用来写「· 3 分钟」。 */
  since: string;
}

export interface StatusInput {
  connected: boolean;
  locked: boolean;
  attention: Pick<AttentionItem, 'kind'>[];
  sessions: (Pick<SessionOverview, 'thinking' | 'waiting'> & Partial<Pick<SessionOverview, 'asks'>> & { session: { title: string } })[];
  focus: Pick<FocusView, 'active' | 'until'> | undefined;
  running: RunningTask[];
  /** 待办这边等你看的条数（P5 第五片）。 */
  todos?: TodoPending;
}

export interface StatusLine {
  text: string;
  tone: 'wait' | 'work' | 'think' | 'quiet';
}

/** 「3 分钟」「42 秒」「1 小时 5 分」。 */
export function elapsed(fromIso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(fromIso)) / 1000));
  if (!Number.isFinite(s)) return '';
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

/** 团队动态里「在等你」「等前面的步骤」的写法（application/src/team-timeline.ts；后者和它共用 domain 里的一处）。 */
const YOU = '你';

/** 节点有多值得说：在等你 > 正在做 > 在等协调助手或审阅 > 等前面的步骤 > 已结束。 */
function rank(s: RunningTask['states'][number]): number {
  if (s.waitingOn === YOU) return 0;
  if (s.waitingOn === s.owner) return 1;
  if (s.waitingOn && s.waitingOn !== WAITING_EARLIER) return 2;
  return s.waitingOn ? 3 : 4;
}

/** 一个任务的一句话，取最值得说的那个节点。 */
export function taskLine(t: RunningTask): string {
  const title = `「${clip(t.title, 14)}」`;
  const node = [...t.states].sort((a, b) => rank(a) - rank(b))[0];
  if (!node) return `在跑${title}`;
  switch (rank(node)) {
    case 0:
      return `${node.owner}在等你决定`;
    case 1:
      return `${node.owner}在做${title}`;
    case 2:
      return `${node.owner}在等${node.waitingOn}`;
    case 3:
      return `${title}等${WAITING_EARLIER}`;
    default:
      return `${title}${clip(node.next, 12)}`;
  }
}

export function statusLine(s: StatusInput, now: number, clock: (iso: string) => string): StatusLine | null {
  if (!s.connected) return null;
  const waiting = pendingCount(s);
  if (s.locked) return waiting > 0 || s.running.length > 0 ? { text: '有事', tone: waiting > 0 ? 'wait' : 'work' } : null;
  if (waiting > 0 && !s.focus?.active) return { text: `在等你：${waiting} 件事`, tone: 'wait' };
  const [first, ...rest] = s.running;
  if (first) {
    const more = rest.length > 0 ? ` · 另有 ${rest.length} 个任务` : '';
    const time = elapsed(first.since, now);
    return { text: `${taskLine(first)}${time ? ` · ${time}` : ''}${more}`, tone: 'work' };
  }
  const thinking = s.sessions.find((x) => x.thinking);
  if (thinking) return { text: `协调助手在想 · ${clip(thinking.session.title, 16)}`, tone: 'think' };
  // 待办只在最后、用安静的色调说：等你确认的待办可能放好几天，不该像「在等你」那样催；免打扰时不说
  const todos = (s.todos?.confirm ?? 0) + (s.todos?.missed ?? 0);
  if (todos > 0 && !s.focus?.active) return { text: `待办 ${todos} 条等你看`, tone: 'quiet' };
  if (s.focus?.active) return { text: s.focus.until ? `免打扰到 ${clock(s.focus.until)}` : '免打扰中', tone: 'quiet' };
  return null;
}

/**
 * 悬停的免打扰按钮说状态（P5 第五片），和托盘、右键菜单同一套字（apps/desktop/src/tray.ts 的 focusMenuItem）：
 * 没开时点了开 1 小时（托盘第一档）；开着时写到几点；偏好里的通知规则在管时只关这一段，写「这次先关掉」。
 */
export function dndButtonText(focus: Pick<FocusView, 'active' | 'until' | 'rules'> | undefined, clock: (iso: string) => string): string {
  if (!focus?.active) return '免打扰 1 小时';
  const head = focus.rules.length ? '这次先关掉' : '结束免打扰';
  return focus.until ? `${head}（到 ${clock(focus.until)}）` : head;
}
