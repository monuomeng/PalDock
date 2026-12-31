import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import type { Server, Socket } from 'node:net';
import { hostname } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_SOURCE, noteQuit, stoppedAtQuit, stoppedLines, stoppedText, takeQuit, AgentService, ApprovalConversation, ensurePersonalSpace, lastSeen, OldRuns, setCoordinatorEval, HostedProcessService, OutputService, UserActionService, MentionService, RequirementReviewService, CachedRuntime, ChannelService, CoordinatorService, DeliveryService, TodoService, BriefService, DayEndService, PreferenceService, MemoryService, ExternalMcpService, FocusIntent, GithubReader, InspectionService, IntegrationService, KickoffService, StewardService, RecoveryService, GitOpsService, WorktreeCleanupService, McpGateway, PlanService, ReviewGate, PlanConfirmIntent, RunSupervisor, StopService, revokeOnTaskEnd, TaskGraphScheduler, voidAfterRestore, TaskService, type McpCaller, type AdapterFactory, type CredentialPort, type GithubFetch } from '@paldock/application';
import { RestoreGuard } from './restore-guard.js';
import {
  ClientFrame,
  CodedError,
  CommandArgs,
  EphemeralEvent,
  EXTERNAL_ENDPOINT_FILE,
  MAX_FRAME_BYTES,
  SCHEMA_VERSION,
  type ExternalClientRecord,
  type ExternalEndpoint,
  type CommandName,
  backupNameOf,
  beforeRestoreName,
  type DataRepair,
  type DataRestore,
  type ErrorCode,
  type PersistentEvent,
  type RuntimeAdapter,
  type ServerFrame,
} from '@paldock/contracts';
import { acquireDataLock, LOCK_BEAT_MS, AwakeClock, listenIpc, MemoryHost, nodeRuntimeEnv, readFrames, serializeFrame, tokensEqual, watchTimeZone, writeFrame } from '@paldock/platform';
import { P1_DEFAULTS, type P2Limits } from '@paldock/domain';
import { ClaudeAdapter } from '@paldock/runtime-claude';
import { CodexAdapter } from '@paldock/runtime-codex';
import { asDamage, checkBeforeOpen, DataDamagedError, manualBackupHasMemory, memoryAfterRestore, openStore, repairData, restoreBackup, restoreOpened, undoHalfRestore, unopenedRestoreAt, unopenedRestoreFaults, unopenedRestoreMark, type Store } from '@paldock/storage-sqlite';
import { createAdapter, systemCredentials } from './channels.js';
import { createHandlers, type Handlers } from './commands.js';
import { GithubTokens, stewardHandlers } from './steward-commands.js';
import { memoryLaunch } from './memory-launch.js';
import { SERVICE_VERSION } from './version.js';
import { monitorEventLoopDelay } from 'node:perf_hooks';

/** 版本号：构建前由 scripts/gen-version.mjs 按 apps/desktop/package.json 生成（只写在那一处）。 */
export { SERVICE_VERSION };
const HELLO_TIMEOUT_MS = 5_000;
const REPLAY_BATCH = 500;

export class DataRootLockedError extends Error {
  constructor(readonly holderPid: number) {
    super(`PalDock 好像已经在运行（${holderPid > 0 ? `进程 ${holderPid}` : '锁文件读不出来，可能是另一个系统账户开着'}），数据文件夹正被它占用。请先退出那一个，再重新打开`);
  }
}

export interface ServiceOptions {
  dataRoot: string;
  ipcPath: string;
  token: string;
  /** 评估中的协调助手改动（research-task-analysis.md 2.5），缺省关；桌面主进程只在开发构建里传 true。 */
  coordinatorEval?: boolean | undefined;
  log?: (message: string) => void;
  /**
   * 只用这一个执行器（测试、离线模拟）；缺省时 Codex 与 Claude 都接入，各角色按设置选用。
   * Codex 按 PALDOCK_CODEX_PATH 或 PATH 查找；Claude 按 PALDOCK_CLAUDE_PATH、PATH、常见安装位置和桌面版自带的那份查找。
   */
  runtime?: RuntimeAdapter;
  /** 按名字（codex、claude）指定多个执行器（测试用离线模拟），各角色按设置选用；优先于 runtime。 */
  runtimes?: Record<string, RuntimeAdapter>;
  /** 覆盖占位默认值（测试用）。 */
  limits?: ConstructorParameters<typeof RunSupervisor>[0]['limits'];
  /** 协调助手唤醒循环的限额（测试用）。 */
  coordinatorLimits?: ConstructorParameters<typeof CoordinatorService>[0]['limits'];
  /** 审批对话的聚合窗口和宿主兜底时间（测试用）。 */
  approvalLimits?: ConstructorParameters<typeof ApprovalConversation>[0]['limits'];
  /** 托管进程的核实时长（测试里调小）。 */
  hostedLimits?: ConstructorParameters<typeof HostedProcessService>[0]['limits'];
  /** 核实上次的执行器退了没有时怎么列进程（测试里换成假的）。 */
  oldRuns?: Pick<ConstructorParameters<typeof OldRuns>[0], 'processes' | 'windows' | 'workingDirs' | 'pollMs'>;
  /** 桌面记着这个数据目录成功打开过：库不见了就停下来说，不新建空的。 */
  openedBefore?: boolean | undefined;
  /** 恢复页上他点的那一步；检查结果对得上才动手。 */
  repair?: DataRepair | undefined;
  /** 他选了一份备份要恢复：打开数据库之前先换文件。 */
  restore?: DataRestore | undefined;
  /** 不管上次怎么退出的，都从头查一遍数据库。 */
  check?: boolean | undefined;
  /** 要从头检查数据库了（可能要几秒）。 */
  onChecking?: () => void;
  /** 跑着的时候发现库坏了；服务不再可靠，由调用方结束进程。 */
  onDamaged?: (error: unknown) => void;
  /** 在跑的长任务数变了（AU-14）：主进程据此在退出前问你、阻止睡眠。 */
  onJobs?: (running: number) => void;
  /** 项目记忆的运行时目录（Windows 安装版 <resources>/memory-runtime，桌面主进程给）；没有就用不了记忆。 */
  memoryRuntimeDir?: string | null | undefined;
  /** 桌面设置文件（桌面主进程给）：手动备份时抄一份。 */
  desktopSettingsPath?: string | undefined;
  /** 认库用的编号文件（桌面主进程给，P6-02）；不给就不认，从备份恢复也当成同一份。 */
  restoreGuardPath?: string | undefined;
  /** 第一次打开这份数据时，他说这是旧备份：按恢复处理。 */
  oldCopy?: boolean | undefined;
  /** 项目记忆用假进程（开发、离线检查脚本、测试）；安装版不传。 */
  memoryFake?: boolean;
  /** 外部渠道的适配器工厂、凭据库与默认值；缺省为飞书/Telegram 适配器与系统凭据库（测试注入假的）。 */
  channels?: { createAdapter?: AdapterFactory; credentials?: CredentialPort; limits?: Partial<P2Limits> };
  /** 巡检读 GitHub 用的 fetch（测试注入假的）；缺省用全局 fetch，只在他打开了巡检的项目上发请求。 */
  githubFetch?: GithubFetch;
}

