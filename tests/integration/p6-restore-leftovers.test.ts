/** 换过数据的那次启动，备份里做到一半的清理和 Git 卡片照样收尾，但只在电脑上说，不往手机发、不叫协调助手（P6-02 的原则）。 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '@paldock/storage-sqlite';
import { expect, it } from 'vitest';
import { FakeAssistant, fakeDay } from './fake-day.js';

it.each([
  ['恢复了备份', true],
  ['照常重启', false],
])('%s：做到一半的清理写进对话；换过数据的不发到手机', async (_, swapped) => {
  const user = mkdtempSync(join(tmpdir(), 'paldock-left-'));
  const ai = new FakeAssistant();
  ai.auto = true;
  const day = await fakeDay([18, 50], { runtimes: { claude: ai }, restoreGuardPath: join(user, 'restore-guard.json') });
  try {
    day.phone.say('在吗', 'm1', { sentAt: new Date().toISOString() });
    await day.minutes(2);
    const { mainSessionId, defaultWorkspaceId } = day.store.channels.activeDirectConversations()[0]!;
    const workspaceId = defaultWorkspaceId ?? day.store.coordinator.getMainSession(mainSessionId!)!.workspaceId;
    const { path } = await day.store.backup();
    // 备份以后又用了一阵：换回来认得出
    for (let i = 1; i <= 5; i++) day.remind(`记一下第${i}件事`);
    await day.minutes(10);
    const leave = async (root: string) => {
      const s = await openStore(root);
      const at = join(user, 'gone');
      const card = s.cleanups.propose({ workspaceId, sessionId: mainSessionId, runId: null, scan: { scannedAt: new Date().toISOString(), items: [{ path: at, category: 'suggested', reasons: [] }] } as never }).record;
      s.cleanups.start(card.id, card.version, [{ path: at, action: 'remove', state: 'pending', note: null } as never]);
      s.close();
    };
    if (swapped) await leave(path);
    day.seen.length = 0;
    const talks = ai.rounds.length;
    await day.restart(async () => {
      if (!swapped) return void (await leave(day.dir));
      for (const f of ['paldock.db-wal', 'paldock.db-shm']) rmSync(join(day.dir, f), { force: true });
      copyFileSync(join(path, 'paldock.db'), join(day.dir, 'paldock.db'));
    });
    await day.minutes(3);
    expect(day.logs.some((l) => l.includes('data was replaced'))).toBe(swapped);
    expect(day.store.cleanups.running()).toEqual([]);
    expect(day.store.db.all(`SELECT id FROM messages WHERE body LIKE '工作目录清理完成%'`)).toHaveLength(1);
    expect(day.seen.filter((c) => c.where === 'phone' && JSON.stringify(c).includes('工作目录清理完成'))).toHaveLength(swapped ? 0 : 1);
    expect(ai.rounds).toHaveLength(talks);
  } finally {
    await day.end();
    rmSync(user, { recursive: true, force: true });
  }
});
