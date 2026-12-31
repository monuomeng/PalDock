import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  McpServerSpec,
  ModelOption,
  RunStartRequest,
  RuntimeAdapter,
  RuntimeApprovalDecision,
  RuntimeDiscovery,
  RuntimeEvent,
  RuntimeRun,
  RuntimeUsage,
  SteerAck,
  ToolActivityKind,
  TurnCheck,
} from '@paldock/contracts';
import { RuntimeError, runtimeErrorKind, type RuntimeErrorKind } from '@paldock/contracts';
import { aboveTested, type FrameError, MAX_RUNTIME_FRAME_BYTES, killProcessTree, readFrames, runtimeFrameTooLarge, writeFrame } from '@paldock/platform';
import { questionResponse, questionsOf } from './ask-user.js';
import { claudeLoggedIn, claudeVersion, commandEnv, meetsMinimum, MIN_CLAUDE_VERSION, resolveClaudeCommand, TESTED_CLAUDE_VERSION, type ClaudeCommand } from './discover.js';
import { hostToolsOnly, isReasoning, noteQuota, permissionResponse, resultEvent, retryEvent, textOfUser, toApprovalRequest, toolResults, toolStarts, turnCheckFromTranscript, type ClaudeMessage, type QuotaNews } from './event-mapping.js';
import { addUsage, ClaudeUsageMeter } from './usage-meter.js';

const CLAUDE_MODEL_ALIASES = [
  ['opus', 'Opus（最新版）'],
  ['sonnet', 'Sonnet（最新版）'],
  ['haiku', 'Haiku（最新版）'],
] as const;

export interface ClaudeAdapterOptions {
  /** 环境变量 PALDOCK_CLAUDE_PATH 指定的 claude 可执行文件或 .js 入口；为空时在 PATH 上查找。 */
  configuredPath?: string;
  /** Claude Code 的配置目录（会话记录、登录状态所在）；设置后以 CLAUDE_CONFIG_DIR 传给子进程。缺省 ~/.claude，不从宿主环境继承。 */
  configDir?: string;
  /** 中断请求发出后最多等 result 多久，之后直接结束进程树。 */
  interruptWaitMs?: number;
  /** 等 system/init 的超时（含 CLI 启动、恢复会话）。 */
  requestTimeoutMs?: number;
  /** 额外的环境变量（例如测试用的模拟开关），在白名单之上合并。 */
  extraEnv?: Record<string, string>;
  /** 第一个 result 到达时还有没处理到的插话：最多再等下一个 result 多久（AU-09），到了就结束、插话记送达未知。 */
  steerGraceMs?: number;
  /** CLI 输出一行的上限，超过就结束这一轮并报失败；缺省 MAX_RUNTIME_FRAME_BYTES（测试里调小）。 */
  maxFrameBytes?: number;
}

/** 越界写入（写文件工具、Shell）全部经宿主审批；Shell 获批后能写到哪里不受限制，见 P3-00 实测记录。 */
const CAPABILITIES = {
  resume: true,
  streaming: true,
  approvals: true,
  cancel: true,
  workingDirectoryRestriction: true,
  attachments: false,
} as const;

/** 读之前要先来问宿主的文件名（裸文件名在任意一层目录都算）；是不是真的敏感由宿主按 isSensitivePath 判，样例会放行。 */
const CREDENTIAL_FILES = [
  '.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.kdbx', 'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*', '.npmrc', '.yarnrc*', '.pypirc', '.netrc', '_netrc', '.pgpass', '.htpasswd', '.dockercfg',
  '.git-credentials', 'credentials', 'credentials.*', 'secret', 'secret.*', 'secrets', 'secrets.*',
];

/**
 * 固定参数：stream-json 双向流、权限请求经 stdio 交给宿主、默认权限模式；
 * 不加载用户的 MCP 与设置（用户设置里的放行规则会绕过宿主审批）。
 */
