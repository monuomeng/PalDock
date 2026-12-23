import type { AttentionItem, EphemeralEvent, FocusView, SessionOverview, TodoBoard } from '@paldock/contracts';
import { clip, focusText } from '../format.js';
import { headline } from '../shared-reason-text.js';
import { attentionLink, chatLink, taskLink, todosLink } from '../router.js';

/**
 * 桌宠气泡的内容（P4-04 / P4-22）。只列要紧的几行，每行能点的都带着回到原处的地址；气泡里不直接批准，
 * 批不批在原处定（0.3.8），气泡里的选项只是带你过去。
 *
 * 主动聊天和主动提醒分开（P4-22，Willem 2026-11-30）：
 * - 你点开的气泡只给这次快速对话：不翻出会话里的旧回复，空闲时也不写「没什么要你处理的」；
 *   有待确认的事只收成一行「有 N 件事等你确认」，点开（expanded）才列详情；
 * - 助手主动打断时直接写清楚：要做什么（目标）、为什么、有哪些选项。
 */
/** 主进程转来的主动打断，带着算好的地址（和系统通知点开去同一处，见 apps/desktop/src/notifications.ts）。 */
export type InterruptEvent = Extract<EphemeralEvent, { type: 'delivery.interrupt' }> & { link: string };

export interface BubbleLine {
  kind: 'interrupt' | 'approval' | 'error' | 'question' | 'attention' | 'focus' | 'reply' | 'summary';
  text: string;
  /** 第二行小字：为什么现在提醒、回复的会话之类。 */
  detail?: string;
  /** 点了打开主窗口的哪里（# 开头）。 */
  link?: string;
  /** 审批的选项：只是列出来，点了也是带你去原处选。 */
  options?: string[];
  /** 「有 N 件事等你确认」：点了在气泡里展开详情。 */
  expands?: true;
  /** 收起过的上一条回复：点了在气泡里展开全文（P5 第五片）。 */
  opens?: 'reply';
}

export interface BubbleInput {
  connected: boolean;
  attention: (Pick<AttentionItem, 'kind' | 'taskId' | 'runId' | 'title'> & Partial<Pick<AttentionItem, 'reason' | 'approval'>>)[];
  sessions: (Pick<SessionOverview, 'session' | 'waiting' | 'last'> & Partial<Pick<SessionOverview, 'asks'>>)[];
  focus: Pick<FocusView, 'active' | 'until' | 'mode' | 'exceptions'> | undefined;
  /** 刚刚主动打断的那件事；锁屏时（sensitive）不露正文。 */
  interrupt?: InterruptEvent | undefined;
  /** 现在锁着屏（主进程按系统锁屏事件推过来）。 */
  locked?: boolean;
  /** 这次快速对话的回复（只有经桌宠发出去、选中会话里的那条；不翻旧回复）。seen：气泡收起过，算看过了；at：回复的时刻。 */
  reply?: { sessionId: string; title: string; body: string; seen?: boolean; at?: string } | undefined;
  /** 收起过的上一条回复点开了。 */
  replyOpen?: boolean;
  /** 「有 N 件事等你确认」点开了。 */
  expanded?: boolean;
  /** 待办这边等你看的条数（P5 第五片）；和上面那个数分开，不并进 pendingCount。 */
  todos?: TodoPending;
}

/** 锁屏时不露正文；和 apps/desktop/src/notifications.ts 的 LOCKED_BODY 一致。 */
export const LOCKED_TEXT = 'PalDock 有一件事需要你';

/** 气泡要不要整个收成一句（Codex 复核 P1）：锁着屏，或眼下这次打断是锁屏时发的。 */
export const isPrivate = (input: Pick<BubbleInput, 'locked' | 'interrupt'>) => !!input.locked || !!input.interrupt?.sensitive;

/**
 * 点桌宠和气泡以外的地方就收起气泡：别处的点击落在别的程序上，页面看不到，只能看桌宠窗口失去焦点。
 * 你点开的气泡（点桌宠、「说话」按钮、快捷键）窗口有焦点，点别处就会失焦；自己弹出的气泡没拿焦点，照旧按停留时间收。
 * 输入框里没发出去的字照样收，字留在输入框里，下次打开还在。正在拖时不收。
 */
export const closesOnBlur = (s: { open: boolean; dragging: boolean }): boolean => s.open && !s.dragging;

/** 失焦后等多久再看焦点回没回来。 */
export const BLUR_GRACE_MS = 150;

/**
 * 窗口失焦时先等一会儿再决定：Windows 上会话下拉的弹层是单独的原生窗口，有时会让桌宠窗口短暂失焦又立刻拿回焦点；
 * 有时又完全不失焦（Esc 也到不了页面），所以不能靠数次数。等 150 毫秒后焦点还没回来，才算真的点了别处。
 */
