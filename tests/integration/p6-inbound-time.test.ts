/**
 * 从手机来、过后才收到的话；不确定送没送到的；睡着和断网不算出错（P6-05 第二包）。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setEvalGroups, type McpCaller } from '@paldock/application';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeAssistant, fakeDay, type FakeDay } from './fake-day.js';

let day: FakeDay;
let ai: FakeAssistant | undefined;
afterEach(async () => {
  // 收尾要走几个定时器：先让在跑的几轮结束，再关
  if (ai && day) {
    ai.auto = true;
    for (const round of ai.rounds) round.done();
    await day.minutes(4);
  }
  ai = undefined;
  await day?.end();
});

const HOUR = 3_600_000;
const sent = (ms: number) => ({ sentAt: new Date(ms).toISOString() });
const onPhone = (text = '') => day.on('phone', text);
const start = async (at: [number, number] = [18, 50], auto = false) => {
  ai = new FakeAssistant();
  ai.auto = auto;
  day = await fakeDay(at, { runtimes: { claude: ai } });
};
const turn = async (n: number) => {
  await day.when(`第 ${n} 轮开始`, () => ai!.rounds.length >= n);
  return ai!.rounds[n - 1]!;
};
const callerOf = (n: number): McpCaller | undefined => day.s.mcp.authenticate(ai!.rounds[n - 1]!.request.mcpServer!.env.PALDOCK_MCP_TOKEN!);
const main = () => day.store.coordinator.getMainSession(day.store.channels.activeDirectConversations()[0]!.mainSessionId!)!;

/** 协调助手这一轮里来了一个审批，它在手机的聊天里问他。 */
async function asked(first = {}): Promise<{ approvalId: string; questionId: string }> {
  day.phone.say('把依赖装上', 'first', first);
  await turn(1);
  const run = day.store.runs.latestRun(main().subtaskId)!;
  const approvalId = day.store.runs.requestApproval({ runId: run.id, kind: 'command', riskLevel: 'medium', summary: '装依赖', detail: 'pnpm install', cwd: day.dir, nativeRequestId: null, ttlMs: 20 * HOUR }).record.id;
  const { questionId } = day.s.mcp.call(callerOf(1)!, 'suggest_decision', { text: '要装依赖吗？', items: [{ ref: approvalId, decision: 'allow' }] }) as { questionId: string };
  await day.minutes(0.5);
  return { approvalId, questionId };
}

describe('点了按钮等他的下一句，又没和平台对过钟（独立审查第 10 条）', () => {
  /** 对过的钟过期了、又问不到：之后收到的都分不清先后。 */
  const lostClock = async () => {
    day.phone.fast = null;
    await day.minutes(2);
  };

  it('「回复这个问题」：分不清的不当成答复，请他再说一次；对上了再说的才算', async () => {
    await start();
    const { id: conversationId, mainSessionId } = await (async () => {
      day.phone.say('你好', 'hi', { sentAt: new Date().toISOString() });
      (await turn(1)).done();
      await day.minutes(0.5);
      return day.store.channels.activeDirectConversations()[0]!;
    })();
    const { id } = day.store.coordinator.addNotice({ sessionId: mainSessionId!, runId: day.store.runs.latestRun(main().subtaskId)!.id, kind: 'question', body: '用哪个库？' }).record;
    const { token } = day.store.channels.createAction({ conversationId, kind: 'reply_question', targetId: `notice:${id}@${conversationId}`, ttlMs: HOUR });
    await lostClock();
    day.phone.click(token, 'c');
    await day.minutes(0.1);
    day.phone.say('用旧的那个', 'old', { sentAt: new Date(Date.now() - HOUR).toISOString() });
    await day.minutes(0.5);
    expect(onPhone('分不清这句是点按钮之前还是之后发的')).toHaveLength(1);
    expect(day.store.coordinator.getNotice(id)!.answeredAt).toBeNull();
    expect(ai!.rounds).toHaveLength(1);
    day.phone.fast = 0;
    await day.minutes(1.5);
    day.phone.say('用新的', 'new', { sentAt: new Date().toISOString() });
    await day.minutes(0.5);
    expect(day.store.coordinator.getNotice(id)!.answeredAt).not.toBeNull();
  });

  it('「换个做法」：分不清的不交给那一步；「取消」照样认', async () => {
    await start();
    const conversation = day.store.channels.activeDirectConversations()[0]!;
    const { commands } = day.s.channels as unknown as { commands: { reworking: Map<string, object>; deps: { tasks: { decideReview: () => Promise<void> } } } };
    const asked = vi.spyOn(commands.deps.tasks, 'decideReview').mockResolvedValue();
    await lostClock();
    commands.reworking.set(`${conversation.id}|${conversation.ownerAccountId}`, { subtaskId: 's', version: 1, atMs: Date.now(), untilMs: Date.now() + HOUR });
    day.phone.say('把登录页改了', 'old', { sentAt: new Date(Date.now() - HOUR).toISOString() });
    await day.minutes(0.5);
    expect(onPhone('没有交给这一步')).toHaveLength(1);
    expect(asked).not.toHaveBeenCalled();
    expect(ai!.rounds).toEqual([]);
    day.phone.say('取消', 'cancel');
    await day.minutes(0.5);
    expect(onPhone('这一步还在等你决定')).toHaveLength(1);
  });
});