const CLI_ARGS = [
  '-p',
  '--input-format', 'stream-json',
  '--output-format', 'stream-json',
  '--verbose',
  '--include-partial-messages',
  // 读进去的 user 消息原样回写到 stdout：插话「已读到」靠它（AU-08 实测，research-task-analysis.md 4.1）
  '--replay-user-messages',
  '--permission-prompt-tool', 'stdio',
  '--permission-mode', 'default',
  '--strict-mcp-config',
  '--setting-sources', '',
  // Claude Code 自己认为只读的（cat .env、grep -r、git diff）默认不来问宿主，宿主的规则就管不到。这里让 Shell 命令、搜索内容、
  // 读凭据文件都先来问（2026-12-31 离线实测 2.1.358：只写 Read 规则时 Bash 的 cat .env 照样不来问）；普通的由宿主马上放行
  '--settings', JSON.stringify({ permissions: { ask: ['Bash', 'PowerShell', 'Grep', ...CREDENTIAL_FILES.map((name) => `Read(${name})`)] } }),
];

/** 第一个 result 之后等处理插话的下一个 result 的上限（监督线程 2026-12-04：从第一个 result 到达时起算）。 */
export const CLAUDE_STEER_GRACE_MS = 120_000;

/** stderr 只留最后一段，启动失败时附在错误信息里。 */
const STDERR_TAIL = 2000;
const SESSION_ID = /^[A-Za-z0-9-]{1,128}$/;

/** Claude Code CLI 适配器：每次 Run 一个 CLI 进程，发一条用户消息，收到 result 即结束整个进程树。 */
export class ClaudeAdapter implements RuntimeAdapter {
  readonly name = 'claude';
  private readonly options: ResolvedOptions;
  private readonly configuredPath: string | undefined;
  private readonly configDir: string;

  constructor({ configuredPath, configDir, ...options }: ClaudeAdapterOptions = {}) {
    this.configuredPath = configuredPath;
    this.configDir = configDir ?? join(homedir(), '.claude');
    const extraEnv = { ...options.extraEnv, ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}) };
    this.options = { interruptWaitMs: 10_000, requestTimeoutMs: 60_000, steerGraceMs: CLAUDE_STEER_GRACE_MS, maxFrameBytes: MAX_RUNTIME_FRAME_BYTES, ...options, extraEnv };
  }

  async discover(): Promise<RuntimeDiscovery> {
    const unavailable = (reason: string, version?: string): RuntimeDiscovery => ({
      runtime: this.name,
      available: false,
      reason,
      ...(version ? { version } : {}),
      capabilities: CAPABILITIES,
    });
    const cmd = resolveClaudeCommand(this.configuredPath);
    if (!cmd) return unavailable('没找到 Claude Code');
    // 只跑 --version 和 auth status 两条，不发模型请求、不花额度（设置首页「测试连接」也走这里）
    const found = { executable: { path: cmd.prefixArgs[0] ?? cmd.command, source: cmd.source }, minimumVersion: MIN_CLAUDE_VERSION };
    const env = commandEnv(cmd, this.options.extraEnv);
    const version = await claudeVersion(cmd, env);
    if (!version) return { ...unavailable('无法运行 claude --version'), ...found };
    if (!meetsMinimum(version)) return { ...unavailable(`Claude Code ${version} 版本过低，需要 ${MIN_CLAUDE_VERSION} 或更高，请升级`, version), ...found };
    const loggedIn = await claudeLoggedIn(cmd, env);
    if (loggedIn === false) return { ...unavailable('Claude Code 未登录，请先在终端运行 claude 登录', version), ...found, loggedIn };
    return { runtime: this.name, available: true, version, ...found, ...aboveTested(version, TESTED_CLAUDE_VERSION), ...(loggedIn ? { loggedIn } : {}), capabilities: CAPABILITIES };
  }

  /** 每个适配器只检查一次；不满足时不缓存，升级或登录后下一次 Run 重新检查。 */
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
    const cmd = resolveClaudeCommand(this.configuredPath);
    if (!cmd) throw new Error('没找到 Claude Code');
    const run = new ClaudeRun(cmd, this.options, onEvent);
    await run.start(request);
    return run;
  }

  /** Claude CLI 认的模型别名（总是指向该系列的最新版）；完整模型名可以手填。 */
  async listModels(): Promise<ModelOption[]> {
    return CLAUDE_MODEL_ALIASES.map(([id, label]) => ({ id, label, isDefault: false }));
  }

  /** 读会话记录核对指定的 turn；记录按工作目录分在 projects 下的子目录里，按 session_id 文件名找。 */
  async checkTurn(threadId: string, turnId: string): Promise<TurnCheck> {
    if (!SESSION_ID.test(threadId)) return { status: 'not_found' };
    const projects = join(this.configDir, 'projects');
    const dirs = existsSync(projects) ? readdirSync(projects, { withFileTypes: true }).filter((d) => d.isDirectory()) : [];
    const file = dirs.map((d) => join(projects, d.name, `${threadId}.jsonl`)).find((path) => existsSync(path));
    if (!file) return { status: 'not_found' };
    return turnCheckFromTranscript(readFileSync(file, 'utf8').split('\n'), turnId);
  }
}