export function blurCloser(o: {
  hasFocus: () => boolean;
  canClose: () => boolean;
  close: () => void;
  later?: (fn: () => void, ms: number) => unknown;
}): () => void {
  const later = o.later ?? ((fn, ms) => setTimeout(fn, ms));
  return () => {
    later(() => {
      if (!o.hasFocus() && o.canClose()) o.close();
    }, BLUR_GRACE_MS);
  };
}

/**
 * 锁屏时整个气泡只有一句「有一件事需要你」：不放会话标题、问题、回复、任务标题，也不放「为什么现在提醒」，
 * 之后异步刷新进来的数据也一样，直到解锁、而且这次锁屏时的打断已经收起。
 */
function privateLines(input: BubbleInput): BubbleLine[] {
  const anything = input.interrupt || input.attention.length > 0 || input.sessions.some(needsYou);
  return anything ? [{ kind: 'interrupt', text: LOCKED_TEXT, link: input.interrupt?.link ?? attentionLink() }] : [];
}

type PendingSession = Pick<SessionOverview, 'waiting'> & Partial<Pick<SessionOverview, 'asks'>>;

/** 这个对话有事等你：在问你（按钮问题），或者有等你答的编号问题。桌宠姿态、锁屏那一句都按它判断。 */
export const needsYou = (s: PendingSession) => s.waiting || (s.asks?.length ?? 0) > 0;

/** 等你确认的事：待我处理的条目、在问你的对话，加上等你答的编号问题（气泡和状态行共用这个数）。 */
export const pendingCount = (input: { attention: unknown[]; sessions: PendingSession[] }) =>
  input.attention.length + input.sessions.reduce((n, s) => n + (s.waiting ? 1 : 0) + (s.asks?.length ?? 0), 0);

/**
 * 待办这边等你看的（P5 第五片）：等你确认做完没有的待办、还没了结的错过提醒。和 pendingCount 分开：
 * 「在等你：N 件事」和托盘、主窗口「待我处理」是同一个口径，并进去几处数就对不上；姿态也不因为它换成「等你」。
 */
export interface TodoPending {
  confirm: number;
  missed: number;
}

/** 从待办页的数据里数；取不到（没连上、出错）当零。 */
export const todoPending = (board: Pick<TodoBoard, 'confirm' | 'missed'> | undefined): TodoPending => ({
  confirm: board?.confirm.length ?? 0,
  missed: board?.missed.filter((m) => m.open).length ?? 0,
});

/** 气泡里的「待办：2 条等你确认，1 条错过的提醒」，点了去待办页；锁屏时不走到这里。 */
function todoLine(todos: TodoPending | undefined): BubbleLine | null {
  const parts = [todos?.confirm ? `${todos.confirm} 条等你确认` : '', todos?.missed ? `${todos.missed} 条错过的提醒` : ''].filter(Boolean);
  return parts.length > 0 ? { kind: 'attention', text: `待办：${parts.join('，')}`, link: todosLink() } : null;
}

/** 展开后每类最多列几行（其余在主窗口里看）。 */
const MAX_LINES = 3;

/** 审批的几个选项，和桌面审批卡一致（approval-card.ts）。 */
function approvalOptions(approval: NonNullable<AttentionItem['approval']>): string[] {
  return ['仅此一次', ...(approval.fingerprint ? ['本任务内同范围都允许'] : []), '拒绝'];
}

/** 主动打断：是审批就写目标、原因、选项；否则写标题和正文。 */
function interruptLine(interrupt: InterruptEvent, attention: BubbleInput['attention']): BubbleLine {
  const why = interrupt.why ? `为什么现在提醒：${interrupt.why}` : undefined;
  const questionId = interrupt.matterKey.startsWith('question:') ? interrupt.matterKey.slice('question:'.length) : null;
  const item = attention.find((a) => a.approval && ((questionId && a.approval.questionId === questionId) || (!questionId && interrupt.taskId && a.taskId === interrupt.taskId)));
  if (item?.approval) {
    const reason = item.approval.routeReason ? `协调助手转给你：${item.approval.routeReason}` : item.reason && headline(item.reason);
    return {
      kind: 'approval',
      text: `要你确认：${clip(item.approval.summary)}`,
      detail: [reason && `原因：${reason}`, why].filter(Boolean).join('\n'),
      link: taskLink(item.taskId, item.runId, item.approval.id),
      options: approvalOptions(item.approval),
    };
  }
  return { kind: 'interrupt', text: clip(`${interrupt.title}：${interrupt.body}`), ...(why ? { detail: why } : {}), link: interrupt.link };
}

