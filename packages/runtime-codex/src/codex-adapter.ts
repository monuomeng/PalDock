import { runtimeErrorKind } from '@paldock/contracts';
import type {
  McpServerSpec,
  ModelOption,
  RunStartRequest,
  RuntimeAdapter,
  RuntimeApprovalDecision,
  RuntimeDiscovery,
  RuntimeEvent,
  RuntimeRun,
  RuntimeWrite,
  SteerAck,
  TurnCheck,
} from '@paldock/contracts';
import { aboveTested, MAX_RUNTIME_FRAME_BYTES } from '@paldock/platform';
import { codexLoggedIn, codexVersion, commandEnv, meetsMinimum, MIN_CODEX_VERSION, resolveCodexCommand, TESTED_CODEX_VERSION } from './discover.js';
import { JsonRpcStdioClient, RpcError, type RpcHandlers } from './json-rpc.js';
import { approvalResponse, CodexUsageMeter, commandResult, errorKindOfTurn, finalTurnEvent, isReasoningDelta, itemActivityKind, mergeRateLimits, toApprovalRequest, toTurnCheck, type CodexRateLimits, type CodexTurn } from './event-mapping.js';

export interface CodexAdapterOptions {
  /** 环境变量 PALDOCK_CODEX_PATH 指定的 codex 可执行文件或 .js 入口；为空时在 PATH 上查找。 */
  configuredPath?: string;
  /** 取消时最多等 turn/started 多久，之后直接结束进程树。 */
  cancelWaitMs?: number;
  /** 中断请求发出后最多等 turn/completed 多久。 */
  interruptWaitMs?: number;
  /** 初始化、建 thread 等短请求的超时。 */
  requestTimeoutMs?: number;
  /** 读模型列表（含起 app-server 握手）的超时：页面在等它，比别的请求短（AU-01②，见 decisions.md）。 */
  modelListTimeoutMs?: number;
  /** 额外的环境变量（例如测试用的 MOCK_CODEX_HOME），仍在白名单之上合并。 */
  extraEnv?: Record<string, string>;
  /** app-server 输出一行的上限，超过就结束这一轮并报失败；缺省 MAX_RUNTIME_FRAME_BYTES（测试里调小）。 */
  maxFrameBytes?: number;
}

const CAPABILITIES = {
  resume: true,
  streaming: true,
  approvals: true,
  cancel: true,
  workingDirectoryRestriction: true,
  attachments: false,
} as const;

/** 写入限制在 worktree 内、无网络；越界操作经 on-request 送来审批。 */
const THREAD_POLICY = { sandbox: 'workspace-write', approvalPolicy: 'on-request' } as const;

const CLIENT_INFO = { name: 'paldock', title: 'PalDock', version: '0.1.0' };
/** 起不来时带回的 stderr 末尾（判断是不是不认要关的功能）。 */
const STDERR_TAIL = 4_000;

/** Codex app-server 适配器：每次 Run 一个 app-server 进程，Run 结束即结束整个进程树。 */
export class CodexAdapter implements RuntimeAdapter {
  readonly name = 'codex';
  private readonly options: ResolvedOptions;
  private readonly configuredPath: string | undefined;

  constructor({ configuredPath, ...options }: CodexAdapterOptions = {}) {
    this.configuredPath = configuredPath;
    this.options = { cancelWaitMs: 10_000, interruptWaitMs: 10_000, requestTimeoutMs: 60_000, modelListTimeoutMs: 20_000, extraEnv: {}, maxFrameBytes: MAX_RUNTIME_FRAME_BYTES, ...options };
  }

  /** 登录状态：只在「测试连接」时查（AgentService.testConnection），翻页、加载设置、开工前都不跑。 */
  checkLogin(): Promise<boolean | undefined> {
    const cmd = resolveCodexCommand(this.configuredPath);
    return cmd ? codexLoggedIn(cmd, this.options.extraEnv) : Promise.resolve(undefined);
  }

