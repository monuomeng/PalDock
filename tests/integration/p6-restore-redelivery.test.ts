/**
 * 恢复数据以前发的话，平台又投来一次（P6-02，设计稿 restore-design.md 12.9）：分不清做过没有的不照做，等他点；点了也不能拿来批现在的事。
 */
import { voidAfterRestore, type McpCaller } from '@paldock/application';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeAssistant, fakeDay, type FakeDay } from './fake-day.js';

const HOUR = 3_600_000;
let day: FakeDay;
let ai: FakeAssistant;
let restoredAt: number;
afterEach(async () => {
  ai.auto = true;
  for (const round of ai.rounds) round.done();
  await day.minutes(4);
  await day.end();
});

/** 开着的服务上把恢复那一步走一遍，再过一会儿。真换数据库文件的在 p6-restore.test.ts。 */
async function restored(auto = true): Promise<void> {
  ai = new FakeAssistant();
  ai.auto = auto;
  day = await fakeDay([18, 50], { runtimes: { claude: ai } });
  day.store.transaction(() => void voidAfterRestore(day.store, new Date(), null));
  await keep();
  restoredAt = Date.now();
  day.seen.length = 0;
  await day.minutes(5);
}
/** 他在电脑上点「都还是我的，继续用」。 */
const keep = () => day.s.handlers['restore.keepAccounts']!({ accountIds: day.store.restores.waitingAccounts().map((a) => a.id) });
const sent = (ms: number) => ({ sentAt: new Date(ms).toISOString() });
const say = async (text: string, id: string, extra: object = {}) => {
  day.phone.say(text, id, extra);
  await day.minutes(0.5);
};
/** 一共开始了 n 轮；多走 25 秒，看没有多出来的。 */
const rounds = async (n: number) => {
  await day.when(`第 ${n} 轮开始`, () => ai.rounds.length >= n);
  for (let i = 0; i < 5; i++) await day.go(5_000);
  expect(ai.rounds).toHaveLength(n);
};
const cards = (title: string) => day.on('phone', title);
const held = () => day.s.channels.held();
const waiting = () => day.store.db.all<{ payload: string }>(`SELECT payload FROM events WHERE type = 'data.held_changed' ORDER BY seq`).map((e) => (JSON.parse(e.payload) as { waiting: number }).waiting);

