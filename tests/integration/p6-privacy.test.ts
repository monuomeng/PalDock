/**
 * 清除以后还搜不搜得到（P6-07，表见 docs/ops/where-content-shows.md）：用真的服务走一遍，埋几个词，清除，再把库里每张表的每一列翻一遍。
 * 剩下的只能是回执里写明不清的那几处；新一轮的提示词、日志、手机和电脑上都不再出现。
 */
import type { MainSessionRecord } from '@paldock/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeAssistant, fakeDay, type FakeDay } from './fake-day.js';

let day: FakeDay;
afterEach(() => day?.end());

/** 库里哪些「表.列」有这个词（全文索引的影子表不看，它照 messages 走）。 */
function where(word: string): string[] {
  const { db } = day.store;
  const found = new Set<string>();
  for (const { name } of db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'messages_fts%'`))
    for (const row of db.all(`SELECT * FROM "${name}"`)) for (const [column, value] of Object.entries(row)) if (String(value).includes(word)) found.add(`${name}.${column}`);
  return [...found].sort();
}
const personal = () => (day.s.coordinator.sessions(day.store.tasks.listWorkspaces().find((w) => w.kind === 'personal')!.id) as unknown as MainSessionRecord[])[0]!.sessionId;
const run = (command: string, args: object) => day.s.handlers[command]!(args) as never;
const clear = () => (run('personal.clear', {}) as { receipt: string }).receipt;

/** 说一句，等这一轮开始，回一句，等它结束；返回这一轮的提示词。 */
async function round(claude: FakeAssistant, say: () => unknown, reply = '好的') {
  const n = claude.rounds.length;
  say();
  await day.when(`第 ${n + 1} 轮开始`, () => claude.rounds.length > n);
  claude.rounds[n]!.done(reply);
  await day.when('这一轮结束', () => day.store.db.get(`SELECT 1 FROM wakes WHERE status IN ('pending', 'running')`) === undefined);
  return claude.rounds[n]!.request.prompt;
}
const withClaude = async () => {
  const claude = new FakeAssistant();
  day = await fakeDay([18, 50], { runtimes: { claude } });
  return claude;
};

describe('清除个人数据以后', () => {
  it('偏好、待办、提醒、发到手机的卡片：库里只剩你说的原话那几处；同一个对话和别的对话的下一轮都不再带，日志里没有', async () => {
    const claude = await withClaude();
    let sent = 0;
    const first = personal();
    const send = (text: string, sessionId = first) => run('chat.send', { sessionId, text, idempotencyKey: `k-${++sent}` });
    send('记住，汇报时先说柒柒肆玖');
    day.remind('每天 9 点半提醒我吃玖壹伍陆');
    const todo = day.store.db.get<{ id: string; version: number }>(`SELECT id, version FROM todos`)!;
    day.store.todos.update(todo.id, todo.version, { note: '放在叁捌贰零', nextStep: '问伍零贰玖' });
    expect(await round(claude, () => send('明天有什么'))).toContain('柒柒肆玖');
    await day.sleepUntil(day.at(2, 9, 20));
    await day.lock(true);
    await day.until(day.at(2, 9, 35));
    expect(day.on('phone', '玖壹伍陆')).toHaveLength(1);
    expect(where('玖壹伍陆')).toEqual(expect.arrayContaining(['deliveries.title', 'outbox.payload', 'todos.title']));

    expect(clear()).toContain('PalDock 记下的发给助手的内容里已经发过的也不清');
    // 你说的原话：消息、唤醒那一条、发给助手的提示词。要清就删那个对话（下一条用例）
    expect(where('柒柒肆玖')).toEqual(['messages.body', 'prompt_blobs.body', 'wakes.summary']);
    for (const word of ['玖壹伍陆', '叁捌贰零', '伍零贰玖']) expect([word, where(word)]).toEqual([word, []]);

    const fresh = (run('chat.newSession', { workspaceId: day.store.tasks.listWorkspaces()[0]!.id }) as MainSessionRecord).sessionId;
    const prompts = [await round(claude, () => send('再看看')), await round(claude, () => send('你好', fresh))];
    for (const word of ['柒柒肆玖', '玖壹伍陆', '叁捌贰零', '伍零贰玖']) {
      expect(prompts.map((p) => p.includes(word))).toEqual([false, false]);
      expect(day.logs.join('\n')).not.toContain(word);
    }
    // 照实写的那一处：在原来那个对话里换新会话，会带上最近的消息，助手又看得到你说过的那一句
    day.store.coordinator.requestFresh([first]);
    expect(await round(claude, () => send('接着说'))).toContain('柒柒肆玖');
  });

  it('断网时排着的提醒：清除以后回到电脑前不弹，网好了手机上也不来', async () => {
    day = await fakeDay();
    day.remind('每天 9 点半提醒我吃玖壹伍陆');
    await day.sleepUntil(day.at(2, 9, 20));
    await day.lock(true);
    day.phone.cut();
    await day.until(day.at(2, 9, 50));
    expect(day.store.outbox.waiting('delivery:todo:')).toHaveLength(1);
    clear();
    expect(where('玖壹伍陆')).toEqual([]);
    await day.lock(false);
    await day.minutes(2);
    day.phone.back();
    await day.minutes(5);
    expect(day.seen.filter((x) => x.body.includes('玖壹伍陆'))).toEqual([]);
  });
});

describe('删掉那个对话以后', () => {
  it('手机上聊的：库里一处都不剩，连发到手机的那份和对话的名字', async () => {
    const claude = await withClaude();
    await round(claude, () => day.phone.say('我明天去柒柒肆玖', 'e1'), '好的，记得带玖壹伍陆');
    await day.minutes(1);
    expect(day.on('phone', '玖壹伍陆')).toHaveLength(1);
    const sessionId = personal();
    day.store.coordinator.renameMainSession(sessionId, '去柒柒肆玖', 'auto');
    expect(where('玖壹伍陆')).toEqual(['messages.body', 'outbox.payload']);
    // 全文索引的影子表翻不出来，走产品的搜索
    const search = (query: string) => (run('messages.search', { query, limit: 20 }) as unknown[]).length;
    expect([search('柒柒肆玖'), search('玖壹伍陆')]).toEqual([1, 1]);
    run('chat.delete', { sessionId });
    expect([search('柒柒肆玖'), search('玖壹伍陆')]).toEqual([0, 0]);
    expect([where('柒柒肆玖'), where('玖壹伍陆')]).toEqual([[], []]);
  });
});