type ResolvedOptions = Required<Omit<ClaudeAdapterOptions, 'configuredPath' | 'configDir'>>;

/**
 * 按会话注入 MCP 服务器（配合 --strict-mcp-config 只加载这一份，P3-00 实测）。这个服务器的工具整体放行，
 * 不再经 can_use_tool 问宿主：权限由 PalDock 服务端按令牌和角色判定，桥也不提供写文件的工具。
 */
function mcpArgs(server: McpServerSpec | undefined): string[] {
  if (!server) return [];
  const { name, command, args, env } = server;
  return ['--mcp-config', JSON.stringify({ mcpServers: { [name]: { command, args, env } } }), '--allowedTools', `mcp__${name}`];
}

/** 一次 Run 的状态：会话与 turn 身份、挂起的审批、中断请求。 */
class ClaudeRun implements RuntimeRun {
  private child: ChildProcessWithoutNullStreams | undefined;
  /** AskUserQuestion 的请求 ID → 交回答复（null 表示问不到你）。 */
  private readonly asks = new Map<string, (answer: string | null) => void>();
  private cwd = '';
  private resumeThreadId: string | undefined;
  private threadId: string | undefined;
  private readonly turnId = randomUUID();
  private beforeExit: (() => Promise<void>) | undefined;
  private finished = false;
  private disposing = false;
  private interruptRequested = false;
  private stderrTail = '';
  private nextControlId = 0;
  private init: { resolve: () => void; reject: (error: Error) => void } | undefined;
  /** 执行器请求 ID → 回复函数。 */
  private readonly approvals = new Map<string, (decision: RuntimeApprovalDecision, note?: string) => void>();
  /** 审批过的工具调用 ID → 审批请求 ID：之后的工具结果据此回报（AU-06）。 */
  private readonly toolUses = new Map<string, string>();
  /** 已开始、还没结果的工具调用 → 类别（4.7 第 2 条）。 */
  private readonly toolKinds = new Map<string, ToolActivityKind>();
  /** 这次 Run 看得到的 MCP 工具只有 PalDock 的（开场消息里核的，没核到就当不是）。 */
  private hostToolsOnly = false;
  private readonly completedWaiters: (() => void)[] = [];
  /** 这次 Run 里交给执行器的插话：投递编号 → 原文和走到哪一步（written 写进了 stdin，read 有回显，handled 回显后开始了新一段回复）。 */
  private readonly steers = new Map<string, { text: string; status: 'written' | 'read' | 'handled' }>();
  /** 这一轮里执行器说过的额度情况（失败时据此写明是额度、什么时候恢复）。 */
  private readonly quota: QuotaNews = {};
  /** 执行器报的是累计值：换算成每一段自己的。 */
  private meter = new ClaudeUsageMeter();
  /** 有没处理到的插话时先压下的 result，等下一个 result 或到时。 */
  private held: { event: RuntimeEvent; usage: RuntimeUsage | undefined; timer: NodeJS.Timeout } | undefined;