type Outcome = { value: unknown } | { error: { code: ErrorCode; message: string } };

/** MCP 桥脚本（src/ 与 dist/ 下都按包根定位）；执行器用本进程的 Node（Electron 下以 Node 模式）运行它。 */
const MCP_BRIDGE_PATH = fileURLToPath(new URL('../bridge/mcp-bridge.mjs', import.meta.url));

/**
 * 对外 MCP 服务脚本（P4-06）。安装版里它在 app.asar 外面（asarUnpack），外部客户端也能用普通 Node 运行；
 * 开发版直接用源码目录里的。
 */
function externalBridgePath(): string {
  const path = fileURLToPath(new URL('../bridge/external-mcp.mjs', import.meta.url));
  const unpacked = path.replace(`app.asar${sep}`, `app.asar.unpacked${sep}`);
  return unpacked !== path && existsSync(unpacked) ? unpacked : path;
}

const eventFrames = (events: PersistentEvent[]) =>
  events.map((event) => serializeFrame({ kind: 'event', event } satisfies ServerFrame)).join('');

/**
 * 实测用的日志（慢请求、事件循环阻塞）：照常打到输出，另外设了 PALDOCK_PERF_LOG 时追加到这个文件。
 * Windows 上 utilityProcess 继承的输出到不了测量脚本，只能靠文件（AU-01 实测时这两项在他电脑上「没有记录」）。
 */
function perfLog(log: (message: string) => void, message: string): void {
  log(message);
  const file = process.env.PALDOCK_PERF_LOG;
  if (file) {
    try {
      appendFileSync(file, `${message}\n`);
    } catch {
      // 写不进只是少一条实测记录
    }
  }
}

/**
 * 实测用（AU-01，环境变量 PALDOCK_LOOP_MONITOR=1 才开）：每 5 秒记一次事件循环被阻塞的最长时间和 p99，
 * 用来判断是不是服务端的同步调用卡住了所有请求。
 */
/**
 * 本机的两个执行器：检测和模型列表带缓存，并在启动时预先读一遍（AU-01②），第一次打开项目页、设置页不用等 codex 起进程。
 */
function defaultRuntimes(): Record<string, RuntimeAdapter> {
  const runtimes = {
    codex: new CachedRuntime(
      new CodexAdapter({
        ...(process.env.PALDOCK_CODEX_PATH ? { configuredPath: process.env.PALDOCK_CODEX_PATH } : {}),
        cancelWaitMs: P1_DEFAULTS.cancelWaitForTurnMs,
      }),
    ),
    claude: new CachedRuntime(new ClaudeAdapter(process.env.PALDOCK_CLAUDE_PATH ? { configuredPath: process.env.PALDOCK_CLAUDE_PATH } : {})),
  };
  for (const runtime of Object.values(runtimes)) runtime.prefetch();
  return runtimes;
}

function watchEventLoop(log: (message: string) => void): void {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  setInterval(() => {
    perfLog(log, `loop delay max ${Math.round(histogram.max / 1e6)}ms p99 ${Math.round(histogram.percentile(99) / 1e6)}ms`);
    histogram.reset();
    const { heapUsed, external, arrayBuffers } = process.memoryUsage();
    const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);
    perfLog(log, `memory heapUsed ${mb(heapUsed)}MB external ${mb(external)}MB arrayBuffers ${mb(arrayBuffers)}MB`);
  }, 5000).unref();
}

/** 隔多久把最大事件号记到外面（认库用）。 */
const GUARD_TRACK_MS = 5 * 60 * 1000;

/** 本地服务处理一条命令超过这么久就记一条慢请求日志（AU-01）。 */
const SLOW_COMMAND_MS = 200;

/**
 * 本地服务：持有唯一的数据库写连接，经本机 IPC 接收命令并广播持久事件。
 * 连接后的第一帧必须是带正确令牌的 hello，否则断开。
 */
export class LocalService {
  private readonly clients = new Set<Socket>();
  /** 所有连接（含 MCP 桥和对外 MCP 服务）：退出时一并断开，否则 server.close() 要等外部客户端自己断开。 */
  private readonly sockets = new Set<Socket>();
  private server: Server | undefined;

  private handlers!: Handlers;
  private supervisor!: RunSupervisor;
  private channels!: ChannelService;
  /** 醒着的钟：令牌、长任务的最长运行时间按它算，电脑睡着的时间不算。 */
  private readonly awake = new AwakeClock();
  private oldRuns: OldRuns | undefined;
  private mcp!: McpGateway;
  private external!: ExternalMcpService;
  private endpointFile: string | undefined;
  private scheduler!: TaskGraphScheduler;
  private gate!: ReviewGate;
  private integration!: IntegrationService;
  private coordinator!: CoordinatorService;
  private plans!: PlanService;
  private kickoff!: KickoffService;
  private hosted!: HostedProcessService;
  private outputs!: OutputService;
  private userActions!: UserActionService;
  private mentions!: MentionService;
  private requirementReview!: RequirementReviewService;
  private approvals!: ApprovalConversation;
  private delivery!: DeliveryService;
  private todos!: TodoService;
  private briefs!: BriefService;
  private unwatchZone: (() => void) | undefined;
  /** 服务自己起的几个定时活。 */
  private readonly timers: NodeJS.Timeout[] = [];
  private preferences!: PreferenceService;
  private focusIntent!: FocusIntent;
  private dayEnd!: DayEndService;
  private memory!: MemoryService;
  private memoryHost!: MemoryHost;
  private stopper!: StopService;
  private inspection!: InspectionService;
  private steward!: StewardService;

  private constructor(
    private readonly store: Store,
    private readonly token: string,
    private readonly releaseLock: () => void,
    readonly interruptedRuns: number,
    private readonly log: (message: string) => void,
    private readonly guard?: RestoreGuard,
  ) {}

