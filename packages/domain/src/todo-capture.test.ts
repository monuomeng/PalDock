import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureReceipt, captureTodo, groupPersonalReceipt, parseTodoCommand, saysPastTime, type Capture, type RemindCapture } from './todo-capture.js';

const savedTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'Asia/Shanghai';
});
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

/** 2026-12-17 周四 15:00（监督复审探查用的同一时刻）。 */
const now = () => new Date(2026, 11, 17, 15, 0);
const pad = (n: number) => String(n).padStart(2, '0');
const show = (d: Date | null) => (d ? `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` : null);

/** 记下的结果写成一行，表里好对照。 */
function brief(c: Capture | 'ambiguous' | null): string | null {
  if (c === null || c === 'ambiguous') return c;
  const bits = [c.kind, c.title];
  if (c.kind === 'remind') bits.push(c.rule ? `${c.rule.every}${c.rule.monthday ?? c.rule.weekday ?? ''}@${c.rule.at}` : show(c.at)!, c.notify);
  if (c.plannedOn) bits.push(`计划 ${c.plannedOn}`);
  if (c.dueAt) bits.push(`那件事 ${show(c.dueAt)}`);
  if (c.importance === 3) bits.push('重要');
  return bits.join(' | ');
}
const inGroup = { group: true };