  async discover(): Promise<RuntimeDiscovery> {
    const cmd = resolveCodexCommand(this.configuredPath);
    if (!cmd) return { runtime: this.name, available: false, reason: '没找到 Codex', capabilities: CAPABILITIES };
    // 只跑 --version，不起 app-server、不发模型请求、不花额度
    const found = { runtime: this.name, executable: { path: cmd.prefixArgs[0] ?? cmd.command, source: cmd.source }, minimumVersion: MIN_CODEX_VERSION, capabilities: CAPABILITIES };
    const version = await codexVersion(cmd, this.options.extraEnv);
    if (!version) return { ...found, available: false, reason: '无法运行 codex --version' };
    if (!meetsMinimum(version)) {
      const reason = `Codex ${version} 版本过低，需要 ${MIN_CODEX_VERSION} 或更高，请升级（npm i -g @openai/codex）`;
      return { ...found, available: false, version, reason };
    }
    return { ...found, available: true, version, ...aboveTested(version, TESTED_CODEX_VERSION) };
  }

  /** 每个适配器只检查一次版本；不满足时不缓存，升级后下一次 Run 重新检查。 */
  private supported: Promise<void> | undefined;
  private ensureSupported(): Promise<void> {
    this.supported ??= this.discover().then((d) => {
      if (!d.available) {
        this.supported = undefined;
        throw new Error(d.reason);
      }
    });
    return this.supported;
  }

  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void): Promise<RuntimeRun> {
    await this.ensureSupported();
    const run = new CodexRun(this.open.bind(this), this.options, onEvent);
    await run.start(request);
    return run;
  }

  /** 新开一个 app-server 读 thread 历史，只看指定的 turn。 */
  async checkTurn(threadId: string, turnId: string): Promise<TurnCheck> {
    const rpc = await this.open({});
    try {
      const { thread } = await rpc.request<{ thread: { turns?: CodexTurn[] } }>(
        'thread/read',
        { threadId, includeTurns: true },
        this.options.requestTimeoutMs,
      );
      return toTurnCheck(thread.turns?.find((t) => t.id === turnId));
    } catch (error) {
      if (error instanceof RpcError) return { status: 'not_found' };
      throw error;
    } finally {
      await rpc.dispose();
    }
  }

  /** 归档 PalDock 换下的角色会话（不删除，Codex 应用里可以在归档里找到）。 */
  async archiveThread(threadId: string): Promise<void> {
    const rpc = await this.open({});
    try {
      await rpc.request('thread/archive', { threadId }, this.options.requestTimeoutMs);
    } finally {
      await rpc.dispose();
    }
  }

  /** Codex 自己列出的模型（model/list，P4-11）。 */
  async listModels(): Promise<ModelOption[]> {
    const timeout = this.options.modelListTimeoutMs;
    const rpc = await this.open({}, [], timeout);
    try {
      const { data } = await rpc.request<{ data?: { id?: string; model?: string; displayName?: string; isDefault?: boolean; hidden?: boolean }[] }>('model/list', {}, timeout);
      return (data ?? [])
        .filter((m) => !m.hidden && (m.model ?? m.id))
        .map((m) => ({ id: (m.model ?? m.id)!, label: m.displayName ?? (m.model ?? m.id)!, isDefault: m.isDefault === true }));
    } finally {
      await rpc.dispose();
    }
  }

  /**
   * 启动 app-server 并完成 initialize 握手。disabled：这个进程关掉的功能（--disable，只对这个进程生效，不碰用户的 config.toml）。
   * 起不来时错误带上 stderr 的末尾（stderrTail），调用方据此判断是不是不认要关的功能。
   */
  private async open(handlers: RpcHandlers, disabled: readonly string[] = [], timeoutMs = this.options.requestTimeoutMs): Promise<JsonRpcStdioClient> {
    const cmd = resolveCodexCommand(this.configuredPath);
    if (!cmd) throw new Error('没找到 Codex');
    const env = commandEnv(cmd, this.options.extraEnv);
    const args = [...cmd.prefixArgs, 'app-server', ...disabled.flatMap((f) => ['--disable', f]), '--listen', 'stdio://'];
    const rpc = new JsonRpcStdioClient(cmd.command, args, handlers, env, this.options.maxFrameBytes);
    let stderr = '';
    const onStderr = (chunk: Buffer) => (stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL));
    rpc.stderr.on('data', onStderr);
    try {
      await rpc.request('initialize', { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: false } }, timeoutMs);
      rpc.notify('initialized');
      return rpc;
    } catch (error) {
      await rpc.dispose();
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { stderrTail: stderr });
    } finally {
      rpc.stderr.off('data', onStderr);
      rpc.stderr.resume();
    }
  }
}

