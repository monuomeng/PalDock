/**
 * P3-07 验收（离线）：协调助手主会话与最小唤醒循环。
 * 模拟执行器由测试控制：协调助手的每次 Run（一次唤醒）调用哪些 MCP 工具、回复什么、何时结束。
 * 覆盖：你的消息唤醒并沿用原生会话、任务事件唤醒与频率限制、单次唤醒的请求上限、notify_user 先桌面再升级到单聊、
 * 滚动摘要的写入与新开会话时的注入。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelNotifier, claimMismatch, CoordinatorService, McpGateway, PlanService, RunSupervisor, TaskGraphScheduler, refreshPlan, requestRefresh, saveRolePrompt } from '@paldock/application';
import type { Card, ChannelAddress, MainSessionRecord, PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeEvent } from '@paldock/contracts';
import { P2_DEFAULTS } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { expectSendableEvents } from './sendable-events.js';

interface FakeRun {
  request: RunStartRequest;
  ended: boolean;
  call(tool: string, args?: unknown): unknown;
  reply(text: string): void;
  fail(message: string): void;
}

class FakeRuntime implements RuntimeAdapter {
  readonly runs: FakeRun[] = [];
  /** 为真时，带 resumeThreadId 的启动直接失败（原生会话丢了）。 */
  failResume = false;
  constructor(
    private readonly gateway: () => McpGateway,
    readonly name = 'claude',
  ) {}

  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }

  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    if (request.resumeThreadId && this.failResume) throw new Error('thread not found');
    const run: FakeRun = {
      request,
      ended: false,
      call: (tool, args = {}) => {
        const gateway = this.gateway();
        const caller = gateway.authenticate(request.mcpServer!.env.PALDOCK_MCP_TOKEN!);
        if (!caller) throw new Error('令牌已作废');
        return gateway.call(caller, tool, args);
      },
      // 真实执行器总是先报 thread / turn 再结束：结束事件排在启动事件之后
      reply: (text) => {
        if (run.ended) return;
        run.ended = true;
        void started.then(() => onEvent({ type: 'completed', finalMessage: text }));
      },
      fail: (message) => {
        if (run.ended) return;
        run.ended = true;
        void started.then(() => onEvent({ type: 'failed', message }));
      },
    };
    this.runs.push(run);
    const started = new Promise<void>((resolve) =>
      setImmediate(() => {
        onEvent({ type: 'thread', threadId: request.resumeThreadId ?? `thr_${request.runId}` });
        onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
        resolve();
      }),
    );
    return {
      cancel: async () => {
        if (run.ended) return;
        run.ended = true;
        // 叫停时执行器已经回报的用量（2026-12-04 真实评估：叫停的几轮输入记成 0）
        onEvent({ type: 'interrupted', usage: { inputTokens: 7, outputTokens: 1, cacheReadTokens: 300, cacheWriteTokens: 0 } });
      },
      respondApproval: () => {},
      dispose: async () => {},
    };
  }

  async checkTurn() {
    return { status: 'not_found' as const };
  }

  active(): FakeRun[] {
    return this.runs.filter((r) => !r.ended);
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' }).trim();

let root: string;
let codex: FakeRuntime;
let repo: string;
let store: Store;
let runtime: FakeRuntime;
let supervisor: RunSupervisor;
let coordinator: CoordinatorService;
let plans: PlanService;
let gateway: McpGateway;
let session: MainSessionRecord;
const events: PersistentEvent[] = [];
const logs: string[] = [];
/** 模拟服务重启：同一个库，换一个新的协调助手服务并 start()。 */
let restartCoordinator: () => void;

async function setup(limits: ConstructorParameters<typeof CoordinatorService>[0]['limits'] = {}, withCodex = false) {
  root = mkdtempSync(join(tmpdir(), 'paldock-p3-coord-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  mkdirSync(join(root, 'data'));
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');

  store = await openStore(':memory:');
  let scheduler!: TaskGraphScheduler;
  const publish = (batch: PersistentEvent[]) => {
    events.push(...batch);
    scheduler.onEvents(batch);
    coordinator.onEvents(batch);
  };
  const log = (message: string) => logs.push(message);
  gateway = new McpGateway({ store, publish, plans: () => plans, coordinator: () => coordinator });
  runtime = new FakeRuntime(() => gateway);
  supervisor = new RunSupervisor({
    store,
    runtimes: withCodex ? { claude: runtime, codex: (codex = new FakeRuntime(() => gateway, 'codex')) } : { claude: runtime },
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot: join(root, 'data'),
    publish,
    publishEphemeral: () => {},
    log,
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  plans = new PlanService({ store, scheduler, publish });
  coordinator = new CoordinatorService({ store, supervisor, publish, log, limits });
  restartCoordinator = () => {
    coordinator.stop();
    coordinator = new CoordinatorService({ store, supervisor, publish, log, limits });
    coordinator.start();
  };
  coordinator.start();
  const workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
  [session] = coordinator.sessions(workspaceId);
}

afterEach(async () => {
  coordinator?.stop();
  await supervisor?.stop();
  expect(logs.filter((l) => / failed/.test(l) && !/finished: failed/.test(l))).toEqual([]);
  expectSendableEvents(store);
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  logs.length = 0;
  events.length = 0;
});

async function until<T>(read: () => T, ok: (value: T) => boolean, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（当前 ${JSON.stringify(value)}；日志 ${logs.join(' / ')}）`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

let seq = 0;
const say = (text: string) => coordinator.send(session.sessionId, text, `say-${++seq}-${text}`);
const nthRun = (n: number) => until(() => runtime.runs[n - 1], (r) => r !== undefined, `第 ${n} 次唤醒的 Run`).then((r) => r!);
const wakes = () => store.coordinator.listWakes(session.sessionId, 50).reverse();
const waitIdle = () => until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, '唤醒结束');

const node = { key: 'dev', role: 'developer', title: '实现', goal: '实现记住我' };

describe('协调助手主会话', () => {
  it('叫停协调助手这一轮：执行器回报的用量照样记下（不再记成 0）', async () => {
    await setup();
    say('你好');
    const first = await nthRun(1);
    const subtaskId = store.runs.getRun(first.request.runId)!.subtaskId;
    expect(supervisor.cancel(subtaskId)).toBe(true);
    await until(() => store.runs.getRun(first.request.runId)!.status, (s) => s === 'cancelled', '这一轮叫停');
    expect(store.runs.getUsage(first.request.runId)).toMatchObject({ inputTokens: 7, outputTokens: 1, cacheReadTokens: 300 });
  });

  it('使用者档案（AU-20）：新开会话的说明末尾带上档案，前面原文不变', async () => {
    await setup();
    store.userProfile.set('称呼：Willem');
    say('你好');
    const first = await nthRun(1);
    expect(first.request.instructions).toContain('你只读');
    expect(first.request.instructions).toMatch(/\n\n使用者档案（[^\n]*\n称呼：Willem$/);
  });

  it('按项目改协调助手的提示词（AU-21）：存了以后下一句话起新会话，说明末尾是档案再是三段', async () => {
    await setup();
    store.userProfile.set('称呼：Willem');
    say('第一句');
    const first = await nthRun(1);
    first.reply('好');
    await waitIdle();
    saveRolePrompt(store, { workspaceId: session.workspaceId, role: 'coordinator', duty: '', habits: '拆计划前先问清楚', reporting: '', expectedVersion: 0 });
    say('第二句');
    const second = await nthRun(2);
    expect(second.request.resumeThreadId).toBeUndefined();
    expect(second.request.instructions).toMatch(/称呼：Willem\n\n这个项目里用户给你的补充（[^\n]*\n做事习惯：\n拆计划前先问清楚$/);
    second.reply('好');
    await waitIdle();
  });

  it('现在就让助手换新会话（AU-20）：正在跑的一轮不打断；下次唤醒开新会话（带摘要和最近消息、新档案），之后照常续用', async () => {
    await setup();
    expect(refreshPlan(store)).toEqual({ projects: [], sessions: 0 });
    say('第一句');
    const first = await nthRun(1);
    first.reply('好的');
    await waitIdle();
    say('第二句');
    const second = await nthRun(2);
    expect(second.request.resumeThreadId).toBe(`thr_${first.request.runId}`);
    // 第二轮正在跑时点换新会话：这一轮照常跑完
    store.userProfile.set('称呼：Willem');
    expect(requestRefresh(store)).toMatchObject({ projects: [{ conversations: 1, roles: [] }], sessions: 1 });
    second.reply('收到');
    await waitIdle();
    expect(wakes().map((w) => w.status)).toEqual(['done', 'done']);
    say('第三句');
    const third = await nthRun(3);
    expect(third.request.resumeThreadId).toBeUndefined();
    expect(third.request.instructions).toMatch(/称呼：Willem$/);
    expect(third.request.prompt).toContain('最近的对话');
    third.reply('好');
    await waitIdle();
    say('第四句');
    const fourth = await nthRun(4);
    expect(fourth.request.resumeThreadId).toBe(`thr_${third.request.runId}`);
    fourth.reply('嗯');
    await waitIdle();
  });

  it('你的消息唤醒协调助手；它经 MCP 提计划、回复存成消息；下一次沿用同一个原生会话', async () => {
    await setup();
    expect(session).toMatchObject({ title: '默认会话' });
    // 对话任务不出现在任务列表
    expect(store.tasks.listTasks(10)).toEqual([]);

    say('给登录页加「记住我」');
    const first = await nthRun(1);
    expect(first.request.cwd).toBe(repo); // 只读，在项目根目录
    expect(first.request.resumeThreadId).toBeUndefined();
    expect(first.request.prompt).toContain('用户说：\n给登录页加「记住我」');
    // 角色说明只在新开会话时作为 instructions 给一次，不混在每一轮的提示词里
    expect(first.request.instructions).toContain('你只读');
    expect(first.request.prompt).not.toContain('你只读');
    const planned = await first.call('propose_plan', { title: '记住我', goal: '加记住我', nodes: [node] }) as { taskId: string; planId: string };
    expect(store.plans.getPlan(planned.planId)?.proposedByRunId).toBe(first.request.runId);
    first.reply('已经拆成一个开发子任务，请在任务详情里确认计划。');
    await waitIdle();
    expect(wakes().map((w) => [w.trigger, w.status, w.runId])).toEqual([['user_message', 'done', first.request.runId]]);
    const messages = store.coordinator.recentMessages(session.sessionId, 10);
    expect(messages.map((m) => [m.role, m.body])).toEqual([
      ['user', '给登录页加「记住我」'],
      ['assistant', '已经拆成一个开发子任务，请在任务详情里确认计划。'],
    ]);
    // 协调助手的子任务不进状态机，「待我处理」里也没有它
    expect(store.tasks.getSubtask(session.subtaskId)?.status).toBe('draft');

    say('顺便补测试');
    const second = await nthRun(2);
    expect(second.request.resumeThreadId).toBe(`thr_${first.request.runId}`);
    // 沿用原生会话时不再注入历史
    expect(second.request.prompt).not.toContain('最近的对话');
    // 续用时不重发角色说明；任务板变了（多了草稿任务）才附最新的
    expect(second.request.instructions).toBeUndefined();
    expect(second.request.prompt).not.toContain('你只读');
    expect(second.request.prompt).toContain('任务板（有变化，最新）');
    expect(second.request.prompt).toContain('记住我（draft）');
    // 运行快照（AU-03）：看得出这次为什么被唤醒；续用会话那一轮的角色说明指向会话开始那次
    const launch = (runId: string) => store.launches.get(runId)!.segments;
    const seg = (runId: string, kind: string) => launch(runId).find((x) => x.kind === kind)!;
    expect(seg(first.request.runId, 'wake').body).toBe('你的消息：给登录页加「记住我」');
    expect(seg(first.request.runId, 'role').body).toBe(first.request.instructions);
    expect(seg(first.request.runId, 'grant')).toMatchObject({ body: null, note: '这一轮没有授权快照（协调助手、审阅和只读对话不按项目授权派工）' });
    expect(seg(second.request.runId, 'wake').body).toBe('你的消息：顺便补测试');
    expect(seg(second.request.runId, 'role')).toMatchObject({
      body: null,
      note: '沿用会话开始时的角色说明，这一轮没有重新下发',
      ref: { runId: first.request.runId, hash: seg(first.request.runId, 'role').hash },
    });
    second.reply('好');
    await waitIdle();

    // 任务板没变：这一轮只有你说的话
    say('再加一句');
    const third = await nthRun(3);
    expect(third.request.prompt).toBe('用户说：\n再加一句');
    third.reply('好');
    await waitIdle();
  });

  it('偏好那一层（P5-04）：空表时提示词逐字不变；有了才出现、没变不重发；私事不进项目；都不生效了发一句', async () => {
    await setup();
    const long = (text: string, kind: 'style' | 'personal' = 'style') => store.preferences.create({ scope: 'long', kind, text, status: 'active', source: 'own_words' }).record;
    say('第一句');
    const first = await nthRun(1);
    expect(first.request.prompt).not.toContain('你的偏好');
    first.reply('好');
    await waitIdle();

    const brief = long('汇报简短');
    long('周三下午看病', 'personal');
    store.preferences.create({ scope: 'session', sessionId: session.sessionId, workspaceId: session.workspaceId, kind: 'style', text: '这个对话用英文回', status: 'active', source: 'own_words' });
    say('第二句');
    const second = await nthRun(2);
    expect(second.request.prompt).toMatch(/^用户说：\n第二句\n\n你的偏好（级别从高到低/);
    expect(second.request.prompt).toContain('- [会话] 这个对话用英文回\n- [长期] 汇报简短');
    expect(second.request.prompt).not.toContain('看病');
    second.reply('好');
    await waitIdle();

    say('第三句');
    const third = await nthRun(3);
    expect(third.request.prompt).toBe('用户说：\n第三句');
    third.reply('好');
    await waitIdle();

    store.preferences.update(brief.id, 1, { status: 'paused' });
    for (const p of store.preferences.active().filter((x) => x.scope === 'session')) store.preferences.remove(p.id);
    say('第四句');
    const fourth = await nthRun(4);
    expect(fourth.request.prompt).toBe('用户说：\n第四句\n\n你的偏好：之前列给你的都不再生效，现在没有生效的偏好。');
    fourth.reply('好');
    await waitIdle();

    say('第五句');
    const fifth = await nthRun(5);
    expect(fifth.request.prompt).toBe('用户说：\n第五句');
    fifth.reply('好');
    await waitIdle();
  });

  it('偏好那一层·续用会话（监督 12-18 A4）：清单变了重发写明旧的作废；重启以后按运行快照找回上次发过什么', async () => {
    await setup();
    const long = (text: string) => store.preferences.create({ scope: 'long', kind: 'style', text, status: 'active', source: 'own_words' }).record;
    const nick = long('称呼我老王');
    const brief = long('汇报简短');
    const round = async (n: number, text: string) => {
      say(text);
      const run = await nthRun(n);
      run.reply('好');
      await waitIdle();
      return run.request.prompt;
    };
    const first = await round(1, '一');
    expect(first).toContain('- [长期] 汇报简短\n- [长期] 称呼我老王');
    expect(first).not.toContain('作废');

    store.preferences.remove(nick.id);
    const second = await round(2, '二');
    expect(second).toMatch(/\n\n你的偏好（[^\n]+\n以这次列的为准，之前列给你的作废。\n- \[长期\] 汇报简短$/);
    expect(second).not.toContain('老王');

    // 重启：内存里没有上次发的，按这个会话的运行快照找回；没变就不发
    restartCoordinator();
    const third = await round(3, '三');
    expect(third).not.toContain('你的偏好');

    // 删光以后再重启：续用的会话里要说「都不再生效」
    store.preferences.remove(brief.id);
    restartCoordinator();
    const fourth = await round(4, '四');
    expect(fourth).toContain('你的偏好：之前列给你的都不再生效，现在没有生效的偏好。');

    restartCoordinator();
    const fifth = await round(5, '五');
    expect(fifth).not.toContain('你的偏好');
  });

  it('偏好那一层·接着群（监督 12-18 A1、A2）：个人空间的对话接了群也按群算，私事不进；群里拿这个对话自己的会话级风格', async () => {
    await setup();
    const personal = store.tasks.ensurePersonalSpace(join(root, 'personal'));
    session = coordinator.sessions(personal.id)[0]!;
    const sessionPref = (text: string, kind: 'style' | 'notify') =>
      store.preferences.create({ scope: 'session', sessionId: session.sessionId, workspaceId: personal.id, kind, text, status: 'active', source: 'own_words' });
    store.preferences.create({ scope: 'long', kind: 'personal', text: '周三下午看病', status: 'active', source: 'own_words' });
    store.preferences.create({ scope: 'long', kind: 'style', text: '汇报简短', status: 'active', source: 'own_words' });
    sessionPref('这个对话用英文回', 'style');
    sessionPref('这个对话里晚上别吵', 'notify');
    const group = store.channels.upsertConversation({ provider: 'feishu', account: 'cli_app', tenant: 't1', chatId: 'oc_home', threadKey: '', kind: 'group' }, null, '家里群');
    expect(store.channels.setMainSession(group.id, session.sessionId)).toBeDefined();
    say('群里来的一句');
    const run = await nthRun(1);
    run.reply('好');
    await waitIdle();
    expect(run.request.prompt).toContain('- [会话] 这个对话用英文回\n- [长期] 汇报简短');
    expect(run.request.prompt).not.toContain('看病');
    expect(run.request.prompt).not.toContain('晚上别吵');
  });

  it('会话列表（P4-10）：按项目列出全部会话，带最后一条消息、未读和在等你', async () => {
    await setup();
    const other = coordinator.newSession(session.workspaceId, '第二个');
    say('给登录页加「记住我」');
    const run = await nthRun(1);
    run.reply('好');
    await waitIdle();
    const rows = coordinator.overview();
    expect(rows.map((r) => [r.session.sessionId, r.workspaceName, r.waiting, r.unread])).toEqual([
      [session.sessionId, 'repo', false, 0],
      [other.sessionId, 'repo', false, 0],
    ]);
    expect(rows[0]!.last?.body).toBe('好');
    expect(rows[1]!.last).toBeNull();
  });

  it('任务事件唤醒：两次之间至少隔一段时间，每天超过上限的跳过并通知你', async () => {
    // 间隔取 2 秒：Windows 上重提计划要跑 git 预检，400 毫秒时第二个事件来之前间隔可能已经过了（CI fe4895e 一次），排队那一步就看不到
    await setup({ eventWakeMinIntervalMs: 2000, eventWakesPerDay: 2 });
    say('开始');
    const first = await nthRun(1);
    const { taskId, planId } = await first.call('propose_plan', { title: '记住我', goal: '加记住我', nodes: [node] }) as { taskId: string; planId: string };
    first.reply('计划已提');
    await waitIdle();

    const reject = (id: string, note: string) => plans.reject(id, store.plans.getPlan(id)!.version, note);
    const repropose = async () => (await plans.propose(first.request.runId, { taskId, title: '记住我', goal: '加记住我', nodes: [{ ...node, paths: [], dependsOn: [] }] })).plan.id;
    reject(planId, '先别做');
    const woke = await nthRun(2);
    expect(woke.request.prompt).toContain('任务事件（不是用户的消息）');
    expect(woke.request.prompt).toMatch(/计划第 1 版被用户退回，意见：先别做/);
    expect(store.launches.get(woke.request.runId)!.segments.find((x) => x.kind === 'wake')!.body).toMatch(/^任务事件：.*计划第 1 版被用户退回，意见：先别做/);
    woke.reply('我改一下计划');
    await waitIdle();

    // 第二个事件来得太快：排队，到间隔后才唤醒
    reject(await repropose(), '还是不行');
    await new Promise((r) => setTimeout(r, 100));
    expect(runtime.runs).toHaveLength(2);
    expect(wakes().at(-1)).toMatchObject({ trigger: 'task_event', status: 'pending' });
    // 你的消息不被它挡住：先处理
    say('先回答我一下');
    const answered = await nthRun(3);
    expect(answered.request.prompt).toContain('用户说：\n先回答我一下');
    answered.reply('好');
    // 这里不等「空闲」：你的消息处理完时间隔可能已经过了（Windows 上起 git 慢），任务事件唤醒紧接着就开始，中间没有空闲的一刻
    const third = await nthRun(4);
    expect(wakes().find((w) => w.trigger === 'user_message' && w.runId === answered.request.runId)).toMatchObject({ status: 'done' });
    // 量产品保证的东西：间隔从上一次任务事件唤醒记下的开始时间起算，两次唤醒记录的开始时间之差不小于配置（不拿测试自己的墙上时间加余量）
    const startOf = (runId: string) => Date.parse(wakes().find((w) => w.runId === runId)!.startedAt!);
    expect(startOf(third.request.runId) - startOf(woke.request.runId)).toBeGreaterThanOrEqual(2000);
    expect(third.request.prompt).toContain('计划第 2 版被用户退回');
    third.reply('好');
    await waitIdle();

    // 今天已经 2 次：第三个事件跳过，并通知你一次
    reject(await repropose(), '第三次');
    await until(() => wakes().at(-1)?.status, (s) => s === 'dropped', '跳过');
    expect(runtime.runs).toHaveLength(4);
    const notices = store.coordinator.notices(session.sessionId, 10);
    expect(notices).toEqual([expect.objectContaining({ kind: 'info', body: expect.stringContaining('达到上限') })]);
    // 跳过记进自动处理记录单
    expect(store.autoDecisions.list(session.workspaceId, 10)).toEqual([expect.objectContaining({ kind: 'wake_dropped', taskId: session.taskId })]);
    // 你发的消息不受限制
    say('那就先这样');
    (await nthRun(5)).reply('好的');
    await waitIdle();
  });

  it('它提出的任务里节点阻塞时唤醒这个会话，带上事件摘要', async () => {
    await setup();
    say('开始');
    const first = await nthRun(1);
    const { planId } = await first.call('propose_plan', { title: '记住我', goal: '加记住我', nodes: [node] }) as { planId: string };
    first.reply('计划已提');
    await waitIdle();
    await plans.confirm(planId, store.plans.getPlan(planId)!.version);
    const work = await nthRun(2);
    expect(work.request.prompt).toContain('你负责的子任务：实现');
    work.fail('编译不过');
    const woke = await nthRun(3);
    expect(woke.request.prompt).toMatch(/任务事件（不是用户的消息）：\n任务 #[0-9a-f]{6}「记住我」：节点「实现」阻塞：Claude Code 这一轮没做完：它报错了\n\n细节：编译不过\n请决定下一步/);
    expect(wakes().map((w) => [w.trigger, w.status])).toEqual([
      ['user_message', 'done'],
      ['task_event', 'running'],
    ]);
    woke.call('notify_user', { message: '开发子任务编译失败，要我换个执行器重试吗？', question: true });
    woke.reply('已问用户');
    await waitIdle();
  });

  it('AU-00：任务事件之后协调助手说「完成了」而记录不是：宿主按记录说一句，原话标「与记录不符」放在后面；带「部分 / 还在」的不拦', async () => {
    await setup();
    say('开始');
    const first = await nthRun(1);
    const { planId } = await first.call('propose_plan', { title: '记住我', goal: '加记住我', nodes: [node] }) as { planId: string };
    first.reply('计划已提');
    await waitIdle();
    await plans.confirm(planId, store.plans.getPlan(planId)!.version);
    (await nthRun(2)).fail('编译不过');
    const woke = await nthRun(3);
    woke.reply('「记住我」已经完成了，可以去看看。');
    await waitIdle();
    const tail = store.coordinator.recentMessages(session.sessionId, 3).slice(-2);
    expect(tail).toEqual([
      expect.objectContaining({ role: 'system', source: 'paldock', body: expect.stringMatching(/^PalDock 核对记录：任务「记住我」现在是「(阻塞|执行中)」，不是已完成/) }),
      expect.objectContaining({ role: 'assistant', source: 'mismatch', body: '「记住我」已经完成了，可以去看看。' }),
    ]);

    // 不是任务事件唤醒的（你问的）、带限定的说法：照常存
    expect(claimMismatch(store, woke.request.runId, '部分完成，还在跑测试')).toBeUndefined();
    say('现在怎样');
    const asked = await nthRun(4);
    expect(claimMismatch(store, asked.request.runId, '已经完成了')).toBeUndefined();
    asked.reply('好的');
    await waitIdle();
  });

  it('确认计划时带了意见：唤醒协调助手，把意见交给它', async () => {
    await setup();
    say('开始');
    const first = await nthRun(1);
    const { planId } = await first.call('propose_plan', { title: '记住我', goal: '加记住我', nodes: [{ ...node, role: 'researcher' }] }) as { planId: string };
    first.reply('计划已提');
    await waitIdle();
    await plans.confirm(planId, store.plans.getPlan(planId)!.version, '记得补文档');
    await until(() => wakes().length, (n) => n === 2, '确认意见唤醒');
    expect(wakes()[1]).toMatchObject({ trigger: 'task_event', summary: expect.stringContaining('计划第 1 版已确认，用户的意见：记得补文档') });
  });

  it('单次唤醒的请求上限：到软上限提醒收尾，超过硬上限拒绝、中断这次唤醒并通知你', async () => {
    await setup({ wakeSoftRequests: 2, wakeHardRequests: 3 });
    say('看看任务');
    const run = await nthRun(1);
    expect(run.call('get_status', {})).toEqual([]);
    expect(run.call('get_status', {})).toEqual({ result: [], warning: expect.stringContaining('请尽快收尾') });
    expect(run.call('get_status', {})).toMatchObject({ warning: expect.stringContaining('已用 3 次') });
    expect(() => run.call('get_status', {})).toThrow(/超过 3 次上限/);
    await until(() => wakes()[0]?.status, (s) => s === 'failed', '唤醒被中断');
    expect(wakes()[0]).toMatchObject({ requests: 4 });
    expect(store.coordinator.notices(session.sessionId, 10)[0]).toMatchObject({ body: expect.stringContaining('已强制停止') });
    expect(store.autoDecisions.list(session.workspaceId, 10)).toEqual([expect.objectContaining({ kind: 'wake_aborted', reason: expect.stringContaining('看看任务') })]);
  });

  it('notify_user：先在桌面；没人看时按审批升级规则发到已绑定的单聊，带编号，只发一次；看过的不外发', async () => {
    await setup();
    say('做完告诉我');
    const run = await nthRun(1);
    const asked = run.call('notify_user', { message: '要不要顺便补 e2e 测试？', question: true }) as { noticeId: number; ref: string };
    expect(asked.ref).toBe(`Q${asked.noticeId}`);
    run.reply('我问了你一个问题');
    await waitIdle();
    expect(store.attention.list()).toEqual([expect.objectContaining({ kind: 'notice', itemId: String(asked.noticeId), taskId: session.taskId })]);

    // 一个已绑定的飞书单聊
    const dm: ChannelAddress = { provider: 'feishu', account: 'cli_app', tenant: 't1', chatId: 'oc_dm', threadKey: '', kind: 'dm' };
    const account = store.channels.upsertAccount(dm, 'ou_1', '用户');
    store.channels.setAccountStatus(account.id, account.version, 'active');
    store.channels.upsertConversation(dm, account.id, '用户');
    const sent: Card[] = [];
    let skew = 0;
    const notifier = new ChannelNotifier({
      store,
      publish: () => {},
      send: (_c, card) => sent.push(card),
      presence: () => ({ uiRunning: true, locked: false, idle: false }),
      attached: () => true,
      now: () => new Date(Date.now() + skew),
      limits: { ...P2_DEFAULTS, escalationWaitMs: 60_000 },
    });
    notifier.escalate();
    expect(sent).toEqual([]); // 桌面在、还没到 1 分钟：先等桌面
    skew = 61_000;
    notifier.escalate();
    expect(sent).toEqual([expect.objectContaining({ title: `协调助手的问题 · ${asked.ref}`, lines: expect.arrayContaining([expect.stringContaining(`或以 ${asked.ref} 开头`)]), buttons: [expect.objectContaining({ label: '回复这个问题' })] })]);
    notifier.escalate();
    expect(sent).toHaveLength(1);
    expect(store.coordinator.getNotice(asked.noticeId)?.escalatedAt).not.toBeNull();

    // 在桌面看过的不外发
    say('再说一件事');
    const second = await nthRun(2);
    second.call('notify_user', { message: '测试都过了' });
    second.reply('好');
    await waitIdle();
    coordinator.ack(session.sessionId);
    notifier.escalate();
    expect(sent).toHaveLength(1);
    expect(store.attention.list()).toEqual([]);
  });

  it('滚动摘要：每满 N 次唤醒提示写；原生会话续不上时新开，首条提示注入最新摘要和最近的消息', async () => {
    await setup({ summaryEveryWakes: 2, contextMessages: 10 });
    for (const [i, text] of ['第一句', '第二句'].entries()) {
      say(text);
      const run = await nthRun(i + 1);
      expect(run.request.prompt).not.toContain('write_summary');
      run.reply(`回复${i + 1}`);
      await waitIdle();
    }
    say('第三句');
    const third = await nthRun(3);
    expect(third.request.prompt).toContain('这次结束前请调用 write_summary');
    expect(third.call('write_summary', { summary: '目标：记住我；已定：先做开发' })).toEqual({ version: 1 });
    third.reply('回复3');
    await waitIdle();
    expect(store.coordinator.latestSummary(session.sessionId)).toMatchObject({ version: 1, wakesDone: 2, body: '目标：记住我；已定：先做开发' });

    // 原生会话丢了：续做失败后这次唤醒放回队列，新开会话重试，并注入摘要与最近的消息
    runtime.failResume = true;
    say('第四句');
    const fresh = await nthRun(4);
    expect(fresh.request.resumeThreadId).toBeUndefined();
    expect(fresh.request.prompt).toContain('这个会话之前的摘要：\n目标：记住我；已定：先做开发');
    expect(fresh.request.prompt).toContain('最近的对话：');
    expect(fresh.request.prompt).toContain('用户：第三句');
    expect(fresh.request.prompt).toContain('你：回复3');
    // 新开会话时也要写一份新的摘要
    expect(fresh.request.prompt).toContain('write_summary');
    fresh.reply('回复4');
    await waitIdle();
    expect(wakes().map((w) => w.status)).toEqual(['done', 'done', 'done', 'done']);
  });
});

describe('单人模式（项目级助手设置，2026-11-26 已定）', () => {
  it('主会话直接在项目目录里工作：换一套单人说明、不能提计划；改完审阅助手在只读会话里看一遍，结论作为一条消息', async () => {
    await setup();
    // 团队模式下协调助手只读
    say('看看');
    const team = await nthRun(1);
    expect(team.request).toMatchObject({ cwd: repo, readOnly: true });
    team.reply('看过了');
    await waitIdle();

    store.projectSettings.set(session.workspaceId, 0, { mode: 'solo', soloReview: true });
    say('在 README 里加一行说明');
    const solo = await nthRun(2);
    // 换了模式：新开会话，单人说明只发这一次；工作目录就是项目目录，可写
    expect(solo.request.resumeThreadId).toBeUndefined();
    expect(solo.request.instructions).toContain('单人助手');
    expect(solo.request).toMatchObject({ cwd: repo });
    expect(solo.request.readOnly).toBeUndefined();
    expect(() => solo.call('propose_plan', { title: 't', goal: 'g', nodes: [{ key: 'a', role: 'developer', title: 'a', goal: 'a' }] })).toThrow(/单人模式/);
    writeFileSync(join(repo, 'README.md'), '# demo\n说明\n');
    solo.reply('加好了');

    // 工作区有未提交的改动：审阅助手看一遍（只读，审阅助手自己的会话），结论成为对话里的一条消息
    const review = await nthRun(3);
    expect(review.request.prompt).toContain('请审阅单人助手');
    expect(review.request).toMatchObject({ cwd: repo, readOnly: true });
    review.reply('通过，改动合理');
    await until(() => store.coordinator.recentMessages(session.sessionId, 10).map((m) => m.body), (b) => b.includes('审阅助手：通过，改动合理'), '审阅结论进对话');
    expect(store.runs.getRun(review.request.runId)).toMatchObject({ purpose: 'review' });
    // 新项目只有协调和审阅（AU-22）：单人模式不受影响，单人改、审阅看都照常；也没有因此加别的助手
    expect(store.projectSettings.roles(session.workspaceId).filter((r) => r.enabled).map((r) => r.role)).toEqual(['reviewer']);
    expect(store.projectSettings.role(session.workspaceId, 'reviewer').source).toBe('default');
  });

  it('单人用 Codex、审阅设为 Claude：改完后的审阅照审阅角色的设置，实际启动 Claude，只读（Codex 复审 P2）', async () => {
    await setup({}, true);
    store.agents.setOverride(session.workspaceId, 'reviewer', 'claude');
    store.projectSettings.set(session.workspaceId, 0, { mode: 'solo', soloExecutor: 'codex', soloReview: true });
    say('改一下 README');
    const solo = await until(() => codex.runs[0], (r) => r !== undefined, '单人助手在 Codex 上开始');
    expect(runtime.runs).toHaveLength(0);
    writeFileSync(join(repo, 'README.md'), '# demo\n改了\n');
    solo.reply('改好了');
    const review = await until(() => runtime.runs[0], (r) => r !== undefined, '审阅在 Claude 上开始');
    expect(review.request.prompt).toContain('请审阅单人助手');
    expect(review.request.readOnly).toBe(true);
    expect(codex.runs).toHaveLength(1);
    review.reply('通过');
    await until(() => store.coordinator.recentMessages(session.sessionId, 10).map((m) => m.body), (b) => b.includes('审阅助手：通过'), '审阅结论进对话');
  });
});

describe('会话管理（2026-11-30，仿 Claude 侧边栏）', () => {
  it('改名：去换行、不能为空、最长 60 字；自动命名只在「会话 N」时发生一次，你改过名就不再变', async () => {
    await setup();
    expect(() => coordinator.renameSession(session.sessionId, ' \n ')).toThrow(/不能为空/);
    expect(() => coordinator.renameSession(session.sessionId, '长'.repeat(61))).toThrow(/最长 60/);
    expect(coordinator.renameSession(session.sessionId, '  登录\n改版 ')).toMatchObject({ title: '登录 改版', titleSource: 'user' });

    const second = coordinator.newSession(session.workspaceId);
    expect(second).toMatchObject({ title: '会话 2', titleSource: 'default' });
    coordinator.send(second.sessionId, '把贪吃蛇的速度\n调慢一点，再加上暂停键和计分板', 'auto-1');
    const named = store.coordinator.getMainSession(second.sessionId)!;
    expect(named).toMatchObject({ title: '把贪吃蛇的速度 调慢一点，再加上暂停键和', titleSource: 'auto' });
    (await until(() => runtime.active()[0], (r) => r !== undefined, '唤醒')).reply('好');
    await until(() => store.coordinator.runningWake(second.sessionId), (w) => w === undefined, '唤醒结束');
    coordinator.send(second.sessionId, '第二句话', 'auto-2');
    expect(store.coordinator.getMainSession(second.sessionId)!.title).toBe(named.title);
    (await until(() => runtime.active()[0], (r) => r !== undefined, '唤醒')).reply('好');
    await until(() => store.coordinator.runningWake(second.sessionId), (w) => w === undefined, '唤醒结束');

    // 「默认会话」不自动改名；你改过名的「会话 N」也不改
    const third = coordinator.newSession(session.workspaceId);
    coordinator.renameSession(third.sessionId, '会话 3');
    expect(store.coordinator.renameMainSession(third.sessionId, '不该出现', 'auto')).toBeUndefined();
    expect(store.coordinator.getMainSession(third.sessionId)!.title).toBe('会话 3');
  });

  it('置顶的排在项目最前，其余按创建顺序；归档的不在列表和 /sessions 里，收到新消息自动回来', async () => {
    await setup();
    const b = coordinator.newSession(session.workspaceId, 'B');
    const c = coordinator.newSession(session.workspaceId, 'C');
    // 置顶的在前，其余按创建顺序（/sessions 的编号要稳定，不随新消息变）
    coordinator.pinSession(c.sessionId, true);
    store.messages.append(b.sessionId, 'assistant', 'B 最近说过话');
    expect(coordinator.overview().map((r) => r.session.title)).toEqual(['C', '默认会话', 'B']);
    coordinator.pinSession(c.sessionId, false);
    coordinator.pinSession(session.sessionId, true);
    coordinator.pinSession(session.sessionId, false);

    coordinator.archiveSession(c.sessionId, true);
    expect(coordinator.overview().map((r) => r.session.title)).not.toContain('C');
    expect(coordinator.overview(true).find((r) => r.session.sessionId === c.sessionId)?.session.archivedAt).not.toBeNull();
    expect(coordinator.sessions(session.workspaceId).map((s) => s.title)).not.toContain('C');
    // 任务回报、外部聊天回到原对话：任何一条新消息都让它回到列表
    store.messages.append(c.sessionId, 'assistant', '任务完成了');
    expect(coordinator.overview().map((r) => r.session.title)).toContain('C');
    expect(store.coordinator.getMainSession(c.sessionId)!.archivedAt).toBeNull();
    expect(b.archivedAt).toBeNull();
  });

  it('删除：有没结束的任务、协调助手在处理时不能删；删掉后消息清空、外部聊天解绑，任务记录还在', async () => {
    await setup();
    const other = coordinator.newSession(session.workspaceId, '临时');
    coordinator.send(other.sessionId, '给登录页加「记住我」', 'del-1');
    expect(() => coordinator.deleteSession(other.sessionId)).toThrow(/正在处理/);
    const run = await until(() => runtime.active()[0], (r) => r !== undefined, '唤醒');
    const planned = await run.call('propose_plan', { title: '记住我', goal: '加记住我', nodes: [node] }) as { taskId: string };
    run.reply('请确认计划');
    await until(() => store.coordinator.runningWake(other.sessionId), (w) => w === undefined, '唤醒结束');
    expect(() => coordinator.deleteSession(other.sessionId)).toThrow(/还有进行中或等你确认的任务/);

    store.tasks.transitionTask(planned.taskId, store.tasks.getTask(planned.taskId)!.version, 'cancelled');
    const conversation = store.channels.upsertConversation({ provider: 'telegram', account: 'bot', tenant: '', chatId: 'c1', threadKey: '', kind: 'dm' }, null, '单聊');
    store.channels.setMainSession(conversation.id, other.sessionId);

    // 删之前：协调助手那一轮的快照里有你的原话
    expect(store.launches.get(run.request.runId)!.segments.find((x) => x.kind === 'wake')!.body).toBe('你的消息：给登录页加「记住我」');
    // 这个对话的会话级偏好跟着删（P5-04，监督审 f35801d J5）；别的对话的留着
    const pref = (sessionId: string, text: string) => store.preferences.create({ scope: 'session', sessionId, kind: 'style', text, status: 'active', source: 'own_words' }).record;
    pref(other.sessionId, '这个对话里用表格');
    const kept = pref(session.sessionId, '那个对话里先给结论');
    expect(coordinator.deleteSession(other.sessionId)).toEqual({ nextSessionId: session.sessionId });
    expect(store.preferences.all().map((p) => p.id)).toEqual([kept.id]);
    expect(store.db.all(`SELECT result FROM audit_log WHERE action = 'pref.delete' AND target = ?`, other.sessionId)).toEqual([{ result: 'session:1' }]);
    expect(events.filter((e) => e.type === 'preference.changed')).toHaveLength(1);
    expect(store.coordinator.getMainSession(other.sessionId)).toBeUndefined();
    // 快照随对话删掉，没人引用的正文也清掉
    expect(store.launches.get(run.request.runId)).toBeUndefined();
    expect(store.db.all(`SELECT hash FROM prompt_blob_refs WHERE run_id = ?`, run.request.runId)).toEqual([]);
    expect(store.db.all(`SELECT hash FROM prompt_blobs WHERE body LIKE '%给登录页加「记住我」%'`)).toEqual([]);
    expect(store.coordinator.recentMessages(other.sessionId, 10)).toEqual([]);
    expect(store.coordinator.listWakes(other.sessionId, 10)).toEqual([]);
    expect(coordinator.overview(true).map((r) => r.session.sessionId)).toEqual([session.sessionId]);
    expect(store.channels.getConversation(conversation.id)?.mainSessionId).toBeNull();
    // 任务记录留着（「任务」页还能看到）
    expect(store.tasks.getTask(planned.taskId)?.status).toBe('cancelled');
    expect(events.some((e) => e.type === 'main_session.deleted')).toBe(true);
  });

  it('默认会话也能删：外部聊天的新消息落到最近活跃的会话；删掉最后一个会话就新建一个空会话，全归档了也新建', async () => {
    await setup();
    const workspaceId = session.workspaceId;
    const b = coordinator.newSession(workspaceId, 'B');
    const c = coordinator.newSession(workspaceId, 'C');
    store.messages.append(b.sessionId, 'assistant', 'B 最近说过话');
    const conversation = store.channels.upsertConversation({ provider: 'telegram', account: 'bot', tenant: '', chatId: 'c1', threadKey: '', kind: 'dm' }, null, '单聊');
    store.channels.setMainSession(conversation.id, session.sessionId);

    // 删默认会话：接下来打开最近活跃的 B；外部聊天解绑后新消息也落到 B
    expect(coordinator.deleteSession(session.sessionId)).toEqual({ nextSessionId: b.sessionId });
    expect(coordinator.sessions(workspaceId)[0]?.sessionId).toBe(b.sessionId);
    expect(coordinator.externalSession(store.channels.getConversation(conversation.id)!, workspaceId)).toBe(b.sessionId);

    // 删到最后一个：新建一个空会话并切过去
    expect(coordinator.deleteSession(c.sessionId)).toEqual({ nextSessionId: b.sessionId });
    const { nextSessionId } = coordinator.deleteSession(b.sessionId);
    expect(nextSessionId).not.toBeNull();
    expect([session.sessionId, b.sessionId, c.sessionId]).not.toContain(nextSessionId);
    expect(store.coordinator.mainSessions(workspaceId).map((s) => s.sessionId)).toEqual([nextSessionId]);
    expect(store.coordinator.recentMessages(nextSessionId!, 5)).toEqual([]);

    // 全归档了：对话页的落点新建一个
    coordinator.archiveSession(nextSessionId!, true);
    const [landing] = coordinator.sessions(workspaceId);
    expect(landing!.sessionId).not.toBe(nextSessionId);
    expect(landing!.archivedAt).toBeNull();
  });
});

describe('AU-09 第 5 条：事件游标（迁移 062），重启后补唤醒、只补一次', () => {
  /** 提计划、确认，开发那一步开始跑；返回它。 */
  async function dispatched() {
    await setup();
    say('开始');
    const first = await nthRun(1);
    const { planId } = (await first.call('propose_plan', { title: '记住我', goal: '加记住我', nodes: [node] })) as { planId: string };
    first.reply('计划已提');
    await waitIdle();
    await plans.confirm(planId, store.plans.getPlan(planId)!.version);
    return nthRun(2);
  }
  const blocked = () => until(() => events.some((e) => e.type === 'subtask.status_changed' && e.payload.to === 'blocked'), Boolean, '节点阻塞');
  const blockWakes = () => wakes().filter((w) => w.trigger === 'task_event' && w.summary.includes('阻塞'));

  it('事件已提交、这一批还没生成唤醒就退出：重启后补上，再重启也不重复', async () => {
    const work = await dispatched();
    const onEvents = coordinator.onEvents;
    coordinator.onEvents = () => {}; // 这一批事件提交了，协调助手还没来得及处理进程就没了
    work.fail('编译不过');
    await blocked();
    expect(blockWakes()).toEqual([]);
    coordinator.onEvents = onEvents;
    restartCoordinator();
    expect(blockWakes()).toHaveLength(1);
    await until(() => runtime.runs.length, (n) => n === 3, '补上的唤醒开工');
    restartCoordinator();
    expect(blockWakes()).toHaveLength(1);
    expect(store.coordinator.eventsAfterWakeCursor(500).filter((e) => e.type === 'subtask.status_changed')).toEqual([]);
  });

  it('后提交的一批先到、游标越过了前一条没处理的事件：重启时往回多看一段，补上一次', async () => {
    const work = await dispatched();
    const onEvents = coordinator.onEvents;
    coordinator.onEvents = () => {};
    work.fail('编译不过');
    await blocked();
    coordinator.onEvents = onEvents;
    say('后来又说了一句'); // 这一批的事件号更大，处理完游标就越过了阻塞那条
    expect(store.coordinator.eventsAfterWakeCursor(500).some((e) => e.type === 'subtask.status_changed')).toBe(false);
    expect(blockWakes()).toEqual([]);
    restartCoordinator();
    expect(blockWakes()).toHaveLength(1);
    restartCoordinator();
    expect(blockWakes()).toHaveLength(1);
  });

  it('生成唤醒和推进游标是一个事务：推进游标时出错，这一批的唤醒也没留下，重启后补上一次', async () => {
    const work = await dispatched();
    const advance = store.coordinator.advanceWakeCursor;
    store.coordinator.advanceWakeCursor = () => {
      throw new Error('写游标时出错（故障注入）');
    };
    work.fail('编译不过');
    await blocked();
    expect(blockWakes()).toEqual([]);
    expect(store.coordinator.eventsAfterWakeCursor(500).some((e) => e.type === 'subtask.status_changed' && e.payload.to === 'blocked')).toBe(true);
    expect(logs.filter((l) => l.includes('wake batch failed'))).not.toEqual([]);
    logs.length = 0;
    store.coordinator.advanceWakeCursor = advance;
    restartCoordinator();
    expect(blockWakes()).toHaveLength(1);
    restartCoordinator();
    expect(blockWakes()).toHaveLength(1);
  });
});

describe('AU-02 b 段：任务群里说的话（迁移 046）', () => {
  /** 某个对话的下一次唤醒回一句话并等它结束。 */
  const answerIn = async (sessionId: string, n: number, text: string) => {
    const run = await nthRun(n);
    run.reply(text);
    await until(() => store.coordinator.runningWake(sessionId) ?? store.coordinator.nextPendingWake(sessionId), (w) => w === undefined, '唤醒结束');
    return run;
  };
  const talk = (taskId: string) => store.messages.ofTask(taskId).map((m) => [m.role, m.body, m.replyElsewhere]);

  it('①② 库里存原话并记上任务，「关于任务」只在唤醒文字里；验收依据用原话；回复只在这一轮都说这个任务时记上', async () => {
    await setup();
    say('给登录页加「记住我」');
    const first = await nthRun(1);
    const { taskId } = await first.call('propose_plan', { title: '记住我', goal: '加记住我', nodes: [node] }) as { taskId: string };
    first.reply('计划已提');
    await waitIdle();

    expect(coordinator.sayAboutTask(taskId, '登录失败三次要锁定', 'tg-1')).toEqual({ sessionId: session.sessionId });
    coordinator.sayAboutTask(taskId, '登录失败三次要锁定', 'tg-1'); // 同一幂等键只算一次
    const run = await nthRun(2);
    expect(run.request.prompt).toContain('关于任务「记住我」，用户在任务群里说：\n登录失败三次要锁定');
    // 协调助手据此改计划：这句话成了新一版计划的触发消息
    await run.call('propose_plan', { taskId, title: '记住我', goal: '加记住我，失败三次锁定', nodes: [node] });
    await answerIn(session.sessionId, 2, '好，我加进计划里');
    expect(talk(taskId)).toEqual([
      ['user', '登录失败三次要锁定', false],
      ['assistant', '好，我加进计划里', false],
    ]);

    // 对话里说的别的话、协调助手的回答不记到任务上
    say('另外看看 README');
    await answerIn(session.sessionId, 3, '好');
    expect(talk(taskId)).toHaveLength(2);

    // 计划确认时记下的原话：用的是你说的原话，不带前缀
    const latest = store.plans.latestPlan(taskId)!;
    expect(latest.revision).toBe(2);
    await plans.confirm(latest.id, latest.version);
    const requirement = store.requirements.current(taskId)!;
    expect(requirement.body).toContain('登录失败三次要锁定');
    expect(requirement.body).not.toContain('关于任务');
    expect(requirement.body).not.toContain('任务群');
    (await nthRun(4)).reply('做完了');
  });

  it('③④⑧ 只认工作任务；没有发起对话的任务交给项目最近活跃的对话；结束了的任务照样能说；删对话前要求这些任务已结束', async () => {
    await setup();
    expect(() => coordinator.sayAboutTask('nope', '在吗', 'tg-x')).toThrow(/找不到这个任务/);
    expect(() => coordinator.sayAboutTask(session.taskId, '在吗', 'tg-y')).toThrow(/找不到这个任务/);

    const workspaceId = session.workspaceId;
    const task = store.tasks.createTask({ workspaceId, title: '表单建的任务', goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'form-1' }).record.task;
    const b = coordinator.newSession(workspaceId, 'B');
    store.messages.append(b.sessionId, 'assistant', 'B 最近说过话');
    expect(coordinator.sayAboutTask(task.id, '补一句', 'tg-2')).toEqual({ sessionId: b.sessionId });
    await answerIn(b.sessionId, 1, '收到');
    expect(talk(task.id)).toEqual([
      ['user', '补一句', false],
      ['assistant', '收到', false],
    ]);
    expect(() => coordinator.deleteSession(b.sessionId)).toThrow(/还有进行中或等你确认的任务/);
    // 任务群里的话带着任务交给宿主先认（只认停止这一个任务，见 p4-stop-task），也不拿来给对话起名
    const intercepted: [string, string | null][] = [];
    (coordinator as unknown as { deps: { intercept: (s: string, text: string, source: string | null, by: string, taskId: string | null) => undefined } }).deps.intercept = (_s, text, _source, _by, taskId) =>
      void intercepted.push([text, taskId]);
    coordinator.sayAboutTask(task.id, '停止', 'tg-stop');
    await answerIn(b.sessionId, 2, '要停哪个？');
    expect(intercepted).toEqual([['停止', task.id]]);
    expect(store.coordinator.getMainSession(b.sessionId)?.title).toBe('B');

    store.tasks.transitionTask(task.id, store.tasks.getTask(task.id)!.version, 'cancelled');
    expect(coordinator.sayAboutTask(task.id, '结束了也还能说', 'tg-3').sessionId).toBe(b.sessionId);
    await answerIn(b.sessionId, 3, '好');
    expect(talk(task.id)).toHaveLength(6);
    coordinator.deleteSession(b.sessionId);
    expect(talk(task.id)).toEqual([]);
  });

  it('② 原生会话续不上、换一次重跑：重跑那次的回复照样记到任务上', async () => {
    await setup();
    say('开始');
    const first = await nthRun(1);
    const { taskId } = await first.call('propose_plan', { title: '记住我', goal: '加记住我', nodes: [node] }) as { taskId: string };
    first.reply('计划已提');
    await waitIdle();
    runtime.failResume = true;
    coordinator.sayAboutTask(taskId, '再加一条', 'tg-resume');
    const retry = await nthRun(2);
    expect(retry.request.resumeThreadId).toBeUndefined();
    retry.reply('好，加上');
    await waitIdle();
    expect(talk(taskId)).toEqual([
      ['user', '再加一条', false],
      ['assistant', '好，加上', false],
    ]);
  });

  it('⑤ 渠道里明确回复专业助手的问题：记到那个任务上；问题本身也在任务群里', async () => {
    await setup();
    say('开始');
    const first = await nthRun(1);
    const { taskId, planId } = await first.call('propose_plan', { title: '记住我', goal: '加记住我', nodes: [node] }) as { taskId: string; planId: string };
    first.reply('计划已提');
    await waitIdle();
    await plans.confirm(planId, store.plans.getPlan(planId)!.version);
    const work = await nthRun(2);
    expect(coordinator.askForExecutor({ runId: work.request.runId, nativeRequestId: 'ask-1', text: '记住多少天？' })).toBe(true);
    const notice = store.coordinator.notices(session.sessionId, 5).find((n) => n.kind === 'question')!;
    coordinator.replyToQuestion(notice.id, '30 天', 'feishu', 'fs-1');
    expect(talk(taskId)).toEqual([
      ['system', `${`Q${notice.id}`} 记住多少天？`, false],
      ['user', `回复 Q${notice.id}：30 天`, false],
      // 测试里的执行器不收答复：没送达的说明也在任务群里，不会让人以为答到了
      ['system', expect.stringContaining(`Q${notice.id} 的那次执行已经结束，你的这句话没送达`), false],
    ]);
    // 对话里普通的一句（没引用问题）不记到任务上
    say('顺便问下进度');
    work.reply('做完了');
    await until(() => runtime.runs.length, (n) => n >= 3, '下一轮唤醒');
    for (const r of runtime.active()) r.reply('好');
    await waitIdle();
    expect(talk(taskId)).toHaveLength(3);
  });
});