describe('恢复数据以前发的话又投来', () => {
  it('不叫协调助手、不建任务；手机上一张卡、电脑上一条，带原话；同一条再投不回第二张；恢复以后发的照常', async () => {
    await restored();
    await say('把登录页改了', 'old', sent(restoredAt - HOUR));
    await rounds(0);
    expect(cards('这句没有照做').map((c) => c.body)).toEqual([expect.stringContaining('把登录页改了')]);
    expect(held()).toMatchObject([{ provider: 'feishu', text: '把登录页改了', at: new Date(restoredAt - HOUR).toISOString() }]);
    await say('把登录页改了', 'old', sent(restoredAt - HOUR));
    expect(cards('这句没有照做')).toHaveLength(1);
    // 离得太近分不清先后的也问
    await say('改标题', 'close', sent(restoredAt + 1_500));
    expect(held()).toHaveLength(2);
    await say('看看日志', 'new', sent(restoredAt + 3_000));
    await rounds(1);
    expect(held()).toHaveLength(2);
    expect(waiting()).toEqual([1, 2]);
  });

  it('在手机上点「再交给协调助手」才交，只交一次；电脑上那条跟着没了', async () => {
    await restored();
    await say('把登录页改了', 'old', sent(restoredAt - 26 * HOUR));
    const [{ token }] = held() as [{ token: string }];
    day.phone.click(token, 'c1');
    await day.minutes(1);
    await rounds(1);
    expect(ai.rounds[0]!.request.prompt).toContain('把登录页改了');
    expect(ai.rounds[0]!.request.prompt).toContain('才收到');
    expect(cards('再交给协调助手了')).toHaveLength(1);
    expect(held()).toEqual([]);
    day.phone.click(token, 'c2');
    await day.minutes(1);
    await rounds(1);
    expect(cards('这个按钮已失效')).toHaveLength(1);
    await expect((async () => day.s.handlers['restore.settleHeld']!({ token, forward: true }))()).rejects.toThrow('已经处理过了');
  });

  it('再交的话里「明天」按当时算：早过了的不建提醒', async () => {
    await restored();
    await say('明天 9 点提醒我交周报', 'old', sent(restoredAt - 50 * HOUR));
    day.phone.click(held()[0]!.token, 'c1');
    await rounds(0);
    expect(day.store.todos.allOpen()).toEqual([]);
    expect(cards('已经过了，没有照做')).toHaveLength(1);
  });

  it('在电脑上点一样：再交，或者不用了；手机上那张卡跟着改', async () => {
    await restored();
    await say('把登录页改了', 'a', sent(restoredAt - HOUR));
    await say('把标题改了', 'b', sent(restoredAt - HOUR));
    const [a, b] = (await day.s.handlers['restore.held']!({})) as { token: string }[];
    await day.s.handlers['restore.settleHeld']!({ token: b!.token, forward: false });
    await day.minutes(0.5);
    await rounds(0);
    expect(cards('这句不做了')).toHaveLength(1);
    await day.s.handlers['restore.settleHeld']!({ token: a!.token, forward: true });
    await day.minutes(1);
    await rounds(1);
    expect(cards('再交给协调助手了')).toHaveLength(1);
    expect(held()).toEqual([]);
    expect(waiting()).toEqual([1, 2, 1, 0]);
  });

  it('旧的「可以」点了再交，也批不了现在等着的审批', async () => {
    await restored(false);
    await say('可以', 'old', sent(restoredAt - HOUR));
    await say('把依赖装上', 'new', sent(restoredAt + 60_000));
    await rounds(1);
    const main = day.store.coordinator.getMainSession(day.store.channels.activeDirectConversations()[0]!.mainSessionId!)!;
    const caller = (n: number): McpCaller => day.s.mcp.authenticate(ai.rounds[n]!.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
    const run = day.store.runs.latestRun(main.subtaskId)!;
    const approvalId = day.store.runs.requestApproval({ runId: run.id, kind: 'command', riskLevel: 'medium', summary: '装依赖', detail: 'pnpm install', cwd: day.dir, nativeRequestId: null, ttlMs: 20 * HOUR }).record.id;
    const { questionId } = day.s.mcp.call(caller(0), 'suggest_decision', { text: '要装依赖吗？', items: [{ ref: approvalId, decision: 'allow' }] }) as { questionId: string };
    await day.minutes(1);
    day.phone.click(held()[0]!.token, 'c1');
    await day.minutes(0.5);
    ai.rounds[0]!.done();
    await day.minutes(1);
    await rounds(2);
    const { id } = day.store.db.get<{ id: number }>(`SELECT id FROM messages WHERE role = 'user' AND body = '可以'`)!;
    await expect(day.s.mcp.call(caller(1), 'resolve_approvals', { questionId, items: [{ ref: approvalId, decision: 'allow' }], userMessageId: id, decisionQuote: '可以' }) as Promise<unknown>).rejects.toThrow('以前的话重新交来的');
    expect(day.store.runs.getApproval(approvalId)!.status).toBe('pending');
  });

  it('没和平台对过钟：比恢复晚一天以内的都问，再晚的当新话；平台没给时刻的，头一天也问', async () => {
    await restored();
    day.phone.fast = null;
    await say('第一句', 'a', sent(restoredAt + 2 * HOUR));
    await say('第二句', 'b');
    expect(held().map((m) => m.text)).toEqual(['第一句', '第二句']);
    await rounds(0);
    await day.minutes(24 * 60);
    await say('第三句', 'c', sent(restoredAt + 24.1 * HOUR));
    await say('第四句', 'd');
    await rounds(2);
    expect(held()).toHaveLength(2);
    expect(ai.rounds.map((r) => r.request.prompt.match(/第[三四]句/)?.[0])).toEqual(['第三句', '第四句']);
  });

  it('只说「停止」的照常；直接改东西的命令不照做，请他再发一次；只是看的照常', async () => {
    await restored();
    const { id } = day.store.tasks.ensureWorkspace('商城', `${day.dir}/shop`);
    expect(id).toBeTruthy();
    await say('停止', 's', sent(restoredAt - HOUR));
    await say('停止，再把登录页改了', 's2', sent(restoredAt - HOUR));
    expect(held().map((m) => m.text)).toEqual(['停止，再把登录页改了']);
    await say('/dnd 23h', 'd', sent(restoredAt - 60_000));
    await say('/use 1', 'u', sent(restoredAt - HOUR));
    expect(cards('这个命令没有照做')).toHaveLength(2);
    expect(day.store.focus.current()).toBeUndefined();
    expect(day.store.channels.activeDirectConversations()[0]!.defaultWorkspaceId).toBeNull();
    await say('/tasks', 't', sent(restoredAt - HOUR));
    expect(cards('这个命令没有照做')).toHaveLength(2);
  });

  it('没恢复过的：多早发的都照常', async () => {
    ai = new FakeAssistant();
    ai.auto = true;
    day = await fakeDay([18, 50], { runtimes: { claude: ai } });
    await say('看看日志', 'old', sent(Date.now() - 48 * HOUR));
    await rounds(1);
    expect(held()).toEqual([]);
  });
});
