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


/** 右边顶上的筛选（AU-18 稿 v2-a）：按你要做的事分，只列有的类别。 */
export type AttentionFilter = 'approval' | 'user_action' | 'judgement' | 'stuck' | 'review' | 'preflight' | 'plan' | 'kickoff' | 'unconfirmed' | 'notice';
export const FILTER_LABEL: Record<AttentionFilter, string> = {
  approval: '审批',
  user_action: '需要你做',
  judgement: '等你判定',
  stuck: '未达成和卡住',
  review: '待命中',
  preflight: '开工预检',
  plan: '计划待确认',
  kickoff: '开工会等你答',
  unconfirmed: '执行状态待确认',
  notice: '通知',
};
const FILTER_ORDER = Object.keys(FILTER_LABEL) as AttentionFilter[];

/** 一条属于哪个筛选：阻塞和交给你决定的步骤都算「未达成和卡住」；开工预检查出问题、还没选的计划单算。 */
export function filterOf(item: AttentionItem): AttentionFilter {
  switch (item.kind) {
    case 'blocked':
      return 'stuck';
    case 'review':
      return item.stuck ? 'stuck' : 'review';
    case 'plan':
      return item.plan?.preflight?.status === 'issues' && !item.plan.preflight.choice ? 'preflight' : 'plan';
    case 'unconfirmed_run':
      return 'unconfirmed';
    default:
      return item.kind;
  }
}

/** 每个筛选几张卡，按固定顺序，只留有的。 */
export function filterCounts(cards: readonly [AttentionItem, ApprovalRecord[]][]): [AttentionFilter, number][] {
  const n = new Map<AttentionFilter, number>();
  for (const [item] of cards) n.set(filterOf(item), (n.get(filterOf(item)) ?? 0) + 1);
  return FILTER_ORDER.filter((f) => n.has(f)).map((f) => [f, n.get(f)!]);
}

/**
 * 右边卡片的顺序：等你的在前、通知在最后；等你的里面审批最前（会过期，先过期的在前），其余按等的时间从新到旧。
 * 同一组审批按代表这一组的那条排。
 */
export function cardOrder([a]: readonly [AttentionItem, readonly ApprovalRecord[]], [b]: readonly [AttentionItem, readonly ApprovalRecord[]]): number {
  const rank = (i: AttentionItem) => (i.kind === 'notice' ? 2 : i.kind === 'approval' ? 0 : 1);
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (a.kind === 'approval' && a.approval && b.approval) return a.approval.expiresAt.localeCompare(b.approval.expiresAt);
  return b.since.localeCompare(a.since);
}