// 该认的：整句就是那个形状，时间贴着指令词或在两头，标题一个字不改
describe('一句话记下：该认', () => {
  it.each([
    ['提醒我20点开会', 'remind | 开会 | 12-17 20:00 | me'],
    ['提醒我08:00开会', 'remind | 开会 | 12-18 08:00 | me'],
    ['提醒我明天给重要客户回电话', 'remind | 给重要客户回电话 | 12-18 09:00 | me'],
    ['提醒我明天交周报，很重要', 'remind | 交周报 | 12-18 09:00 | me | 重要'],
    ['提醒我明天交周报，这件事很重要', 'remind | 交周报 | 12-18 09:00 | me | 重要'],
    ['提醒我明天去医院复诊', 'remind | 去医院复诊 | 12-18 09:00 | me'],
    ['提醒我明天要紧的事先做', 'remind | 要紧的事先做 | 12-18 09:00 | me'],
    ['提醒我明天该项目的周报要交', 'remind | 该项目的周报要交 | 12-18 09:00 | me'],
    ['提醒我明天 下午 3点开会', 'remind | 开会 | 12-18 15:00 | me'],
    ['提醒我明天下午3点开会', 'remind | 开会 | 12-18 15:00 | me'],
    ['提醒我给3号客户回电话，明天', 'remind | 给3号客户回电话 | 12-18 09:00 | me'],
    ['提醒我每月31号交房租', 'remind | 交房租 | month31@09:00 | me'],
    ['提醒我半小时后喝水', 'remind | 喝水 | 12-17 15:30 | me'],
    ['提醒我一个半小时后开会', 'remind | 开会 | 12-17 16:30 | me'],
    ['提醒我晚上交报告', 'remind | 交报告 | 12-17 20:00 | me'],
    ['提醒我12月25日买礼物', 'remind | 买礼物 | 12-25 09:00 | me'],
    ['提醒我1月5号交材料', 'remind | 交材料 | 1-05 09:00 | me'],
    ['提醒我5号交材料', 'remind | 交材料 | 1-05 09:00 | me'],
    ['提醒我月底交房租', 'remind | 交房租 | 12-31 09:00 | me'],
    ['请提醒我周五上午十点发版', 'remind | 发版 | 12-18 10:00 | me'],
    ['明天下午三点提醒我开会', 'remind | 开会 | 12-18 15:00 | me'],
    ['周六复诊提前一天提醒我', 'remind | 复诊 | 12-18 09:00 | me | 计划 2026-12-19'],
    // 提前以后的周四 09:00 已经过了
    ['周五复诊提前一天提醒我', 'ambiguous'],
    ['下周一提前一天提醒我交周报', null],
    ['提醒我下周一提前一天交周报', 'remind | 交周报 | 12-20 09:00 | me | 计划 2026-12-21'],
    ['每天晚上九点提醒我吃药', 'remind | 吃药 | day@21:00 | me'],
    ['记一下周五交报告', 'note | 交报告 | 计划 2026-12-18'],
    ['记一下一号会议室的投影仪坏了', 'note | 一号会议室的投影仪坏了'],
    ['记一下给3号客户回电话', 'note | 给3号客户回电话'],
    ['记一下 3号楼的钥匙在前台', 'note | 3号楼的钥匙在前台'],
    ['记一下：买牛奶', 'note | 买牛奶'],
    ['记下 汇报要写短一点', 'note | 汇报要写短一点'],
    ['记个待办：整理发票，很重要', 'note | 整理发票 | 重要'],
    // 监督 12-18 第二轮：说了钟点不能丢，存成那件事的时刻
    ['帮我记一下明天下午三点和客户开会', 'note | 和客户开会 | 计划 2026-12-18 | 那件事 12-18 15:00'],
    ['下周一上午十点面试提前两天提醒我', 'remind | 面试 | 12-19 09:00 | me | 计划 2026-12-21 | 那件事 12-21 10:00'],
    // 监督 12-23：提前量说在句尾（逗号可有可无），认成提前量，不进标题
    ['提醒我周六复诊，提前一天', 'remind | 复诊 | 12-18 09:00 | me | 计划 2026-12-19'],
    ['提醒我周六复诊提前一天', 'remind | 复诊 | 12-18 09:00 | me | 计划 2026-12-19'],
    ['提醒我下周一复诊，提前两天。', 'remind | 复诊 | 12-19 09:00 | me | 计划 2026-12-21'],
    ['提醒我明天下午三点开会，提前 2 小时', 'remind | 开会 | 12-18 13:00 | me | 计划 2026-12-18 | 那件事 12-18 15:00'],
    ['提醒我明天下午三点开会，提前半小时', 'remind | 开会 | 12-18 14:30 | me | 计划 2026-12-18 | 那件事 12-18 15:00'],
    // 提前几小时却没说钟点、提前量说不全、提前以后已经过了：交给协调助手，不照记
    ['提醒我明天开会，提前 2 小时', 'ambiguous'],
    ['提醒我周六复诊，提前一天半', 'ambiguous'],
    ['提醒我周五复诊，提前一天', 'ambiguous'],
    // 指令词后面的冒号、逗号放过
    ['提醒我：明天交报告', 'remind | 交报告 | 12-18 09:00 | me'],
    ['提醒我,明天交报告', 'remind | 交报告 | 12-18 09:00 | me'],
    // 贴着提醒我的「N 号」，后面跟的在白名单里
    ['提醒我5号要交材料', 'remind | 要交材料 | 1-05 09:00 | me'],
    ['提醒我5号下午三点开会', 'remind | 开会 | 1-05 15:00 | me'],
    ['提醒我5号，交材料', 'remind | 交材料 | 1-05 09:00 | me'],
    ['提醒我5号参加年会', 'remind | 参加年会 | 1-05 09:00 | me'],
    ['提醒我10分钟后关火', 'remind | 关火 | 12-17 15:10 | me'],
    ['提醒我明天8点开会', 'remind | 开会 | 12-18 08:00 | me'],
  ])('「%s」→ %s', (text, want) => expect(brief(captureTodo(text, now()))).toBe(want));

  it.each([
    ['到时在群里提醒大家明天下午三点开会', 'remind | 开会 | 12-18 15:00 | group'],
    ['周五下午三点开会，到时在群里提醒大家', 'remind | 开会 | 12-18 15:00 | group'],
    ['届时提醒大家明天下午三点开会', 'remind | 开会 | 12-18 15:00 | group'],
    ['明天下午三点开会，到时候通知大家', 'remind | 开会 | 12-18 15:00 | group'],
    // 群里说「提醒我」默认是个人提醒
    ['提醒我明天交周报', 'remind | 交周报 | 12-18 09:00 | me'],
  ])('群里「%s」→ %s', (text, want) => expect(brief(captureTodo(text, now(), inGroup))).toBe(want));
});

