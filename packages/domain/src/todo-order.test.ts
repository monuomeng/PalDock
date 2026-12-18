import { describe, expect, it } from 'vitest';
import { forToday, orderTodos, type OrderInput, type TodayCandidate } from './todo-order.js';

const TODAY = '2026-12-16';
const at = (d: string, hm = '18:00') => new Date(`${d}T${hm}:00`);
let seq = 0;
const todo = (id: string, over: Partial<OrderInput> = {}): OrderInput => ({
  id,
  dueAt: null,
  plannedOn: null,
  importance: 2,
  pinnedRank: null,
  dayRank: null,
  createdAt: new Date(Date.UTC(2026, 11, 1, 0, seq++)),
  ...over,
});
const ids = (items: OrderInput[]) => orderTodos(items, TODAY).map((o) => o.id);

describe('今天先做什么（P5-02）', () => {
  it('置顶最先，重算不动它；其次你排的今日次序', () => {
    const items = [
      todo('A', { dueAt: at('2026-12-16'), importance: 3 }),
      todo('B', { pinnedRank: 1 }),
      todo('C', { dayRank: 1 }),
      todo('D', { pinnedRank: 2 }),
    ];
    expect(ids(items)).toEqual(['B', 'D', 'C', 'A']);
  });

  it('「今天先做 B」只改今日次序：截止、重要性不变也排到前面', () => {
    const before = [todo('A', { dueAt: at('2026-12-16') }), todo('B')];
    expect(ids(before)).toEqual(['A', 'B']);
    expect(ids([before[0]!, { ...before[1]!, dayRank: 1 }])).toEqual(['B', 'A']);
  });

  it('三天内截止的按截止先后，排在只是重要的前面；再往后的截止不压重要的', () => {
    const items = [
      todo('far', { dueAt: at('2026-12-30') }),
      todo('important', { importance: 3 }),
      todo('tomorrow', { dueAt: at('2026-12-17') }),
      todo('overdue', { dueAt: at('2026-12-14') }),
      todo('plain'),
    ];
    expect(ids(items)).toEqual(['overdue', 'tomorrow', 'important', 'far', 'plain']);
  });

  it('都没截止：计划日早的在前，再按建的先后', () => {
    const items = [todo('late', { plannedOn: '2026-12-20' }), todo('none'), todo('today', { plannedOn: '2026-12-16' })];
    expect(ids(items)).toEqual(['today', 'late', 'none']);
  });

  it('依据只写事实，不写「紧急」', () => {
    const out = orderTodos(
      [
        todo('A', { pinnedRank: 1 }),
        todo('B', { dayRank: 2 }),
        todo('C', { dueAt: at('2026-12-14'), importance: 3 }),
        todo('D', { dueAt: at('2026-12-16'), plannedOn: '2026-12-16' }),
        todo('E', { dueAt: at('2026-12-22'), plannedOn: '2026-12-10' }),
      ],
      TODAY,
    );
    expect(out).toEqual([
      { id: 'A', reasons: ['你置顶的'] },
      { id: 'B', reasons: ['你排的今天第 2 件'] },
      { id: 'C', reasons: ['已过截止 2 天', '标了重要'] },
      { id: 'D', reasons: ['今天截止', '计划今天做'] },
      { id: 'E', reasons: ['6 天后截止', '计划日已过 6 天'] },
    ]);
    expect(out.flatMap((o) => o.reasons).some((r) => r.includes('紧急'))).toBe(false);
  });

  it('计划今天、计划日已过的排在只是重要的、远处截止的前面（监督 12-18）', () => {
    const items = [todo('far', { dueAt: at('2026-12-26') }), todo('important', { importance: 3 }), todo('planned', { plannedOn: '2026-12-16' }), todo('stale', { plannedOn: '2026-12-12' })];
    expect(ids(items)).toEqual(['stale', 'planned', 'important', 'far']);
  });

  it('延期过来的：依据写从哪天推过来', () => {
    expect(orderTodos([todo('A', { plannedOn: '2026-12-16', postponedFrom: '2026-12-15' })], TODAY)).toEqual([{ id: 'A', reasons: ['计划今天做', '从 12 月 15 日推过来的'] }]);
  });
});

describe('哪些进今天这一份（监督 12-18）', () => {
  const c = (over: Partial<TodayCandidate>): TodayCandidate => ({ status: 'todo', plannedOn: null, dueAt: null, pinnedRank: null, dayRank: null, nextRemind: null, ...over });
  it.each([
    ['待办、没计划日', c({}), true],
    ['进行中', c({ status: 'doing' }), true],
    ['计划今天', c({ plannedOn: TODAY }), true],
    ['计划日已过', c({ plannedOn: '2026-12-01' }), true],
    ['下个月才做', c({ plannedOn: '2027-01-20' }), false],
    ['以后做但置顶了', c({ plannedOn: '2027-01-20', pinnedRank: 1 }), true],
    ['以后做但今天排过', c({ plannedOn: '2027-01-20', dayRank: 2 }), true],
    ['以后做但今天截止', c({ plannedOn: '2027-01-20', dueAt: at(TODAY) }), true],
    ['以后做但已过截止', c({ plannedOn: '2027-01-20', dueAt: at('2026-12-10') }), true],
    ['以后做，截止明天', c({ plannedOn: '2027-01-20', dueAt: at('2026-12-17') }), false],
    ['延期到今天', c({ status: 'postponed', plannedOn: TODAY }), true],
    ['延期到明天', c({ status: 'postponed', plannedOn: '2026-12-17' }), false],
    ['暂缓（没计划日）', c({ status: 'postponed' }), false],
    ['等你确认', c({ status: 'waiting_confirm' }), false],
    ['等别人', c({ status: 'waiting_others' }), false],
    ['完成', c({ status: 'done' }), false],
    // 没计划日的按下次提醒算（监督复审 3d3b85e 第 C 条）
    ['没计划日，今晚提醒', c({ nextRemind: at(TODAY, '20:00') }), true],
    ['没计划日，下周一提醒', c({ nextRemind: at('2026-12-21', '09:00') }), false],
    ['没计划日，月底提醒但置顶了', c({ nextRemind: at('2026-12-31', '09:00'), pinnedRank: 1 }), true],
    ['没计划日，下周提醒但今天截止', c({ nextRemind: at('2026-12-21', '09:00'), dueAt: at(TODAY) }), true],
    ['计划日今天，提醒在以后（以计划日为准）', c({ plannedOn: TODAY, nextRemind: at('2026-12-21', '09:00') }), true],
  ])('%s', (_name, t, want) => expect(forToday(t, TODAY)).toBe(want));

  it('没计划日、下次提醒在今天的按计划今天排，依据写几点提醒', () => {
    const items = [todo('important', { importance: 3 }), todo('call', { nextRemind: at(TODAY, '20:00') }), todo('plain')];
    expect(orderTodos(items, TODAY)).toEqual([
      { id: 'call', reasons: ['今天 20:00 提醒'] },
      { id: 'important', reasons: ['标了重要'] },
      { id: 'plain', reasons: [] },
    ]);
  });
});