  static async start(options: ServiceOptions): Promise<LocalService> {
    const { dataRoot, ipcPath, token, log = () => {} } = options;
    setCoordinatorEval(options.coordinatorEval === true);
    if (options.coordinatorEval) log('coordinator eval: on');
    const lock = await acquireDataLock(dataRoot);
    if (!lock.acquired) throw new DataRootLockedError(lock.holderPid);
    // 隔一会儿在锁文件上说一声「还在」：下次没正常退出时，据此知道这次活到了什么时候（P6-03）
    const beat = setInterval(lock.beat, LOCK_BEAT_MS);
    beat.unref();
    const release = () => {
      clearInterval(beat);
      lock.release();
    };
    if (lock.leftover) log('last exit was not clean: lock file left behind');
    // 打开了、服务还没建好的库：这一段失败由这里关上。建好以后后台的活已经在用它，再失败就留给进程退出，关了反而让它们出错
    let unattended: Store | undefined;
    try {
      const { repair, restore } = options;
      if (await undoHalfRestore(dataRoot)) log('last restore was cut off halfway: put the previous data back');
      if (restore) {
        options.onChecking?.();
        await restoreBackup(dataRoot, restore);
        log(`restored from backup ${restore.backup}, previous data in ${beforeRestoreName(restore.stamp)}`);
      }
      try {
        checkBeforeOpen(dataRoot, { openedBefore: options.openedBefore, unclean: lock.leftover || repair !== undefined || options.check === true, checking: options.onChecking });
      } catch (problem) {
        if (!repair) throw problem;
        repairData(dataRoot, repair, problem, () => options.restoreGuardPath && RestoreGuard.forget(options.restoreGuardPath, dataRoot));
        log(`repaired: ${repair.kind} ${repair.stamp}`);
      }
      // 换进来以后上次没打开的，这次打开了，卡片上照样写从哪一份来的
      const swap = { mark: unopenedRestoreMark(dataRoot), from: unopenedRestoreAt(dataRoot), faults: unopenedRestoreFaults(dataRoot) };
      const store = await openStore(dataRoot, undefined, { program: SERVICE_VERSION, computer: hostname(), desktopSettings: options.desktopSettingsPath });
      unattended = store;
      // 过不了契约的事件（入库时、补发读库时）：只记类型、序号、字段路径，不带值
      store.events.reportInvalid = (problem) => log(`event not sendable: ${problem}`);
      const guard = options.restoreGuardPath ? new RestoreGuard(store, options.restoreGuardPath, dataRoot, log) : undefined;
      // 换成了另一份数据（P6-02）：先把旧的都作废，下面照常的恢复就没有东西可以接着做、补发
      const replaced = guard?.begin(options.oldCopy) ?? options.oldCopy === true;
      // 明着恢复的看换文件时留下的记录：记录还在、库里没记着作废过的，一定作废；记着的，这次只是记录没删掉（独立审查 2026-12-27 P6-2）
      const { mark } = swap;
      const unhandled = mark !== null && !store.restores.voided(mark);
      const lastRecordAt = store.restores.lastRecordAt();
      const restored = replaced || (unhandled && lastRecordAt !== null);
      if (restored) {
        const memory = memoryAfterRestore(dataRoot);
        const { from, faults } = unhandled ? swap : { from: null, faults: {} };
        let voided = false;
        const voidAll = () => {
          voidAfterRestore(store, new Date(), lastRecordAt, from, { missingFiles: store.restores.missingFiles(dataRoot), ...faults, ...(options.oldCopy && !from ? { oldCopy: true } : {}) }, memory);
          if (mark) store.restores.noteVoided(mark);
          voided = true;
        };
        if (guard) guard.finish(voidAll, unhandled);
        else store.transaction(voidAll);
        if (voided) log('data was replaced by another copy: old work voided');
      } else if (mark) {
        // 换进来的没打开、改成从头开始的：新库是空的，没有要作废的；记录删不掉的话，以后也不能算到它头上。
        // 作废过、记录没删掉的：那时没读出编号、这次读出来了就补上，以后只认编号
        store.restores.noteVoided(mark);
      } else {
        store.restores.forgetMarkFile();
      }
      // 个人空间（AU-16）：第一次启动就有，之后每次启动确认一遍
      const personal = ensurePersonalSpace(store, dataRoot);
      // 启动时没有任何执行器连接：未结束的 Run 一律中断，由用户在「待我处理」里选择恢复、重新开始或放弃
      // 它们的执行器、执行器跑的命令可能还在写：同一步记成没核实，那几个目录先锁着，恢复程序核实完再说（P6-03）
      const recoveryReport = store.interruptActiveWork('服务重启', 'service_restarted', lastSeen(lock.lastBeat));
      // 重启后只保留仍有效的任务授权：已结束任务的例外补一遍撤销
      store.grants.revokeEnded();
      const interruptedRuns = recoveryReport.interruptedRuns.length;
      let recovery: RecoveryService | undefined;
      const oldRuns = new OldRuns({
        store,
        publish: (events) => service.broadcast(events),
        log,
        ...options.oldRuns,
        waiting: (locked) => service.supervisor?.waitingFor(locked) ?? [],
        onReleased: (runId, resume) => void recovery?.resumeAfter(runId, resume),
      });
      oldRuns.begin();
      const service = new LocalService(store, token, release, interruptedRuns, log, guard);
      const runtimes: Record<string, RuntimeAdapter> = options.runtimes ??
        (options.runtime
        ? { [options.runtime.name]: options.runtime }
        : defaultRuntimes());
      // 持久事件同时送给管理窗口、外部渠道（从外部建的任务的进度、审批处理结果）、
      // 任务图调度器（推进下游）和验收闸门（交付后核对、审阅）
      let stage: 'building' | 'desktop_only' | 'open' = 'building';
      const early: PersistentEvent[] = [];
      const publish = (events: PersistentEvent[]) => {
        // 要听事件的还没都建好：不许发。用例里直接抛错；真发生了先存着，建好以后补，不让服务起不来，也不悄悄丢（独立审查 2026-12-24 第 1 条）
        if (stage === 'building') {
          const problem = `events before services are built: ${events.map((e) => e.type).join(', ')}`;
          if (process.env.PALDOCK_STRICT_EVENTS === '1') throw new Error(problem);
          log(problem);
          return void early.push(...events);
        }
        service.broadcast(events);
        if (stage === 'desktop_only') return;
        oldRuns.onEvents(events);
        service.channels.onEvents(events);
        service.scheduler.onEvents(events);
        service.gate.onEvents(events);
        service.coordinator.onEvents(events);
        service.approvals.onEvents(events);
        service.delivery.onEvents(events);
        service.todos.onEvents(events);
        service.preferences.onEvents(events);
        service.memory.onEvents(events);
        service.stopper.onEvents(events);
        service.kickoff.onEvents(events);
        service.hosted.onEvents(events);
        service.outputs.onEvents(events);
        service.userActions.onEvents(events);
        service.mentions.onEvents(events);
        service.requirementReview.onEvents(events);
        service.steward.onEvents(events);
        revokeOnTaskEnd(store, events);
        if (events.some((e) => e.type === 'process.changed' && e.payload.kind === 'job')) service.reportJobs(options.onJobs);
      };
      // 计划用例依赖调度器，调度器依赖带这个网关的监管器：propose_plan 的后端延后取
      let plans: PlanService | undefined;
      const gitOps = new GitOpsService({
        store,
        dataRoot,
        publish,
        log,
        indexChanged: (workspaceId) => void service.supervisor?.rebaseIndex(workspaceId).catch(() => {}),
        kick: () => service.supervisor?.kick(),
        oldRuns,
      });
      // 撤回留底保留 7 天（AU-10）：启动时清一次，之后每天一次
      gitOps.pruneReverted();
      service.every(24 * 60 * 60 * 1000, () => gitOps.pruneReverted());
      // 工作树清理（P4-17）：盘点只读，确认后由宿主执行
      const cleanup = new WorktreeCleanupService({ store, dataRoot, publish, log, oldRuns });
      service.mcp = new McpGateway({
        store,
        publish,
        plans: () => plans,
        coordinator: () => service.coordinator,
        gitOps: () => gitOps,
        cleanup: () => cleanup,
        approvals: () => service.approvals,
        delivery: () => service.delivery,
        focusIntent: () => service.focusIntent,
        stop: () => service.stopper,
        kickoff: () => service.kickoff,
        hosted: () => service.hosted,
        outputs: () => service.outputs,
        userActions: () => service.userActions,
        mentions: () => service.mentions,
        requirementReview: () => service.requirementReview,
        todos: () => service.todos,
        preferences: () => service.preferences,
        steward: () => service.steward,
        memory: () => service.memory,
        onlyPaldockTools: (runId) => service.supervisor?.onlyPaldockTools(runId) ?? false,
        now: () => service.awake.now(),
      });
      service.supervisor = new RunSupervisor({
        memory: () => service.memory,
        store,
        runtimes,
        // 调度器在监管器之后建：用的时候再取
        fullPrompt: (subtask) => service.scheduler.promptFor(subtask),
        oldRuns,
        appVersion: SERVICE_VERSION,
        mcp: {
          gateway: service.mcp,
          // 令牌经环境变量交给桥：只对这次 Run、这个角色的工具有效，Run 结束即作废（与服务令牌不同，从不进环境变量）
          server: (mcpToken) => ({
            name: 'paldock',
            command: process.execPath,
            args: [MCP_BRIDGE_PATH],
            env: { ...nodeRuntimeEnv(process.execPath), PALDOCK_IPC_PATH: ipcPath, PALDOCK_MCP_TOKEN: mcpToken },
          }),
        },
        // 专业助手要问你（AskUserQuestion）：转到提出任务的对话，当作待答问题
        askUser: (question) => service.coordinator.askForExecutor(question),
        dataRoot,
        publish,
        publishEphemeral: (event) => service.broadcastEphemeral(event),
        log,
        gitOps: () => gitOps,
        coordinatorApprovals: true,
        onSteerStatus: (runId, mentionId, status) => service.mentions.onSteerStatus(runId, mentionId, status),
        startNotes: (run) => service.mentions?.startNotes(run),
        onReplyFinished: (runId, finalMessage) => service.mentions?.onReplyFinished(runId, finalMessage),
        onRunReleased: (subtaskId) => service.mentions?.onRunReleased(subtaskId),
        ...(options.limits ? { limits: options.limits } : {}),
      });
      service.scheduler = new TaskGraphScheduler({ store, supervisor: service.supervisor, publish, log, kickoff: () => service.kickoff });
      const limits = options.limits ? { limits: options.limits } : {};
      const integration = new IntegrationService({ store, supervisor: service.supervisor, dataRoot, publish, log, ...limits });
      service.integration = integration;
      const planConfirm = new PlanConfirmIntent({ store, plans: () => plans, publish, log, showCurrent: (planId, sessionId) => service.channels.showPlan(planId, sessionId) });
      // 个人待办和提醒（P5 第一片）：宿主先认的说法、到点提醒
      service.todos = new TodoService({
        store,
        publish,
        log,
        delivery: () => service.delivery,
        toConversation: (conversationId, card, subject) => service.channels.toConversation(conversationId, card, subject),
      });
      service.preferences = new PreferenceService({ store, publish, log, personalCleared: () => service.delivery?.forgetHolds(), memory: () => service.memory });
      service.focusIntent = new FocusIntent({ store, publish, delivery: () => service.delivery });
      // 「今天先到这」（P5-10）：个人空间里整句说，宿主收一下今天停在哪；快照交给简报那边排队存
      service.dayEnd = new DayEndService({ store, publish, briefs: () => service.briefs, todayIds: (now) => service.todos.todayIds(now) });
      // 项目管家（P5 第三片）：定时巡检默认关，按项目他自己打开才连 api.github.com；令牌只放进程内存；
      // 命中、巡检出事、本地检查规则叫的交给投递（两档：叫你 / 告诉你），交给投递的话都是宿主写的
      const tokens = new GithubTokens(options.channels?.credentials ?? systemCredentials);
      const enabling = new Set<string>();
      // 看板、项目页正开着时跟着重画（审 6dc39c6 第四节）
      const stewardChanged = (workspaceId: string) => service.broadcastEphemeral({ type: 'steward.changed', workspaceId });
      service.inspection = new InspectionService({
        store,
        reader: new GithubReader(options.githubFetch ? { fetch: options.githubFetch } : {}),
        token: (name) => tokens.read(name),
        lastCommit: (rootPath, board) => service.steward.headCommit(rootPath, board),
        repoState: (rootPath, board) => service.steward.repoState(rootPath, board),
        onHits: (workspaceId, hits) => service.steward.hitsFound(workspaceId, hits),
        // 打开巡检那一次的出事不另说：回执已经说了
        onTrouble: (workspaceId, kind, reason) => void (enabling.has(workspaceId) || service.steward.inspectionTrouble(workspaceId, kind, reason)),
        changed: stewardChanged,
        log,
      });
      service.steward = new StewardService({ store, inspection: service.inspection, publish, log, delivery: () => service.delivery, changed: stewardChanged });
      // 项目记忆（P5-12）：垫片用到时才起；队列启动时接着走，每小时看一次（没清干净的一天重试一次）
      service.memoryHost = new MemoryHost({ launch: memoryLaunch({ platform: process.platform, runtimeDir: options.memoryRuntimeDir ?? null, fake: options.memoryFake === true }), root: join(dataRoot, 'memory'), log });
      service.memory = new MemoryService({ store, engine: service.memoryHost, publish, log, manualBackup: (workspaceId, since) => manualBackupHasMemory(dataRoot, workspaceId, since) });
      service.coordinator = new CoordinatorService({
        store,
        memory: () => service.memory,
        supervisor: service.supervisor,
        publish,
        log,
        questionContext: (sessionId, messageId) => service.approvals.openQuestionContext(sessionId, messageId),
        kickoff: () => service.kickoff,
        userActions: () => service.userActions,
        roundEnded: (wake) => service.requirementReview?.roundEnded(wake),
        // 宿主先处理的话：结束任务（P4-12）、文字确认计划（2026-11-27 实测）、记待办和改待办（P5）、「今天先到这」（P5-10）、「记住…」（P5-04，待办先认）；都不是就交给协调助手
        // 任务群里说的话只认停止这一个任务（AU-02 b 段）
        intercept: (sessionId, text, source, by, taskId, messageId, said, order) => {
          if (taskId) return service.stopper.interceptTask(sessionId, taskId, text, by);
          const stop = service.stopper.intercept(sessionId, text, source, by, said);
          if (stop.handled) return stop;
          const confirm = planConfirm.intercept(sessionId, text, source, by, said, order);
          if (confirm.handled) return confirm;
          const todo = service.todos.intercept(sessionId, text, source, by, taskId, messageId, said);
          if (todo.handled) return todo;
          // 「接下来两小时别打扰」「到下午三点别打扰」「现在可以打扰我」（P5 第四片包 3）；规则加例外的那种在偏好里认
          const focus = service.focusIntent.intercept(sessionId, text, source, by, taskId, said);
          if (focus.handled) return focus;
          const dayEnd = service.dayEnd.intercept(sessionId, text, source, by, taskId);
          if (dayEnd.handled) return dayEnd;
          const preference = service.preferences.intercept(sessionId, text, source, by, taskId, messageId, said);
          // 「替我盯着…」五句（P5 第三片）接在偏好后面；没认出来的照旧交给协调助手
          return preference.handled ? preference : service.steward.intercept(sessionId, text, source, by, taskId, messageId, said);
        },
        ...(options.coordinatorLimits ? { limits: options.coordinatorLimits } : {}),
      });
      // 协调助手在发起的对话里找你批（0.3.8）
      service.approvals = new ApprovalConversation({
        store,
        publish,
        log,
        supervisor: service.supervisor,
        gitOps: () => gitOps,
        poke: (sessionId) => service.coordinator.poke(sessionId),
        ...(options.approvalLimits ? { limits: options.approvalLimits } : {}),
      });
      service.gate = new ReviewGate({
        store,
        supervisor: service.supervisor,
        publish,
        log,
        integration,
        kickoff: () => service.kickoff,
        dataRoot,
        ...limits,
        // 更正后重新核对（决定 86，评估开关后）：先跑检查命令；走到下一步记时间线
        recheck: (subtask) => integration.recheck(subtask),
        noteReview: (subtask, step, reason) => service.requirementReview?.note(subtask, step, reason),
      });
      service.requirementReview = new RequirementReviewService({ store, publish, log, gate: () => service.gate, poke: (sessionId) => service.coordinator.poke(sessionId) });
      // 开工会（AU-13）：确认计划后、派单前；叫醒协调助手作答、问你都在提出任务的那个对话里
      service.kickoff = new KickoffService({
        store,
        supervisor: service.supervisor,
        scheduler: service.scheduler,
        sessionOfTask: (taskId) => service.coordinator.sessionOfTask(taskId),
        poke: (sessionId) => service.coordinator.poke(sessionId),
        publish,
        log,
      });
      // 托管常驻进程（AU-14）：start_service 记一条、过审批，批了由宿主启动并核实
      service.hosted = new HostedProcessService({ store, publish, log, dataRoot, awakeNow: () => service.awake.now(), ...(options.hostedLimits ? { limits: options.hostedLimits } : {}) });
      // 宿主代存文件（save_output）：协调助手只读，内容交给宿主存
      service.outputs = new OutputService({ store, publish, log, dataRoot });
      service.userActions = new UserActionService({ store, publish, outputs: () => service.outputs, enqueue: (subtaskId, plan) => service.supervisor.enqueue(subtaskId, plan) });
      service.mentions = new MentionService({ store, supervisor: service.supervisor, publish, poke: (sessionId) => service.coordinator.poke(sessionId), log, requirementDiffs: (taskId) => gitOps.requirementDiffs(taskId), requirementReview: () => service.requirementReview });
      plans = new PlanService({ store, scheduler: service.scheduler, integration, supervisor: service.supervisor, kickoff: service.kickoff, publish, log });
      service.plans = plans;
      const tasks = new TaskService({ store, supervisor: service.supervisor, scheduler: service.scheduler, integration, gate: service.gate, kickoff: () => service.kickoff, touched: (taskId) => service.touched(taskId), dataRoot, publish, oldRuns });
      service.oldRuns = oldRuns;
      // 停止任务（P4-12）：对话里的「结束这个任务」和协调助手的 cancel_task 落到同一个宿主取消
      service.stopper = new StopService({
        store,
        cancelTask: (taskId, by, sessionId) => tasks.cancelTask(taskId, by, sessionId),
        supervisor: service.supervisor,
        sessionOfTask: (taskId) => service.coordinator.sessionOfTask(taskId),
        publish,
        log,
      });
      service.channels = new ChannelService({
        store,
        tasks,
        coordinator: service.coordinator,
        plans,
        approvals: () => service.approvals,
        credentials: options.channels?.credentials ?? systemCredentials,
        createAdapter: options.channels?.createAdapter ?? createAdapter,
        publish,
        publishEphemeral: (event) => service.broadcastEphemeral(event),
        log,
        delivery: () => service.delivery,
        stop: () => service.stopper,
        hosted: () => service.hosted,
        steward: () => service.steward,
        supervisor: service.supervisor,
        gaveUp: (subject) => service.todos.undelivered(subject),
        ...(options.channels?.limits ? { limits: options.channels.limits } : {}),
      });
      // 提醒投递与免打扰（P4-02 / P4-09）
      service.delivery = new DeliveryService({
        store,
        publish,
        publishEphemeral: (event) => service.broadcastEphemeral(event),
        log,
        presence: () => service.channels.currentPresence(),
        sessionOfTask: (taskId) => service.coordinator.sessionOfTask(taskId),
        toPhone: (card, subject) => service.channels.toPhone(card, subject),
        toOnePhone: (card, subject, origin) => service.channels.toOnePhone(card, subject, origin),
        toWatchPhone: (build, subject) => service.channels.toWatchPhone(build, subject),
        unsent: store.outbox,
        wanted: (subject) => service.channels.wanted(subject),
        pruneCandidates: () => service.preferences.pruneCandidates(),
        focusChanged: () => void service.briefs?.focusChanged(),
        busy: () => service.busy,
        listening: () => service.clients.size > 0,
      });
      // 每日简报和回到电脑时的那一份（P5 第四片）：宿主拼，只在桌面，不叫模型
      service.briefs = new BriefService({
        store,
        publish,
        publishEphemeral: (event) => service.broadcastEphemeral(event),
        log,
        presence: () => service.channels.currentPresence(),
        holdsResult: (workspaceId) => service.delivery.holdsResult(workspaceId),
        busy: () => service.busy,
        capReached: () => service.delivery.capReached(),
        cappedBetween: (from, to) => service.delivery.cappedBetween(from, to),
        ordinaryEvent: (event) => service.delivery.ordinaryEvent(event),
        health: async (workspaceId) => (await service.inspection.health(workspaceId)).health,
        head: async (rootPath) => (await service.steward.headCommit(rootPath))?.sha ?? null,
        commitsBetween: (rootPath, from, to) => service.steward.commitsBetween(rootPath, from, to),
        todayIds: (now) => service.todos.todayIds(now),
      });
      const agents = new AgentService({ store, runtimes, publish });
      // P3 的中间状态由恢复程序收拾（P1 / P2 的单子任务仍由用户手动恢复）；它也负责把唤醒放回队列
      recovery = new RecoveryService({
        store,
        oldRuns,
        supervisor: service.supervisor,
        scheduler: service.scheduler,
        gate: service.gate,
        integration,
        coordinator: service.coordinator,
        kickoff: service.kickoff,
        // 换过数据的这次启动：收拾出来的事只告诉桌面，不往渠道发、不叫醒协调助手
        ...(restored ? { publish: (events: PersistentEvent[]) => service.broadcast(events) } : { stops: service.stopper, publish }),
        log,
      });
      // 外部客户端用 PalDock 自己的可执行文件（Electron 以 Node 模式）运行对外服务，不要求另装 Node
      const launch = { command: process.execPath, args: [externalBridgePath()], env: { ...nodeRuntimeEnv(process.execPath), PALDOCK_DATA_ROOT: dataRoot } };
      service.external = new ExternalMcpService({ store, coordinator: service.coordinator, tasks, launch: () => launch });
      const steward = stewardHandlers({ store, steward: service.steward, inspection: service.inspection, coordinator: service.coordinator, tokens, enabling, log });
      service.handlers = { ...steward, 'service.working': () => service.supervisor.working(), ...createHandlers(store, tasks, plans, integration, service.coordinator, recovery, oldRuns, service.channels, agents, gitOps, service.approvals, service.delivery, service.external, service.stopper, cleanup, service.hosted, service.outputs, service.mentions, service.requirementReview, service.todos, service.preferences, service.memory, service.briefs, publish, {
        version: SERVICE_VERSION,
        dbVersion: store.migration.to,
        startedAt: new Date().toISOString(),
        interruptedRuns,
        runtime: Object.keys(runtimes).join(', '),
        dataRoot,
      }) };
      unattended = undefined;
      // 都建好了，可以发事件了。上次退出时做到一半的 Git 卡片、工作目录清理如实收尾，不接着做（AU-06、AU-14）；
      // 换过数据的这次启动，这两样也只告诉桌面
      stage = restored ? 'desktop_only' : 'open';
      if (early.length > 0) publish(early);
      // 收尾出了别的错只记日志，服务照样起来；库坏了的照旧停下
      const tidy = (what: string, run: () => void) => {
        try {
          run();
        } catch (error) {
          if (asDamage(error) instanceof DataDamagedError) throw error;
          log(`${what} recovery failed: ${(error as Error).message}`);
        }
      };
      tidy('git card', () => gitOps.recoverUnfinished());
      tidy('cleanup card', () => cleanup.recoverUnfinished());
      stage = 'open';
      // 一个代码项目都没有时先给个人空间备好对话：桌宠和渠道有地方说话（有项目的老用户不动，桌宠落点不变）
      if (!store.tasks.listWorkspaces().some((w) => w.kind === 'project')) service.coordinator.sessions(personal.id);
      service.supervisor.start();
      // 上次是正常退出：停下的都等他点，不自己接着花额度（0.6.0-p6.2）。有一点对不上的（锁没放、还有没收尾的、换过数据）按崩溃走
      const quitAt = takeQuit(store);
      const quiet = quitAt !== undefined && !lock.leftover && !restored && interruptedRuns === 0 && recoveryReport.blockedSubtasks.length === 0;
      const recovered = recovery.recover(recoveryReport, quiet);
      void service.mentions.recoverSending().catch((error) => log(`mention recovery failed: ${(error as Error).message}`));
      service.channels.start();
      service.delivery.start();
      service.todos.start();
      service.unwatchZone = watchTimeZone((from, to) => {
        log(`time zone changed: ${from} → ${to}`);
        service.todos.tick();
      });
      service.briefs.start();
      service.inspection.start();
      const memoryTick = () => void service.memory.tick().catch((error) => log(`memory tick failed: ${(error as Error).message}`));
      memoryTick();
      service.every(60 * 60 * 1000, memoryTick);
      // 重启前排定的简单计划自动确认重新排上（过了点的马上确认）；上次是正常退出的改回等他确认
      const held = plans.start(quiet).catch((error) => (log(`plan recovery failed: ${(error as Error).message}`), []));
      // 两样都收拾完了再说停着哪几件
      void recovered
        .then(async () => quiet && service.tellStopped(quitAt, await held))
        .catch((error) => log(`recovery failed: ${(error as Error).message}`))
        .finally(() => (service.recovering = false));
      if (guard) service.every(GUARD_TRACK_MS, () => guard.track());
      service.hosted.start();
      service.outputs.recover();
      service.reportJobs(options.onJobs);
      service.server = await listenIpc(ipcPath, (socket) => service.accept(socket));
      // 对外 MCP 服务（试验）据此找到本机 IPC 端点；管道名不是秘密，连上后仍要外部客户端令牌
      service.endpointFile = join(dataRoot, EXTERNAL_ENDPOINT_FILE);
      writeFileSync(service.endpointFile, JSON.stringify({ ipcPath, pid: process.pid, serviceVersion: SERVICE_VERSION } satisfies ExternalEndpoint));
      log(`migration v${store.migration.from}→v${store.migration.to}, interrupted runs: ${interruptedRuns}`);
      if (process.env.PALDOCK_LOOP_MONITOR === '1') watchEventLoop(log);
      store.db.onDamaged = options.onDamaged;
      if (restoreOpened(dataRoot)) store.restores.forgetMarkFile();
      else log('restore record is held by another program: kept until the next start');
      return service;
    } catch (raw) {
      const error = asDamage(raw);
      // 库坏了的不关，留给进程退出：最后一个连接关上时会把 -wal 并进库里，等于在坏库上接着写（同 main.ts 的 stopDamaged）
      try {
        if (!(error instanceof DataDamagedError)) unattended?.close();
      } catch (problem) {
        log(`close after failed start failed: ${(problem as Error).message}`);
      }
      // 库坏了、或者上次没正常退出这次又没起来：锁留着当记号，下次启动再从头查。
      // 放掉的话下次算正常退出、不查，坏一页的库又打开了
      clearInterval(beat);
      if (!lock.leftover && !(error instanceof DataDamagedError)) lock.release();
      throw error;
    }
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    let authed = false;
    /** MCP 桥的连接：只能列出、调用这个 Run 角色的工具，不加入事件广播。 */
    let mcp: McpCaller | undefined;
    /** 对外 MCP 服务的连接（试验）：只能列出、调用对外工具。 */
    let external: ExternalClientRecord | undefined;
    const helloTimer = setTimeout(() => socket.destroy(), HELLO_TIMEOUT_MS);
    const send = (frame: ServerFrame) => {
      const text = serializeFrame(frame);
      if (Buffer.byteLength(text) <= MAX_FRAME_BYTES) return void socket.write(text);
      // 超过一帧的上限：桌面会把它当坏行丢掉，请求就一直等着。结果改成错误回去，其他帧不发，都记日志（只记种类和大小）
      this.log(`ipc frame too large: ${frame.kind} ${Buffer.byteLength(text)} bytes`);
      if (frame.kind === 'result') writeFrame(socket, { kind: 'result', id: frame.id, ok: false, error: { code: 'internal', message: '结果太大，发不过来' } });
    };
    const drop = (reason: string) => {
      this.log(`ipc client dropped: ${reason}`);
      socket.destroy();
    };

    socket.on('close', () => {
      clearTimeout(helloTimer);
      this.clients.delete(socket);
      this.sockets.delete(socket);
    });
    socket.on('error', () => socket.destroy());

    readFrames(socket, (raw) => {
      const parsed = ClientFrame.safeParse(raw);
      if (!parsed.success) return drop('invalid frame');
      const frame = parsed.data;

      if (!authed && frame.kind === 'mcp_hello') {
        // 外部客户端令牌带 pdx_ 前缀，Run 的一次性令牌没有
        if (frame.token.startsWith('pdx_')) external = this.external.authenticate(frame.token);
        else mcp = this.mcp.authenticate(frame.token);
        if (!mcp && !external) return drop('mcp unauthorized');
        if (mcp && frame.pid) this.mcp.noteBridge(mcp, frame.pid);
        authed = true;
        clearTimeout(helloTimer);
        send({ kind: 'welcome', schemaVersion: SCHEMA_VERSION, serviceVersion: SERVICE_VERSION, headSeq: 0 });
        return;
      }
      if (external) {
        if (frame.kind !== 'mcp_list' && frame.kind !== 'mcp_call') return drop('external client sent a non-mcp frame');
        const client = external;
        const id = frame.id;
        void this.externalCall(() => (frame.kind === 'mcp_list' ? this.external.tools() : this.external.call(client, frame.tool, frame.args))).then((outcome) =>
          send('error' in outcome ? { kind: 'result', id, ok: false, error: outcome.error } : { kind: 'result', id, ok: true, value: outcome.value ?? null }),
        );
        return;
      }
      if (mcp) {
        if (frame.kind !== 'mcp_list' && frame.kind !== 'mcp_call') return drop('mcp client sent a non-mcp frame');
        const caller = mcp;
        const id = frame.id;
        // 提交 / 推送 / 合并卡片要跑 git，结果是异步的
        void this.mcpCall(() => (frame.kind === 'mcp_list' ? this.mcp.list(caller) : this.mcp.call(caller, frame.tool, frame.args))).then((outcome) =>
          send('error' in outcome ? { kind: 'result', id, ok: false, error: outcome.error } : { kind: 'result', id, ok: true, value: outcome.value ?? null }),
        );
        return;
      }
      if (!authed) {
        if (frame.kind !== 'hello' || !tokensEqual(this.token, frame.token)) return drop('unauthorized');
        authed = true;
        clearTimeout(helloTimer);
        // 先补发断线期间的事件，welcome 表示「已追上」；补发与加入广播集合之间没有 await，不会漏发或重复
        if (frame.afterSeq !== undefined) this.replay(socket, frame.afterSeq);
        send({ kind: 'welcome', schemaVersion: SCHEMA_VERSION, serviceVersion: SERVICE_VERSION, headSeq: this.store.events.headSeq() });
        this.clients.add(socket);
        this.delivery.sayHere();
        return;
      }
      if (frame.kind !== 'command') return drop('unexpected frame');

      const id = frame.id;
      void this.execute(frame.name, frame.args).then((result) =>
        'error' in result
          ? send({ kind: 'result', id, ok: false, error: result.error })
          : send({ kind: 'result', id, ok: true, value: result.value ?? null }),
      );
    }, (error) => drop(error.message));
  }

