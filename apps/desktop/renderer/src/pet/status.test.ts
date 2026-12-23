import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { WAITING_EARLIER } from '../shared-waiting-text.js';
import { todoPending } from './bubble.js';
import { dndButtonText, elapsed, statusLine, taskLine, type StatusInput } from './status.js';

const now = Date.parse('2026-11-30T10:10:00Z');
const base: StatusInput = { connected: true, locked: false, attention: [], sessions: [], focus: { active: false, until: null }, running: [] };
const clock = () => '12:00';

describe('状态气泡（P4-22）', () => {
  it('时长写法', () => {
    expect(elapsed('2026-11-30T10:09:18Z', now)).toBe('42 秒');
    expect(elapsed('2026-11-30T10:07:00Z', now)).toBe('3 分钟');
    expect(elapsed('2026-11-30T09:05:00Z', now)).toBe('1 小时 5 分');
    expect(elapsed('不是时间', now)).toBe('');
  });

  it('团队动态取最值得说的节点：等你 > 在做 > 等别人 > 等上游', () => {
    const t = (states: { owner: string; waitingOn: string | null; next: string }[]) => taskLine({ title: '修登录页', states, since: '' });
    expect(t([])).toBe('在跑「修登录页」');
    expect(t([{ owner: '测试', waitingOn: WAITING_EARLIER, next: '' }, { owner: '开发', waitingOn: '开发', next: '' }])).toBe('开发在做「修登录页」');
    expect(t([{ owner: '开发', waitingOn: '开发', next: '' }, { owner: '审阅', waitingOn: '你', next: '' }])).toBe('审阅在等你决定');
    expect(t([{ owner: '开发', waitingOn: '协调助手', next: '' }])).toBe('开发在等协调助手');
    expect(t([{ owner: '测试', waitingOn: WAITING_EARLIER, next: '' }])).toBe('「修登录页」等前面的步骤');
  });

  it('优先级：没连上不显示 > 等你 > 在跑 > 在想 > 免打扰', () => {
    expect(statusLine({ ...base, connected: false, attention: [{ kind: 'approval' }] }, now, clock)).toBeNull();
    expect(statusLine(base, now, clock)).toBeNull();
    const running = [{ title: '修登录页', states: [], since: '2026-11-30T10:07:00Z' }, { title: '写文档', states: [], since: '' }];
    expect(statusLine({ ...base, running }, now, clock)).toEqual({ text: '在跑「修登录页」 · 3 分钟 · 另有 1 个任务', tone: 'work' });
    expect(statusLine({ ...base, running, attention: [{ kind: 'approval' }], sessions: [{ thinking: false, waiting: true, session: { title: 'a' } }] }, now, clock)).toEqual({ text: '在等你：2 件事', tone: 'wait' });
    expect(statusLine({ ...base, sessions: [{ thinking: true, waiting: false, session: { title: '登录页' } }] }, now, clock)).toEqual({ text: '协调助手在想 · 登录页', tone: 'think' });
    expect(statusLine({ ...base, focus: { active: true, until: '2026-11-30T12:00:00Z' } }, now, clock)).toEqual({ text: '免打扰到 12:00', tone: 'quiet' });
  });

  it('免打扰时不催「在等你」，改说在跑的任务', () => {
    const line = statusLine({ ...base, attention: [{ kind: 'approval' }], focus: { active: true, until: null }, running: [{ title: '修登录页', states: [], since: '' }] }, now, clock);
    expect(line?.tone).toBe('work');
  });

  it('锁屏只说「有事」，不露标题', () => {
    expect(statusLine({ ...base, locked: true, running: [{ title: '机密', states: [], since: '' }] }, now, clock)).toEqual({ text: '有事', tone: 'work' });
    expect(statusLine({ ...base, locked: true, attention: [{ kind: 'approval' }] }, now, clock)).toEqual({ text: '有事', tone: 'wait' });
    expect(statusLine({ ...base, locked: true }, now, clock)).toBeNull();
  });
});

describe('待处理提示：待办（P5 第五片）', () => {
  const item = (todoId: string) => ({ todoId }) as never;
  const missed = (todoId: string, open: boolean) => ({ todoId, title: 'x', text: '', important: false, open });

  it('只数等你确认的待办和还没了结的错过提醒；取不到当零', () => {
    expect(todoPending({ confirm: [item('a'), item('b')], missed: [missed('c', true), missed('d', false)] })).toEqual({ confirm: 2, missed: 1 });
    expect(todoPending(undefined)).toEqual({ confirm: 0, missed: 0 });
  });

  it('状态行：没有「在等你」、没有在跑、协调助手没在想时，安静地说待办；免打扰、锁屏不说', () => {
    const todos = { confirm: 2, missed: 1 };
    expect(statusLine({ ...base, todos }, now, clock)).toEqual({ text: '待办 3 条等你看', tone: 'quiet' });
    expect(statusLine({ ...base, todos, attention: [{ kind: 'approval' }] }, now, clock)).toEqual({ text: '在等你：1 件事', tone: 'wait' });
    expect(statusLine({ ...base, todos, running: [{ title: '修登录页', states: [], since: '' }] }, now, clock)?.tone).toBe('work');
    expect(statusLine({ ...base, todos, sessions: [{ thinking: true, waiting: false, session: { title: '路线图' } }] }, now, clock)?.tone).toBe('think');
    expect(statusLine({ ...base, todos, focus: { active: true, until: '2026-11-30T14:00:00Z' } }, now, clock)).toEqual({ text: '免打扰到 12:00', tone: 'quiet' });
    expect(statusLine({ ...base, todos, locked: true }, now, clock)).toBeNull();
    expect(statusLine({ ...base, todos: { confirm: 0, missed: 0 } }, now, clock)).toBeNull();
  });
});

describe('悬停的免打扰按钮说状态（P5 第五片）', () => {
  const at = (iso: string) => iso.slice(11, 16);

  it('没开、开着、规则时段在管，三种字', () => {
    expect(dndButtonText(undefined, at)).toBe('免打扰 1 小时');
    expect(dndButtonText({ active: false, until: null, rules: [] }, at)).toBe('免打扰 1 小时');
    expect(dndButtonText({ active: true, until: '2026-11-30T14:00:00Z', rules: [] }, at)).toBe('结束免打扰（到 14:00）');
    expect(dndButtonText({ active: true, until: '2026-11-30T14:00:00Z', rules: ['工作日晚上'] }, at)).toBe('这次先关掉（到 14:00）');
  });

  it('和托盘、右键菜单是同一套字（托盘在主进程，渲染进程不能导入它，读出来比）', () => {
    const tray = readFileSync(new URL('../../../src/tray.ts', import.meta.url), 'utf8');
    expect(tray).toContain("'这次先关掉' : '结束免打扰'}（到 ${until}）");
    expect(tray).toContain("{ label: '1 小时', minutes: 60 }");
    expect(tray).toContain("label: '免打扰', submenu");
  });
});
