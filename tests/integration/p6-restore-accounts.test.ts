/**
 * 数据换过以后，这份数据里绑定着的手机账号、对外接口的令牌（独立审查第 2 条）：后来解绑、作废过没有，这份数据不知道。
 * 账号先停用、等他在电脑上确认，令牌全部作废；一直从「待我处理」那张卡走。
 */
import { clearPersonalData, voidAfterRestore } from '@paldock/application';
import type { RestoreNotice } from '@paldock/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeAssistant, fakeDay, type FakeDay } from './fake-day.js';

let day: FakeDay;
let ai: FakeAssistant;
afterEach(async () => {
  await day.minutes(4); // 起了的那一轮收完再停
  await day.end();
});

const swap = () => day.store.transaction(() => void voidAfterRestore(day.store, new Date(), null));
async function open(): Promise<void> {
  ai = new FakeAssistant();
  ai.auto = true;
  day = await fakeDay([18, 50], { runtimes: { claude: ai } });
}
const call = async <T = void>(name: string, args: object = {}) => (await day.s.handlers[name]!(args)) as T;
const notice = () => call<RestoreNotice | null>('restore.notice');
const say = async (text: string, id: string) => {
  day.phone.say(text, id, { sentAt: new Date().toISOString() });
  await day.minutes(0.5);
};
const cards = (title: string) => day.on('phone', title);
const ASK = '请先在电脑上确认这个账号';

describe('数据换过以后的手机账号和对外令牌', () => {
  it('确认之前不处理、只回一句、也不往那边发；重启还在等；说还是我的才接着用', async () => {
    await open();
    swap();
    day.seen.length = 0;
    await say('把登录页改了', 'a');
    await say('在吗', 'b');
    expect(cards(ASK)).toHaveLength(1);
    expect(day.s.channels.held()).toEqual([]);
    expect(day.store.channels.activeDirectConversations()).toEqual([]);

    await day.restart();
    await say('还在吗', 'c');
    expect(cards(ASK)).toHaveLength(1);
    const shown = (await notice())!;
    expect(shown.accounts).toMatchObject([{ provider: 'feishu', displayName: 'me', told: true }]);
    // 点了「知道了」，账号没确认的还在
    await call('restore.acknowledge', { seq: shown.seq });
    expect(await notice()).toMatchObject({ lines: [], accounts: [{ displayName: 'me' }] });
    expect(ai.rounds).toEqual([]);

    await call('restore.keepAccounts', { accountIds: shown.accounts.map((a) => a.id) });
    expect(await notice()).toBeNull();
    await day.minutes(1);
    expect(cards('账号确认好了')).toHaveLength(1);
    await say('看看日志', 'd');
    await day.when('照常交给协调助手', () => ai.rounds.length === 1);
    expect(ai.rounds[0]!.request.prompt).toContain('看看日志');
    expect(ai.rounds[0]!.request.prompt).not.toContain('把登录页改了');
  });

  it('旁边点「解绑」：不再等，以后的消息一律拒绝，不回；再点「都还是我的」也绑不回去', async () => {
    await open();
    swap();
    const [account] = (await notice())!.accounts;
    await call('channel.setAccountStatus', { accountId: account!.id, expectedVersion: account!.version, status: 'revoked' });
    expect((await notice())!.accounts).toEqual([]);
    await call('restore.keepAccounts', { accountIds: [account!.id] });
    expect(day.store.channels.getAccount(account!.id)!.status).toBe('revoked');
    day.seen.length = 0;
    await say('在吗', 'a');
    expect(day.seen).toEqual([]);
    expect(ai.rounds).toEqual([]);
  });

  it('群里说的不处理也不回；换过两次、备份里本来就在等的，重新等、重新回一句', async () => {
    await open();
    swap();
    await say('在吗', 'a');
    swap();
    expect((await notice())!.accounts).toMatchObject([{ told: false }]);
    day.seen.length = 0;
    day.phone.sayInGroup('在吗', 'g');
    await day.minutes(0.5);
    expect(day.seen).toEqual([]);
    await say('在吗', 'b');
    expect(cards(ASK)).toHaveLength(1);
  });

  it('清除个人数据以后账号还在等', async () => {
    await open();
    swap();
    clearPersonalData(day.store, () => {});
    expect((await notice())!.accounts).toHaveLength(1);
  });

  it('对外接口的令牌全部作废；卡片说授权、能批到哪、群回到了当时的样子', async () => {
    await open();
    const [project] = day.store.tasks.listWorkspaces();
    day.store.externalClients.create({ name: '甲', tokenHash: 'h1', workspaceIds: [project!.id] });
    day.store.externalClients.create({ name: '乙', tokenHash: 'h2', workspaceIds: [project!.id] });
    swap();
    expect(day.store.externalClients.byTokenHash('h1')).toBeUndefined();
    expect(day.store.externalClients.list().every((c) => c.revokedAt)).toBe(true);
    const text = (await notice())!.lines.join('\n');
    expect(text).toContain('对外接口的 2 个令牌都作废了');
    expect(text).toContain('项目的授权、手机上能批到哪、能用的群，也回到了这份数据当时的样子');
  });
});