  private async execute(name: CommandName, rawArgs: unknown): Promise<Outcome> {
    const args = CommandArgs[name].safeParse(rawArgs ?? {});
    if (!args.success) return { error: { code: 'bad_request', message: args.error.issues[0]?.message ?? '参数错误' } };
    const started = performance.now();
    try {
      return { value: await (this.handlers[name] as (a: unknown) => unknown)(args.data) };
    } catch (error) {
      if (error instanceof CodedError) return { error: { code: error.code, message: error.message } };
      // 不把内部错误细节（可能含路径或 SQL）返回给客户端
      this.log(`command ${name} failed: ${(error as Error).name}`);
      return { error: { code: 'internal', message: '内部错误' } };
    } finally {
      // 慢请求日志（AU-01）：只记命令名和耗时
      const ms = Math.round(performance.now() - started);
      if (ms > SLOW_COMMAND_MS) perfLog(this.log, `slow command ${name} ${ms}ms`);
    }
  }

  /** MCP 工具调用的结果：业务错误原样返回给助手，内部错误不带细节。 */
  private async mcpCall(run: () => unknown): Promise<Outcome> {
    try {
      return { value: await run() };
    } catch (error) {
      if (error instanceof CodedError) return { error: { code: error.code, message: error.message } };
      this.log(`mcp call failed: ${(error as Error).name}`);
      return { error: { code: 'internal', message: '内部错误' } };
    }
  }