type ResolvedOptions = Required<Omit<CodexAdapterOptions, 'configuredPath'>>;

/**
 * 按 thread 注入 MCP 服务器（不改用户的 config.toml，P3-00 实测）。approvalPolicy 为 on-request 时每次 MCP 调用都会发审批请求，
 * 服务器级的 default_tools_approval_mode 让这些调用直接放行：权限由 PalDock 服务端按令牌和角色判定，桥也不提供写文件的工具。
 */
function mcpConfig(server: McpServerSpec | undefined) {
  if (!server) return {};
  const { name, command, args, env } = server;
  return { config: { mcp_servers: { [name]: { command, args, env, default_tools_approval_mode: 'approve' } } } };
}
type Opener = (handlers: RpcHandlers, disabled?: readonly string[]) => Promise<JsonRpcStdioClient>;

/** 起不来的原因像是不认要关的功能：stderr 里提到了这个功能名，或者说功能不认识（真实 CLI 的说法没在设备上见过，按功能名认）。 */
const unknownFeature = (error: unknown, features: readonly string[]): boolean => {
  const tail = String((error as { stderrTail?: unknown })?.stderrTail ?? '');
  return features.some((f) => tail.includes(f)) || /unknown feature/i.test(tail);
};

/** 一次 Run 的状态：thread / turn 身份、挂起的审批、取消请求。 */
/** turn/steer、turn/interrupt 在没有进行中的 turn 时报的错误码（AU-08 实测）。 */
const NO_ACTIVE_TURN = -32600;
/** 报 -32600 后先等这么久看这一轮是不是刚结束（结束通知可能比报错晚一点到），没结束再重发。 */
const STEER_SETTLE_MS = 300;

class CodexRun implements RuntimeRun {
  private rpc: JsonRpcStdioClient | undefined;
  private threadId: string | undefined;
  private turnId: string | undefined;
  private started = false;
  /** turn/start 已经返回：之后出的事由事件上报，之前的由 start() 拒绝。 */
  private launched = false;
  private beforeExit: (() => Promise<void>) | undefined;
  private finished = false;
  private disposing = false;
  private lastAgentMessage: string | null = null;
  private readonly usage = new CodexUsageMeter();
  /** 账号的额度窗口，执行器推一次记一次。 */
  private rateLimits: CodexRateLimits = {};
  /** fileChange 条目的路径，改名的两头都算（审批请求本身不带路径，要从 item/started 里取）。 */
  private readonly fileChanges = new Map<string, string[]>();
  /** 执行器请求 ID → 回复函数。 */
  private readonly approvals = new Map<string, (decision: RuntimeApprovalDecision) => void>();
  /** 命令审批请求带的条目 ID → 审批请求 ID：条目完成时据退出码回报结果（AU-06）。 */
  private readonly commandItems = new Map<string, string>();
  private readonly earlyCompletions = new Map<string, CodexTurn>();
  private readonly startedWaiters: (() => void)[] = [];
  private readonly completedWaiters: (() => void)[] = [];

  constructor(
    private readonly open: Opener,
    private readonly options: ResolvedOptions,
    private readonly emit: (event: RuntimeEvent) => void,
  ) {}

