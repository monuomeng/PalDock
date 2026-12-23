import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatLink, currentRoute } from '../router.js';
import { blurCloser, BLUR_GRACE_MS, bubbleLines, closesOnBlur, Drafts, keepsAnswer, LOCKED_TEXT, type BubbleInput } from './bubble.js';

const base: BubbleInput = { connected: true, attention: [], sessions: [], focus: undefined };
const session = (sessionId: string, title: string, waiting: boolean) => ({ session: { sessionId, title } as never, waiting, last: { body: '要读项目外的一张图，可以吗？', at: '2026-11-26T10:00:00Z' } });
const interrupt = { type: 'delivery.interrupt' as const, matterKey: 'question:q1', title: '协调助手在问你', body: '读 D:\\a.png？', why: '你设了免打扰，A 除外', sessionId: 's1', taskId: null, sensitive: false, link: '#/chat?session=s1' };

describe('桌宠气泡（P4-04）', () => {
  it('展开后：打断、出错、在问你的对话、待处理数量、免打扰、这次快速对话的回复，每行带回到原处的地址', () => {
    const lines = bubbleLines(
      {
        connected: true,
        expanded: true,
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

  it('等你答的编号问题（2026-12-01）：展开后每个一行「Qn · 问题」，带「回复这个问题」，点了打开那个对话并进入回复 Qn；计入待确认数；锁屏不露', () => {
    const marker = '报告用中文还是英文？';
    const withAsk: BubbleInput = { ...base, sessions: [{ ...session('s1', 'P4 开发', false), asks: [{ id: 29, text: marker }] }] };
    expect(bubbleLines(withAsk, String)).toEqual([{ kind: 'summary', text: '有 1 件事等你确认', detail: '点开看详情', expands: true }]);
    expect(bubbleLines({ ...withAsk, expanded: true }, String)).toEqual([
      { kind: 'question', text: `Q29 · ${marker}`, detail: '「P4 开发」', link: '#/chat?session=s1&reply=29', options: ['回复这个问题'] },
    ]);
    const locked = bubbleLines({ ...withAsk, expanded: true, locked: true }, String);
    expect(locked).toEqual([{ kind: 'interrupt', text: LOCKED_TEXT, link: '#/attention' }]);
  });

  it('地址里的 reply：chatLink 写进去，currentRoute 读出来；不是正整数就不带', () => {
    expect(chatLink({ sessionId: 's1', reply: 29 })).toBe('#/chat?session=s1&reply=29');
    vi.stubGlobal('location', { hash: '#/chat?session=s1&reply=29' });
    try {
      expect(currentRoute()).toEqual({ view: 'chat', workspaceId: undefined, sessionId: 's1', taskId: undefined, reply: 29 });
      (location as { hash: string }).hash = '#/chat?session=s1&reply=abc';
      expect(currentRoute()).toEqual({ view: 'chat', workspaceId: undefined, sessionId: 's1', taskId: undefined });
    } finally {
      vi.unstubAllGlobals();
    }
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

describe('主动聊天和主动提醒分开（P4-22）', () => {
  const approval = {
    id: 'a1', runId: 'r1', summary: '读项目外的 D:\\shots\\a.png', fingerprint: 'fp', questionId: 'q1', routeReason: '敏感路径只能你批',
  } as never;
  const pendingApproval = { kind: 'approval' as const, taskId: 't1', runId: 'r1', title: '读图', reason: '测试要做截图对比', approval };

  it('点开的气泡：空闲时什么行都没有（只剩输入框），不写「没什么要你处理的」', () => {
    expect(bubbleLines(base, String)).toEqual([]);
  });

  it('点开的气泡：不带会话里的旧回复；有待确认的事收成一行，点开才列详情', () => {
    const input: BubbleInput = { ...base, attention: [pendingApproval], sessions: [session('s1', 'P4 开发', true)] };
    const lines = bubbleLines(input, String);
    expect(lines).toEqual([{ kind: 'summary', text: '有 2 件事等你确认', detail: '点开看详情', expands: true }]);
    expect(JSON.stringify(lines)).not.toContain('要读项目外的一张图');
    expect(bubbleLines({ ...input, expanded: true }, String).map((l) => l.kind)).toEqual(['question', 'attention']);
  });

  it('这次快速对话的回复照常显示', () => {
    const lines = bubbleLines({ ...base, reply: { sessionId: 's1', title: 'P4 开发', body: '好的，已经开始。' } }, String);
    expect(lines.map((l) => [l.kind, l.text])).toEqual([['reply', '好的，已经开始。']]);
  });

  it('历史消息默认隐藏（P5 第五片）：收起过的上一条回复再打开时收成一行，点开才出全文；锁屏时不出', () => {
    const reply = { sessionId: 's1', title: 'P4 开发', body: '好的，已经开始。', at: '2026-12-23T06:32:00Z', seen: true };
    const lines = bubbleLines({ ...base, reply }, () => '14:32');
    expect(lines).toEqual([{ kind: 'reply', text: '上一条回复 · 14:32', detail: '协调助手 · P4 开发 · 点开看全文', opens: 'reply' }]);
    expect(JSON.stringify(lines)).not.toContain('好的，已经开始。');
    expect(bubbleLines({ ...base, reply, replyOpen: true }, () => '14:32').map((l) => [l.kind, l.text])).toEqual([['reply', '好的，已经开始。']]);
    expect(bubbleLines({ ...base, reply, locked: true, attention: [pendingApproval] }, () => '14:32').map((l) => l.text)).toEqual([LOCKED_TEXT]);
  });

  it('收起气泡时提示一行丢掉，只留还在等回复的那个会话的「已发给…」', () => {
    expect(keepsAnswer({ sessionId: 's1', awaiting: 's1' })).toBe(true);
    expect(keepsAnswer({ sessionId: 's1', awaiting: 's2' })).toBe(false);
    expect(keepsAnswer({ sessionId: 's1', awaiting: undefined })).toBe(false);
  });

  it('助手主动要你审批：直接写目标、原因和选项，选项带你去原处那张审批卡', () => {
    const asks = { ...interrupt, matterKey: 'question:q1', why: '你不在电脑前，这件事只能你批' };
    const [line, summary] = bubbleLines({ ...base, attention: [pendingApproval], interrupt: asks }, String);
    expect(line).toEqual({
      kind: 'approval',
      text: '要你确认：读项目外的 D:\\shots\\a.png',
      detail: '原因：协调助手转给你：敏感路径只能你批\n为什么现在提醒：你不在电脑前，这件事只能你批',
      link: '#/task/t1?run=r1&approval=a1',
      options: ['仅此一次', '本任务内同范围都允许', '拒绝'],
    });
    expect(summary?.kind).toBe('summary');
  });

  it('不是审批的打断照旧写标题和正文；锁屏时仍只有一句', () => {
    expect(bubbleLines({ ...base, interrupt }, String)[0]!.kind).toBe('interrupt');
    expect(bubbleLines({ ...base, attention: [pendingApproval], interrupt: { ...interrupt, matterKey: 'question:q1', sensitive: true } }, String)).toEqual([
      { kind: 'interrupt', text: LOCKED_TEXT, link: '#/chat?session=s1' },
    ]);
  });

  it('「需要你做」卡片（E1 3.3.1）：打断写「需要你做：标题」，点了打开那个对话并定位到卡片；锁屏只有一句', () => {
    const action = { ...interrupt, matterKey: 'action:act_1', title: '需要你做', body: '在你那边跑一段查询', why: null, link: '#/chat?session=s1&action=act_1' };
    expect(bubbleLines({ ...base, interrupt: action }, String)[0]).toEqual({ kind: 'interrupt', text: '需要你做：在你那边跑一段查询', link: '#/chat?session=s1&action=act_1' });
    expect(bubbleLines({ ...base, interrupt: { ...action, sensitive: true } }, String)).toEqual([{ kind: 'interrupt', text: LOCKED_TEXT, link: '#/chat?session=s1&action=act_1' }]);
  });

  it('草稿按会话放：切过去取那个会话的，切回来还在；发出去清掉', () => {
    const drafts = new Drafts();
    expect(drafts.switch('', '', 'a')).toBe('');
    expect(drafts.switch('a', '帮我看看登', 'b')).toBe('');
    expect(drafts.switch('b', '另一个会话的话', 'a')).toBe('帮我看看登');
    expect(drafts.switch('a', '帮我看看登录页', 'b')).toBe('另一个会话的话');
    drafts.set('b', '');
    expect(drafts.switch('b', '', 'a')).toBe('帮我看看登录页');
    expect(drafts.switch('a', '', 'b')).toBe('');
  });
});

describe('气泡里的待办一行（P5 第五片）', () => {
  const todos = { confirm: 2, missed: 1 };

  it('不展开也有，排在「有 N 件事等你确认」下面，点了去待办页；展开时排在详情后面', () => {
    const folded = bubbleLines({ ...base, todos, attention: [{ kind: 'approval', taskId: 't1', runId: 'r1', title: '读图' }] }, () => '12:00');
    expect(folded.map((l) => l.text)).toEqual(['有 1 件事等你确认', '待办：2 条等你确认，1 条错过的提醒']);
    expect(folded[1]!.link).toBe('#/todos');
    const open = bubbleLines({ ...base, todos, expanded: true, focus: { active: true, until: '2026-11-30T14:00:00Z', mode: 'manual', exceptions: [] } as never, attention: [{ kind: 'approval', taskId: 't1', runId: 'r1', title: '读图' }] }, () => '12:00');
    expect(open.map((l) => l.kind)).toEqual(['attention', 'attention', 'focus']);
    expect(open[1]!.text).toBe('待办：2 条等你确认，1 条错过的提醒');
    expect(bubbleLines({ ...base, todos: { confirm: 0, missed: 1 } }, () => '12:00').map((l) => l.text)).toEqual(['待办：1 条错过的提醒']);
    expect(bubbleLines({ ...base, todos: { confirm: 0, missed: 0 } }, () => '12:00')).toEqual([]);
  });

  it('锁屏时不露，也不因为待办多出「有一件事需要你」', () => {
    expect(bubbleLines({ ...base, todos, locked: true }, () => '12:00')).toEqual([]);
  });
});