  /** 对外工具调用（可能要等协调助手回复）：业务错误原样返回，内部错误不带细节。 */
  private async externalCall(run: () => unknown): Promise<Outcome> {
    try {
      return { value: await run() };
    } catch (error) {
      if (error instanceof CodedError) return { error: { code: error.code, message: error.message } };
      this.log(`external call failed: ${(error as Error).name}`);
      return { error: { code: 'internal', message: '内部错误' } };
    }
  }

  /** 按批读取并一次写出整批，减少系统调用。 */
  /** 补发：过不了契约的行在 page() 里跳过并记日志（以前读到就抛错，抛在连接回调里会让服务退出）。 */
  private replay(socket: Socket, afterSeq: number): void {
    for (let seq = afterSeq; ; ) {
      const { events, lastSeq, rows } = this.store.events.page(seq, REPLAY_BATCH);
      if (events.length > 0) socket.write(eventFrames(events));
      if (rows < REPLAY_BATCH) return;
      seq = lastSeq;
    }
  }

  /** 每批事件只序列化一次，再写给所有客户端。 */
  private broadcast(events: PersistentEvent[]): void {
    // 入库时过不了契约的不发（EventLog.unsendable，已记日志）：桌面收到会当坏帧
    const sendable = events.filter((e) => !this.store.events.unsendable.has(e.seq));
    if (sendable.length < events.length) this.broadcastEphemeral({ type: 'events.skipped', count: events.length - sendable.length });
    if (sendable.length === 0) return;
    const text = eventFrames(sendable);
    for (const client of this.clients) client.write(text);
  }