// 不该认的：不是在下指令、问句、标题会被改坏、时间夹在中间、钟点说不清上下午——都交协调助手
describe('一句话记下：不该认', () => {
  it.each([
    // 不是在下指令
    ['你上次提醒我明天要交报告，这个报告现在谁在写？', null],
    ['昨天你提醒我的那个会议改到几点了？', null],
    ['明天提醒我的那件事取消吧', null],
    ['不用提醒我明天开会了', null],
    ['别提醒我明天开会', null],
    ['提醒我明天开会吗？', null],
    ['提醒我明天开会吗', null],
    ['能不能提醒我明天开会', null],
    ['去年的发票明天提醒我整理', null],
    ['提醒我二号线末班车是几点', null],
    ['提醒我明天交报告。还有周五开会', null],
    // 「记」只认记一下 / 记下 / 记个待办
    ['记得上次那个方案吗？', null],
    ['记住要用中文回复', null],
    ['记得帮我看一下日志', null],
    ['记下老王的电话是多少？', null],
    // 「通知大家」只在群里说才算
    ['到时在群里提醒大家明天下午三点开会', null],
    ['提醒我明天下午三点开会并通知大家', null],
    // 没说时间、只有时间
    ['提醒我', null],
    ['提醒我明天', null],
    ['提醒我交报告', null],
    // 时间说不准
    ['提醒我8点吃药', 'ambiguous'],
    ['提醒我7:30开会', 'ambiguous'],
    ['提醒我12点吃饭', 'ambiguous'],
    ['提醒我9点半给老王回电话', 'ambiguous'],
    ['提醒我三点开会', 'ambiguous'],
    ['提醒我晚上12点关机', 'ambiguous'],
    ['提醒我今天交报告', 'ambiguous'],
    ['提醒我下午交报告', 'ambiguous'],
    ['提醒我17号交材料', 'ambiguous'],
    ['提醒我周四复诊', 'ambiguous'],
    ['周四复诊提前一天提醒我', 'ambiguous'],
    ['提醒我下周五前后交报告', 'ambiguous'],
    ['过阵子提醒我换滤芯', null],
    ['提醒我每周四提前一天准备周会', 'ambiguous'],
    // 时间夹在事中间、两个时间
    ['提醒我十点读书的稿子明天交', 'ambiguous'],
    ['提醒我明天上午十点和周五下午三点各开一次会', 'ambiguous'],
    ['记一下周报里写上周五的数据', 'ambiguous'],
    // 不是这两种说法
    ['今天先做什么', null],
    ['我明天要交报告', null],
    ['记一下', null],
    // 监督 12-18 第二轮：时间说法后面紧跟期限、范围的词，不是提醒时刻
    ['提醒我周五下午三点前交报告', 'ambiguous'],
    ['提醒我周五前交报告', 'ambiguous'],
    ['周五前交报告，提醒我', 'ambiguous'],
    ['提醒我月底前交房租', 'ambiguous'],
    ['提醒我周五以内交报告', 'ambiguous'],
    ['提醒我周五之内交报告', 'ambiguous'],
    ['提醒我明天下午三点后给老王回电话', 'ambiguous'],
    ['提醒我周五之后再说', 'ambiguous'],
    ['提醒我周五以后再说', 'ambiguous'],
    ['提醒我明天起每天跑步', 'ambiguous'],
    ['提醒我明天开始早睡', 'ambiguous'],
    ['提醒我明天9点到10点开会', 'ambiguous'],
    ['提醒我明天9点至10点开会', 'ambiguous'],
    ['记一下周五下午三点前交报告', 'ambiguous'],
    ['记一下周五前交报告', 'ambiguous'],
    // 「三天后续」：后续是一个词
    ['提醒我三天后续工作要跟上', 'ambiguous'],
    ['提醒我3天后续签', 'ambiguous'],
    // 只说了时段：记一下、提前 N 天只记日子会丢掉时段
    ['记一下明天下午和客户开会', 'ambiguous'],
    ['记一下今晚交报告', 'ambiguous'],
    ['下周一下午面试提前两天提醒我', 'ambiguous'],
    // 贴着提醒我的「N 号」后面跟的不在白名单里：多半是个词
    ['提醒我一号会议室的投影仪坏了', null],
    ['提醒我5号楼的快递', null],
    ['提醒我8号床换药', null],
    ['提醒我3号仓库盘点', null],
  ])('「%s」→ %s', (text, want) => expect(brief(captureTodo(text, now()))).toBe(want));

  it.each([
    // 群提醒只认「到时 / 到时候 / 届时」：别的说法可能是要现在就通知
    ['提醒我明天下午三点开会并通知大家', null],
    ['提醒大家明天交周报', null],
    ['通知大家明天下午三点开会', null],
    ['明天下午三点开会，通知大家', null],
    ['明天下午三点开会，提醒大家', null],
    ['提醒大家别忘了明天交周报', null],
    ['大家明天记得交周报', null],
  ])('群里「%s」→ %s', (text, want) => expect(brief(captureTodo(text, now(), inGroup))).toBe(want));
});

