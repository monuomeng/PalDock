import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { advanceOf, cnNumber, dueFire, localMinute, nextFire, nowText, parseAdvance, parseLocalMinute, parseWhen, recurrenceProblem, recurrenceText, rezoned, whenText, type Recurrence } from './todo-time.js';

// 时间都按本机时区算：用例钉在一个没有夏令时的时区，夏令时那几条单独换时区
const savedTz = process.env.TZ;
const useTz = (tz: string) => {
  process.env.TZ = tz;
};
beforeAll(() => useTz('Asia/Shanghai'));
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

const pad = (n: number) => String(n).padStart(2, '0');
const show = (d: Date | null) => (d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` : null);
/** 本机时间（按当前 TZ）。 */
const local = (s: string) => {
  const [date, time = '00:00'] = s.split(' ') as [string, string?];
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const [h, min] = time.split(':').map(Number) as [number, number];
  return new Date(y, m - 1, d, h, min);
};
/** 2026-12-16 是周三。 */
const NOW = '2026-12-16 10:00';

/** 解析结果写成一个字符串，表里好对照。 */
function parsed(text: string, now = NOW): string | null {
  const r = parseWhen(text, local(now));
  if (r === null || r === 'ambiguous') return r;
  if (r.when.kind === 'recurring') return recurrenceText(r.when.rule);
  return show(r.when.at) + (r.when.dayOnly ? '（只说了天）' : '');
}

describe('中文数字', () => {
  it.each([
    ['7', 7],
    ['十', 10],
    ['十二', 12],
    ['二十', 20],
    ['三十一', 31],
    ['两', 2],
    ['二十二十', NaN],
    ['百', NaN],
  ])('%s → %s', (text, n) => expect(cnNumber(text)).toBe(n));
});

describe('时间说法（P5-01，宿主认的）', () => {
  it.each([
    // 某天，没说几点 → 09:00
    ['明天交报告', '2026-12-17 09:00（只说了天）'],
    ['后天', '2026-12-18 09:00（只说了天）'],
    ['大后天', '2026-12-19 09:00（只说了天）'],
    ['周四复诊', '2026-12-17 09:00（只说了天）'],
    ['星期一开会', '2026-12-21 09:00（只说了天）'],
    ['下周一', '2026-12-21 09:00（只说了天）'],
    ['下个礼拜三', '2026-12-23 09:00（只说了天）'],
    ['这周五', '2026-12-18 09:00（只说了天）'],
    ['三天后', '2026-12-19 09:00（只说了天）'],
    ['3天以后', '2026-12-19 09:00（只说了天）'],
    ['月底', '2026-12-31 09:00（只说了天）'],
    ['20号', '2026-12-20 09:00（只说了天）'],
    ['5号', '2027-01-05 09:00（只说了天）'],
    ['1月3日', '2027-01-03 09:00（只说了天）'],
    ['十二月二十日', '2026-12-20 09:00（只说了天）'],
    // 时段、钟点
    ['明早', '2026-12-17 09:00'],
    ['今晚', '2026-12-16 20:00'],
    ['明晚八点', '2026-12-17 20:00'],
    ['明天下午三点', '2026-12-17 15:00'],
    ['明天下午三点半', '2026-12-17 15:30'],
    ['明天上午十点十五分', '2026-12-17 10:15'],
    ['周五中午', '2026-12-18 12:00'],
    ['下午', '2026-12-16 15:00'],
    ['14:30', '2026-12-16 14:30'],
    ['14：30', '2026-12-16 14:30'],
    ['09:30', '2026-12-17 09:30'],
    ['明天9:30', '2026-12-17 09:30'],
    ['明天八点', '2026-12-17 08:00'],
    ['明天 下午 3点', '2026-12-17 15:00'],
    ['十一点钟', '2026-12-16 11:00'],
    ['中午一点', '2026-12-16 13:00'],
    ['下午一点', '2026-12-16 13:00'],
    ['凌晨三点', '2026-12-17 03:00'],
    // 相对
    ['两小时后', '2026-12-16 12:00'],
    ['半小时后', '2026-12-16 10:30'],
    ['一个半小时后', '2026-12-16 11:30'],
    ['二十分钟后', '2026-12-16 10:20'],
    // 周期
    ['每天晚上九点', '每天 21:00'],
    ['每个工作日', '每个工作日 09:00'],
    ['工作日早上八点半', '每个工作日 08:30'],
    ['每周四', '每周四 09:00'],
    ['每星期日晚上', '每周日 20:00'],
    ['每月5号', '每月 5 号 09:00'],
    ['每个月三十一号', '每月 31 号 09:00'],
  ])('「%s」→ %s', (text, want) => expect(parsed(text)).toBe(want));

  it.each([
    // 大概的时间不猜
    '下周五前后',
    '过阵子',
    '有空的时候',
    '周四之前',
    '回头再说',
    // 分不清上下午
    '三点',
    '明天两点',
    // 10:00 说的：上午那次已过、晚上那次还没到
    '9:30',
    '八点',
    '明天一点',
    '周一一点',
    // 已经过去的时刻
    '今天上午九点',
    '今早',
    // 今天就是周三：说「周三」是今天还是下周
    '周三',
    // 两个时间说法
    '明天或者后天',
    '周四下午三点和周五上午',
    // 这周一已经过了
    '这周一',
    // 说不清的时段、钟点
    '凌晨',
    '晚上十二点',
    '上午十二点',
    '25:00',
    // 不存在的日子
    '2月30日',
    '三十二号',
    '半个半小时后',
    '每个月三十二号',
  ])('「%s」认不准，不猜', (text) => expect(parsed(text)).toBe('ambiguous'));

  it.each(['记一下：汇报写短一点', '买牛奶', '3号楼的钥匙在前台', '每天都要喝水'])('「%s」没有时间说法', (text) => {
    // 「每天都要喝水」：周期词后面没有钟点也算每天 09:00，这里只确认前三条
    if (text === '每天都要喝水') expect(parsed(text)).toBe('每天 09:00');
    else expect(parsed(text)).toBeNull();
  });

  it('时间说法在原文里的位置（取标题时去掉）', () => {
    const r = parseWhen('提醒我明天下午三点交报告', local(NOW));
    expect(r).not.toBe('ambiguous');
    expect(r).not.toBeNull();
    const m = r as Exclude<typeof r, 'ambiguous' | null>;
    expect('提醒我明天下午三点交报告'.slice(m.start, m.end)).toBe('明天下午三点');
  });

  it('跨年、月底那天已经过了九点：月底不猜', () => {
    expect(parsed('明天', '2026-12-31 22:00')).toBe('2027-01-01 09:00（只说了天）');
    expect(parsed('月底', '2026-12-31 10:00')).toBe('ambiguous');
  });
});

describe('提前几天', () => {
  it.each([
    ['周四复诊提前一天提醒我', 1],
    ['提前3天', 3],
    ['前一天提醒', 1],
    ['提前三十一天', null],
    ['周四复诊', null],
  ])('「%s」→ %s', (text, days) => expect(parseAdvance(text)?.days ?? null).toBe(days));

  it('提前一天 = 前一天 09:00', () => {
    expect(show(advanceOf(local('2026-12-17 15:00'), 1))).toBe('2026-12-16 09:00');
  });
});

describe('周期的下一次（P5-03）', () => {
  const rule = (r: Partial<Recurrence> & Pick<Recurrence, 'every'>): Recurrence => ({ at: '09:00', ...r });
  it.each([
    ['每天，今天的还没到', rule({ every: 'day' }), '2026-12-16 08:00', '2026-12-16 09:00'],
    ['每天，今天的过了', rule({ every: 'day' }), '2026-12-16 09:00', '2026-12-17 09:00'],
    ['工作日，周五之后跳到周一', rule({ every: 'workday' }), '2026-12-18 10:00', '2026-12-21 09:00'],
    ['每周四', rule({ every: 'week', weekday: 4 }), '2026-12-16 10:00', '2026-12-17 09:00'],
    ['每周日', rule({ every: 'week', weekday: 7 }), '2026-12-16 10:00', '2026-12-20 09:00'],
    ['每月 5 号', rule({ every: 'month', monthday: 5 }), '2026-12-16 10:00', '2027-01-05 09:00'],
    ['每月 31 号，2 月按最后一天', rule({ every: 'month', monthday: 31 }), '2027-01-31 10:00', '2027-02-28 09:00'],
    ['每月 31 号，4 月是 30 号', rule({ every: 'month', monthday: 31 }), '2027-03-31 10:00', '2027-04-30 09:00'],
    ['每月 30 号，闰年 2 月 29 号', rule({ every: 'month', monthday: 30 }), '2028-01-30 10:00', '2028-02-29 09:00'],
    ['每月 31 号，12 月照常 31 号', rule({ every: 'month', monthday: 31 }), '2026-12-16 10:00', '2026-12-31 09:00'],
  ])('%s', (_name, r, after, want) => expect(show(nextFire(r, local(after)))).toBe(want));

  it('生效时段：开始前从开始那天算，过了结束那天不再响', () => {
    expect(show(nextFire(rule({ every: 'day' }), local('2026-12-16 10:00'), '2026-12-20'))).toBe('2026-12-20 09:00');
    expect(nextFire(rule({ every: 'day' }), local('2026-12-16 10:00'), null, '2026-12-16')).toBeNull();
    expect(show(nextFire(rule({ every: 'day' }), local('2026-12-16 10:00'), null, '2026-12-17'))).toBe('2026-12-17 09:00');
  });
});

describe('到点和补触发（P5-03）', () => {
  const daily = { kind: 'recurring' as const, rule: { every: 'day' as const, at: '09:00' }, activeFrom: null, activeTo: null };

  it('没到点：不响', () => {
    expect(dueFire({ ...daily, nextFireAt: local('2026-12-16 09:00') }, local('2026-12-16 08:59'))).toEqual({ fire: null, missed: false, latest: null, next: local('2026-12-16 09:00') });
  });

  it('到点：响这一次，下一次是明天', () => {
    const r = dueFire({ ...daily, nextFireAt: local('2026-12-16 09:00') }, local('2026-12-16 09:00'));
    expect([show(r.fire), r.missed, show(r.next)]).toEqual(['2026-12-16 09:00', false, '2026-12-17 09:00']);
  });

  it('关机三天：只补最近一次（12 小时以内）', () => {
    const r = dueFire({ ...daily, nextFireAt: local('2026-12-13 09:00') }, local('2026-12-16 10:00'));
    expect([show(r.fire), r.missed, show(r.next)]).toEqual(['2026-12-16 09:00', false, '2026-12-17 09:00']);
  });

  it('错过超过 12 小时：不单独响，记错过（进错过事项汇总）', () => {
    const once = { kind: 'once' as const, rule: null, activeFrom: null, activeTo: null };
    expect(dueFire({ ...once, nextFireAt: local('2026-12-15 21:59') }, local('2026-12-16 10:00'))).toEqual({ fire: null, missed: true, latest: local('2026-12-15 21:59'), next: null });
    const r = dueFire({ ...once, nextFireAt: local('2026-12-15 22:00') }, local('2026-12-16 10:00'));
    expect([show(r.fire), r.missed, r.next]).toEqual(['2026-12-15 22:00', false, null]);
  });

  it('周期的错过超过 12 小时：记错过，下一次照常', () => {
    const r = dueFire({ ...daily, nextFireAt: local('2026-12-15 09:00') }, local('2026-12-16 08:00'));
    expect([r.fire, r.missed, show(r.next)]).toEqual([null, true, '2026-12-16 09:00']);
  });

  it('重启以后同一时刻不重响：响过以后 next 在 now 之后', () => {
    const now = local('2026-12-16 09:00');
    const first = dueFire({ ...daily, nextFireAt: local('2026-12-16 09:00') }, now);
    expect(dueFire({ ...daily, nextFireAt: first.next }, now).fire).toBeNull();
  });
});

describe('夏令时和换时区', () => {
  afterAll(() => useTz('Asia/Shanghai'));

  it('跳过的 02:30 挪到 03:00；重复的 01:30 只响第一次', () => {
    useTz('America/New_York');
    // 2027-03-14 02:00 跳到 03:00；2027-11-07 02:00 回到 01:00
    const at0230 = { every: 'day' as const, at: '02:30' };
    expect(show(nextFire(at0230, local('2027-03-13 12:00')))).toBe('2027-03-14 03:00');
    expect(show(nextFire(at0230, local('2027-03-14 12:00')))).toBe('2027-03-15 02:30');
    const at0130 = { every: 'day' as const, at: '01:30' };
    const first = nextFire(at0130, local('2027-11-06 12:00'))!;
    expect(show(first)).toBe('2027-11-07 01:30');
    // 第一次 01:30 响过以后，下一次是明天，不是一小时后那个 01:30
    expect(show(nextFire(at0130, first))).toBe('2027-11-08 01:30');
    expect(dueFire({ kind: 'recurring', rule: at0130, activeFrom: null, activeTo: null, nextFireAt: nextFire(at0130, first) }, new Date(first.getTime() + 3600_000)).fire).toBeNull();
  });

  it('换时区：周期按新时区的当地钟点算', () => {
    useTz('Asia/Shanghai');
    const rule = { every: 'day' as const, at: '09:00' };
    const after = new Date('2026-12-16T02:00:00Z'); // 上海 10:00，东京 11:00
    expect(nextFire(rule, after)!.toISOString()).toBe('2026-12-17T01:00:00.000Z');
    useTz('Asia/Tokyo');
    expect(nextFire(rule, after)!.toISOString()).toBe('2026-12-17T00:00:00.000Z');
  });

  it('换时区以后重算存着的下一次：哪一天不变，钟点按新时区；没换原样', () => {
    const rezone = (from: string, to: string, rule: Recurrence, next: string) => {
      useTz(from);
      const stored = local(next);
      expect(rezoned(rule, stored)).toBe(stored);
      useTz(to);
      return show(rezoned(rule, stored));
    };
    const daily = { every: 'day' as const, at: '09:00' };
    const weekly = { every: 'week' as const, at: '21:30', weekday: 4 };
    expect(rezone('Asia/Shanghai', 'America/Los_Angeles', daily, '2026-12-18 09:00')).toBe('2026-12-18 09:00');
    expect(rezone('America/Los_Angeles', 'Asia/Shanghai', daily, '2026-12-18 09:00')).toBe('2026-12-18 09:00');
    expect(rezone('Asia/Shanghai', 'America/Los_Angeles', weekly, '2026-12-17 21:30')).toBe('2026-12-17 21:30');
    expect(rezone('Pacific/Auckland', 'Pacific/Honolulu', daily, '2026-12-18 09:00')).toBe('2026-12-18 09:00');
    expect(rezone('Pacific/Honolulu', 'Pacific/Auckland', weekly, '2026-12-17 21:30')).toBe('2026-12-17 21:30');
    expect(rezone('Asia/Kolkata', 'Europe/London', { every: 'month', at: '00:00', monthday: 31 }, '2027-02-28 00:00')).toBe('2027-02-28 00:00');
    // 夏令时跳过的 02:30 存的是 03:00：没换时区不动
    expect(rezone('America/New_York', 'Asia/Shanghai', { every: 'day', at: '02:30' }, '2027-03-14 03:00')).toBe('2027-03-14 02:30');
  });
});

describe('回执里的写法', () => {
  it('绝对日期加星期；跨年带年份', () => {
    expect(whenText(local('2026-12-17 09:00'), local(NOW))).toBe('12 月 17 日（周四）09:00');
    expect(whenText(local('2027-01-05 20:30'), local(NOW))).toBe('2027 年 1 月 5 日（周二）20:30');
  });
  it('周期', () => {
    expect(recurrenceText({ every: 'workday', at: '08:30' })).toBe('每个工作日 08:30');
    expect(recurrenceText({ every: 'week', weekday: 7, at: '20:00' })).toBe('每周日 20:00');
  });
});

describe('本机时间的写法（待办工具用）', () => {
  afterAll(() => useTz('Asia/Shanghai'));

  it('读写「YYYY-MM-DD HH:MM」；写法不对、没有这一天的不认', () => {
    useTz('Asia/Shanghai');
    expect(localMinute(parseLocalMinute('2026-12-18 14:30')!)).toBe('2026-12-18 14:30');
    expect(parseLocalMinute('2026-12-18 14:30')!.toISOString()).toBe('2026-12-18T06:30:00.000Z');
    for (const bad of ['2026-12-18T14:30', '2026-12-18 14:30+08:00', '2026-02-30 09:00', '2026-12-18 24:00', '2026-12-18', '明天 9:00']) expect(parseLocalMinute(bad)).toBeNull();
    expect(nowText(parseLocalMinute('2026-12-18 14:30')!)).toBe('2026-12-18（周五）14:30，本机时间');
  });

  it('夏令时：跳过的 02:30 推到 03:00，重复的 01:30 是第一次', () => {
    useTz('America/New_York');
    expect(localMinute(parseLocalMinute('2027-03-14 02:30')!)).toBe('2027-03-14 03:00');
    expect(parseLocalMinute('2027-11-07 01:30')!.toISOString()).toBe('2027-11-07T05:30:00.000Z');
  });
});

describe('周期规则校验（工具交来的）', () => {
  it.each([
    [{ every: 'day', at: '08:00' }, null],
    [{ every: 'workday', at: '09:30' }, null],
    [{ every: 'week', at: '20:00', weekday: 7 }, null],
    [{ every: 'month', at: '09:00', monthday: 31 }, null],
    [{ every: 'day', at: '8:00' }, 'at 写成 HH:MM（本机时间）'],
    [{ every: 'day', at: '24:00' }, 'at 写成 HH:MM（本机时间）'],
    [{ every: 'week', at: '20:00' }, '只有每周的要写 weekday（1 周一 … 7 周日）'],
    [{ every: 'day', at: '20:00', weekday: 3 }, '只有每周的要写 weekday（1 周一 … 7 周日）'],
    [{ every: 'week', at: '20:00', weekday: 8 }, 'weekday 是 1 到 7'],
    [{ every: 'month', at: '09:00' }, '只有每月的要写 monthday（1 到 31）'],
    [{ every: 'month', at: '09:00', monthday: 0 }, 'monthday 是 1 到 31'],
  ] as [Recurrence, string | null][])('%j → %s', (rule, want) => expect(recurrenceProblem(rule)).toBe(want));
});
