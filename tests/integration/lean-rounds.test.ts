/**
 * 减少无效的轮（自主协作专项 AR-4，lean_rounds 组，评估开关后面）：协调助手忙的时候连着说的几句话合成一轮，原话一句不少；
 * 不该合的（群里、外部客户端、任务群里、在答问题的、别的渠道、个人空间）照旧各开各的。执行器是假的，不花额度。
 */
import { CoordinatorService, receiptInput, setEvalGroups, type RunPlan } from '@paldock/application';
import type { EvalGroup, PersistentEvent } from '@paldock/contracts';
import { receiptStatus } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

let store: Store;
let coordinator: CoordinatorService;
let sessionId: string;
let plans: RunPlan[];
let live: string | undefined;
let answering: string | undefined;

const publish = (events: PersistentEvent[]) => coordinator.onEvents(events);
const settle = () => new Promise<void>((r) => setImmediate(r));

async function setup(groups: EvalGroup[]) {
  setEvalGroups(groups);
  let clock = Date.parse('2026-12-24T00:00:00.000Z');
  store = await openStore(':memory:', () => new Date((clock += 1000)));
  plans = [];
  live = undefined;
  answering = undefined;
  const ws = store.tasks.ensureWorkspace('demo', '/repo/demo');
  sessionId = store.coordinator.createMainSession(ws.id, '默认会话').record.sessionId;
  boot();
}

function boot() {
  coordinator = new CoordinatorService({
    store,
    supervisor: {
      enqueue: (subtaskId, plan) => {
        plans.push(plan);
        const run = store.runs.createRun({ subtaskId, sessionId, runtime: 'claude' });
        live = run.record.id;
        publish(run.events);
        publish(store.runs.transitionRun(live, run.record.version, 'running').events);
      },
      isActive: () => live !== undefined,
      cancel: () => {
        finish(false, 'cancelled');
        return true;
      },
      forwardDecision: () => {},
    },
    questionContext: (_session, messageId) => (messageId !== null && store.messages.get(messageId)?.body === answering ? '（正在等他批的审批）' : undefined),
    publish,
    log: (m) => {
      throw new Error(m);
    },
  });
}

function finish(ok: boolean, how: 'failed' | 'cancelled' = 'failed', reason = '断了') {
  const run = store.runs.getRun(live!)!;
  live = undefined;
  publish(store.runs.transitionRun(run.id, run.version, ok ? 'succeeded' : how, ok ? undefined : reason).events);
}

/** 先让协调助手忙着，再连着说这几句，然后让它空下来。 */
async function busyThen(texts: (string | (() => void))[]) {
  coordinator.send(sessionId, '开头', 'k0');
  await settle();
  texts.forEach((t, i) => (typeof t === 'string' ? coordinator.send(sessionId, t, `k${i + 1}`) : t()));
  finish(true);
  await settle();
}
const statuses = () => store.coordinator.listWakes(sessionId, 20).reverse().map((w) => w.status);

afterEach(() => {
  setEvalGroups([]);
  store.close();
});