describe('攒着的一下子都来了', () => {
  it('12 条都处理、按原来的次序；超出一分钟 10 条的等下一分钟，不丢', async () => {
    await start([18, 50], true);
    for (let i = 0; i < 12; i++) day.phone.say(`第 ${i} 句话说说看`, `m${i}`);
    await day.minutes(0.5);
    const said = () => day.store.db.all<{ body: string }>(`SELECT body FROM messages WHERE role = 'user' ORDER BY id`).map((m) => m.body);
    expect(said()).toHaveLength(10);
    await day.minutes(4);
    expect(said()).toEqual(Array.from({ length: 12 }, (_, i) => `第 ${i} 句话说说看`));
    await turn(12);
    await day.minutes(1);
    expect(ai!.rounds).toHaveLength(12);
  });

  it('连发 12 条再说停止：停止马上生效，前面没处理的都不再处理，说清几条；之后说的照常（独立审查第 11 条）', async () => {
    await start([18, 50]);
    for (let i = 0; i < 12; i++) day.phone.say(`新任务：第 ${i} 件`, `m${i}`, { sentAt: new Date(Date.now() - 1000).toISOString() });
    day.phone.say('停止', 'stop', { sentAt: new Date().toISOString() });
    await day.minutes(0.5);
    const last = day.store.db.get<{ body: string }>(`SELECT body FROM messages WHERE role = 'user' ORDER BY id DESC LIMIT 1`)!;
    expect(last.body).toBe('停止');
    const begun = ai!.rounds.length;
    expect(begun).toBeLessThanOrEqual(1);
    for (const r of ai!.rounds) r.done();
    await day.minutes(5);
    expect(ai!.rounds).toHaveLength(begun);
    expect(day.on('phone', `叫停之前发的 ${12 - begun} 条没有处理，需要的话请再发一次`)).toHaveLength(1);
    expect(day.store.tasks.listTasks(50).filter((t) => t.task.kind !== 'conversation')).toEqual([]);
    day.phone.say('看看日志', 'after', { sentAt: new Date().toISOString() });
    await day.when('之后说的照常', () => ai!.rounds.length === begun + 1);
    expect(ai!.rounds.at(-1)!.request.prompt).toContain('看看日志');
  });

  describe('几句正合在一轮里处理时说停止（lean_rounds）：不算没处理，回执跟那一轮走到底，不再为它们开轮', () => {
    const texts = ['导出加上日期', '格式用 CSV', '不对，用 xlsx'];
    let cards: Map<number, string>;
    /** 三句合在第 2 轮里跑着；说停止。cards：每句的回执现在写的是什么。 */
    async function stopMerged(solo: boolean) {
      await start([18, 50]);
      setEvalGroups(['lean_rounds']);
      // 个人空间不合，换到一个代码项目
      const repo = join(day.dir, 'demo');
      mkdirSync(repo);
      if (solo) {
        const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo });
        git('init', '-q');
        git('commit', '-q', '--allow-empty', '-m', 'init');
      }
      const ws = day.store.tasks.ensureWorkspace('demo', repo);
      if (solo) day.store.projectSettings.set(ws.id, day.store.projectSettings.get(ws.id).version, { mode: 'solo' });
      day.phone.say('/use 1', 'use', sent(Date.now()));
      await day.minutes(0.3);
      // 回执原地更新：记住每张卡片最后写的
      cards = new Map();
      const edit = day.phone.edit.bind(day.phone);
      vi.spyOn(day.phone, 'edit').mockImplementation(async (address, ref, card) => {
        await edit(address, ref, card);
        cards.set(Number(ref.slice(3)), card.title);
      });
      const send = day.phone.send.bind(day.phone);
      vi.spyOn(day.phone, 'send').mockImplementation(async (address, card) => {
        const ref = await send(address, card);
        cards.set(Number(ref.slice(3)), card.title);
        return ref;
      });
      day.phone.say('看看日志', 'first', sent(Date.now()));
      const first = await turn(1);
      for (const text of texts) day.phone.say(text, text, sent(Date.now()));
      await day.minutes(0.5);
      first.done();
      await turn(2);
      await day.minutes(0.5);
      expect(said().map((w) => [w.status, w.handling])).toEqual([['pending', 'joined'], ['pending', 'joined'], ['running', null]]);
      day.phone.say('停止', 'stop', sent(Date.now()));
      await day.minutes(0.5);
      expect(onPhone('没有处理')).toEqual([]);
    }
    const said = () => day.store.db.all<{ status: string; handling: string | null }>(`SELECT status, handling FROM wakes WHERE trigger = 'user_message' ORDER BY id`).slice(1, 4);
    /** 三句的回执，按先后（第一句的回执、普通答复不算）。 */
    const receipts = () => {
      const ids = day.store.db.all<{ id: number }>(`SELECT id FROM wakes WHERE trigger = 'user_message' ORDER BY id`).slice(1, 4);
      return ids.map(({ id }) => cards.get(Number(day.store.db.get<{ ref: string }>(`SELECT message_ref AS ref FROM channel_messages WHERE subject = ?`, `receipt:${id}`)!.ref.slice(3))));
    };
    afterEach(() => setEvalGroups([]));

    it('团队模式，那一轮照旧跑：没跑完之前不写「已回复」，跑成了一起写', async () => {
      await stopMerged(false);
      expect(receipts()).toEqual([expect.stringContaining('一起处理'), expect.stringContaining('一起处理'), expect.stringContaining('协调助手已开始处理')]);
      ai!.rounds[1]!.done('三件都看了');
      await day.minutes(1);
      expect(receipts()).toEqual(['已回复', '已回复', '已回复']);
      expect(ai!.rounds).toHaveLength(2);
    });

    it('团队模式，那一轮自己没跑成：三句都写没做成，不再为它们开轮', async () => {
      await stopMerged(false);
      ai!.rounds[1]!.emit({ type: 'failed', message: '断了' });
      await day.minutes(3);
      const failed = expect.stringMatching(/^这一轮没做成：Claude Code 这一轮没做完/);
      expect(receipts()).toEqual([failed, failed, failed]);
      expect(ai!.rounds).toHaveLength(2);
    });

    it('单人模式，那一轮被停：前几句写你叫停了', async () => {
      await stopMerged(true);
      await day.minutes(3);
      expect(receipts()).toEqual(['这一轮没做成：你叫停了', '这一轮没做成：你叫停了', expect.stringMatching(/^这一轮没做成：/)]);
      expect(ai!.rounds).toHaveLength(2);
    });
  });

  it('排满了、等着下一分钟的时候说停止：不等；没绑定的人说停止，清不掉排着的', async () => {
    await start([18, 50]);
    for (let i = 0; i < 12; i++) day.phone.say(`第 ${i} 件`, `m${i}`, { sentAt: new Date().toISOString() });
    await day.minutes(0.3);
    const open = () => day.store.db.get<{ n: number }>(`SELECT count(*) AS n FROM inbox WHERE status IN ('pending', 'processing')`)!.n;
    expect(open()).toBe(2);
    day.phone.sink!.inbound({ eventId: 'x', address: day.phone.address(), sender: { externalId: 'ou_other', displayName: '别人' }, body: { kind: 'text', text: '停止', mentionsBot: false } });
    await day.calm();
    expect(open()).toBeGreaterThanOrEqual(2);
    day.phone.say('停止', 'stop', { sentAt: new Date().toISOString() });
    await day.minutes(0.2);
    expect(day.store.db.get(`SELECT 1 AS yes FROM inbox WHERE event_id = 'stop' AND status = 'done'`)).toBeDefined();
    const begun = ai!.rounds.length;
    for (const r of ai!.rounds) r.done();
    await day.minutes(3);
    expect(ai!.rounds).toHaveLength(begun);
    // 第一条在处理；另外 11 条加上别人那句
    expect(day.on('phone', '叫停之前发的 12 条没有处理')).toHaveLength(1);
  });

  it('过后才补投来的停止：它之后说的照样处理', async () => {
    await start([18, 50], true);
    const old = Date.now() - 30 * 60_000;
    for (let i = 0; i < 12; i++) day.phone.say(`第 ${i} 件`, `m${i}`, { sentAt: new Date().toISOString() });
    day.phone.say('停止', 'stop', { sentAt: new Date(old).toISOString() });
    await turn(12);
    expect(day.on('phone', '叫停之前发的')).toEqual([]);
  });

  it('一个会话最多攒 100 条，多的不收、记审计', async () => {
    await start([18, 50], true);
    for (let i = 0; i < 130; i++) day.phone.say('/tasks', `m${i}`);
    await day.minutes(0.5);
    const rows = () => day.store.db.all<{ status: string; n: number }>(`SELECT status, count(*) AS n FROM inbox WHERE event_id LIKE 'm%' GROUP BY status ORDER BY status`);
    const rejected = rows().find((r) => r.status === 'rejected')!.n;
    expect(rejected).toBeGreaterThanOrEqual(20);
    expect(rejected).toBeLessThanOrEqual(30);
    const audits = day.store.db.get<{ n: number }>(`SELECT count(*) AS n FROM events WHERE type = 'channel.inbound_rejected' AND payload LIKE '%rate_limited%'`)!.n;
    expect(audits).toBe(rejected);
    await day.minutes(12);
    expect(rows()).toEqual([{ status: 'done', n: 130 - rejected }, { status: 'rejected', n: rejected }]);
  });

  it('等着的时候退出再打开：接着处理，不丢不重', async () => {
    await start([18, 50], true);
    for (let i = 0; i < 14; i++) day.phone.say('/tasks', `m${i}`);
    await day.minutes(0.5);
    await day.restart();
    await day.minutes(4);
    expect(onPhone('任务').length + onPhone('没有').length).toBeGreaterThanOrEqual(14);
    expect(day.store.db.all(`SELECT 1 FROM inbox WHERE event_id LIKE 'm%' AND status = 'done'`)).toHaveLength(14);
  });
});

