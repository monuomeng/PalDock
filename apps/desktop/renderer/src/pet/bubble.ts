import type { AttentionItem, EphemeralEvent, FocusView, SessionOverview } from '@paldock/contracts';
import { clip, focusText } from '../format.js';
import { attentionLink, chatLink, taskLink } from '../router.js';

/**
 * 桌宠气泡的内容（P4-04）。只列要紧的几行，每行能点的都带着回到原处的地址；气泡里不放批准按钮，
 * 批不批在原对话里定（0.3.8）。
 */
/** 主进程转来的主动打断，带着算好的地址（和系统通知点开去同一处，见 apps/desktop/src/notifications.ts）。 */
export type InterruptEvent = Extract<EphemeralEvent, { type: 'delivery.interrupt' }> & { link: string };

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
  focus: Pick<FocusView, 'active' | 'until' | 'mode' | 'exceptions'> | undefined;
  /** 刚刚主动打断的那件事；锁屏时（sensitive）不露正文。 */
  interrupt?: InterruptEvent | undefined;
  /** 现在锁着屏（主进程按系统锁屏事件推过来）。 */
  locked?: boolean;
  /** 选中会话里协调助手的最新回复。 */
  reply?: { sessionId: string; title: string; body: string } | undefined;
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
  const anything = input.interrupt || input.attention.length > 0 || input.sessions.some((s) => s.waiting);
  return anything ? [{ kind: 'interrupt', text: LOCKED_TEXT, link: input.interrupt?.link ?? attentionLink() }] : [];
}

export function bubbleLines(input: BubbleInput, clock: (iso: string) => string): BubbleLine[] {
  if (isPrivate(input)) return privateLines(input);
  const lines: BubbleLine[] = [];
  const { interrupt } = input;
  if (interrupt) {
    lines.push({
      kind: 'interrupt',
      text: clip(`${interrupt.title}：${interrupt.body}`),
      ...(interrupt.why ? { detail: `为什么现在提醒：${interrupt.why}` } : {}),
      link: interrupt.link,
    });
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
  if (others > 0) lines.push({ kind: 'attention', text: `${others} 件事等你处理`, link: attentionLink() });
  if (input.focus?.active && input.focus.until) {
    lines.push({ kind: 'focus', text: focusText(input.focus, clock) });
  }
  if (input.reply) lines.push({ kind: 'reply', text: clip(input.reply.body, 240), detail: `协调助手 · ${input.reply.title}`, link: chatLink({ sessionId: input.reply.sessionId }) });
  return lines;
}
