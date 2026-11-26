import type { AttentionItem, EphemeralEvent, FocusView, SessionOverview } from '@paldock/contracts';
import { chatLink, taskLink } from '../router.js';

/**
 * 桌宠气泡的内容（P4-04）。只列要紧的几行，每行能点的都带着回到原处的地址；气泡里不放批准按钮，
 * 批不批在原对话里定（0.3.8）。
 */
export type InterruptEvent = Extract<EphemeralEvent, { type: 'delivery.interrupt' }>;

export interface BubbleLine {
  kind: 'interrupt' | 'error' | 'question' | 'attention' | 'focus' | 'reply';
  text: string;
  /** 第二行小字：为什么现在提醒、回复的会话之类。 */
  detail?: string;
  /** 点了打开主窗口的哪里（# 开头）。 */
  link?: string;
}

export interface BubbleInput {
  connected: boolean;
  attention: Pick<AttentionItem, 'kind' | 'taskId' | 'runId' | 'title'>[];
  sessions: Pick<SessionOverview, 'session' | 'waiting' | 'last'>[];
  focus: Pick<FocusView, 'active' | 'until' | 'mode'> | undefined;
  /** 刚刚主动打断的那件事；锁屏时（sensitive）不露正文。 */
  interrupt?: InterruptEvent | undefined;
  /** 选中会话里协调助手的最新回复。 */
  reply?: { sessionId: string; title: string; body: string } | undefined;
}

export const LOCKED_TEXT = 'PalDock 有一件事需要你';

/** 打断点开去哪：原对话 → 任务 → 「待我处理」（和系统通知一致）。 */
export const interruptHash = (e: Pick<InterruptEvent, 'sessionId' | 'taskId'>) =>
  e.sessionId ? chatLink({ sessionId: e.sessionId }) : e.taskId ? taskLink(e.taskId) : '#/attention';

const clip = (text: string, max = 140) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function bubbleLines(input: BubbleInput, clock: (iso: string) => string): BubbleLine[] {
  const lines: BubbleLine[] = [];
  const { interrupt } = input;
  if (interrupt) {
    lines.push(
      interrupt.sensitive
        ? { kind: 'interrupt', text: LOCKED_TEXT, link: interruptHash(interrupt) }
        : { kind: 'interrupt', text: clip(`${interrupt.title}：${interrupt.body}`), ...(interrupt.why ? { detail: `为什么现在提醒：${interrupt.why}` } : {}), link: interruptHash(interrupt) },
    );
  }
  if (!input.connected) lines.push({ kind: 'error', text: '本地服务没连上，任务和渠道的状态暂时看不到。', detail: '主窗口里能看到重启进度' });
  const unconfirmed = input.attention.filter((a) => a.kind === 'unconfirmed_run');
  if (unconfirmed[0]) {
    lines.push({ kind: 'error', text: `${unconfirmed.length} 次 Run 的执行状态待确认（执行器断线）`, detail: unconfirmed[0].title, link: taskLink(unconfirmed[0].taskId, unconfirmed[0].runId) });
  }
  for (const s of input.sessions.filter((x) => x.waiting).slice(0, 3)) {
    lines.push({ kind: 'question', text: `「${s.session.title}」在问你`, ...(s.last ? { detail: clip(s.last.body, 80) } : {}), link: chatLink({ sessionId: s.session.sessionId }) });
  }
  const others = input.attention.length - unconfirmed.length;
  if (others > 0) lines.push({ kind: 'attention', text: `${others} 件事等你处理`, link: '#/attention' });
  if (input.focus?.active && input.focus.until) {
    lines.push({ kind: 'focus', text: `免打扰到 ${clock(input.focus.until)}${input.focus.mode === 'silent' ? '（完全静音）' : ''}` });
  }
  if (input.reply) lines.push({ kind: 'reply', text: clip(input.reply.body, 240), detail: `协调助手 · ${input.reply.title}`, link: chatLink({ sessionId: input.reply.sessionId }) });
  return lines;
}