describe('回执', () => {
  it('群里记的个人提醒：只回时间不回事', () => {
    expect(groupPersonalReceipt(captureTodo('提醒我明天下午三点开会', now(), inGroup) as RemindCapture, now())).toBe('记下了，12 月 18 日（周五）15:00 在单聊或桌面提醒你，记在你的个人待办里。不对就直接说。');
    expect(groupPersonalReceipt(captureTodo('提醒我每天晚上九点吃药', now(), inGroup) as RemindCapture, now())).toBe('记下了，每天 21:00 在单聊或桌面提醒你，记在你的个人待办里。不对就直接说。');
  });
  it('写绝对日期、记在哪、末尾一句不对就说', () => {
    const c = captureTodo('周六复诊提前一天提醒我', now()) as Capture;
    expect(captureReceipt(c, '个人待办', now())).toBe('记下了：复诊，12 月 19 日（周六）的事，12 月 18 日（周五）09:00 提醒你（记在个人待办）。不对就直接说。');
  });
  it('周期、群提醒、月末、重要', () => {
    expect(captureReceipt(captureTodo('提醒我每月31号交房租', now()) as Capture, '个人待办', now())).toBe(
      '记下了：交房租，每月 31 号 09:00 提醒你，没有 31 号的月份按当月最后一天（记在个人待办）。不对就直接说。',
    );
    expect(captureReceipt(captureTodo('周五下午三点开会，到时在群里提醒大家', now(), inGroup) as Capture, '项目 R', now())).toBe(
      '记下了：开会，12 月 18 日（周五）15:00 到时在群里提醒大家（记在项目 R）。不对就直接说。',
    );
    expect(captureReceipt(captureTodo('记一下周五整理发票，很重要', now()) as Capture, '个人待办', now())).toBe(
      '记下了：整理发票，标了重要，12 月 18 日（周五）做，没设提醒（记在个人待办）。不对就直接说。',
    );
  });
  it('说了钟点的：回执写出那件事的时刻', () => {
    expect(captureReceipt(captureTodo('帮我记一下明天下午三点和客户开会', now()) as Capture, '个人待办', now())).toBe(
      '记下了：和客户开会，12 月 18 日（周五）15:00 的事，没设提醒（记在个人待办）。不对就直接说。',
    );
    expect(captureReceipt(captureTodo('记个待办：买牛奶', now()) as Capture, '个人待办', now())).toBe('记下了：买牛奶（记在个人待办）。不对就直接说。');
    expect(captureReceipt(captureTodo('下周一上午十点面试提前两天提醒我', now()) as Capture, '个人待办', now())).toBe(
      '记下了：面试，12 月 21 日（周一）10:00 的事，12 月 19 日（周六）09:00 提醒你（记在个人待办）。不对就直接说。',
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
    if (c.op === 'first') return `first | ${c.query}`;
    return c.op;
  };
  it.each([
    ['今天先做什么', 'today'],
    ['今天先做什么？', 'today'],
    ['我今天先做什么？', 'today'],
    ['先做什么', 'today'],
    ['今天的安排', 'today'],
    ['复诊做完了', 'done | 复诊'],
    ['文档那件做完了', 'done | 文档'],
    ['报告已经完成了', 'done | 报告'],
    ['完成周报', 'done | 周报'],
    ['完成：交周报', 'done | 交周报'],
    ['复诊明早再提醒', 'snooze | 复诊 | 12-18 09:00'],
    ['复诊，两小时后再提醒我', 'snooze | 复诊 | 12-17 17:00'],
    ['把周报推到周五', 'postpone | 周报 | 2026-12-18'],
    ['周报改到下周一', 'postpone | 周报 | 2026-12-21'],
    ['E 先暂缓', 'postpone | E | 不定'],
    ['周报完成', 'done | 周报'],
    ['周报已完成', 'done | 周报'],
    ['周报已经做完', 'done | 周报'],
    // 今天先 X（监督复审 53f9df3 第 2 条）：X 原样给应用层，去不去「做」由应用层对待办时定
    ['今天先做文档', 'first | 做文档'],
    ['今天先写文档吧', 'first | 写文档'],
    ['今天先做文档。', 'first | 做文档'],
    ['今天先把周报做完了', 'done | 今天先把周报'],
    // 这几句也会认成「完成」，说的词对不上哪条待办，由应用层交给协调助手（应用层有用例）
    ['你觉得什么时候能完成了', 'done | 你觉得什么时候能'],
    ['这个 bug 我已经搞定了', 'done | bug 我'],
  ])('「%s」→ %s', (text, want) => expect(cmd(text)).toBe(want));

  it.each([
    ['任务完成了吗？', null],
    ['测试跑完了没', null],
    ['完成了', null],
    ['代码写完了', null],
    ['把文件放到桌面', null],
    ['把发票推到以后', null],
    ['今天天气怎么样', null],
    ['做完了', null],
    ['周报推到下周五前后', 'ambiguous'],
    ['复诊过阵子再提醒', 'ambiguous'],
    ['8点再提醒我', 'ambiguous'],
    ['复诊8点再提醒', 'ambiguous'],
    // 推到某个钟点、某个时段：只记日子会丢，交协调助手
    ['复诊推到明天下午三点', null],
    ['复诊推到明天下午', null],
    ['周报改到周五前', null],
  ])('「%s」不认 → %s', (text, want) => expect(cmd(text)).toBe(want));
});

describe('只说了「今天」（监督复审 44832f8）：几点说都是今天这一天；要用时刻的地方已过就说不准', () => {
  const at = (h: number) => new Date(2026, 11, 17, h, 0);
  const capture = (text: string, h: number) => brief(captureTodo(text, at(h)));
  const command = (text: string, h: number) => {
    const c = parseTodoCommand(text, at(h));
    if (c === null || c === 'ambiguous') return c;
    if (c.op === 'postpone') return `postpone | ${c.query} | ${c.to ?? '不定'}`;
    if (c.op === 'snooze') return `snooze | ${c.query} | ${show(c.at)}`;
    return c.op === 'first' ? `first | ${c.query}` : c.op;
  };
  it.each([
    ['记一下今天交周报', 8, 'note | 交周报 | 计划 2026-12-17'],
    ['记一下今天交周报', 15, 'note | 交周报 | 计划 2026-12-17'],
    ['记一下今天去银行', 8, 'note | 去银行 | 计划 2026-12-17'],
    ['记一下今天去银行', 15, 'note | 去银行 | 计划 2026-12-17'],
    ['提醒我今天去银行', 8, 'remind | 去银行 | 12-17 09:00 | me'],
    ['提醒我今天去银行', 15, 'ambiguous'],
    ['今天提醒我交周报', 15, 'ambiguous'],
    ['记一下今天下午交周报', 8, 'ambiguous'],
    ['记一下今天下午交周报', 15, 'ambiguous'],
    ['记一下今晚交周报', 8, 'ambiguous'],
    ['记一下今晚交周报', 15, 'ambiguous'],
  ])('「%s」%s 点 → %s', (text, h, want) => expect(capture(text, h)).toBe(want));

  it.each([
    ['把周报推到今天', 8, 'postpone | 周报 | 2026-12-17'],
    ['把周报推到今天', 15, 'postpone | 周报 | 2026-12-17'],
    ['周报今天再提醒', 8, 'snooze | 周报 | 12-17 09:00'],
    ['周报今天再提醒', 15, 'ambiguous'],
    ['我今天先做文档', 15, 'first | 做文档'],
    ['今天我先做文档', 15, 'first | 做文档'],
  ])('「%s」%s 点 → %s', (text, h, want) => expect(command(text, h)).toBe(want));
});

describe.each(['Asia/Shanghai', 'America/Los_Angeles'])('数字两边的空格：带不带结果一样（监督 12-23 量出来的） · %s', (tz) => {
  beforeAll(() => void (process.env.TZ = tz));
  afterAll(() => void (process.env.TZ = 'Asia/Shanghai'));
  /** 2026-12-23 周三 10:00。 */
  const at10 = () => new Date(2026, 11, 23, 10, 0);
  // [带空格的, 不带空格的, 结果]
  it.each([
    ['提醒我明天下午 4 点开会', '提醒我明天下午4点开会', 'remind | 开会 | 12-24 16:00 | me'],
    ['提醒我明天早上 8 点吃药', '提醒我明天早上8点吃药', 'remind | 吃药 | 12-24 08:00 | me'],
    ['提醒我今天下午 5 点交房租', '提醒我今天下午5点交房租', 'remind | 交房租 | 12-23 17:00 | me'],
    ['提醒我明天下午 4 点半开会', '提醒我明天下午4点半开会', 'remind | 开会 | 12-24 16:30 | me'],
    ['提醒我明天下午 4 点 半开会', '提醒我明天下午4点半开会', 'remind | 开会 | 12-24 16:30 | me'],
    ['提醒我明天下午 4 点 15 分开会', '提醒我明天下午4点15分开会', 'remind | 开会 | 12-24 16:15 | me'],
    ['提醒我明天下午 4 点 5 分开会', '提醒我明天下午4点5分开会', 'remind | 开会 | 12-24 16:05 | me'],
    ['提醒我明天下午 4 点钟 开会', '提醒我明天下午4点钟开会', 'remind | 开会 | 12-24 16:00 | me'],
    ['提醒我明天 15 : 30 开会', '提醒我明天15:30开会', 'remind | 开会 | 12-24 15:30 | me'],
    ['提醒我明天下午 3:30 开会', '提醒我明天下午3:30开会', 'remind | 开会 | 12-24 15:30 | me'],
    ['提醒我明天下午 一点开会', '提醒我明天下午一点开会', 'remind | 开会 | 12-24 13:00 | me'],
    ['提醒我 2 分钟后喝水', '提醒我2分钟后喝水', 'remind | 喝水 | 12-23 10:02 | me'],
    ['提醒我 30 分钟后开会', '提醒我30分钟后开会', 'remind | 开会 | 12-23 10:30 | me'],
    ['提醒我 1 小时后开会', '提醒我1小时后开会', 'remind | 开会 | 12-23 11:00 | me'],
    ['提醒我 1 个半小时后开会', '提醒我1个半小时后开会', 'remind | 开会 | 12-23 11:30 | me'],
    ['2 分钟后提醒我喝水', '2分钟后提醒我喝水', 'remind | 喝水 | 12-23 10:02 | me'],
    ['2 分钟 后 提醒我喝水', '2分钟后提醒我喝水', 'remind | 喝水 | 12-23 10:02 | me'],
    ['提醒我 12 月 25 日下午 4 点开会', '提醒我12月25日下午4点开会', 'remind | 开会 | 12-25 16:00 | me'],
    ['提醒我 12 月 25 日买礼物', '提醒我12月25日买礼物', 'remind | 买礼物 | 12-25 09:00 | me'],
    ['提醒我 25 号下午 4 点开会', '提醒我25号下午4点开会', 'remind | 开会 | 12-25 16:00 | me'],
    ['提醒我 3 天后交报告', '提醒我3天后交报告', 'remind | 交报告 | 12-26 09:00 | me'],
    ['提醒我周 5 下午 4 点开会', '提醒我周5下午4点开会', 'remind | 开会 | 12-25 16:00 | me'],
    ['提醒我下周 5 交报告', '提醒我下周5交报告', 'remind | 交报告 | 1-01 09:00 | me'],
    ['提醒我每周 4 晚上 8 点开周会', '提醒我每周4晚上8点开周会', 'remind | 开周会 | week4@20:00 | me'],
    ['提醒我每月 5 号交房租', '提醒我每月5号交房租', 'remind | 交房租 | month5@09:00 | me'],
    ['每天晚上 9 点提醒我吃药', '每天晚上9点提醒我吃药', 'remind | 吃药 | day@21:00 | me'],
    ['提醒我下周一提前 1 天交周报', '提醒我下周一提前1天交周报', 'remind | 交周报 | 12-27 09:00 | me | 计划 2026-12-28'],
    ['记一下明天下午 3 点和客户开会', '记一下明天下午3点和客户开会', 'note | 和客户开会 | 计划 2026-12-24 | 那件事 12-24 15:00'],
    ['开会 明天下午 4 点 提醒我', '开会明天下午4点提醒我', 'remind | 开会 | 12-24 16:00 | me'],
    // 本来就说不准的，带空格一样说不准
    ['提醒我 4 点开会', '提醒我4点开会', 'ambiguous'],
    ['提醒我 8 点吃药', '提醒我8点吃药', 'ambiguous'],
    ['提醒我周五下午 3 点前交报告', '提醒我周五下午3点前交报告', 'ambiguous'],
    ['提醒我明天 9 点到 10 点开会', '提醒我明天9点到10点开会', 'ambiguous'],
  ])('%s = %s', (spaced, tight, want) => {
    expect([brief(captureTodo(spaced, at10())), brief(captureTodo(tight, at10()))]).toEqual([want, want]);
  });

  it.each([
    ['提醒我明天下午 4 点 3 个人开会', 'remind | 3 个人开会 | 12-24 16:00 | me'],
    ['提醒我明天买 3 斤苹果', 'remind | 买 3 斤苹果 | 12-24 09:00 | me'],
    ['提醒我明天 3 个人去吃饭', 'remind | 3 个人去吃饭 | 12-24 09:00 | me'],
    ['提醒我明天三分钟演讲', 'remind | 三分钟演讲 | 12-24 09:00 | me'],
    ['提醒我明天 3 小时培训', 'remind | 3 小时培训 | 12-24 09:00 | me'],
    ['提醒我明天 30 份材料打印', 'remind | 30 份材料打印 | 12-24 09:00 | me'],
    ['记一下写短 一点', 'note | 写短 一点'],
    ['记一下下周 一起吃饭', 'note | 下周 一起吃饭'],
  ])('数字、空格不是时间的照旧：%s', (text, want) => expect(brief(captureTodo(text, at10()))).toBe(want));

  it.each(['提醒我明天下午 ４点开会', '提醒我明天 15 时开会', '提醒我明天 25 点开会', '提醒我明天下午 4 点 30 开会', '提醒我明天下午三刻开会', '记一下明天 ４点半和客户开会', '明天下午提醒我 ４：30 开会'])(
    '剩下的标题以像钟点的开头：不照记，说不准：%s',
    (text) => expect(captureTodo(text, at10())).toBe('ambiguous'),
  );
});

describe.each(['Asia/Shanghai', 'America/Los_Angeles'])('时间已经过去了：说得清才说过去 · %s', (tz) => {
  beforeAll(() => void (process.env.TZ = tz));
  afterAll(() => void (process.env.TZ = 'Asia/Shanghai'));
  const at10 = () => new Date(2026, 11, 23, 10, 0);
  it.each([
    ['记一下昨天下午三点开会', true],
    ['昨天下午 3 点开会', true],
    ['昨晚八点提醒我开会', true],
    ['提醒我今天上午九点开会', true],
    ['今天 09:00 开会', true],
    ['提醒我这周一交报告', true],
    // 说不清的不说过去
    ['提醒我今天 8 点吃药', false],
    ['提醒我四点开会', false],
    ['提醒我明天大概三点开会', false],
    ['提醒我昨天的报告明天下午三点前交', false],
    ['提醒我明天上午十点和周五下午三点各开一次会', false],
    ['提醒我周三复诊', false],
  ])('%s', (text, want) => expect(saysPastTime(text, at10())).toBe(want));
});