  get pid(): number | undefined {
    return this.rpc?.pid;
  }

  async start(request: RunStartRequest): Promise<void> {
    this.beforeExit = request.beforeExit;
    this.rpc = await this.openFor(request.disabledFeatures ?? []);
    const timeout = this.options.requestTimeoutMs;
    try {
      const threadParams = {
        cwd: request.cwd,
        ...THREAD_POLICY,
        ...(request.readOnly ? { sandbox: 'read-only' } : {}),
        ...(request.model ? { model: request.model } : {}),
        ...mcpConfig(request.mcpServer),
      };
      // 响应里的 model 是这一轮实际用的模型（AU-03 模型回报）
      const { thread, model } = request.resumeThreadId
        ? await this.rpc.request<{ thread: { id: string }; model?: unknown }>('thread/resume', { threadId: request.resumeThreadId, ...threadParams }, timeout)
        : await this.rpc.request<{ thread: { id: string }; model?: unknown }>(
            'thread/start',
            { ...threadParams, ephemeral: false, ...(request.instructions ? { developerInstructions: request.instructions } : {}) },
            timeout,
          );
      this.threadId = thread.id;
      this.emit({ type: 'thread', threadId: thread.id });
      if (typeof model === 'string' && model) this.emit({ type: 'model', model });

      const { turn } = await this.rpc.request<{ turn: { id: string } }>(
        'turn/start',
        { threadId: thread.id, input: [{ type: 'text', text: request.prompt, text_elements: [] }] },
        timeout,
      );
      this.adoptTurn(turn.id);
      this.launched = true;
      const early = this.earlyCompletions.get(turn.id);
      if (early) this.complete(early);
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  /**
   * 起这次 Run 的 app-server。要关的功能它不认、起不来时去掉这些功能重起一次并记一条说明，不让这一轮因为它起不来
   * （更高版本的 Codex 改名或去掉了这个功能时）。别的原因起不来照常报错。
   */
  private async openFor(disabled: readonly string[]): Promise<JsonRpcStdioClient> {
    const handlers: RpcHandlers = {
      onNotification: (method, params) => this.onNotification(method, params),
      onServerRequest: (method, params, id) => this.onServerRequest(method, params, String(id)),
      onExit: () => this.onExit(),
      onTooLarge: (message) => this.onTooLarge(message),
    };
    try {
      return await this.open(handlers, disabled);
    } catch (error) {
      if (disabled.length === 0 || !unknownFeature(error, disabled)) throw error;
      const rpc = await this.open(handlers);
      this.emit({ type: 'notice', code: 'feature_not_disabled', detail: `Codex 不认 ${disabled.join('、')}，这一轮照常开着` });
      return rpc;
    }
  }

  async cancel(): Promise<void> {
    if (this.finished) return;
    // 中断要等 turn/started：turn/start 返回时 turn 不一定已开始（P0-01 实测会报 no active turn）
    if (!this.started && !(await this.waitFor(this.startedWaiters, this.options.cancelWaitMs))) return this.forceStop();
    await this.interrupt();
  }

  /**
   * 插话（AU-09）：用 turn/steer 交给这一轮（返回即这一轮会处理，记 handled）。
   * 回合号拿到了、turn/started 还没到时直接发（第 3 组 S3 设备上核对过：没开好时照样收下）；连回合号都等不到时什么都没发，记没发出去。
   * 报 -32600（回合刚结束和回合号对不上分不出来，S3）：这一轮确实结束了说 ended，宿主再另开一轮；还在跑就用当前回合号重发一次，
   * 只重发一次，再报 -32600 时等这一轮结束，等不到算送达未知（界面有「再发一次 / 不发了」）。其他错误码是执行器明确拒绝。
   */
  async steer(id: string, text: string): Promise<SteerAck> {
    if (!this.turnId && !this.finished) await this.waitFor(this.startedWaiters, this.options.cancelWaitMs);
    if (this.finished) return 'ended';
    if (!this.rpc || !this.threadId || !this.turnId) return 'not_sent';
    let code = await this.sendSteer(text);
    if (code === NO_ACTIVE_TURN) {
      if (this.finished || (await this.waitFor(this.completedWaiters, STEER_SETTLE_MS))) return 'ended';
      code = await this.sendSteer(text);
      if (code === NO_ACTIVE_TURN) return this.finished || (await this.waitFor(this.completedWaiters, this.options.interruptWaitMs)) ? 'ended' : 'unknown';
    }
    if (code !== undefined) return code === 'lost' ? 'unknown' : 'rejected';
    this.emit({ type: 'steer_status', id, status: 'handled' });
    return 'handed';
  }

  /** 发一次 turn/steer（用当前回合号）：成功为 undefined，RPC 报错为错误码，断开、超时之类为 'lost'。 */
  private async sendSteer(text: string): Promise<number | 'lost' | undefined> {
    try {
      await this.rpc!.request('turn/steer', { threadId: this.threadId, expectedTurnId: this.turnId, input: [{ type: 'text', text, text_elements: [] }] }, this.options.requestTimeoutMs);
      return undefined;
    } catch (error) {
      return error instanceof RpcError ? error.code : 'lost';
    }
  }

  respondApproval(nativeRequestId: string, decision: RuntimeApprovalDecision): void {
    const reply = this.approvals.get(nativeRequestId);
    if (!reply) return;
    this.approvals.delete(nativeRequestId);
    reply(decision);
  }

  async dispose(): Promise<void> {
    this.disposing = true;
    for (const id of [...this.approvals.keys()]) this.respondApproval(id, 'cancel');
    await this.rpc?.dispose();
  }

  private async interrupt(): Promise<void> {
    if (this.finished || !this.rpc || !this.threadId || !this.turnId) return;
    try {
      await this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, this.options.requestTimeoutMs);
    } catch {
      return this.forceStop();
    }
    if (!(await this.waitFor(this.completedWaiters, this.options.interruptWaitMs))) await this.forceStop();
  }

  /** 执行器不响应时直接结束进程树，按「已中断」上报。 */
  private async forceStop(): Promise<void> {
    if (this.finished) return;
    const usage = this.usage.usage();
    this.finish({ type: 'interrupted', ...(usage ? { usage } : {}) });
    await this.dispose();
  }

  private isOurs(params: { threadId?: string; turnId?: string }): boolean {
    return params.threadId === this.threadId && (params.turnId === undefined || params.turnId === this.turnId);
  }

  /**
   * 记下这次 Run 的 turn（只记一次）。turn/start 的响应和随后的 turn/started、输出通知可能在同一批数据里到达，
   * 通知会先于 await 之后的代码处理，所以两处都可能先拿到 turn ID。
   */
  private adoptTurn(turnId: string): void {
    if (this.turnId) return;
    this.turnId = turnId;
    this.emit({ type: 'turn', turnId });
  }

  private onNotification(method: string, raw: unknown): void {
    const params = (raw ?? {}) as Record<string, unknown> & { threadId?: string; turnId?: string };
    if (isReasoningDelta(method)) {
      if (this.isOurs(params)) this.emit({ type: 'reasoning' });
      return;
    }
    switch (method) {
      case 'turn/started': {
        const turn = params.turn as CodexTurn | undefined;
        if (params.threadId !== this.threadId || !turn?.id || (this.turnId && turn.id !== this.turnId)) return;
        this.adoptTurn(turn.id);
        this.started = true;
        this.release(this.startedWaiters);
        return;
      }
      case 'item/agentMessage/delta':
        if (this.isOurs(params) && typeof params.delta === 'string') this.emit({ type: 'output_delta', text: params.delta });
        return;
      // 命令有输出（4.7 第 2 条：只用来判断进展，内容不往外带）
      case 'item/commandExecution/outputDelta':
        if (this.isOurs(params)) this.emit({ type: 'tool_activity', phase: 'output', kind: 'command' });
        return;
      case 'item/started':
      case 'item/completed': {
        const item = params.item as
          | { type?: string; id?: string; server?: string; text?: string; status?: string; exitCode?: number | null; changes?: { path: string; diff?: string; kind?: { type?: string; move_path?: string | null } }[] }
          | undefined;
        if (!item?.id || params.threadId !== this.threadId) return;
        const kind = itemActivityKind(item);
        if (kind) this.emit({ type: 'tool_activity', phase: method === 'item/started' ? 'start' : 'end', kind });
        if (method === 'item/completed' && item.type === 'commandExecution') return this.onCommandDone(item.id, item.status, item.exitCode);
        if (item.type === 'fileChange' && item.changes) this.fileChanges.set(item.id, item.changes.flatMap((c) => (c.kind?.move_path ? [c.path, c.kind.move_path] : [c.path])));
        // 写完的文件改动：补丁作为写入证据（提交时据此决定哪些改动块默认勾选）
        if (method === 'item/completed' && item.type === 'fileChange' && item.status === 'completed' && item.changes?.length) {
          this.emit({ type: 'file_written', writes: codexWrites(item.changes) });
        }
        if (method === 'item/completed' && item.type === 'agentMessage' && typeof item.text === 'string') this.lastAgentMessage = item.text;
        return;
      }
      // 请求没成、Codex 自己会再试（P6-14）；不会再试的（willRetry 为 false）随后有 turn/completed 说结果
      case 'error': {
        const error = params.error as { message?: string; codexErrorInfo?: unknown } | undefined;
        if (this.isOurs(params) && params.willRetry === true) this.emit({ type: 'retrying', kind: errorKindOfTurn(error?.codexErrorInfo) ?? runtimeErrorKind(error?.message ?? ''), delayMs: 0 });
        return;
      }
      case 'thread/tokenUsage/updated':
        // 本连接只服务这一次 Run，子代理的 thread 也在这上面，一并计入；用量刷新不算进展（4.7 第 2 条），不发事件
        if (typeof params.threadId === 'string') this.usage.update(params.threadId, params.tokenUsage as Parameters<CodexUsageMeter['update']>[1]);
        return;
      // 整个账号的额度窗口（不分 thread）：额度用完时据此写什么时候恢复
      case 'account/rateLimits/updated':
        this.rateLimits = mergeRateLimits(this.rateLimits, params.rateLimits as CodexRateLimits | undefined);
        return;
      case 'serverRequest/resolved': {
        const id = String(params.requestId);
        // 还没答复就被收回的才算撤回；答复之后 Codex 也会发这条，那时命令还要跑，条目对应要留着等结果
        if (!this.approvals.delete(id)) return;
        this.emit({ type: 'approval_withdrawn', nativeRequestId: id });
        for (const [item, request] of this.commandItems) if (request === id) this.commandItems.delete(item);
        return;
      }
      case 'turn/completed': {
        const turn = params.turn as CodexTurn | undefined;
        if (params.threadId !== this.threadId || !turn) return;
        // 极快的 turn 可能在 turn/start 响应之前就结束，先记下，拿到 turn ID 后再处理
        if (this.turnId === undefined) this.earlyCompletions.set(turn.id, turn);
        else if (turn.id === this.turnId) this.complete(turn);
        return;
      }
    }
  }

  private complete(turn: CodexTurn): void {
    this.end(finalTurnEvent(turn, this.lastAgentMessage, this.usage.usage(), this.rateLimits));
  }

  private end(event: RuntimeEvent): void {
    this.finish(event);
    // 结束进程树之前让宿主记下还活着、将随之被结束的进程（AU-14）
    void (this.beforeExit?.() ?? Promise.resolve()).catch(() => {}).finally(() => void this.dispose());
  }

  /** 批准过的命令执行完：有退出码才回报（0 成功，其余失败）；被拒绝、没有退出码的不回报。 */
  private onCommandDone(itemId: string, status: string | undefined, exitCode: number | null | undefined): void {
    const nativeRequestId = this.commandItems.get(itemId);
    if (nativeRequestId === undefined) return;
    this.commandItems.delete(itemId);
    const result = commandResult(status, exitCode);
    if (result) this.emit({ type: 'approval_result', nativeRequestId, ...result });
  }

  private onServerRequest(method: string, params: unknown, nativeRequestId: string): Promise<unknown> {
    const request = toApprovalRequest(method, params, nativeRequestId, this.fileChanges);
    const itemId = (params as { itemId?: unknown } | null)?.itemId;
    if (request?.kind === 'command' && typeof itemId === 'string') this.commandItems.set(itemId, nativeRequestId);
    if (!request) {
      // 未识别的请求立即回错误（等同拒绝），不让执行器一直等
      this.emit({ type: 'notice', code: 'unknown_request', detail: method });
      return Promise.reject(new Error(`PalDock 不处理 ${method}`));
    }
    return new Promise((resolve) => {
      this.approvals.set(nativeRequestId, (decision) => resolve(approvalResponse(request.kind, decision, params)));
      this.emit({ type: 'approval_request', request });
    });
  }

  /** 一行超过上限：这一轮报失败，不能没有终态；turn/start 返回之前的由 start() 拒绝（例如续用时会话历史太大，宿主据此换新会话）。 */
  private onTooLarge(message: string): void {
    if (this.disposing || this.finished || !this.launched) return;
    const usage = this.usage.usage();
    this.end({ type: 'failed', message, kind: 'other', ...(usage ? { usage } : {}) });
  }

  private onExit(): void {
    // 拿到 turn 之前退出：start() 会因请求失败而拒绝，由调用方按启动失败处理，这里不再上报断线
    if (this.disposing || this.finished || this.turnId === undefined) return;
    this.finish({ type: 'disconnected', message: 'Codex app-server 意外退出', kind: 'exited' });
  }

  private finish(event: RuntimeEvent): void {
    if (this.finished) return;
    this.finished = true;
    this.release(this.startedWaiters);
    this.release(this.completedWaiters);
    this.emit(event);
  }

  private waitFor(waiters: (() => void)[], ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      waiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private release(waiters: (() => void)[]): void {
    for (const waiter of waiters.splice(0)) waiter();
  }
}

/**
 * Codex 的 fileChange → 写入证据（事后报告，写之前的内容不知道）：新建文件是全文（以 @@ 开头时是补丁），修改是统一补丁；
 * 删除给的是删掉的全文，记成删光每一行的补丁（撤回卡片据此恢复它，AU-10；打不上就没有证据）；改名的没法逐行重放，不记。
 */
export function codexWrites(changes: readonly { path: string; diff?: string; kind?: { type?: string; move_path?: string | null } }[]): RuntimeWrite[] {
  return changes.flatMap((c): RuntimeWrite[] => {
    if (typeof c.diff !== 'string') return [];
    const type = c.kind?.type ?? 'update';
    if (type === 'add') return [{ path: c.path, kind: c.diff.startsWith('@@') ? 'patch' : 'content', detail: c.diff, beforeHash: null }];
    if (type === 'update' && !c.kind?.move_path) return [{ path: c.path, kind: 'patch', detail: c.diff, beforeHash: null }];
    if (type === 'delete' && c.diff !== '') return [{ path: c.path, kind: 'patch', detail: c.diff.startsWith('@@') ? c.diff : removalPatch(c.diff), beforeHash: null }];
    return [];
  });
}

/** 删掉的全文 → 删光每一行的统一补丁（LF；没有结尾换行时带 \ No newline 行）。 */
function removalPatch(content: string): string {
  const text = content.replace(/\r\n/g, '\n');
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
  const tail = text.endsWith('\n') ? '' : '\\ No newline at end of file\n';
  return `@@ -1,${lines.length} +0,0 @@\n${lines.map((l) => `-${l}\n`).join('')}${tail}`;
}
