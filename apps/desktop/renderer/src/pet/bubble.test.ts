import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { blurCloser, BLUR_GRACE_MS, bubbleLines, closesOnBlur, LOCKED_TEXT, type BubbleInput } from './bubble.js';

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
  it('气泡开着、没在拖才收（没发的字留在输入框里）', () => {
    expect(closesOnBlur({ open: true, dragging: false })).toBe(true);
    expect(closesOnBlur({ open: false, dragging: false })).toBe(false);
    expect(closesOnBlur({ open: true, dragging: true })).toBe(false);
  });

  describe('失焦后等一会儿再看焦点', () => {
    let focused: boolean;
    let closed: number;
    let onBlur: () => void;
    beforeEach(() => {
      vi.useFakeTimers();
      focused = true;
      closed = 0;
      onBlur = blurCloser({ hasFocus: () => focused, canClose: () => true, close: () => closed++ });
    });
    afterEach(() => vi.useRealTimers());

    it('点了别处：焦点一直没回来，过一会儿收', () => {
      focused = false;
      onBlur();
      vi.advanceTimersByTime(BLUR_GRACE_MS - 1);
      expect(closed).toBe(0);
      vi.advanceTimersByTime(1);
      expect(closed).toBe(1);
    });

    it('会话下拉的弹层短暂抢走焦点又还回来：不收', () => {
      focused = false;
      onBlur();
      focused = true;
      vi.advanceTimersByTime(BLUR_GRACE_MS);
      expect(closed).toBe(0);
    });

    it('打开下拉又不选就关上（弹层没让窗口失焦），之后点别处照样收', () => {
      // 弹层开、关都没有失焦事件；下一次真正的失焦就是点了别处
      focused = false;
      onBlur();
      vi.advanceTimersByTime(BLUR_GRACE_MS);
      expect(closed).toBe(1);
    });

    it('不该收的时候（在拖）不收', () => {
      const drag = blurCloser({ hasFocus: () => false, canClose: () => false, close: () => closed++ });
      drag();
      vi.advanceTimersByTime(BLUR_GRACE_MS);
      expect(closed).toBe(0);
    });
  });
});
