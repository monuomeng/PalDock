import type { ApprovalRecord, AttentionItem } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { cardOrder, countCards, dirOrder, filterCounts, filterOf, grouped } from './attention-counts.js';

const item = (kind: AttentionItem['kind'], extra: Partial<AttentionItem> = {}): AttentionItem => ({ kind, itemId: `${kind}-${Math.random()}`, taskId: 't', runId: null, title: kind, reason: null, since: '2026-12-03T00:00:00Z', read: false, workspaceId: 'w1', stuck: false, subtaskId: null, ...extra });
const approval = (id: string, groupId: string | null) => ({ id, groupId }) as ApprovalRecord;

describe('待我处理目录的数字（AU-18）', () => {
  it('等你几件、卡住几件、几条通知；同一组审批算一张卡；等你加通知等于卡片数', () => {
    const items = [
      item('approval', { approval: approval('a1', 'g') }),
      item('approval', { approval: approval('a2', 'g') }),
      item('approval', { approval: approval('a3', null) }),
      item('review', { stuck: true }),
      item('blocked', { stuck: true }),
      item('plan'),
      item('unconfirmed_run'),
      item('notice'),
      item('notice'),
    ];
    const cards = grouped(items);
    const counts = countCards(cards);
    expect(counts).toEqual({ wait: 6, stuck: 2, notices: 2 });
    expect(counts.wait + counts.notices).toBe(cards.length);
  });

  it('排序：等你多的在前，只有通知的其次，都没有的最后', () => {
    const rows = [
      { name: '没事', c: { wait: 0, stuck: 0, notices: 0 } },
      { name: '只有通知', c: { wait: 0, stuck: 0, notices: 3 } },
      { name: '等你 1', c: { wait: 1, stuck: 0, notices: 0 } },
      { name: '等你 4', c: { wait: 4, stuck: 1, notices: 0 } },
    ];
    expect(rows.sort((a, b) => dirOrder(a.c, b.c)).map((r) => r.name)).toEqual(['等你 4', '等你 1', '只有通知', '没事']);
  });

  it('筛选（稿 v2-a）：阻塞和交给你决定的算一类；开工预检查出问题、还没选的计划单算；只列有的类别，同一组审批算一张', () => {
    const plan = (preflight: unknown) => ({ revision: 1, version: 1, steps: 2, sessionId: null, conversation: null, canShare: false, preflight }) as NonNullable<AttentionItem['plan']>;
    expect(filterOf(item('review', { stuck: true }))).toBe('stuck');
    expect(filterOf(item('review'))).toBe('review');
    expect(filterOf(item('plan', { plan: plan({ status: 'issues', choice: null }) }))).toBe('preflight');
    expect(filterOf(item('plan', { plan: plan({ status: 'issues', choice: 'ignore' }) }))).toBe('plan');
    const cards = grouped([item('approval', { approval: approval('a1', 'g') }), item('approval', { approval: approval('a2', 'g') }), item('blocked', { stuck: true }), item('review', { stuck: true }), item('notice')]);
    expect(filterCounts(cards)).toEqual([['approval', 1], ['stuck', 2], ['notice', 1]]);
  });

  it('卡片顺序：审批最前（先过期的在前），其余等你的按等的时间从新到旧，通知最后', () => {
    const at = (h: number) => `2026-12-03T${String(h).padStart(2, '0')}:00:00Z`;
    const appr = (id: string, expiresAt: string) => item('approval', { itemId: id, since: at(1), approval: { id, groupId: null, expiresAt } as ApprovalRecord });
    const items = [
      item('notice', { itemId: 'n', since: at(9) }),
      item('blocked', { itemId: 'old', since: at(2) }),
      appr('late', at(12)),
      item('plan', { itemId: 'new', since: at(8) }),
      appr('soon', at(10)),
      item('review', { itemId: 'mid', since: at(5) }),
    ];
    expect(grouped(items).sort(cardOrder).map(([i]) => i.itemId)).toEqual(['soon', 'late', 'new', 'mid', 'old', 'n']);
  });
});