/** 「有 N 件事等你确认」展开后的详情。 */
function pendingLines(input: BubbleInput): BubbleLine[] {
  const lines: BubbleLine[] = [];
  const unconfirmed = input.attention.filter((a) => a.kind === 'unconfirmed_run');
  if (unconfirmed[0]) {
    lines.push({ kind: 'error', text: `${unconfirmed.length} 次 Run 的执行状态待确认（执行器断线）`, detail: unconfirmed[0].title, link: taskLink(unconfirmed[0].taskId, unconfirmed[0].runId) });
  }
  for (const s of input.sessions.filter((x) => x.waiting).slice(0, MAX_LINES)) {
    lines.push({ kind: 'question', text: `「${s.session.title}」在问你`, ...(s.last ? { detail: clip(s.last.body, 80) } : {}), link: chatLink({ sessionId: s.session.sessionId }) });
  }
  // 等你答的编号问题（2026-12-01）：点「回复这个问题」打开那个对话并进入「正在回复 Qn」；气泡里的快速输入仍是普通输入，交给协调助手
  const asks = input.sessions.flatMap((s) => (s.asks ?? []).map((a) => ({ s, a }))).slice(0, MAX_LINES);
  for (const { s, a } of asks) {
    lines.push({ kind: 'question', text: `Q${a.id} · ${clip(a.text, 60)}`, detail: `「${s.session.title}」`, link: chatLink({ sessionId: s.session.sessionId, reply: a.id }), options: ['回复这个问题'] });
  }
  const others = input.attention.length - unconfirmed.length;
  if (others > 0) lines.push({ kind: 'attention', text: `${others} 件事等你处理`, link: attentionLink() });
  return lines;
}

/**
 * 气泡里的行：主动打断 → 没连上 → 待确认（收成一行，点开才列）→ 待办 → 免打扰（只在展开时）→ 这次快速对话的回复。
 * 什么都没有时为空：输入框就是全部内容。
 */
export function bubbleLines(input: BubbleInput, clock: (iso: string) => string): BubbleLine[] {
  if (isPrivate(input)) return privateLines(input);
  const lines: BubbleLine[] = [];
  if (input.interrupt) lines.push(interruptLine(input.interrupt, input.attention));
  if (!input.connected) lines.push({ kind: 'error', text: '本地服务没连上，任务和渠道的状态暂时看不到。', detail: '主窗口里能看到重启进度' });
  const pending = pendingCount(input);
  if (pending > 0 && !input.expanded) lines.push({ kind: 'summary', text: `有 ${pending} 件事等你确认`, detail: '点开看详情', expands: true });
  if (input.expanded) lines.push(...pendingLines(input));
  const todo = todoLine(input.todos);
  if (todo) lines.push(todo);
  if (input.expanded && input.focus?.active && input.focus.until) lines.push({ kind: 'focus', text: focusText(input.focus, clock) });
  if (input.reply) lines.push(replyLine(input.reply, !!input.replyOpen, clock));
  return lines;
}

/** 回复那一行：看过（气泡收起过）的收成一行「上一条回复 · 时刻」，点开才出全文；更早的去主窗口对话页看（P5 第五片）。 */
function replyLine(reply: NonNullable<BubbleInput['reply']>, open: boolean, clock: (iso: string) => string): BubbleLine {
  if (reply.seen && !open) return { kind: 'reply', text: `上一条回复${reply.at ? ` · ${clock(reply.at)}` : ''}`, detail: `协调助手 · ${reply.title} · 点开看全文`, opens: 'reply' };
  return { kind: 'reply', text: clip(reply.body, 240), detail: `协调助手 · ${reply.title}`, link: chatLink({ sessionId: reply.sessionId }) };
}

/** 收起气泡时提示一行留不留：只留还在等回复的那个会话的「已发给…，等协调助手回复…」（事情还没完），别的算看过了。 */
export const keepsAnswer = (s: { sessionId: string; awaiting: string | undefined }): boolean => s.awaiting === s.sessionId;

/**
 * 每个会话一份草稿（P4-22）：切会话时先存下当前会话的字，再取出新会话的；收起气泡不清草稿，发出去才清。
 * 回复也按会话放，切过去只看那个会话这次快速对话的回复，不把上一个会话的带过去。
 */
export class Drafts {
  private readonly texts = new Map<string, string>();

  /** 从 from 切到 to：存 from 的字，返回 to 的字。 */
  switch(from: string, current: string, to: string): string {
    if (from) this.set(from, current);
    return this.texts.get(to) ?? '';
  }

  set(sessionId: string, text: string): void {
    if (text.trim()) this.texts.set(sessionId, text);
    else this.texts.delete(sessionId);
  }
}
