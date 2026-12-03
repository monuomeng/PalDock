import type { ApprovalRecord, AttentionItem } from '@paldock/contracts';

/**
 * 同一次 Run 短时间内的审批（同一组）合成一条：取组里第一条作为条目，带上整组。其余条目原样。
 */
export function grouped(items: readonly AttentionItem[]): [AttentionItem, ApprovalRecord[]][] {
  const groups = new Map<string, ApprovalRecord[]>();
  for (const item of items) {
    const g = item.approval?.groupId;
    if (!g || !item.approval) continue;
    const list = groups.get(g);
    if (list) list.push(item.approval);
    else groups.set(g, [item.approval]);
  }
  const seen = new Set<string>();
  const out: [AttentionItem, ApprovalRecord[]][] = [];
  for (const item of items) {
    const g = item.approval?.groupId;
    if (g && groups.get(g)!.length > 1) {
      if (seen.has(g)) continue;
      seen.add(g);
      out.push([item, groups.get(g)!]);
    } else out.push([item, []]);
  }
  return out;
}

/** 一个项目（或全部）的数字：等你几件、其中卡住几件；通知另算。两个数加起来就是右边的卡片数。 */
export interface DirCounts {
  wait: number;
  stuck: number;
  notices: number;
}

/** 按卡片数（同一组审批合成一张卡）。 */
export function countCards(cards: readonly [AttentionItem, ApprovalRecord[]][]): DirCounts {
  const notices = cards.filter(([i]) => i.kind === 'notice').length;
  return { wait: cards.length - notices, stuck: cards.filter(([i]) => i.stuck).length, notices };
}

/** 目录排序：等你多的在前，只有通知的其次，都没有的在后。 */
export const dirOrder = (a: DirCounts, b: DirCounts) => b.wait - a.wait || Number(b.notices > 0) - Number(a.notices > 0);