  /** 临时事件（流式输出片段）只发给当前在线的客户端，不入库、不重放。 */
  private broadcastEphemeral(event: EphemeralEvent): void {
    // 和持久事件一样：过不了契约的不发（桌面会当坏帧），记日志；测试里直接抛错（PALDOCK_STRICT_EVENTS）
    const checked = EphemeralEvent.safeParse(event);
    if (!checked.success) {
      const problem = `ephemeral ${event.type} ${checked.error.issues.map((i) => `${i.path.map(String).join('.')}:${i.code}`).join(', ')}`;
      if (process.env.PALDOCK_STRICT_EVENTS === '1') throw new Error(`临时事件过不了契约：${problem}`);
      return this.log(`event not sendable: ${problem}`);
    }
    const text = serializeFrame({ kind: 'ephemeral', event } satisfies ServerFrame);
    for (const client of this.clients) client.write(text);
  }

  /** 他动了这个任务：正常退出后重开时压着的，这个任务和提出它的对话都放开。 */
  private touched(taskId: string): void {
    this.supervisor.freeTask(taskId);
    const sessionId = this.coordinator.sessionOfTask(taskId);
    if (sessionId) this.coordinator.free(sessionId);
  }

  /** 正常退出后重开，提醒一次还停着哪几件：相关的对话里各写一条，他在电脑前时弹一句；都只在电脑上，不往手机发。 */
  private tellStopped(since: Date, plans: readonly string[]): void {
    const items = stoppedAtQuit(this.store, since, { sessionOfTask: (id) => this.coordinator.sessionOfTask(id), heldAsks: this.coordinator.heldAsks(), plans });
    if (items.length === 0) return;
    for (const sessionId of new Set(items.map((i) => i.sessionId))) {
      if (!sessionId || !this.store.coordinator.getMainSession(sessionId)) continue;
      const body = stoppedLines(items.filter((i) => i.sessionId === sessionId));
      this.broadcast(this.store.messages.append(sessionId, 'system', body, null, null, HOST_SOURCE).events);
    }
    this.delivery.tellHere({ key: `app-quit:${since.toISOString()}`, ...stoppedText(items) });
  }