describe('过后才收到的话按发的时候算', () => {
  it('问题之前发的「可以」决定不了这个问题；提示词里写明什么时候发的、什么时候收到的，原话不动', async () => {
    await start();
    const before = Date.now();
    await day.minutes(10);
    const { approvalId, questionId } = await asked();
    day.phone.say('可以', 'late', sent(before));
    ai!.rounds[0]!.done();
    const { prompt } = (await turn(2)).request;
    expect(prompt).toContain('这条是 18:5');
    expect(prompt).toContain('才收到');
    const message = day.store.db.get<{ id: number; body: string }>(`SELECT id, body FROM messages WHERE role = 'user' ORDER BY id DESC LIMIT 1`)!;
    expect(message.body).toBe('可以');
    const decide = () => day.s.mcp.call(callerOf(2)!, 'resolve_approvals', { questionId, items: [{ ref: approvalId, decision: 'allow' }], userMessageId: message.id, decisionQuote: '可以' }) as Promise<unknown>;
    await expect(decide()).rejects.toThrow('这条消息早于问题，不能当作对问题的回答');
    expect(day.store.runs.getApproval(approvalId)!.status).toBe('pending');
  });

  for (const [what, extra] of [['问题之后发的', () => sent(Date.now())], ['平台没给发送时间的（照旧按收到的时候）', () => ({})]] as const)
    it(`${what}「可以」照常决定`, async () => {
      await start();
      const { approvalId, questionId } = await asked();
      day.phone.say('可以', 'reply', extra());
      ai!.rounds[0]!.done();
      expect((await turn(2)).request.prompt).not.toContain('才收到');
      const { id } = day.store.db.get<{ id: number }>(`SELECT id FROM messages WHERE role = 'user' ORDER BY id DESC LIMIT 1`)!;
      await day.s.mcp.call(callerOf(2)!, 'resolve_approvals', { questionId, items: [{ ref: approvalId, decision: 'allow' }], userMessageId: id, decisionQuote: '可以' });
      expect(day.store.runs.getApproval(approvalId)!.status).not.toBe('pending');
    });

  /** 这条消息触发的那一轮里，拿它去批。 */
  const decideWith = async (round: number, { questionId, approvalId }: { questionId: string; approvalId: string }, quote = '可以') => {
    const { id } = day.store.db.get<{ id: number }>(`SELECT id FROM messages WHERE role = 'user' ORDER BY id DESC LIMIT 1`)!;
    return day.s.mcp.call(callerOf(round)!, 'resolve_approvals', { questionId, items: [{ ref: approvalId, decision: 'allow' }], userMessageId: id, decisionQuote: quote }) as Promise<unknown>;
  };
  const status = (approvalId: string) => day.store.runs.getApproval(approvalId)!.status;
  const SAY_AGAIN = '还没法确认这句是问题之前还是之后发的';
  const HALF = 30 * 60_000;

  for (const [what, fast] of [['慢 10 分钟', 10 * 60_000], ['慢 3 秒', 3_000], ['快 10 分钟', -10 * 60_000]] as const)
    it(`电脑的钟比平台${what}：处理之前先对钟，问题之前发的批不了，之后发的照常批`, async () => {
      await start();
      day.phone.fast = fast;
      const q = await asked();
      const at = Date.parse(day.store.questions.get(q.questionId)!.createdAt);
      await day.minutes(5);
      day.phone.say('可以了', 'stale', sent(at - 5_000 + fast));
      ai!.rounds[0]!.done();
      expect((await turn(2)).request.prompt).toContain('不要用 resolve_approvals');
      await expect(decideWith(2, q)).rejects.toThrow('这条消息早于问题');
      expect(status(q.approvalId)).toBe('pending');
      ai!.rounds[1]!.done();
      await day.minutes(1);
      const late = onPhone('才收到').length;
      day.phone.say('可以了', 'fresh', sent(Date.now() + fast));
      await turn(3);
      await decideWith(3, q);
      expect(status(q.approvalId)).not.toBe('pending');
      expect(onPhone('才收到')).toHaveLength(late);
    });

  it('没对过钟：只说一句「可以」的当场请他再说一次，不叫协调助手；带别的话的交给它，批不了，重启以后也批不了；都不说晚到', async () => {
    await start();
    day.phone.fast = null;
    const q = await asked();
    await day.minutes(10);
    day.phone.say('可以', 'a', sent(Date.now() - HALF));
    ai!.rounds[0]!.done();
    await day.minutes(1);
    expect(onPhone(SAY_AGAIN)).toHaveLength(1);
    expect(ai!.rounds).toHaveLength(1);
    day.phone.say('可以，装吧', 'b', sent(Date.now() - HALF));
    expect((await turn(2)).request.prompt).toContain('分不清这条消息是问题之前还是之后发的');
    await expect(decideWith(2, q)).rejects.toThrow('分不清');
    await expect(decideWith(2, q, '装吧')).rejects.toThrow('分不清');
    expect(status(q.approvalId)).toBe('pending');
    expect([...onPhone('才收到'), ...ai!.rounds.filter((r) => r.request.prompt.includes('才收到'))]).toEqual([]);
    const { id } = day.store.db.get<{ id: number }>(`SELECT max(id) AS id FROM messages WHERE role = 'user'`)!;
    for (const round of ai!.rounds) round.done();
    await day.minutes(1);
    await day.restart();
    expect(day.store.questions.refusal(q.questionId, id)).toContain('分不清');
    expect(day.store.questions.claimDecision(q.questionId, id)).toBe(false);
  });

  it('平台不说现在几点，但有一条发成功过：也算对过', async () => {
    await start();
    day.phone.fast = null;
    const send = day.phone.send.bind(day.phone);
    day.phone.send = async (address, card) => {
      const ref = await send(address, card);
      day.phone.sink!.clock!(Date.now() + 10 * 60_000);
      return ref;
    };
    const q = await asked();
    day.phone.say('可以了', 'a', sent(Date.now() + 10 * 60_000));
    ai!.rounds[0]!.done();
    await turn(2);
    await decideWith(2, q);
    expect(status(q.approvalId)).not.toBe('pending');
  });

  it('对过钟以后平台问不到了、电脑的钟又往回调了：不拿旧的换算，问题之前发的批不了', async () => {
    await start();
    // 第一句带发送时刻：处理它之前对了一次钟
    const q = await asked(sent(Date.now()));
    const at = Date.parse(day.store.questions.get(q.questionId)!.createdAt);
    // 平台比电脑快 10 分钟（电脑往回调了），从这里起问不到
    day.phone.fast = null;
    await day.minutes(20);
    const asks = day.phone.clockAsked;
    day.phone.say('可以，装吧', 'stale', sent(at - 60_000 + 10 * 60_000));
    ai!.rounds[0]!.done();
    expect((await turn(2)).request.prompt).toContain('分不清这条消息是问题之前还是之后发的');
    expect(day.phone.clockAsked).toBeGreaterThan(asks);
    await expect(decideWith(2, q)).rejects.toThrow('分不清');
    expect(status(q.approvalId)).toBe('pending');
  });

  it('对过以后电脑的钟被往回调：作废重对，问题之前发的还是批不了', async () => {
    await start();
    const q = await asked();
    const at = Date.parse(day.store.questions.get(q.questionId)!.createdAt);
    day.phone.say('先问问', 'x', sent(Date.now()));
    await day.minutes(0.5);
    // 平台比电脑快 20 分钟，等于电脑往回调了 20 分钟；上次对钟还不到一分钟
    day.phone.fast = 20 * 60_000;
    const asks = day.phone.clockAsked;
    day.phone.say('可以了', 'stale', sent(at - 3_000 + 20 * 60_000));
    ai!.rounds[0]!.done();
    await turn(2);
    ai!.rounds[1]!.done();
    await turn(3);
    expect(day.phone.clockAsked).toBeGreaterThan(asks);
    await expect(decideWith(3, q)).rejects.toThrow('这条消息早于问题');
    expect(status(q.approvalId)).toBe('pending');
  });

  it('一分钟里来很多条只问一次时间；问不到也不卡住', async () => {
    await start([18, 50], true);
    await day.minutes(2);
    const asks = day.phone.clockAsked;
    for (let i = 0; i < 8; i++) day.phone.say('/tasks', `m${i}`, sent(Date.now()));
    await day.minutes(0.5);
    expect(day.phone.clockAsked).toBe(asks + 1);
    day.phone.clock = () => new Promise(() => {});
    await day.minutes(2);
    day.phone.say('/tasks', 'slow', sent(Date.now()));
    await day.minutes(0.5);
    expect(day.store.db.get<{ status: string }>(`SELECT status FROM inbox WHERE event_id = 'slow'`)!.status).toBe('done');
  });

  it('引用了问题那张卡片的：没对过钟也算回答；引用别的卡片的：时间在后也不算', async () => {
    await start();
    day.phone.fast = null;
    const q = await asked();
    const conversation = day.store.channels.activeDirectConversations()[0]!;
    const ref = day.store.outbox.messageRef(conversation.id, `question:${q.questionId}`)!;
    day.store.db.run(`INSERT INTO channel_messages (conversation_id, subject, message_ref, updated_at) VALUES (?, 'plan:other', 'om_other', ?)`, conversation.id, new Date().toISOString());
    const quote = (text: string, eventId: string, replyTo: string) => day.phone.say(text, eventId, { ...sent(Date.now() - HALF), body: { kind: 'text', text, mentionsBot: false, replyTo } });
    quote('可以', 'other', 'om_other');
    ai!.rounds[0]!.done();
    expect((await turn(2)).request.prompt).toContain('引用了别的卡片');
    await expect(decideWith(2, q)).rejects.toThrow('引用了别的卡片');
    ai!.rounds[1]!.done();
    quote('可以', 'same', ref);
    await turn(3);
    await decideWith(3, q);
    expect(status(q.approvalId)).not.toBe('pending');
  });

  it('「10 分钟后」按发的时候算，已经过了的不建、说清楚；「明天 9 点」算的是发的那天的明天', async () => {
    await start([23, 40]);
    const at = day.at(1, 23, 50);
    await day.sleepUntil(day.at(2, 8, 45));
    day.phone.say('10 分钟后提醒我喝水', 'a', sent(at));
    day.phone.say('提醒我明天 9 点开会', 'b', sent(at));
    await day.minutes(1);
    const [water, meeting] = onPhone().map((x) => x.body);
    expect(water).toContain('「10 分钟后提醒我喝水」是 12 月 17 日');
    expect(water).toContain('23:50 发的，08:45 才收到');
    expect(water).toContain('已经过了，没有照做');
    expect(meeting).toContain('12 月 18 日（周五）09:00');
    expect(meeting).toContain('才收到');
    expect(day.store.todos.allOpen().map((t) => t.title)).toEqual(['开会']);
    expect(ai!.rounds).toHaveLength(0);
  });

  it('/dnd 2 小时是一小时前发的：只剩一小时；早过了的不设，说清楚', async () => {
    await start();
    day.phone.say('/dnd 2h', 'a', sent(Date.now() - HOUR));
    await day.minutes(0.5);
    const until = Date.parse(day.s.delivery.view().until!);
    expect(Math.round((until - Date.now()) / 60_000)).toBeGreaterThanOrEqual(58);
    expect(Math.round((until - Date.now()) / 60_000)).toBeLessThanOrEqual(61);
    day.s.delivery.end();
    day.phone.say('/dnd 30m', 'b', sent(Date.now() - HOUR));
    await day.minutes(0.5);
    expect(day.s.delivery.view().active).toBe(false);
    expect(onPhone('没有照做')).toHaveLength(1);
  });

  it('不到 5 分钟的不提晚到；命令的回执过了 5 分钟的末尾写明', async () => {
    await start();
    day.phone.say('/tasks', 'a', sent(Date.now() - 4 * 60_000));
    await day.minutes(0.5);
    expect(onPhone('才收到')).toEqual([]);
    day.phone.say('/tasks', 'b', sent(Date.now() - 6 * 60_000));
    await day.minutes(0.5);
    expect(onPhone('才收到')).toHaveLength(1);
  });
});

