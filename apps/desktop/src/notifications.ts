import type { EphemeralEvent } from '@paldock/contracts';

export type InterruptEvent = Extract<EphemeralEvent, { type: 'delivery.interrupt' }>;

/** 锁屏时系统通知只写这一句，不露正文（P4-02）。 */
export const LOCKED_BODY = 'PalDock 有一件事需要你';

/** 点开通知去哪：发起它的对话（「需要你做」卡片带上卡片，打开后定位到它）→ 任务详情 → 「待我处理」。 */
export function interruptLink(event: Pick<InterruptEvent, 'sessionId' | 'taskId'> & Partial<Pick<InterruptEvent, 'matterKey'>>): string {
  const action = event.matterKey?.startsWith('action:') ? event.matterKey.slice('action:'.length) : null;
  if (event.sessionId) return `#/chat?session=${encodeURIComponent(event.sessionId)}${action ? `&action=${encodeURIComponent(action)}` : ''}`;
  if (event.taskId) return `#/task/${encodeURIComponent(event.taskId)}`;
  return '#/attention';
}

/** 系统通知的标题和正文；正文末尾带一行「为什么现在提醒」。 */
export function notificationOf(event: InterruptEvent): { title: string; body: string } {
  if (event.sensitive) return { title: 'PalDock', body: LOCKED_BODY };
  return { title: event.title, body: event.why ? `${event.body}\n为什么现在提醒：${event.why}` : event.body };
}

/** 窗口在前台（你正看着 PalDock）时不弹系统通知，事项已经在会话和「待我处理」里了。 */
export const shouldNotify = (windowFocused: boolean) => !windowFocused;

/**
 * 已经弹到眼前（桌宠气泡或系统通知）之后要不要回报给服务算进每日上限（P5 第四片）：只报普通消息，
 * 锁屏时弹的（sensitive，看不见正文）不报。窗口在前台、没弹出来的根本走不到这里。
 */
export const shouldReportShown = (event: Pick<InterruptEvent, 'ordinary' | 'sensitive'>) => !!event.ordinary && !event.sensitive;