  /** 启动收拾还没做完（测试等它）。 */
  private recovering = true;

  private runningJobs = 0;

  /** 在跑的长任务数有变化时告诉主进程。 */
  reportJobs(onJobs: ((running: number) => void) | undefined): void {
    const running = this.hosted.runningJobs();
    if (running === this.runningJobs) return;
    this.runningJobs = running;
    onJobs?.(running);
  }

  /** 桌面回报：这条普通消息真的弹到眼前了（P5 第四片，只认服务自己发出去等着回报的键）。 */
  noteShown(matterKey: string): void {
    this.delivery?.noteShown(matterKey);
  }

  /** 前台有全屏程序（Windows 的桌宠全屏观察报上来的；macOS 不报）：普通消息攒着（P5 第四片）。 */
  private busy = false;

  /** 桌面状态由 Electron 主进程经控制通道送来；busy 是前台全屏（只有 Windows 报）。 */
  setPresence({ busy = false, ...presence }: { locked: boolean; idle: boolean; busy?: boolean }): void {
    this.busy = busy;
    this.channels.setPresence({ uiRunning: true, ...presence });
    this.delivery?.presenceChanged();
    void this.briefs?.presenceChanged({ uiRunning: true, ...presence });
  }

  /** 隔一会儿做一次，不挡进程退出；关库之前停掉。 */
  private every(ms: number, run: () => void): void {
    this.timers.push(setInterval(run, ms).unref());
  }