describe('恢复确认框里「那之后有几条对话」', () => {
  it('按到达的先后数：备份以后来了一条晚到的话，前后的都数在内', async () => {
    await start([18, 50], true);
    const backup = new Date().toISOString();
    const last = day.store.db.get<{ id: number }>(`SELECT max(id) AS id FROM messages`)!.id ?? 0;
    const since = () => day.store.db.get<{ n: number }>(`SELECT count(*) AS n FROM messages WHERE id > ?`, last)!.n;
    await day.minutes(10);
    day.phone.say('备份以后说的第一句', 'a');
    await day.minutes(3);
    day.phone.say('备份以前发、现在才到的', 'b', sent(Date.parse(backup) - 5 * 60_000));
    await day.minutes(3);
    expect(since()).toBeGreaterThanOrEqual(4);
    expect(day.store.restores.lossSince(backup).messages).toBe(since());
    expect(day.store.restores.lossSince(new Date().toISOString()).messages).toBe(0);
  });
});

describe('不确定送没送到', () => {
  it('提醒：回到电脑前说一次，不重发、重启不重说；做完了的不说；设置页列得出来', async () => {
    await start();
    for (const t of ['明天 9 点半提醒我吃药', '明天 9 点 40 分提醒我喝水']) day.remind(t);
    await day.sleepUntil(day.at(2, 9, 20));
    await day.lock(true);
    day.phone.net = 'lost';
    await day.until(day.at(2, 9, 50));
    day.phone.net = 'on';
    const water = day.store.todos.allOpen().find((t) => t.title === '喝水')!;
    await day.s.handlers['todo.act']!({ todoId: water.id, expectedVersion: water.version, action: 'done' });
    expect(day.on('desktop', '不确定')).toEqual([]);
    await day.lock(false);
    expect(day.on('desktop', '不确定').map((x) => x.body)).toEqual(['有 1 条提醒不确定手机上收到没有：09:30 吃药']);
    await day.minutes(10);
    await day.restart();
    await day.lock(true);
    await day.lock(false);
    await day.minutes(10);
    expect(day.on('desktop', '不确定')).toHaveLength(1);
    expect(onPhone('吃药')).toHaveLength(1);
    const [feishu] = (await day.s.handlers['channel.overview']!({})) as { unsure: { title: string }[] }[];
    expect(feishu!.unsure.map((u) => u.title)).toEqual(['到点提醒：喝水', '到点提醒：吃药']);
    await day.sleepUntil(day.at(10, 9));
    expect(((await day.s.handlers['channel.overview']!({})) as { unsure: { title: string }[] }[])[0]!.unsure).toEqual([]);
  });

  it('问题卡片结果不明：审批另发的那张先说是同一件事；电脑上处理过以后点哪张都说已经处理过了，只执行一次', async () => {
    await start();
    day.phone.say('把依赖装上', 'first');
    await turn(1);
    day.phone.net = 'lost';
    const run = day.store.runs.latestRun(main().subtaskId)!;
    const approval = day.store.runs.requestApproval({ runId: run.id, kind: 'command', riskLevel: 'medium', summary: '装依赖', detail: 'pnpm install', cwd: day.dir, nativeRequestId: null, ttlMs: 20 * HOUR }).record;
    day.store.db.run(`UPDATE workspaces SET remote_approval_level = 'L2'`);
    day.s.mcp.call(callerOf(1)!, 'suggest_decision', { text: '要装依赖吗？', items: [{ ref: approval.id, decision: 'allow' }] });
    await day.minutes(0.5);
    day.phone.net = 'on';
    await day.minutes(6);
    const first = onPhone('要装依赖吗')[0]!;
    const second = onPhone('上一张可能没送到')[0]!;
    expect(second.body.split('\n')[0]).toBe('上一张可能没送到，这是同一件事。');
    // 两张上都有按钮；先点头一张（其实到了），再点后一张
    day.phone.click(first.buttons!.find((b) => /可以|同意|允许|按建议/.test(b.label))!.token, 'c1');
    await day.minutes(0.5);
    const decided = day.store.runs.getApproval(approval.id)!;
    expect(decided.status).not.toBe('pending');
    day.phone.click(second.buttons!.find((b) => b.label.includes('拒绝'))!.token, 'c2');
    await day.minutes(0.5);
    expect(onPhone('这个审批已经处理过了')).toHaveLength(1);
    expect(day.store.runs.getApproval(approval.id)!.status).toBe(decided.status);
  });

  it('问题卡片到了的：不另发，也没有那句话', async () => {
    await start();
    await asked();
    await day.minutes(6);
    expect(onPhone('上一张可能没送到')).toEqual([]);
  });
});

