/**
 * 执行器半天没有新文字（P6-14）：没动静和连不上模型服务分开告诉他，都只说一次；宿主不自己叫停、不重开一轮，等他决定。
 */
import { afterEach, expect, it } from 'vitest';
import { FakeAssistant, fakeDay, type FakeDay } from './fake-day.js';

let day: FakeDay;
afterEach(() => day?.end());

const runs = () => day.store.db.all<{ status: string }>(`SELECT status FROM runs`).map((r) => r.status);
const stalls = () => day.on('phone', '可能卡住了').filter((x) => x.title === '可能卡住了').map((x) => x.body);

async function asked(): Promise<FakeAssistant> {
  const ai = new FakeAssistant();
  day = await fakeDay([18, 50], { runtimes: { claude: ai } });
  day.phone.say('看看最近的提交', 'q');
  await day.when('这一轮开始', () => ai.rounds.length === 1 && runs()[0] === 'running');
  return ai;
}

it('45 分钟一个字都没有：说一次「没有新动静」，还是那一轮，没有重开', async () => {
  const ai = await asked();
  await day.minutes(45);
  expect(stalls()).toEqual([expect.stringContaining('协调助手已经 10 分钟没有新动静。')]);
  expect([ai.rounds.length, runs()]).toEqual([1, ['running']]);
  ai.rounds[0]!.done('看完了');
  await day.minutes(1);
  expect(day.on('phone', '看完了')).toHaveLength(1);
  expect(runs()).toEqual(['succeeded']);
});

it('连不上模型服务、执行器自己重试了 15 分钟：说的是连不上；连上以后回执不再提，还是那一轮', async () => {
  const ai = await asked();
  const [round] = ai.rounds;
  for (let i = 0; i < 15; i++) {
    round!.emit({ type: 'retrying', kind: 'network', delayMs: 30_000 });
    await day.minutes(1);
  }
  expect(day.on('phone', '连不上模型服务，执行器在自己重试，已经 2 分钟')).not.toHaveLength(0);
  expect(stalls()).toEqual([expect.stringContaining('连不上模型服务，执行器在自己重试，已经 ')]);
  round!.emit({ type: 'reasoning' });
  day.seen.length = 0;
  await day.minutes(2);
  expect(day.on('phone', '还在处理')).not.toHaveLength(0);
  expect(day.on('phone', '连不上')).toEqual([]);
  expect([ai.rounds.length, runs()]).toEqual([1, ['running']]);
  round!.done('看完了');
  await day.minutes(1);
  expect(day.on('phone', '看完了')).toHaveLength(1);
});