  /** 停掉所有定时器：都是当场停，不写库，不等手上的活。关了库还留着的，到点会去读关掉的库。 */
  private stopTimers(): void {
    this.awake.stop();
    void this.oldRuns?.stop();
    this.delivery?.stop();
    this.todos?.stop();
    this.unwatchZone?.();
    this.briefs?.stop();
    this.channels.stopTimers();
    this.coordinator.stop();
    this.approvals.stop();
    this.plans.stop();
    this.kickoff.stop();
    this.hosted.stop();
    this.supervisor.stopTimers();
    this.inspection?.stopTimers();
    for (const timer of this.timers) clearInterval(timer);
  }

  /**
   * 系统关机、注销时用：不等执行器和渠道收尾，只把库关好、删掉锁，下次启动不用从头查。
   * 没做完的和崩溃时一样，下次启动记成中断。调用方接着就退出进程。
   */
  closeNow(): void {
    if (this.endpointFile) rmSync(this.endpointFile, { force: true });
    this.guard?.track();
    this.store.close();
    this.releaseLock();
    // 放在最后：关库、放锁不能被耽误。上面到这里是一口气做完的，定时器插不进来
    this.stopTimers();
  }

  /** 正常退出：先停渠道（不再接收外部消息），再停托管进程、结束执行器进程树，让未结束的 Run 进入 interrupted 并落库，最后关闭连接、数据库和锁。 */
  async stop(): Promise<void> {
    this.awake.stop();
    await this.oldRuns?.stop();
    this.delivery?.stop();
    this.todos?.stop();
    this.unwatchZone?.();
    // 退出算离开：存一份只读库的快照，下次启动人在电脑前时照回到电脑出（P5 第四片）
    this.briefs?.stop();
    await this.briefs?.quit();
    if (this.endpointFile) rmSync(this.endpointFile, { force: true });
    await this.channels.stop();
    this.coordinator.stop();
    this.approvals.stop();
    this.plans.stop();
    // 退出时被中断的开工会那一轮不算失败：下次启动接着问（先停开工会再停执行器）
    this.kickoff.stop();
    // 托管的进程先停掉并核实（AU-14 规则 4），和结束执行器同时进行
    const quitAt = Date.now();
    const [, exited] = await Promise.all([this.hosted.shutdown(), this.supervisor.stop()]);
    // 项目记忆：队列先停（不再碰库），再关垫片，等手上那一步落完库（队列里没做的下次启动接着做）
    const memoryIdle = this.memory?.stop();
    // 巡检：不再排新的，等手上那一次查完落库（最多 10 秒），和记忆一起
    const inspectionIdle = this.inspection?.stop();
    await this.memoryHost?.stop();
    await Promise.all([memoryIdle, inspectionIdle]);
    await this.integration.idle();
    // 改要求登记后还在算的三类差异（AU-10）：等它写完再关库
    await Promise.all(this.mentions?.diffsPending ?? []);
    // 没核实退了的执行器一起记下，下次打开先核实；正常退出的不自动接着做（他自己点「继续」）
    this.broadcast(this.store.interruptActiveWork('应用退出', 'app_quit', { ...lastSeen(quitAt), exited, resume: false }).events);
    noteQuit(this.store, new Date(quitAt));
    for (const socket of this.sockets) socket.end();
    // 外部客户端不一定配合关连接：给一点时间收尾，然后强制断开
    const linger = setTimeout(() => {
      for (const socket of this.sockets) socket.destroy();
    }, 1000);
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    clearTimeout(linger);
    for (const timer of this.timers) clearInterval(timer);
    this.guard?.track();
    this.store.close();
    this.releaseLock();
  }
}
