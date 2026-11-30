import { describe, expect, it } from 'vitest';
import { bubbleLines, closesOnBlur, LOCKED_TEXT, PickTracker, type BubbleInput } from './bubble.js';

const base: BubbleInput = { connected: true, attention: [], sessions: [], focus: undefined };
const session = (sessionId: string, title: string, waiting: boolean) => ({ session: { sessionId, title } as never, waiting, last: { body: '要读项目外的一张图，可以吗？', at: '2026-11-26T10:00:00Z' } });
const interrupt = { type: 'delivery.interrupt' as const, matterKey: 'question:q1', title: '协调助手在问你', body: '读 D:\\a.png？', why: '你设了免打扰，A 除外', sessionId: 's1', taskId: null, sensitive: false, link: '#/chat?session=s1' };

describe('桌宠气泡（P4-04）', () => {
  it('打断、出错、在问你的对话、待处理数量、免打扰、最新回复，每行带回到原处的地址', () => {
    const lines = bubbleLines(
      {
        connected: true,
        interrupt,
        attention: [
          { kind: 'unconfirmed_run', taskId: 't1', runId: 'r1', title: '修登录' },
          { kind: 'approval', taskId: 't2', runId: 'r2', title: '读图' },
        ],
        sessions: [session('s1', 'P4 开发', true), session('s2', '路线图', false)],
        focus: { active: true, until: '2026-11-26T12:00:00Z', mode: 'exceptions', exceptions: [] },
        reply: { sessionId: 's2', title: '路线图', body: '已提交。' },
      },
      () => '12:00',
    );
    expect(lines.map((l) => [l.kind, l.text, l.link])).toEqual([
      ['interrupt', '协调助手在问你：读 D:\\a.png？', '#/chat?session=s1'],
      ['error', '1 次 Run 的执行状态待确认（执行器断线）', '#/task/t1?run=r1'],
      ['question', '「P4 开发」在问你', '#/chat?session=s1'],
      ['attention', '1 件事等你处理', '#/attention'],
      ['focus', '免打扰到 12:00', undefined],
      ['reply', '已提交。', '#/chat?session=s2'],
    ]);
    expect(lines[0]!.detail).toBe('为什么现在提醒：你设了免打扰，A 除外');
  });

  it('锁屏时的打断不露正文；没连上时说明；什么都没有时为空', () => {
    expect(bubbleLines({ ...base, interrupt: { ...interrupt, sensitive: true } }, String)[0]).toEqual({ kind: 'interrupt', text: LOCKED_TEXT, link: '#/chat?session=s1' });
    expect(bubbleLines({ ...base, connected: false }, String)[0]!.kind).toBe('error');
    expect(bubbleLines(base, String)).toEqual([]);
  });

  it('Codex 复核 P1：锁屏时整个气泡只有一句，不出现打断正文、为什么提醒、在问你的会话、待确认的任务标题、最新回复；解锁且打断收起后才恢复', () => {
    const marker = 'MARKER-上一条消息-7731';
    const full: BubbleInput = {
      connected: true,
      attention: [{ kind: 'unconfirmed_run', taskId: 't1', runId: 'r1', title: marker }],
      sessions: [{ ...session('s1', marker, true), last: { body: marker, at: '2026-11-26T10:00:00Z' } }],
      focus: { active: true, until: '2026-11-26T12:00:00Z', mode: 'exceptions', exceptions: [{ kind: 'workspace', id: 'w', label: marker }] },
      reply: { sessionId: 's1', title: marker, body: marker },
    };
    const text = (lines: ReturnType<typeof bubbleLines>) => JSON.stringify(lines);
    // 锁屏时发来的打断，之后异步刷新进来的会话、回复照样不露
    const sensitive = { ...interrupt, title: marker, body: marker, why: marker, sensitive: true };
    const atLock = bubbleLines({ ...full, interrupt: sensitive }, String);
    expect(atLock).toEqual([{ kind: 'interrupt', text: LOCKED_TEXT, link: '#/chat?session=s1' }]);
    // 主进程推来锁屏、打断已经收起：同样只有一句
    const stillLocked = bubbleLines({ ...full, locked: true }, String);
    expect(stillLocked).toEqual([{ kind: 'interrupt', text: LOCKED_TEXT, link: '#/attention' }]);
    expect(text(atLock) + text(stillLocked)).not.toContain(marker);
    expect(bubbleLines({ ...base, locked: true }, String)).toEqual([]);
    // 解锁、打断收起后恢复正常内容
    expect(text(bubbleLines(full, String))).toContain(marker);
  });
});

describe('点别处收起气泡（P4-22）', () => {
  const base = { open: true, dragging: false, picking: false };
  it('气泡开着、窗口失焦就收（没发的字留在输入框里）', () => {
    expect(closesOnBlur(base)).toBe(true);
  });
  it('没开、在拖、下拉开着时不收', () => {
    expect(closesOnBlur({ ...base, open: false })).toBe(false);
    expect(closesOnBlur({ ...base, dragging: true })).toBe(false);
    expect(closesOnBlur({ ...base, picking: true })).toBe(false);
  });
});

describe('会话下拉和点别处收起（P4-22）', () => {
  const blurCloses = (picker: PickTracker) => closesOnBlur({ open: true, dragging: false, picking: picker.takeBlur() });

  it('选完一个会话后点别处，气泡照样收', () => {
    const picker = new PickTracker();
    picker.opened();
    picker.closed(); // change
    expect(blurCloses(picker)).toBe(true);
  });

  it('弹层开着时那次失焦放过，之后再点别处就收', () => {
    const picker = new PickTracker();
    picker.opened();
    expect(blurCloses(picker)).toBe(false);
    expect(blurCloses(picker)).toBe(true);
  });

  it('Windows 上打开下拉：下拉先失焦、窗口再失焦，这次不收；之后点别处才收', () => {
    const picker = new PickTracker();
    picker.opened(); // pointerdown；随后的下拉 blur 不改状态
    expect(blurCloses(picker)).toBe(false);
    expect(blurCloses(picker)).toBe(true);
  });

  it('从没碰过下拉时直接收', () => {
    expect(blurCloses(new PickTracker())).toBe(true);
  });
});
