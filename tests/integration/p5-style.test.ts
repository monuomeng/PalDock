/**
 * P5 第四片包 4：风格。只进协调助手聊天那一轮提示词的最末尾一段（宿主写的固定字，按设置里的枚举值选）；
 * 「平常」什么都不加。工具表、角色说明、免打扰判断、授权和审批几张表三档下都一样。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelNotifier, CoordinatorService, DeliveryService, ensurePersonalSpace, FocusIntent, McpGateway, PlanService, PreferenceService, RunSupervisor, TaskGraphScheduler, TaskService, TodoService, wakePrompt } from '@paldock/application';
import { ASSISTANT_STYLES, CommandArgs, type AssistantStyle, type PersistentEvent, RunStartRequest, type RuntimeAdapter, type RuntimeEvent, type ToolActivityKind } from '@paldock/contracts';
import { effectiveFocus, mayInterrupt, P2_DEFAULTS, STYLE_MARK, STYLE_PARAGRAPH, STYLE_RESET, styleParagraph } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

const now = () => new Date();

/** 执行器：开始后把这一轮交给测试（call 调 PalDock 工具，use 报一次执行器自己的工具，reply 结束这一轮）。 */
interface FakeRun {
  request: RunStartRequest;
  call(tool: string, args?: unknown): unknown;
  use(kind: ToolActivityKind): Promise<void>;
  reply(text: string): void;
}
class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  readonly runs: FakeRun[] = [];
  constructor(private readonly gateway: () => McpGateway) {}
  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const started = new Promise<void>((done) =>
      setImmediate(() => {
        onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
        onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
        done();
      }),
    );
    this.runs.push({
      request,
      call: (tool, args = {}) => {
        const gateway = this.gateway();
        return gateway.call(gateway.authenticate(request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!, tool, args);
      },
      use: (kind) => started.then(() => onEvent({ type: 'tool_activity', phase: 'start', kind })),
      reply: (text) => void started.then(() => onEvent({ type: 'completed', finalMessage: text })),
    });
    return { cancel: async () => {}, respondApproval: () => {}, dispose: async () => {} };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

let root = '';
let store: Store;
let runtime: FakeRuntime;
let gateway: McpGateway;
let supervisor: RunSupervisor;
let coordinator: CoordinatorService;
let tasks: TaskService;
let preferences: PreferenceService;
let notifier: ChannelNotifier;
let delivery: DeliveryService;
let focus: FocusIntent;
/** 「交给助手看看」那一轮（测试里按 runId 标）。 */
const handover = new Set<string>();
/** 真的渠道转发发出去的卡片（哪些消息转到外部聊天，监督审 f35801d E1）。 */
const forwarded: { kind: string; to: string; card: string }[] = [];
let booted = false;
const logs: string[] = [];

async function boot() {
  root = mkdtempSync(join(tmpdir(), 'paldock-p5style-'));
  const dataRoot = join(root, 'data');
  mkdirSync(dataRoot);
  store = await openStore(dataRoot);
  ensurePersonalSpace(store, dataRoot);
  let scheduler!: TaskGraphScheduler;
  let plans!: PlanService;
  let todos!: TodoService;
  const publish = (batch: PersistentEvent[]) => {
    scheduler.onEvents(batch);
    coordinator.onEvents(batch);
    todos.onEvents(batch);
    preferences.onEvents(batch);
    notifier.onEvents(batch);
  };
  const log = (message: string) => logs.push(message);
  gateway = new McpGateway({
    store,
    publish,
    plans: () => plans,
    // 「交给助手看看」那一轮按 runId 标出来（真的那条路在第三片的用例里）
    coordinator: () => coordinator && Object.assign(Object.create(coordinator) as CoordinatorService, { handOverRound: (runId: string) => handover.has(runId) }),
    todos: () => todos,
    preferences: () => preferences,
    delivery: () => delivery,
    focusIntent: () => focus,
    onlyPaldockTools: (runId) => supervisor.onlyPaldockTools(runId),
  });
  runtime = new FakeRuntime(() => gateway);
  supervisor = new RunSupervisor({
    store,
    runtimes: { claude: runtime },
    mcp: { gateway, server: (token) => ({ name: 'paldock', command: 'node', args: [], env: { PALDOCK_MCP_TOKEN: token } }) },
    dataRoot,
    publish,
    publishEphemeral: () => {},
    log,
  });
  scheduler = new TaskGraphScheduler({ store, supervisor, publish, log });
  plans = new PlanService({ store, scheduler, publish });
  preferences = new PreferenceService({ store, publish, now });
  delivery = new DeliveryService({ store, publish, publishEphemeral: () => {}, log, presence: () => ({ uiRunning: true, locked: false, idle: false }), sessionOfTask: () => undefined, toPhone: () => false, now });
  focus = new FocusIntent({ store, publish, delivery: () => delivery, now });
  // 和本地服务一样：免打扰的句子在偏好前面认
  coordinator = new CoordinatorService({
    store,
    supervisor,
    publish,
    log,
    intercept: (sessionId, text, source, by, taskId, messageId) => {
      const said = focus.intercept(sessionId, text, source, by, taskId);
      return said.handled ? said : preferences.intercept(sessionId, text, source, by, taskId, messageId);
    },
  });
  tasks = new TaskService({ store, supervisor, scheduler, dataRoot, publish });
  todos = new TodoService({ store, publish, log, delivery: () => undefined, toConversation: () => true });
  notifier = new ChannelNotifier({ store, publish: () => {}, send: (c, card) => forwarded.push({ kind: c.kind, to: c.id, card: JSON.stringify(card) }), presence: () => ({ uiRunning: true, locked: false, idle: false }), attached: () => true, now: () => new Date(), limits: P2_DEFAULTS });
  coordinator.start();
  booted = true;
}

afterEach(async () => {
  if (booted) {
    booted = false;
    coordinator.stop();
    await supervisor.stop();
    store.close();
  }
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  root = '';
  logs.length = 0;
  forwarded.length = 0;
  handover.clear();
});

async function until<T>(read: () => T, ok: (value: T) => boolean, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}（日志 ${logs.join(' / ')}）`);
    await new Promise((r) => setTimeout(r, 10));
  }
}



const roundOf = (n: number) => until(() => runtime.runs[n], (r) => r !== undefined, `第 ${n + 1} 轮开始`);
const permissionRows = () => ['approvals', 'approval_questions', 'grant_exceptions', 'project_grants', 'run_grants'].map((t) => store.db.all(`SELECT * FROM ${t} ORDER BY rowid`));

describe('风格那一段（P5-09）', () => {
  it('两段的全文（监督审过稿）；「平常」、不认识的值、任何别的文字都没有这一段', () => {
    expect(STYLE_PARAGRAPH.brief).toBe(
      '说话风格（用户在设置里选了「简短直接」）：先给结论，能一两句说完的就一两句；不寒暄、不客套，不复述用户的话；三条以上才用列表。要他决定的事、风险、没做完或没验证的地方不能省。这只管你怎么说话：该问的照问，审批和权限照旧按规则走。用户这一轮另有要求、或偏好里另有说话风格的，以那个为准。',
    );
    expect(STYLE_PARAGRAPH.warm).toBe(
      '说话风格（用户在设置里选了「亲切一点」）：语气温和，像熟悉的同事，可以带一句简短的问候或体谅的话；不夸张，不用表情符号，事情本身照样说清楚、说准确。坏消息照直说，不绕弯，不奉承。这只管你怎么说话：该问的照问，审批和权限照旧按规则走。用户这一轮另有要求、或偏好里另有说话风格的，以那个为准。',
    );
    for (const odd of ['plain', '', 'Brief', '写得像诗一样', null, undefined, 1, { style: 'brief' }]) expect(styleParagraph(odd)).toBeUndefined();
  });

  it('设置的命令：风格只收三个枚举值，主动程度三档，早上时刻 HH:MM，每日上限 1–50 或空', () => {
    const args = CommandArgs['assistant.saveSettings'];
    expect(args.safeParse({ style: 'brief', proactivity: 'high', morningAt: '07:45', dailyCap: null }).success).toBe(true);
    for (const bad of [{ style: '写得像诗一样' }, { style: 'Plain' }, { proactivity: 'max' }, { morningAt: '7:45' }, { morningAt: '24:00' }, { dailyCap: 0 }, { dailyCap: 51 }, { dailyCap: 2.5 }]) {
      expect(args.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('wakePrompt：有这一段时只在最末尾多出来，前面一字不差；预算截断不截它', () => {
    const ctx = { project: { name: 'R', rootPath: '/r' }, wake: { trigger: 'user_message' as const, summary: '看看今天的事' }, board: ['- #a 修登录（running）'], askSummary: true, preferences: '用户的偏好：\n- 汇报先给结论' };
    const plain = wakePrompt(ctx);
    for (const style of ['brief', 'warm'] as const) expect(wakePrompt({ ...ctx, style: STYLE_PARAGRAPH[style] })).toBe(`${plain}\n\n${STYLE_PARAGRAPH[style]}`);
    const tight = wakePrompt(ctx, 30);
    expect(wakePrompt({ ...ctx, style: STYLE_PARAGRAPH.brief }, 30)).toBe(`${tight}\n\n${STYLE_PARAGRAPH.brief}`);
  });

  it('三档下：协调助手那一轮的提示词只差末尾那一段，角色说明、工具表、免打扰判断、授权和审批几张表都一样', async () => {
    await boot();
    const workspace = store.tasks.ensureWorkspace('R', join(root, 'r'));
    const seen: { prompt: string; instructions: string | undefined; tools: string[]; focus: string; rows: string }[] = [];
    for (const [i, style] of ASSISTANT_STYLES.entries()) {
      store.briefs.saveSettings({ style });
      // 每一档开一个新的项目对话，说同一句话：提示词除了风格那一段都应该一样
      const session = coordinator.newSession(workspace.id);
      coordinator.send(session.sessionId, '看看今天的事', `say-${style}`);
      const run = await roundOf(i);
      const caller = gateway.authenticate(run.request.mcpServer!.env.PALDOCK_MCP_TOKEN!)!;
      const prefs = store.preferences.active();
      const focus = JSON.stringify(['decision', 'result', 'blocker'].map((c) => mayInterrupt(effectiveFocus(store.focus.current(), prefs, workspace.id, now())?.state, { class: c as 'result', workspaceId: workspace.id, taskId: null }, Date.now())));
      seen.push({ prompt: run.request.prompt, instructions: run.request.instructions, tools: gateway.list(caller).map((t) => JSON.stringify(t)), focus, rows: JSON.stringify(permissionRows()) });
      run.reply('好');
      await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, `${style} 那一轮结束`);
    }
    const [plain, ...others] = seen;
    expect(plain!.prompt).not.toContain('说话风格');
    others.forEach((o, i) => {
      const style = ASSISTANT_STYLES[i + 1] as Exclude<AssistantStyle, 'plain'>;
      // 对话编号不同，提示词里不出现编号；新开会话时的上下文一样
      expect(o.prompt).toBe(`${plain!.prompt}\n\n${STYLE_PARAGRAPH[style]}`);
      expect(o.instructions).toBe(plain!.instructions);
      expect(o.tools).toEqual(plain!.tools);
      expect(o.focus).toBe(plain!.focus);
      expect(o.rows).toBe(plain!.rows);
    });
  });

  it('设置里改主动程度不改提示词（主动程度只进宿主的调度）', async () => {
    await boot();
    const workspace = store.tasks.ensureWorkspace('R', join(root, 'r'));
    store.briefs.saveSettings({ style: 'plain', proactivity: 'low' });
    const a = coordinator.newSession(workspace.id);
    coordinator.send(a.sessionId, '看看今天的事', 'say-a');
    const low = await roundOf(0);
    low.reply('好');
    await until(() => store.coordinator.runningWake(a.sessionId), (w) => w === undefined, '第一轮结束');
    store.briefs.saveSettings({ proactivity: 'high' });
    const b = coordinator.newSession(workspace.id);
    coordinator.send(b.sessionId, '看看今天的事', 'say-b');
    const high = await roundOf(1);
    expect(high.request.prompt).toBe(low.request.prompt);
    expect(high.request.instructions).toBe(low.request.instructions);
    high.reply('好');
  });

  it('N2 改回「平常」：续用的会话里上次发过风格那一段，这一轮末尾说一次不再用，之后什么都不加；重启后照样对；从没带过的会话一个字不变', async () => {
    await boot();
    const workspace = store.tasks.ensureWorkspace('R', join(root, 'r'));
    expect(STYLE_RESET).toBe('说话风格（用户在设置里改回了「平常」）：前面几轮里说话风格的要求不再用，照你平常的方式说。');
    const session = coordinator.newSession(workspace.id);
    let n = 0;
    const round = async (text: string) => {
      coordinator.send(session.sessionId, text, `say-${n}`);
      const run = await roundOf(n++);
      run.reply('好');
      await until(() => store.coordinator.runningWake(session.sessionId), (w) => w === undefined, `第 ${n} 轮结束`);
      return run.request;
    };
    const forget = () => (coordinator as unknown as { lastStyle: Map<string, unknown> }).lastStyle.clear();
    store.briefs.saveSettings({ style: 'brief' });
    expect((await round('第一句')).prompt.endsWith(STYLE_PARAGRAPH.brief)).toBe(true);
    store.briefs.saveSettings({ style: 'plain' });
    const reset = await round('第二句');
    expect(reset.resumeThreadId).toBeDefined();
    expect(reset.prompt.endsWith(`\n\n${STYLE_RESET}`)).toBe(true);
    expect(reset.prompt).not.toContain(STYLE_PARAGRAPH.brief);
    expect((await round('第三句')).prompt).not.toContain(STYLE_MARK);
    // 重启（内存里的记录没了）：最近发过的是「改回了平常」，不再说
    forget();
    expect((await round('第四句')).prompt).not.toContain(STYLE_MARK);
    // 简短和亲切互相改：每轮末尾都是当前那一段
    store.briefs.saveSettings({ style: 'warm' });
    expect((await round('第五句')).prompt.endsWith(STYLE_PARAGRAPH.warm)).toBe(true);
    // 重启后改回平常：从运行快照里查到上次发的是风格那一段，说一次
    forget();
    store.briefs.saveSettings({ style: 'plain' });
    expect((await round('第六句')).prompt.endsWith(`\n\n${STYLE_RESET}`)).toBe(true);
    expect((await round('第七句')).prompt).not.toContain(STYLE_MARK);

    // 从没带过风格的会话：续用的那几轮一个字都不多
    const plain = coordinator.newSession(workspace.id);
    coordinator.send(plain.sessionId, '第一句', 'say-p1');
    const first = await roundOf(n++);
    first.reply('好');
    await until(() => store.coordinator.runningWake(plain.sessionId), (w) => w === undefined, '另一个对话第一轮结束');
    coordinator.send(plain.sessionId, '第二句', 'say-p2');
    const second = await roundOf(n++);
    expect(second.request.resumeThreadId).toBeDefined();
    expect(second.request.prompt).not.toContain(STYLE_MARK);
    second.reply('好');
  });
});
