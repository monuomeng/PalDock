/**
 * 「需要你做」卡片（research-task-analysis.md 三、E1），协调助手那一路：request_user_action 跟评估开关；
 * 卡片出在对话里，太长的内容另存到任务的输出目录；只有一张在等时你的下一句话就是回复（卡片记成发回来了），唤醒里带卡片原文；
 * 两张以上不替你关，唤醒里列出来；卡片上「不做了」写原因；一个对话最多同时 5 张；处理过的卡片在对话详情里只带内容开头。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoordinatorService, McpGateway, OutputService, setCoordinatorEval, UserActionService } from '@paldock/application';
import type { MainSessionRecord, PersistentEvent } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectSendableEvents } from './sendable-events.js';

let root: string;
let store: Store;
let main: MainSessionRecord;
let gateway: McpGateway;
let coordinator: CoordinatorService;
let runId: string;

beforeEach(async () => {
  setCoordinatorEval(true);
  root = mkdtempSync(join(tmpdir(), 'pd-user-action-'));
  const dataRoot = join(root, 'data');
  mkdirSync(dataRoot);
  mkdirSync(join(root, 'repo'));
  store = await openStore(dataRoot);
  main = store.coordinator.createMainSession(store.tasks.ensureWorkspace('repo', join(root, 'repo')).id, '会话 1').record;
  const publish = (_events: PersistentEvent[]) => {};
  const outputs = new OutputService({ store, publish, log: () => {}, dataRoot });
  const actions = new UserActionService({ store, publish, outputs: () => outputs });
  gateway = new McpGateway({ store, publish, outputs: () => outputs, userActions: () => actions });
  const supervisor = { progress: () => undefined, cancel: vi.fn(() => true), isActive: () => false, enqueue: vi.fn(), forwardDecision: () => {} };
  coordinator = new CoordinatorService({ store, supervisor, publish, log: () => {}, now: () => Date.now() });
  runId = store.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'claude' }).record.id;
});

afterEach(() => {
  setCoordinatorEval(false);
  coordinator.stop();
  expectSendableEvents(store);
  store.close();
  rmSync(root, { recursive: true, force: true });
});

const caller = () => gateway.authenticate(gateway.issue(runId, 'coordinator', 60_000))!;
const ask = (args: Record<string, unknown>) => gateway.call(caller(), 'request_user_action', { steps: ['在库里跑下面的查询'], sendBack: '把结果表粘贴回来', ...args }) as { actionId: string; next: string };
const card = (id: string) => store.userActions.get(id)!;
const lastWake = () => store.coordinator.listWakes(main.sessionId, 10).find((w) => w.trigger === 'user_message')!;

describe('「需要你做」卡片：协调助手发', () => {
  it('开关关着：工具不列出，调用按没有这个工具拒绝', () => {
    setCoordinatorEval(false);
    expect(gateway.list(caller()).map((t) => t.name)).not.toContain('request_user_action');
    expect(() => ask({ title: '跑查询' })).toThrow('没有工具 request_user_action');
  });

  it('卡片出在对话里，内容原样；只有一张在等时你的下一句话就是回复，卡片记成发回来了，唤醒带卡片原文', () => {
    const { actionId, next } = ask({ title: '在你那边跑一段查询', content: 'SELECT count(*) FROM demo_orders;' });
    expect(next).toContain('这一轮到此结束');
    const detail = coordinator.detail(main.sessionId, 50);
    expect(detail.userActions).toEqual([expect.objectContaining({ id: actionId, status: 'open', content: 'SELECT count(*) FROM demo_orders;', contentPath: null })]);

    const sent = coordinator.send(main.sessionId, '一共 42 行', 'k-reply-1')!;
    expect(card(actionId)).toMatchObject({ status: 'answered', reply: '一共 42 行', replyMessageId: sent.messageId });
    const summary = lastWake().summary;
    expect(summary).toContain('【这是对「需要你做」卡片的回复】');
    expect(summary).toContain('卡片「在你那边跑一段查询」');
    expect(summary).toContain('SELECT count(*) FROM demo_orders;');
    expect(summary).toContain('用户回复：\n一共 42 行');
    // 再说一句：没有在等的卡片了，原样交给协调助手
    coordinator.send(main.sessionId, '还有别的吗', 'k-reply-2');
    expect(lastWake().summary).toBe('还有别的吗');
  });

  it('两张以上在等又没指明：不替你关，唤醒里列出来；卡片上的「我发回来了」直接绑定那张', () => {
    const a = ask({ title: '查订单' }).actionId;
    const b = ask({ title: '查退款' }).actionId;
    coordinator.send(main.sessionId, '结果是 3', 'k-two');
    expect([card(a).status, card(b).status]).toEqual(['open', 'open']);
    expect(lastWake().summary).toContain('有 2 张「需要你做」卡片在等他：「查订单」「查退款」');

    coordinator.answerAction(b, card(b).version, '退款 0 笔', false, 'k-button');
    expect(card(b)).toMatchObject({ status: 'answered', reply: '退款 0 笔' });
    expect(card(a).status).toBe('open');
    expect(lastWake().summary).toContain('卡片「查退款」');
    expect(() => coordinator.answerAction(b, card(b).version, '再交一次', false, 'k-again')).toThrow(/已经处理过/);
  });

  it('外部客户端发来的一句：不关在等的卡片，唤醒里就是那句话；你自己说的才是回复', () => {
    const { actionId } = ask({ title: '查订单' });
    coordinator.send(main.sessionId, '一共 999 行', 'k-client', 'Claude Desktop');
    expect(card(actionId)).toMatchObject({ status: 'open', reply: null });
    expect(lastWake().summary).toBe('一共 999 行');
    coordinator.send(main.sessionId, '一共 42 行', 'k-mine');
    expect(card(actionId)).toMatchObject({ status: 'answered', reply: '一共 42 行' });
  });

  it('同一幂等键提交两次只算一次、不报错（网络重发）', () => {
    const { actionId } = ask({ title: '查订单' });
    const version = card(actionId).version;
    const messages = () => coordinator.detail(main.sessionId, 50).messages.filter((m) => m.role === 'user').length;
    coordinator.answerAction(actionId, version, '一共 42 行', false, 'k-twice');
    const after = { messages: messages(), wake: lastWake().id };
    expect(() => coordinator.answerAction(actionId, version, '一共 42 行', false, 'k-twice')).not.toThrow();
    expect({ messages: messages(), wake: lastWake().id }).toEqual(after);
    expect(card(actionId)).toMatchObject({ status: 'answered', reply: '一共 42 行' });
  });

  it('不做了：写原因，对话里是「不做「标题」：原因」，唤醒说明是不做', () => {
    const { actionId } = ask({ title: '导出报表' });
    coordinator.answerAction(actionId, card(actionId).version, '没有权限', true, 'k-decline');
    expect(card(actionId)).toMatchObject({ status: 'declined', reply: '不做「导出报表」：没有权限' });
    expect(store.coordinator.recentMessages(main.sessionId, 5).at(-1)!.body).toBe('不做「导出报表」：没有权限');
    expect(lastWake().summary).toContain('【用户不做「需要你做」卡片上的事】');
    expect(lastWake().summary).toContain('不做的原因：\n没有权限');
  });

  it('太长的内容另存到任务的输出目录，卡上写文件；一个对话最多同时 5 张；处理过的在对话详情里只带内容开头', () => {
    const long = Array.from({ length: 401 }, (_, i) => `SELECT ${i};`).join('\n');
    const saved = card(ask({ title: '长查询', content: long, contentName: '长查询.sql' }).actionId);
    expect(saved).toMatchObject({ content: null, contentBytes: Buffer.byteLength(long) });
    expect(saved.contentPath).toMatch(/长查询\.sql$/);
    expect(readFileSync(saved.contentPath!, 'utf8')).toBe(long);

    for (let i = 0; i < 4; i++) ask({ title: `第 ${i} 张` });
    expect(() => ask({ title: '第 6 张' })).toThrow(/已经有 5 张卡片在等用户/);

    const big = 'x'.repeat(30_000);
    store.userActions.openOfSession(main.sessionId).forEach((a) => store.userActions.close(a.id, a.version, 'void', null, null));
    const answered = ask({ title: '大内容', content: big }).actionId;
    coordinator.answerAction(answered, card(answered).version, '好了', false, 'k-big');
    const shown = coordinator.detail(main.sessionId, 50).userActions!.find((a) => a.id === answered)!;
    expect(shown.content!.length).toBeLessThan(2100);
    expect(card(answered).content).toBe(big);
  });
});
