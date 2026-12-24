/**
 * 提醒响过以后换回响之前的备份（P6-02 第 8 条，评审 R3）：过了 2 小时、20 小时都不再响一次；下一个周期到点真的响，只响一次。
 * 真的换数据库文件、真的认编号；时钟是假的。
 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeDay, type FakeDay } from './fake-day.js';

let day: FakeDay;
let guard: string;
afterEach(async () => {
  await day.end();
  rmSync(dirname(guard), { recursive: true, force: true });
});

const db = () => join(day.dir, 'paldock.db');
const saved = () => join(day.dir, 'before.db');
/** 在哪响都算（他在电脑前时先在电脑上响）；简报里提到的不算。 */
const rang = (what: string) => day.seen.filter((x) => x.title.includes('提醒') && x.body.includes(what)).map((x) => x.at);
const notice = () => day.s.handlers['restore.notice']!({}) as { lines: string[] } | null;

/** 第 1 天 8 点打开，9 点有两条提醒，8:50 退出一次。 */
async function morning(closed: () => void): Promise<void> {
  guard = join(mkdtempSync(join(tmpdir(), 'paldock-guard-')), 'restore-guard.json');
  day = await fakeDay([8, 0], { restoreGuardPath: guard });
  day.remind('今天 9 点提醒我交周报');
  day.remind('每天 9 点提醒我浇花');
  await day.until(day.at(1, 8, 50));
  await day.restart(closed);
}

describe('提醒响过以后，换回响之前的备份', () => {
  for (const [what, back] of [
    ['2 小时', [1, 11, 0]],
    ['20 小时', [2, 5, 0]],
  ] as const)
    it(`响过 ${what}：不再响，说明卡写有哪两条；下一个 9 点「浇花」响一次，重启也不重复`, async () => {
      await morning(() => copyFileSync(db(), saved()));
      await day.until(day.at(1, 9, 5));
      expect([rang('交周报'), rang('浇花')]).toEqual([['17 日 09:00'], ['17 日 09:00']]);

      await day.until(day.at(...back));
      day.seen.length = 0;
      await day.restart(() => {
        for (const f of ['-wal', '-shm']) rmSync(db() + f, { force: true });
        copyFileSync(saved(), db());
      });
      await day.minutes(40);
      expect(day.seen).toEqual([]);
      expect(notice()!.lines.join('\n')).toContain('有 2 条提醒的时间已过，没有补发：「交周报」「浇花」。');

      await day.until(day.at(2, 9, 5));
      await day.restart();
      await day.until(day.at(3, 9, 5));
      expect(rang('浇花')).toEqual(['18 日 09:00', '19 日 09:00']);
      expect(rang('交周报')).toEqual([]);
    }, 120_000);
});

it('没换过、电脑睡过去错过了 2 小时：照原来的规矩补一次，重启不再补', async () => {
  await morning(() => {});
  await day.sleepUntil(day.at(1, 11, 0));
  await day.restart();
  await day.minutes(5);
  expect(notice()).toBeNull();
  expect([rang('交周报'), rang('浇花')]).toEqual([['17 日 11:00'], ['17 日 11:00']]);
}, 60_000);