describe('连着说的几句合成一轮', () => {
  it('三句一轮，原话按先后全带上；这一轮算最后那句的；跑成了三句一起完成', async () => {
    await setup(['lean_rounds']);
    await busyThen(['导出加上日期', '格式用 CSV', '不对，用 xlsx']);
    expect(plans).toHaveLength(2);
    expect(plans[1]!.prompt).toContain('1. 导出加上日期\n2. 格式用 CSV\n3. 不对，用 xlsx');
    expect(coordinator.ownWordsMessage(live!)!.body).toBe('不对，用 xlsx');
    expect(statuses()).toEqual(['done', 'pending', 'pending', 'running']);
    const [, one, two, last] = store.coordinator.listWakes(sessionId, 20).reverse();
    expect([one, two, last].map((w) => [w!.handling, w!.intoWake])).toEqual([['joined', last!.id], ['joined', last!.id], [null, null]]);
    // 前几句的回执写的是那一轮的进度，不说在排队；那一轮也不说它们排在后面
    const working = { progress: () => ({ state: 'running' as const, startedMs: 5, last: null }) };
    const receipt = (id: number) => receiptInput(store, working, store.coordinator.getWake(id)!);
    expect(receipt(one!.id)).toMatchObject({ wake: 'running', startedMs: 5, joined: true, receivedMs: Date.parse(one!.createdAt), behind: { user: 0, other: 0 } });
    expect(receiptStatus({ ...receipt(one!.id), nowMs: Date.parse(one!.createdAt) }).text).toContain('和你后面说的几句一起处理');
    expect(receipt(last!.id).joined).toBeUndefined();
    // 又说一句：前面只有正在跑的那一轮
    coordinator.send(sessionId, '再加个标题', 'k9');
    const later = store.coordinator.listWakes(sessionId, 1)[0]!;
    expect(receipt(later.id)).toMatchObject({ wake: 'pending', ahead: 1 });
    expect(receipt(last!.id).behind).toEqual({ user: 1, other: 0 });
    store.coordinator.setWake(later.id, 'dropped');
    finish(true);
    await settle();
    expect(statuses()).toEqual(['done', 'done', 'done', 'done', 'dropped']);
    expect(plans).toHaveLength(2);
  });

  it('那一轮没跑成：前几句还在，接着处理；服务重启：几句重新合成一轮', async () => {
    await setup(['lean_rounds']);
    await busyThen(['一', '二', '三']);
    const last = store.coordinator.runningWake(sessionId)!;
    finish(false);
    // 回到排队，马上又重新合成一轮：不再指着没跑成的那次
    expect(store.coordinator.joinedInto(last)).toEqual([]);
    await settle();
    expect(plans[2]!.prompt).toContain('1. 一\n2. 二');
    const run = store.runs.getRun(live!)!;
    live = undefined;
    store.runs.transitionRun(run.id, run.version, 'interrupted');
    boot();
    coordinator.start();
    await settle();
    expect(plans[3]!.prompt).toContain('1. 一\n2. 二');
  });

  it('说过停止以后续不上会话：几句照旧和最后那句一起重排，还是一轮；重来的那一轮没跑成，它们跟着记没做成', async () => {
    await setup(['lean_rounds']);
    await busyThen(['一', '二', '三']);
    coordinator.stopSaid(sessionId);
    finish(false, 'failed', '续做失败：会话没了');
    await settle();
    expect(plans).toHaveLength(3);
    expect(plans[2]!.prompt).toContain('1. 一\n2. 二\n3. 三');
    finish(false);
    await settle();
    expect(plans).toHaveLength(3);
    expect(statuses()).toEqual(['done', 'failed', 'failed', 'failed']);
  });

  it('在合好的那一轮里点前一句的「叫停」：停的就是那一轮，不说还在排队', async () => {
    await setup(['lean_rounds']);
    await busyThen(['一', '二']);
    const [, first] = store.coordinator.listWakes(sessionId, 20).reverse();
    expect(coordinator.stopRound(first!.id)).toBe('stopped');
    await settle();
    // 前几句也停了：叫停以后不再为它们开一轮
    expect(plans).toHaveLength(2);
    expect(statuses()).toEqual(['done', 'failed', 'failed']);
  });

  it('在答审批或问题的那句单独一轮；外部客户端、任务群里说的不和你的话合', async () => {
    await setup(['lean_rounds']);
    answering = '可以';
    await busyThen(['可以', '顺便看下文档', () => void coordinator.send(sessionId, '外部说的', 'x', 'some-client'), '最后一句']);
    const after = async () => {
      finish(true);
      await settle();
    };
    for (let i = 0; i < 3; i++) await after();
    expect(plans).toHaveLength(5);
    expect(plans.some((p) => p.prompt.includes('连着说了'))).toBe(false);
  });

  it('很长的几句不会把整段提示词挤没：超了就分两轮，一句不少', async () => {
    await setup(['lean_rounds']);
    const texts = ['甲', '乙', '丙', '丁', '戊'].map((c) => c.repeat(1900));
    await busyThen(texts);
    while (store.coordinator.nextPendingWake(sessionId)) {
      finish(true);
      await settle();
    }
    const prompts = plans.map((p) => p.prompt).join('\n');
    for (const t of texts) expect(prompts).toContain(t);
    expect(plans).toHaveLength(3);
  });

  it('组关着：一句一轮，提示词和以前一样', async () => {
    await setup([]);
    await busyThen(['一', '二']);
    expect(plans[1]!.prompt).toContain('用户说：\n一');
    finish(true);
    await settle();
    expect(plans[2]!.prompt).toContain('用户说：\n二');
  });
});