  constructor(
    private readonly cmd: ClaudeCommand,
    private readonly options: ResolvedOptions,
    private readonly emit: (event: RuntimeEvent) => void,
  ) {}

  /** 启动 CLI 并发出提示词；CLI 收到第一条输入后才发 system/init，拿到会话 ID 即视为启动成功。 */
  async start(request: RunStartRequest): Promise<void> {
    this.beforeExit = request.beforeExit;
    this.cwd = request.cwd;
    this.resumeThreadId = request.resumeThreadId;
    this.meter = new ClaudeUsageMeter(request.resumeThreadId ? request.sessionUsage : undefined);
    const args = [
      ...this.cmd.prefixArgs,
      ...CLI_ARGS,
      ...mcpArgs(request.mcpServer),
      ...(request.resumeThreadId ? ['--resume', request.resumeThreadId] : []),
      ...(request.model ? ['--model', request.model] : []),
      ...(request.disallowedTools?.length ? ['--disallowedTools', ...request.disallowedTools] : []),
    ];
    // posix 下 detached 让子进程成为进程组组长，便于整树结束
    const child = spawn(this.cmd.command, args, {
      cwd: request.cwd,
      env: commandEnv(this.cmd, this.options.extraEnv),
      stdio: 'pipe',
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    this.child = child;
    const initialized = new Promise<void>((resolve, reject) => (this.init = { resolve, reject }));
    const timer = setTimeout(() => this.failStart(`等待 Claude Code 启动超时（${this.options.requestTimeoutMs} ms）`, 'timeout'), this.options.requestTimeoutMs);
    // 非 JSON 行跳过；单行超限说明输出失控，这一轮报失败并结束进程
    const onError = (error: FrameError) => {
      if (error.kind === 'too_large') this.onTooLarge();
    };
    readFrames(child.stdout, (frame) => this.onMessage(frame as ClaudeMessage), onError, this.options.maxFrameBytes);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => (this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL)));
    child.stdin.on('error', () => {});
    child.on('error', (error) => this.onExit(error.message));
    child.on('exit', (code) => this.onExit(`退出码 ${code}`));
    this.write({
      type: 'user',
      uuid: this.turnId,
      session_id: '',
      parent_tool_use_id: null,
      // 角色说明只在新会话的首条消息里给（续用时会话里已经有了）
      message: { role: 'user', content: [{ type: 'text', text: request.instructions && !request.resumeThreadId ? `${request.instructions}\n\n${request.prompt}` : request.prompt }] },
    });
    try {
      await initialized;
    } catch (error) {
      await this.dispose();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  async cancel(): Promise<void> {
    if (this.finished) return;
    this.interruptRequested = true;
    this.write({ type: 'control_request', request_id: `paldock_${++this.nextControlId}`, request: { subtype: 'interrupt' } });
    if (!(await this.waitForCompletion(this.options.interruptWaitMs))) await this.forceStop();
  }

  respondApproval(nativeRequestId: string, decision: RuntimeApprovalDecision, note?: string): void {
    const reply = this.approvals.get(nativeRequestId);
    if (!reply) return;
    this.approvals.delete(nativeRequestId);
    reply(decision, note);
  }

  answerQuestion(nativeRequestId: string, answer: string | null): void {
    const reply = this.asks.get(nativeRequestId);
    if (!reply) return;
    this.asks.delete(nativeRequestId);
    reply(answer);
  }

  async steer(id: string, text: string): Promise<SteerAck> {
    if (this.finished || !this.child || this.child.stdin.destroyed || !this.child.stdin.writable) return 'ended';
    this.steers.set(id, { text, status: 'written' });
    this.write({ type: 'user', uuid: id, session_id: '', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text }] } });
    return 'handed';
  }

  async dispose(): Promise<void> {
    this.disposing = true;
    if (this.held) clearTimeout(this.held.timer);
    for (const id of [...this.approvals.keys()]) this.respondApproval(id, 'cancel');
    for (const id of [...this.asks.keys()]) this.answerQuestion(id, null);
    if (!this.child) return;
    this.child.stdin.end();
    await killProcessTree(this.child);
  }

  private write(frame: unknown): void {
    if (this.child && !this.child.stdin.destroyed) writeFrame(this.child.stdin, frame);
  }

  private emitTool(phase: 'start' | 'end', kind: ToolActivityKind): void {
    this.emit({ type: 'tool_activity', phase, kind, ...(kind === 'tool_discovery' ? { hostToolsOnly: this.hostToolsOnly } : {}) });
  }

  /** 事件在 onMessage 里同步发出：同一批输出里 init 之后紧跟的流式输出、审批要排在 thread / turn 之后。 */
  private onMessage(message: ClaudeMessage): void {
    if (this.finished) return; // 已上报终态（例如强制结束）后，进程退出前的残余输出一律丢弃
    noteQuota(this.quota, message);
    this.meter.note(message);
    switch (message.type) {
      case 'system':
        if (message.subtype === 'init') {
          this.hostToolsOnly = hostToolsOnly(message);
          this.onInit(String(message.session_id ?? ''));
          if (typeof message.model === 'string' && message.model) this.emit({ type: 'model', model: message.model });
        } else if (message.subtype === 'api_retry') this.emit(retryEvent(message));
        return;
      case 'stream_event': {
        const event = message.event as { type?: string; delta?: { type?: string; text?: unknown }; content_block?: { type?: string } } | undefined;
        // 只转发主会话的文字；子代理的输出带 parent_tool_use_id
        if (message.parent_tool_use_id == null && event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
          this.emit({ type: 'output_delta', text: event.delta.text });
        } else if (isReasoning(event)) this.emit({ type: 'reasoning' });
        // 读进插话之后开始了新的一段回复：这次 Run 会处理它（research-task-analysis.md 4.3「回显之后的第一个结果里处理了」）
        if (message.parent_tool_use_id == null && event?.type === 'message_start') this.advanceSteers('read', 'handled');
        return;
      }
      case 'assistant':
        // 工具调用开始（4.7 第 2 条，只用来判断进展）：执行器自己放行的命令、读文件也报
        for (const tool of toolStarts(message)) {
          this.toolKinds.set(tool.id, tool.kind);
          this.emitTool('start', tool.kind);
        }
        return;
      case 'user':
        if (message.isReplay === true) return this.onReplay(message);
        for (const r of toolResults(message)) {
          const kind = this.toolKinds.get(r.toolUseId);
          if (kind !== undefined) {
            this.toolKinds.delete(r.toolUseId);
            this.emitTool('end', kind);
          }
          // 批准过的工具执行完了：按 tool_use_id 对回审批，回报成功 / 失败
          const nativeRequestId = this.toolUses.get(r.toolUseId);
          if (nativeRequestId === undefined) continue;
          this.toolUses.delete(r.toolUseId);
          this.emit({ type: 'approval_result', nativeRequestId, ok: r.ok, detail: r.detail, ...(r.reset ? { shellReset: r.reset } : {}) });
        }
        return;
      case 'control_request':
        return this.onControlRequest(String(message.request_id), message.request as ControlRequest | undefined);
      case 'control_cancel_request': {
        const id = String(message.request_id);
        if (!this.approvals.delete(id)) return;
        this.emit({ type: 'approval_withdrawn', nativeRequestId: id });
        for (const [toolUse, request] of this.toolUses) if (request === id) this.toolUses.delete(toolUse);
        return;
      }
      case 'result':
        if (!this.threadId) return;
        return this.onResult(message);
    }
  }

  /**
   * 一轮的 result：还有交出去、没处理到的插话时不结束（AU-09 第 1 条）。执行器读进来以后会再出一个 result，
   * 等它（最多 steerGraceMs）。
   * 用量：执行器报的是累计值，每个 result 先换算成自己那一段（usage-meter.ts），这一轮的是各段相加；
   * 两个 result 都有用量时另记一条说明，写下两段各是多少。
   */
  private onResult(result: ClaudeMessage): void {
    const { own, total } = this.meter.result(result);
    if (total) this.emit({ type: 'session_usage', total });
    const first = this.held?.usage;
    clearTimeout(this.held?.timer);
    if (first && own) this.emit({ type: 'notice', code: 'usage_two_results', detail: twoResultsNote(first, own) });
    const usage = addUsage(first, own);
    const event = resultEvent(result, this.interruptRequested, this.quota, usage);
    this.held = undefined;
    if (event.type === 'completed' && [...this.steers.values()].some((s) => s.status !== 'handled')) {
      const held = event;
      this.held = { event: held, usage, timer: setTimeout(() => this.endTurn(held), this.options.steerGraceMs) };
      return;
    }
    this.endTurn(event);
  }

  /** 结束这次 Run：没处理到的插话记送达未知，然后结束进程树（之前让宿主记下还活着、将随之被结束的进程，AU-14）。 */
  private endTurn(event: RuntimeEvent): void {
    this.held = undefined;
    this.abandonSteers();
    this.finish(event);
    void (this.beforeExit?.() ?? Promise.resolve()).catch(() => {}).finally(() => void this.dispose());
  }

  /** 回显：按投递编号（uuid）对上插话，对不上时按原文对（真实 CLI 回显带不带 uuid 待设备核对）；首条提示词的回显不管。 */
  private onReplay(message: ClaudeMessage): void {
    const uuid = typeof message.uuid === 'string' ? message.uuid : '';
    const text = textOfUser(message);
    const id = this.steers.has(uuid) ? uuid : [...this.steers].find(([, s]) => s.status === 'written' && s.text === text)?.[0];
    const steer = id === undefined ? undefined : this.steers.get(id);
    if (!id || steer?.status !== 'written') return;
    steer.status = 'read';
    this.emit({ type: 'steer_status', id, status: 'read' });
  }

  private advanceSteers(from: 'read', to: 'handled'): void {
    for (const [id, steer] of this.steers) {
      if (steer.status !== from) continue;
      steer.status = to;
      this.emit({ type: 'steer_status', id, status: to });
    }
  }

  private abandonSteers(): void {
    for (const [id, steer] of this.steers) if (steer.status !== 'handled') this.emit({ type: 'steer_status', id, status: 'unknown' });
    this.steers.clear();
  }

  private onInit(sessionId: string): void {
    if (this.threadId || !this.init) return;
    // 恢复时 CLI 换了会话 ID 等于另起一个会话，上下文和审批边界都变了，按恢复失败处理
    if (!sessionId || (this.resumeThreadId && sessionId !== this.resumeThreadId)) {
      return this.failStart('Claude Code 返回的会话 ID 与要恢复的不一致');
    }
    this.threadId = sessionId;
    this.emit({ type: 'thread', threadId: sessionId });
    this.emit({ type: 'turn', turnId: this.turnId });
    this.init.resolve();
    this.init = undefined;
  }

  private onControlRequest(requestId: string, request: ControlRequest | undefined): void {
    if (request?.subtype !== 'can_use_tool') {
      // 未识别的请求立即回错误（等同拒绝），不让执行器一直等
      this.emit({ type: 'notice', code: 'unknown_request', detail: request?.subtype ?? 'unknown' });
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: `PalDock 不处理 ${request?.subtype}` } });
      return;
    }
    const input = request.input ?? {};
    // 执行器要问你（AskUserQuestion）：不是审批，取出问题和选项交给宿主，等你答了再放行并把答复带回去
    if (request.tool_name === 'AskUserQuestion') {
      const questions = questionsOf(input);
      this.asks.set(requestId, (answer) =>
        this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: questionResponse(input, questions, answer) } }),
      );
      this.emit({ type: 'user_question', nativeRequestId: requestId, questions });
      return;
    }
    const approval = toApprovalRequest(request.tool_name ?? 'unknown', input, requestId, this.cwd);
    if (request.tool_use_id) this.toolUses.set(request.tool_use_id, requestId);
    this.approvals.set(requestId, (decision, note) =>
      this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: permissionResponse(decision, input, note) } }),
    );
    this.emit({ type: 'approval_request', request: approval });
  }

  private failStart(message: string, kind: RuntimeErrorKind = 'other'): void {
    const tail = this.stderrTail.trim();
    const text = tail ? `${message}：${tail}` : message;
    this.init?.reject(new RuntimeError(text, kind === 'other' ? runtimeErrorKind(text) : kind));
    this.init = undefined;
  }

  /** 一行超过上限：还没拿到会话按启动失败拒绝；压着一个 result 时这一轮本身已经完成；其余报失败，不能没有终态。 */
  private onTooLarge(): void {
    if (this.finished || this.disposing) return;
    const message = runtimeFrameTooLarge(this.options.maxFrameBytes);
    if (!this.threadId) return this.failStart(message);
    if (this.held) clearTimeout(this.held.timer);
    this.endTurn(this.held?.event ?? { type: 'failed', message, kind: 'other' });
  }

  private onExit(reason: string): void {
    if (this.disposing || this.finished) return;
    // 拿到会话之前退出：start() 按启动失败拒绝（例如要恢复的会话不存在），不上报断线
    if (!this.threadId) return this.failStart(`Claude Code 启动失败（${reason}）`, 'exited');
    // 压着一个 result 时进程没了：这一轮本身已经完成，插话记送达未知
    if (this.held) {
      clearTimeout(this.held.timer);
      this.abandonSteers();
      return this.finish(this.held.event);
    }
    this.abandonSteers();
    this.finish({ type: 'disconnected', message: `Claude Code 意外退出（${reason}）`, kind: 'exited' });
  }

  /** 执行器不响应中断时直接结束进程树，按「已中断」上报。 */
  private async forceStop(): Promise<void> {
    if (this.finished) return;
    if (this.held) clearTimeout(this.held.timer);
    this.abandonSteers();
    this.finish({ type: 'interrupted' });
    await this.dispose();
  }

  private finish(event: RuntimeEvent): void {
    if (this.finished) return;
    this.finished = true;
    for (const waiter of this.completedWaiters.splice(0)) waiter();
    this.emit(event);
  }

  private waitForCompletion(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      this.completedWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}

interface ControlRequest {
  subtype?: string;
  /** 这次工具调用的 ID：之后的 tool_result 用它对上（AU-06 结果层）。 */
  tool_use_id?: string;
  tool_name?: string;
  input?: Record<string, unknown>;
}

/** 一次 Run 两个 result 的用量说明（运行记录里给用户看，不出现内部词）。 */
function twoResultsNote(first: RuntimeUsage, second: RuntimeUsage): string {
  const text = (u: RuntimeUsage) => `输入 ${u.inputTokens}、输出 ${u.outputTokens}、缓存读 ${u.cacheReadTokens}、缓存写 ${u.cacheWriteTokens}${u.costUsd === undefined ? '' : `、费用 $${u.costUsd}`}`;
  return `你中途插了话，这次运行里执行器报了两次用量。它报的是从头累计的数，这里换算成每段自己的：第一段 ${text(first)}；第二段 ${text(second)}。用量页记的是两段合计`;
}