describe('睡着、断网不算出错', () => {
  it('一轮做到一半睡了 9 小时：醒来它的工具照常能用；审批照墙上的钟过期', async () => {
    await start();
    day.phone.say('看看', 'a');
    await turn(1);
    const run = day.store.runs.latestRun(main().subtaskId)!;
    const approval = day.store.runs.requestApproval({ runId: run.id, kind: 'command', riskLevel: 'medium', summary: '装依赖', detail: 'x', cwd: day.dir, nativeRequestId: null, ttlMs: HOUR / 2 }).record;
    await day.sleepUntil(Date.now() + 9 * HOUR);
    await day.minutes(1);
    expect(callerOf(1)).toBeDefined();
    expect(day.store.runs.getRun(run.id)!.status).toBe('running');
    expect(day.store.runs.getApproval(approval.id)!.status).toBe('expired');
    // 醒着做了很久也一样，只要这一轮还在跑；做完了才作废
    await day.minutes(6 * 60);
    expect(callerOf(1)).toBeDefined();
    ai!.rounds[0]!.done('看完了');
    await day.minutes(1);
    expect(callerOf(1)).toBeUndefined();
  });

  it('断网时一轮做完：回复恢复后到一次，写明是几点的', async () => {
    await start();
    day.phone.say('看看', 'a');
    await turn(1);
    day.phone.cut();
    ai!.rounds[0]!.done('看完了，没问题');
    await day.minutes(20);
    expect(onPhone('看完了')).toEqual([]);
    day.phone.back();
    await day.minutes(2);
    expect(onPhone('看完了')).toHaveLength(1);
    expect(onPhone('看完了')[0]!.body).toContain('发出，晚到了');
  });

  it('两个项目在巡检时断网：电脑上只说一句，不说哪个项目出事；没说过异常的恢复了也不说；手机上什么都没有', async () => {
    let up = true;
    const githubFetch = (async (url: string) => {
      if (!up) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
      const body = /repos\/a\/[bc]$/.test(url) ? { default_branch: 'main', private: false } : url.includes('actions') ? { workflow_runs: [] } : [];
      return new Response(JSON.stringify(body), { status: 200, headers: { date: new Date().toUTCString() } });
    }) as never;
    day = await fakeDay([18, 50], { githubFetch });
    for (const n of ['b', 'c']) {
      const dir = `${day.dir}/${n}`;
      mkdirSync(dir);
      execFileSync('git', ['-C', dir, 'init', '-q']);
      execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', `https://github.com/a/${n}.git`]);
      await day.s.inspection.enable(day.store.tasks.ensureWorkspace(`项目${n}`, dir).id);
    }
    await day.minutes(20);
    const outage = async (minutes: number) => {
      day.seen.length = 0;
      up = false;
      day.phone.cut();
      await day.minutes(minutes);
      up = true;
      day.phone.back();
      await day.minutes(100);
      return day.seen.map((x) => [x.where, x.title]);
    };
    expect(await outage(100)).toEqual([['desktop', '巡检：连不上 GitHub，巡检先等着']]);
    // 又断一次再说一次
    expect(await outage(100)).toEqual([['desktop', '巡检：连不上 GitHub，巡检先等着']]);
  });
});
