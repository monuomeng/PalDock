import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureReceipt, captureTodo, parseTodoCommand, type Capture } from './todo-capture.js';

const savedTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'Asia/Shanghai';
});
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

/** 2026-12-16 周三 10:00。 */
const now = () => new Date(2026, 11, 16, 10, 0);
const pad = (n: number) => String(n).padStart(2, '0');
const show = (d: Date | null) => (d ? `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` : null);

/** 记下的结果写成一行，表里好对照。 */
function brief(c: Capture | 'ambiguous' | null): string | null {
  if (c === null || c === 'ambiguous') return c;
  const bits = [c.kind, c.title];
  if (c.kind === 'remind') bits.push(c.rule ? `${c.rule.every}@${c.rule.at}` : show(c.at)!, c.notify);
  if (c.plannedOn) bits.push(`计划 ${c.plannedOn}`);
  if (c.importance === 3) bits.push('重要');
  return bits.join(' | ');
}

describe('一句话记下（宿主先认）', () => {
  it.each([
    ['提醒我明天下午三点交报告', 'remind | 交报告 | 12-17 15:00 | me'],
    ['明早九点提醒我给王老师回电话', 'remind | 给王老师回电话 | 12-17 09:00 | me'],
    ['周五复诊提前一天提醒我', 'remind | 复诊 | 12-17 09:00 | me | 计划 2026-12-18'],
    // 现在周三 10:00，提前一天的周三 09:00 已经过了
    ['周四复诊提前一天提醒我', 'ambiguous'],
    ['周五复诊，提前两天提醒我', 'ambiguous'],
    ['下周一提前一天提醒我交周报', 'remind | 交周报 | 12-20 09:00 | me | 计划 2026-12-21'],
    ['两小时后提醒我关烤箱', 'remind | 关烤箱 | 12-16 12:00 | me'],
    ['每天晚上九点提醒我吃药', 'remind | 吃药 | day@21:00 | me'],
    ['每个月31号提醒我交房租', 'remind | 交房租 | month@09:00 | me'],
    ['帮我提醒一下：周五上午十点发版', null],
    ['请提醒我：周五上午十点发版', 'remind | 发版 | 12-18 10:00 | me'],
    ['周五下午三点开会，到时在群里提醒大家', 'remind | 开会 | 12-18 15:00 | group'],
    ['提醒我明天交报告，很重要', 'remind | 交报告 | 12-17 09:00 | me | 重要'],
    ['记一下：买牛奶', 'note | 买牛奶'],
    ['记一下周五整理发票', 'note | 整理发票 | 计划 2026-12-18'],
    ['记下 汇报要写短一点', 'note | 汇报要写短一点'],
  ])('「%s」→ %s', (text, want) => expect(brief(captureTodo(text, now()))).toBe(want));

  it.each([
    // 没说时间的提醒、大概的时间：交给协调助手
    ['提醒我交报告', null],
    ['下周五前后提醒我', 'ambiguous'],
    ['过阵子提醒我换滤芯', 'ambiguous'],
    ['提醒我三点开会', 'ambiguous'],
    ['今天上午九点提醒我', 'ambiguous'],
    ['每周四开会提前一天提醒我', 'ambiguous'],
    // 提前以后已经过了
    ['明天下午开会提前一天提醒我', 'ambiguous'],
    // 不是这两种说法
    ['今天先做什么', null],
    ['我明天要交报告', null],
    // 只有说法没有事
    ['提醒我明天', null],
    ['记一下', null],
  ])('「%s」不由宿主记 → %s', (text, want) => expect(brief(captureTodo(text, now()))).toBe(want));
});

describe('回执', () => {
  it('写绝对日期、记在哪、末尾一句不对就说', () => {
    const c = captureTodo('周五复诊提前一天提醒我', now()) as Capture;
    expect(captureReceipt(c, '个人待办', now())).toBe('记下了：复诊，12 月 18 日（周五）的事，12 月 17 日（周四）09:00 提醒你（记在个人待办）。不对就直接说。');
  });
  it('周期、群提醒、月末、重要', () => {
    expect(captureReceipt(captureTodo('每个月31号提醒我交房租', now()) as Capture, '个人待办', now())).toBe(
      '记下了：交房租，每月 31 号 09:00 提醒你，没有 31 号的月份按当月最后一天（记在个人待办）。不对就直接说。',
    );
    expect(captureReceipt(captureTodo('周五下午三点开会，到时在群里提醒大家', now()) as Capture, '项目 R', now())).toBe(
      '记下了：开会，12 月 18 日（周五）15:00 到时在群里提醒大家（记在项目 R）。不对就直接说。',
    );
    expect(captureReceipt(captureTodo('记一下周五整理发票，很重要', now()) as Capture, '个人待办', now())).toBe(
      '记下了：整理发票，标了重要，12 月 18 日（周五）做（记在个人待办）。不对就直接说。',
    );
  });
});

describe('改待办的固定说法（零模型操作表）', () => {
  const cmd = (text: string) => {
    const c = parseTodoCommand(text, now());
    if (c === null || c === 'ambiguous') return c;
    if (c.op === 'snooze') return `snooze | ${c.query} | ${show(c.at)}`;
    if (c.op === 'postpone') return `postpone | ${c.query} | ${c.to ?? '不定'}`;
    if (c.op === 'done') return `done | ${c.query}`;
    return c.op;
  };
  it.each([
    ['今天先做什么', 'today'],
    ['今天先做什么？', 'today'],
    ['先做什么', 'today'],
    ['今天的安排', 'today'],
    ['文档那件做完了', 'done | 文档'],
    ['报告已经完成了', 'done | 报告'],
    ['完成：交周报', 'done | 交周报'],
    ['复诊明早再提醒', 'snooze | 复诊 | 12-17 09:00'],
    ['复诊，两小时后再提醒我', 'snooze | 复诊 | 12-16 12:00'],
    ['把发票推到周五', 'postpone | 发票 | 2026-12-18'],
    ['周报改到下周一', 'postpone | 周报 | 2026-12-21'],
    ['E 先暂缓', 'postpone | E | 不定'],
    ['复诊过阵子再提醒', 'ambiguous'],
    ['把发票推到以后', null],
    ['今天天气怎么样', null],
    ['做完了', null],
  ])('「%s」→ %s', (text, want) => expect(cmd(text)).toBe(want));
});
