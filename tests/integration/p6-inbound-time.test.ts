/**
 * 从手机来、过后才收到的话；不确定送没送到的；睡着和断网不算出错（P6-05 第二包）。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import type { McpCaller } from '@paldock/application';
import { afterEach, describe, expect, it } from 'vitest';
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
/** 第 n 轮开始了：启动要走真的读写，不只看假时钟走了多久。 */
const turn = async (n: number) => {
  for (let i = 0; i < 40 && ai!.rounds.length < n; i++) {
    await new Promise((r) => setImmediate(r));
    await day.go(5_000);
  }
  return ai!.rounds[n - 1]!;
};
const callerOf = (n: number): McpCaller | undefined => day.s.mcp.authenticate(ai!.rounds[n - 1]!.request.mcpServer!.env.PALDOCK_MCP_TOKEN!);
const main = () => day.store.coordinator.getMainSession(day.store.channels.activeDirectConversations()[0]!.mainSessionId!)!;

/** 协调助手这一轮里来了一个审批，它在手机的聊天里问他。 */
async function asked(): Promise<{ approvalId: string; questionId: string }> {
  day.phone.say('把依赖装上', 'first');
  await turn(1);
  const run = day.store.runs.latestRun(main().subtaskId)!;
  const approvalId = day.store.runs.requestApproval({ runId: run.id, kind: 'command', riskLevel: 'medium', summary: '装依赖', detail: 'pnpm install', cwd: day.dir, nativeRequestId: null, ttlMs: 20 * HOUR }).record.id;
  const { questionId } = day.s.mcp.call(callerOf(1)!, 'suggest_decision', { text: '要装依赖吗？', items: [{ ref: approvalId, decision: 'allow' }] }) as { questionId: string };
  await day.minutes(0.5);
  return { approvalId, questionId };
}

describe('攒着的一下子都来了', () => {
  it('12 条都处理、按原来的次序；超出一分钟 10 条的等下一分钟，不丢', async () => {
    await start([18, 50], true);
    for (let i = 0; i < 12; i++) day.phone.say(`第 ${i} 句话说说看`, `m${i}`);
    await day.minutes(0.5);
    const said = () => day.store.db.all<{ body: string }>(`SELECT body FROM messages WHERE role = 'user' ORDER BY id`).map((m) => m.body);
    expect(said()).toHaveLength(10);
    await day.minutes(4);
    expect(said()).toEqual(Array.from({ length: 12 }, (_, i) => `第 ${i} 句话说说看`));
    expect(ai!.rounds).toHaveLength(12);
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

  it('电脑的钟比平台快 10 分钟：和平台对过以后，问题之后发的不会被当成之前的，反过来也不会', async () => {
    await start();
    const { phone } = day;
    const send = phone.send.bind(phone);
    phone.send = async (address, card) => {
      const ref = await send(address, card);
      phone.sink!.clock!(Date.now() - 10 * 60_000);
      return ref;
    };
    const { questionId } = await asked();
    const q = Date.parse(day.store.questions.get(questionId)!.createdAt);
    phone.say('先等等', 'after', sent(Date.now() - 10 * 60_000));
    phone.say('早就说过', 'before', sent(q - 60_000 - 10 * 60_000));
    await day.minutes(1);
    const at = (body: string) => Date.parse(day.store.db.get<{ t: string }>(`SELECT created_at AS t FROM messages WHERE body = ?`, body)!.t);
    expect(at('先等等')).toBeGreaterThanOrEqual(q);
    expect(at('早就说过')).toBeLessThan(q);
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
    // 醒着满了时限的照样作废
    await day.minutes(6 * 60);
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
