import { h } from './dom.js';
import { atBottom } from './scroll-anchor.js';

/**
 * 看历史时来了新消息（AU-01）：不跳，发言流底部出「有 N 条新消息」，点了才到底；自己翻回底部也收起。
 * 停在底部时照旧自动跟随（任务群、对话页各自滚到底，这里不管）。
 * 「新」= 发言时间（data-at）晚于你最后一次停在底部时看到的最新那条；整页重绘会换掉发言流，所以记在模块里、按流的 key 存。
 */
const seenUpTo = new Map<string, string>();

/** 发言流里最新一条的时间（data-at 是 ISO 时间，按字符串比）。 */
function latestAt(stream: Element): string {
  let latest = '';
  for (const el of stream.children) {
    const at = (el as HTMLElement).dataset.at;
    if (at && at > latest) latest = at;
  }
  return latest;
}

/** 晚于 since 的发言条数（纯函数，单测用）。 */
export function countNewer(ats: readonly (string | undefined)[], since: string): number {
  return ats.filter((at) => at !== undefined && at > since).length;
}

/**
 * 新画的发言流 stream 换上之前调用；old 是页面上还在的旧发言流（第一次打开时没有）。
 * key 区分不同的流（任务群用任务编号，对话用会话编号）。
 */
export function newMessagesHint(stream: HTMLElement, key: string, old: HTMLElement | null): void {
  const following = !old || atBottom(old);
  if (following) seenUpTo.set(key, latestAt(stream));
  else {
    const since = seenUpTo.get(key) ?? latestAt(old);
    const count = countNewer([...stream.children].map((el) => (el as HTMLElement).dataset.at), since);
    if (count > 0) stream.append(pill(stream, key, count));
  }
  stream.addEventListener(
    'scroll',
    () => {
      if (!atBottom(stream)) return;
      seenUpTo.set(key, latestAt(stream));
      stream.querySelector(':scope > .new-messages')?.remove();
    },
    { passive: true },
  );
}

function pill(stream: HTMLElement, key: string, count: number): HTMLElement {
  return h(
    'button',
    {
      type: 'button',
      class: 'new-messages',
      'data-e2e': 'new-messages',
      'aria-live': 'polite',
      onclick: () => {
        seenUpTo.set(key, latestAt(stream));
        stream.querySelector(':scope > .new-messages')?.remove();
        stream.scrollTo({ top: Number.MAX_SAFE_INTEGER });
      },
    },
    `有 ${count} 条新消息 ↓`,
  );
}
