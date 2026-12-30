import { existsSync, mkdirSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir, uptime } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import {
  AgentRole,
  CodedError,
  HOSTED_PENDING,
  type ApprovalRecord,
  type CheckCommand,
  type HostedKind,
  type HostedProcessRecord,
  type HostedProcessView,
  type HostedStatus,
  type PersistentEvent,
  type ReadyCheck,
  type RiskLevel,
  type RuntimeApprovalRequest,
  type StorePort,
} from '@paldock/contracts';
import { classifyRisk, commandWords, gitAskOf, isGitWrite, OP_TEXT, protectedWriteHit, REMOTE_CHANGE_TEXT, remoteChangeOf, scopeFingerprint, taskMachine, type OperationKind, type RemoteChange } from '@paldock/domain';
import { childEnv, findSame, GAP_LABEL, hostedChildPidAt, isInsideReal, launchHosted, readHostedChildPid, readHostedExit, tailLog, trimLog, type HostedExit, type HostedSpawnSpec, type ProcessInfo, type TrackedProcess, type TreeGap } from '@paldock/platform';
import { planSpawn, runCheck } from './check-runner.js';
import { realProcessOps, verdictOf, verifyAndKill, type ExitVerdict, type ProcessOps } from './exit-check.js';
import { protectedPathsOf } from './git.js';
import { landingSession, originSession } from './landing-session.js';
import { operationOf } from './risk.js';
import { isSensitiveFor, SENSITIVE_GIT } from './sensitive-path.js';
import { HOST_SOURCE } from './stop-service.js';
import { MicroBatch } from './util.js';
import { beforeRestore } from './restore-cutoff.js';

/** 启动审批的关联键：approvals.native_request_id = 'host:' + 进程 ID（不挂执行器，Run 结束时不撤销）。 */
export const HOSTED_REQUEST = 'host:';

/** 启动失败、启动即退出时带多少行输出。 */
const TAIL_LINES = 20;

export interface HostedLimits {
  /** 启动后存活多久才算「起来了」（默认 10 秒）。 */
  aliveMs: number;
  /** 就绪检查最多等多久（从启动算起，默认 60 秒）。 */
  readyTimeoutMs: number;
  /** 就绪检查的间隔。 */
  readyPollMs: number;
  /** 多久查一次在运行的进程退出没有。 */
  watchMs: number;
  /** 启动审批的有效期（和执行器的审批一样，默认 30 分钟；过期即拒绝）。 */
  approvalTtlMs: number;
  /** 多久按身份核实一次在运行和没确认停掉的进程（列进程在 Windows 上要起一次 PowerShell，所以比查退出码隔得久）。 */
  aliveCheckMs: number;
  /** 长任务最长运行时间的一分钟有多长（测试里调小）。 */
  minuteMs: number;
  /** 日志到了多大：常驻进程的删掉旧的，长任务的不截、提醒你一次（默认 200 MB）。 */
  logWarnBytes: number;
  /** 常驻进程的日志截的时候留最近多少（默认 20 MB）。 */
  logKeepBytes: number;
}

const DEFAULT_LIMITS: HostedLimits = { aliveMs: 10_000, readyTimeoutMs: 60_000, readyPollMs: 1_000, watchMs: 5_000, approvalTtlMs: 30 * 60 * 1000, aliveCheckMs: 30_000, minuteMs: 60_000, logWarnBytes: 200 * 1024 * 1024, logKeepBytes: 20 * 1024 * 1024 };

export interface HostedDeps {
  store: StorePort;
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
  /** 日志放在 <dataRoot>/logs/hosted 下；数据目录本身算敏感路径。 */
  dataRoot: string;
  /** 测试里换成构造的进程表。 */
  ops?: ProcessOps;
  /** 测试里可以换掉真正的启动。 */
  launch?: (spec: HostedSpawnSpec) => number;
  limits?: Partial<HostedLimits>;
  /** 这台电脑这次开机的时间（毫秒）；测试里换掉。 */
  bootTime?: () => number;
  /** 醒着的钟（只用来算长任务跑了多久）；缺省按墙上的钟。 */
  awakeNow?: () => number;
}

/** start_service 的参数（见 contracts/mcp.ts）。 */
export interface StartServiceInput {
  name: string;
  command: CheckCommand;
  cwd?: string | undefined;
  purpose: string;
  readyPort?: number | undefined;
  readyCommand?: CheckCommand | undefined;
}

/** start_job 的参数（见 contracts/mcp.ts）。 */
export interface StartJobInput {
  name: string;
  command: CheckCommand;
  cwd?: string | undefined;
  purpose: string;
  maxMinutes: number;
  resultFile?: string | undefined;
  resultCommand?: CheckCommand | undefined;
}

type ResultCheck = NonNullable<HostedProcessRecord['resultCheck']>;
type StartResult = { processId: string; status: HostedStatus; next: string };

/** 闸门看的：这一轮起的常驻进程核实完没有、达成没有。 */
export type HostedGate = { pending: true } | { pending: false; unmet?: string };

/**
 * 闸门的判断（AU-14：对照宿主的核实结果，不看助手自己报的）：还在等审批或在核实的先不判；
 * 被拒、过期、撤销、启动即退出、就绪检查没过的，带原因算未达成。传入这一轮起的常驻进程和这个节点起的长任务。
 */
export function hostedGate(processes: readonly HostedProcessRecord[]): HostedGate {
  // 同一条命令同一个目录起过几次（修好后重起、替换）：只看最后一次
  const latest = new Map<string, HostedProcessRecord>();
  for (const p of processes) latest.set(p.fingerprint, p);
  const items = [...latest.values()];
  // 常驻进程等审批和核实；长任务等到有结论（跑完、超时被停、被拒）
  if (items.some((p) => (p.kind === 'job' ? p.outcome === null : (HOSTED_PENDING as readonly HostedStatus[]).includes(p.status)))) return { pending: true };
  const unmet = items.filter((p) => p.outcome === 'unmet').map((p) => `「${p.name}」${p.outcomeText ?? '没有达成'}`);
  return unmet.length > 0 ? { pending: false, unmet: unmet.join('；') } : { pending: false };
}

/** 命令的一行写法（给人看、算指纹）。 */
/** 命令策略的结论：风险、碰没碰敏感路径、是不是远程变更（决定 85）。 */
interface Policy {
  risk: RiskLevel;
  sensitive: boolean;
  remote: RemoteChange | null;
}

export const commandLine = (command: CheckCommand): string => [command.executable, ...command.args].map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(' ');

/** 有专门卡片的操作：不能借「启动进程」绕过去。 */
const GIT_CHANNELS: ReadonlySet<OperationKind> = new Set(['push_remote', 'merge_branch', 'rewrite_git_history']);
const RISK_ORDER: readonly RiskLevel[] = ['low', 'medium', 'high'];

/** 在哪停（启动通知、任务结束时点名还在运行的进程用）。 */
export const stopHint = (name: string): string => `要停：桌面项目页「常驻进程」里点「停止」，或在飞书 / Telegram 单聊里发「/stop ${name}」`;

const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

const KIND_TEXT: Record<HostedKind, string> = { service: '常驻进程', job: '长任务' };

/** 给界面看的一条托管进程：记录加日志大小和最近一段输出（界面只取最近一段）。 */
export function hostedView(record: HostedProcessRecord, taskTitle: string | null): HostedProcessView {
  let logBytes: number | null = null;
  try {
    logBytes = record.logPath ? statSync(record.logPath).size : null;
  } catch {
    // 日志还没写或已按保留期清掉
  }
  const recent = record.logPath && logBytes ? tailLog(record.logPath, VIEW_TAIL_LINES) : '';
  return { ...record, taskTitle, logBytes, recentOutput: recent };
}

const VIEW_TAIL_LINES = 30;

const DENIED_TEXT: Record<string, string> = {
  denied: '启动没有被批准',
  expired: '启动的审批过期了',
  cancelled: '启动的审批被撤销了（任务叫停或取消）',
};

/**
 * 托管常驻进程（AU-14）：助手调 start_service，宿主记一条「要启动」，按授权过审批（approvals 表，kind command、grant_op start_process，
 * 不挂执行器，Run 结束时不撤销，过期即拒绝）；批了由宿主经启动包装启动，存活满 aliveMs 且就绪检查通过才算达成。
 * 每次状态变化都发 process.changed，闸门等这一轮起的常驻进程核实完再判（见 hostedGate）。
 */
export class HostedProcessService {
  private readonly limits: HostedLimits;
  private readonly ops: ProcessOps;
  /** 日志截不动、已经记过一次的。 */
  private readonly untrimmed = new Set<string>();
  private readonly batch: MicroBatch<PersistentEvent>;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private watcher: ReturnType<typeof setInterval> | undefined;
  private stopping = false;
  /** 正在停的进程：同一个只停一次（叫停任务和退出 PalDock 可能同时来）。 */
  private readonly stops = new Map<string, Promise<boolean>>();
  private checking = false;
  /** 正在判结论的长任务（结果检查要跑一会儿，定时查退出码时不重复判）。 */
  private readonly concluding = new Set<string>();
  private lastCheck = 0;
  /** 在跑的长任务是醒着的钟的哪一刻启动的。 */
  private readonly launched = new Map<string, number>();
  private readonly awakeNow: () => number;
  /** 这次打开以后起的：包装是哪一刻起来的（毫秒，拿到进程号之后记）。重启后没有，改看包装什么时候写下命令的进程号。 */
  private readonly spawned = new Map<string, number>();

  constructor(private readonly deps: HostedDeps) {
    this.limits = { ...DEFAULT_LIMITS, ...deps.limits };
    this.ops = deps.ops ?? realProcessOps;
    this.awakeNow = deps.awakeNow ?? Date.now;
    this.batch = new MicroBatch((event) => this.onEvent(event), deps.log, 'hosted', (e) => String(e.seq));
  }

  private get store() {
    return this.deps.store;
  }

  start(): void {
    // 重启后接着走：审批已经有结论、还没处理的照常处理；启动后还没核实完的重新核实
    for (const p of this.store.processes.active()) {
      if (p.status === 'asking' && p.approvalId && this.store.runs.getApproval(p.approvalId)?.status !== 'pending') this.onDecided(p.approvalId);
      else if (p.status === 'starting') this.background(this.verify(p.id), `verify ${p.id}`);
    }
    // 在运行的、没确认停掉的马上按身份核实一次（规则 5），再把上次退出时停掉的列给你（规则 4）
    this.background(this.checkAlive(true).then(() => this.reportQuit()), 'restart check');
    this.watcher = setInterval(() => this.watch(), this.limits.watchMs);
    this.watcher.unref?.();
  }

  stop(): void {
    this.stopping = true;
    if (this.watcher) clearInterval(this.watcher);
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  /** 在跑的长任务数（退出前问你、阻止睡眠用）。 */
  runningJobs(): number {
    return this.store.processes.active().filter((p) => p.kind === 'job' && (p.status === 'starting' || p.status === 'running')).length;
  }

  /**
   * 退出 PalDock（规则 4）：先把托管的进程停掉并按进程树核实，下次启动时列出「上次退出时停掉了这些」，不自动拉起。
   * 还在等审批的留着，下次启动接着等。
   */
  async shutdown(): Promise<void> {
    this.stop();
    const live = this.store.processes.active().filter((p) => p.status !== 'asking');
    await Promise.all(live.map((p) => this.stopProcess(p, 'quit').catch((error: unknown) => this.deps.log(`hosted quit ${p.id} failed: ${(error as Error).message}`))));
  }

  onEvents(events: readonly PersistentEvent[]): void {
    for (const event of events) {
      if (event.type === 'approval.decided' || event.type === 'task.stop_requested' || (event.type === 'task.status_changed' && taskMachine.isTerminal(event.payload.to))) {
        this.batch.add(event);
      }
    }
  }

  private onEvent(event: PersistentEvent): void {
    if (event.type === 'approval.decided') return this.onDecided(event.aggregateId);
    // 任务完成或失败（规则 1）：它启动的进程留着；还在运行的点名、写清在哪停（取消的下面一并停了）
    if (event.type === 'task.status_changed' && (event.payload.to === 'succeeded' || event.payload.to === 'failed')) this.nameStillRunning(event.aggregateId);
    // 叫停（规则 2）：它启动的进程一并停，按进程树核实；正常完成、失败的留着（规则 1），在项目页还能停
    const cancelled = event.type === 'task.stop_requested' || (event.type === 'task.status_changed' && event.payload.to === 'cancelled');
    // 任务叫停或结束：还在等审批的一并撤销，之后不能再被批了启动
    for (const p of this.store.processes.ofTask(event.aggregateId)) {
      const approval = p.status === 'asking' && p.approvalId ? this.store.runs.getApproval(p.approvalId) : undefined;
      if (approval?.status === 'pending') this.deps.publish(this.store.runs.decideApproval(approval.id, approval.version, 'cancelled', 'policy').events);
      // 已经批了、还在等旧的停掉（替换）：不再启动，批准的结果记失败
      else if (p.status === 'asking') this.settle(p, 'denied', DENIED_TEXT.cancelled!, p.approvalId ? this.store.runs.getApproval(p.approvalId) : undefined);
      else if (cancelled && (p.status === 'starting' || p.status === 'running')) this.background(this.stopProcess(p, 'task_cancelled'), `stop ${p.id}`);
    }
  }

  /**
   * start_service：校验、记一条「要启动」，然后按授权走：本任务里批过同范围（命令加目录加检查）的直接启动；
   * 其余问你（同一命令同一目录已经在运行的，问的是「要不要替换」）。立即返回，不等审批和核实。
   */
  startService(runId: string, input: StartServiceInput): StartResult {
    return this.request(runId, input, 'service', (cwd) => {
      const readyCommand = input.readyCommand && this.normalize(input.readyCommand, cwd);
      const readyCheck: ReadyCheck | null = input.readyPort ? { port: input.readyPort } : readyCommand ? { command: readyCommand } : null;
      return { readyCheck, resultCheck: null, maxMinutes: null, checkCommands: readyCommand ? [readyCommand] : [] };
    });
  }

  /**
   * start_job（长任务）：和 start_service 一样记一条、过审批；批了由宿主启动，跑到结束为止。
   * 发起的那一轮交接后节点等长任务结束（不占会话、不花额度），结束后由调度器叫醒同一个成员一次（见 TaskGraphScheduler）。
   */
  startJob(runId: string, input: StartJobInput): StartResult {
    return this.request(runId, input, 'job', (cwd) => {
      const resultCommand = input.resultCommand && this.normalize(input.resultCommand, cwd);
      const resultCheck: ResultCheck | null = input.resultFile ? { file: input.resultFile } : resultCommand ? { command: resultCommand } : null;
      return { readyCheck: null, resultCheck, maxMinutes: input.maxMinutes, checkCommands: resultCommand ? [resultCommand] : [] };
    });
  }

  private request(
    runId: string,
    input: { name: string; command: CheckCommand; cwd?: string | undefined; purpose: string },
    kind: HostedKind,
    checks: (cwd: string) => { readyCheck: ReadyCheck | null; resultCheck: ResultCheck | null; maxMinutes: number | null; checkCommands: CheckCommand[] },
  ): StartResult {
    const { store } = this;
    const run = store.runs.getRun(runId);
    const subtask = run && store.tasks.getSubtask(run.subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    if (!run || !subtask || !task || run.purpose !== 'work') throw new CodedError('bad_request', '只有专业助手干活的那一轮能启动常驻进程或长任务');
    if (taskMachine.isTerminal(task.status) || task.stopRequestedAt) throw new CodedError('bad_request', '任务已经结束或正在停止，不能再启动进程');
    if (store.grants.ofRun(runId)?.scope.writeDirs.length === 0) throw new CodedError('bad_request', '这一轮是只读的，不能启动进程');
    // 长任务结束后要叫醒成员接着做：只有计划里的节点有这条路
    if (kind === 'job' && !subtask.planId) throw new CodedError('bad_request', '只有计划里的步骤能启动长任务');
    const workspace = store.tasks.getWorkspace(task.workspaceId)!;
    const base = store.launches.get(runId)?.cwd ?? subtask.worktreePath ?? workspace.rootPath;
    const cwd = input.cwd ? resolve(base, input.cwd) : base;
    if (!isInsideReal(base, cwd) && !isInsideReal(workspace.rootPath, cwd)) throw new CodedError('bad_request', `工作目录必须在这一轮的工作目录或项目里：${cwd}`);
    const command = this.normalize(input.command, cwd);
    const { readyCheck, resultCheck, maxMinutes, checkCommands } = checks(cwd);
    // 命令和检查命令都过命令策略：有专门通道的、碰保护路径的当场拒绝；风险取最严的
    const policy = this.policy([command, ...checkCommands], cwd, base);
    // 指纹含就绪 / 结果检查：检查命令也是宿主在沙箱外跑的，换了就要重新问
    const target = kind === 'service' ? { command: commandLine(command), ready: readyCheck } : { kind, command: commandLine(command), result: resultCheck, maxMinutes };
    const fingerprint = scopeFingerprint({ target: JSON.stringify(target), dirs: [cwd] });

    const active = store.processes.activeOfWorkspace(task.workspaceId);
    const waiting = active.find((p) => p.fingerprint === fingerprint && p.status === 'asking');
    if (waiting) throw new CodedError('bad_request', `同一条命令已经在等用户批准（${waiting.name}），不要重复启动`);
    // 没能确认停掉的常驻进程也可能还占着端口：一样先问替换，停掉了才起新的
    const same = active.find((p) => p.fingerprint === fingerprint && (p.status === 'running' || p.status === 'starting' || (kind === 'service' && p.status === 'stopping')));
    if (same && kind === 'job') throw new CodedError('bad_request', `同一个长任务已经在跑（${same.name}），不要重复启动；它结束后 PalDock 会叫醒发起它的成员`);
    const limit = store.processes.limitOf(task.workspaceId);
    if (!same && active.length >= limit) {
      throw new CodedError('bad_request', `这个项目已经有 ${active.length} 个托管进程（上限 ${limit} 个），先停掉不用的再启动；如实报告没达成`);
    }
    const created = store.processes.create({
      kind,
      workspaceId: task.workspaceId,
      taskId: task.id,
      subtaskId: subtask.id,
      runId,
      role: subtask.role,
      name: input.name,
      purpose: input.purpose,
      command,
      cwd,
      readyCheck,
      resultCheck,
      maxMinutes,
      fingerprint,
      replaces: same?.id ?? null,
    });
    this.deps.publish(created.events);
    const record = created.record;
    // 本任务里批过同范围的直接启动；要替换已有进程的总要问你
    const exception = !same && !policy.remote && store.grants.exceptions(task.id).find((e) => e.op === 'start_process' && e.fingerprint === fingerprint);
    if (exception) {
      store.audit.append(`run:${runId}`, 'approval.auto', commandLine(command).slice(0, 200), 'allow:grant:start_process:exception');
      this.launch(record);
      return { processId: record.id, status: this.store.processes.get(record.id)!.status, next: NEXT[kind].started };
    }
    this.ask(record, task.title, same, policy, base !== workspace.rootPath);
    return { processId: record.id, status: 'asking', next: NEXT[kind].asking };
  }

  /** 相对路径的可执行文件按工作目录解析（./server.sh、tools/run.cmd）；其余照 PATH 找。 */
  private normalize(command: CheckCommand, cwd: string): CheckCommand {
    const exe = command.executable;
    const relativePath = !isAbsolute(exe) && /[\\/]/.test(exe);
    return { executable: relativePath ? resolve(cwd, exe) : exe, args: [...command.args] };
  }

  /**
   * 命令策略（和执行器的命令同一套分类）：改仓库状态的 git 命令（提交、推送、合并、改历史）有专门的卡片，不能变成一张「启动进程」的审批；
   * 碰到受保护的位置（同仓库其他工作树、git 管理目录）直接拒绝；其余按操作分类定风险（至少中），碰敏感路径或读 git 凭据的记高、只能你批。
   */
  private policy(commands: readonly CheckCommand[], cwd: string, worktree: string): Policy {
    let risk: RiskLevel = 'medium';
    let sensitive = false;
    let remote: RemoteChange | null = null;
    const same = (a: string, b: string) => isInsideReal(a, b) && isInsideReal(b, a);
    for (const command of commands) {
      const line = commandLine(command);
      // 分类时可执行文件只看名字：它是要运行的程序，不是写入目标（node.exe 的绝对路径不算「项目外写入」）；参数照常判断
      const classified = commandLine({ executable: basename(command.executable), args: command.args });
      const request: RuntimeApprovalRequest = { kind: 'command', command: classified, cwd, summary: line, nativeRequestId: '' };
      const operation = operationOf(request, worktree);
      if (isGitWrite(classified) || GIT_CHANNELS.has(operation)) {
        throw new CodedError('bad_request', `「${line}」不能交给 PalDock 当进程启动：提交、推送、合并由用户在对话里说，协调助手用 propose_commit / propose_push / propose_merge 出卡片确认；如实报告没达成`);
      }
      const hit = protectedWriteHit(request, { cwd, protectedPaths: protectedPathsOf(worktree, same), isInside: isInsideReal, resolve: (b, p) => resolve(b, p) });
      if (hit) throw new CodedError('bad_request', `「${line}」碰到了受保护的位置：${hit}。同仓库其他工作树和 git 管理数据只能经用户确认后由 PalDock 处理`);
      // git 认不得、命令名写在变量里（独立审查第 4 条）：启动进程本来就问你，风险记高
      if (gitAskOf(classified)) risk = 'high';
      if (SENSITIVE_GIT.test(line) || commandWords(line, cwd, homedir(), resolve).some((p) => isSensitiveFor(this.deps.dataRoot, p))) sensitive = true;
      if (RISK_ORDER.indexOf(classifyRisk(operation)) > RISK_ORDER.indexOf(risk)) risk = classifyRisk(operation);
      remote ??= remoteChangeOf(line);
    }
    return { risk: sensitive || remote ? 'high' : risk, sensitive, remote };
  }

  /** 记一条启动审批：kind command、grant_op start_process；风险按命令策略（至少中），碰到敏感路径的高、只能你批。 */
  private ask(record: HostedProcessRecord, goal: string, replaces: HostedProcessRecord | undefined, policy: Policy, inWorktree: boolean): void {
    const { store } = this;
    const line = commandLine(record.command);
    const { sensitive } = policy;
    const who = this.whoOf(record.role);
    const job = record.kind === 'job';
    const checkLine = record.readyCheck ? `\n就绪检查：${readyText(record.readyCheck)}` : record.resultCheck ? `\n结果检查：${resultText(record.resultCheck)}` : '';
    const change = store.runs.requestApproval({
      runId: record.runId,
      kind: 'command',
      riskLevel: policy.risk,
      // 渠道卡片只显示摘要：写清是常驻进程还是长任务（带最长时间）
      summary: job ? `启动长任务：${record.name}（最长 ${minutesText(record.maxMinutes!)}）` : `启动并保持运行：${record.name}`,
      // 目录不写在这里：审批卡的原文一节会接上 cwd（写了会出现两遍）
      detail: `${line}${checkLine}${job ? `\n最长运行：${minutesText(record.maxMinutes!)}` : ''}`,
      cwd: record.cwd,
      nativeRequestId: `${HOSTED_REQUEST}${record.id}`,
      ttlMs: this.limits.approvalTtlMs,
      sensitive,
      grantOp: 'start_process',
      // 远程变更（决定 85）不带指纹：批了也只算这一次，不记成本任务的例外
      fingerprint: policy.remote ? null : record.fingerprint,
      purpose: job
        ? `为了：${goal}。${who}要 PalDock 启动一个长任务「${record.name}」：${record.purpose}`
        : `为了：${goal}。${who}要 PalDock 启动一个一直留着的进程「${record.name}」：${record.purpose}`,
      content: {
        background: `为了：${goal}。\n${who}说：${record.purpose}`,
        change: job
          ? `${who}要 PalDock 启动一个长任务「${record.name}」：跑完就结束，最长 ${minutesText(record.maxMinutes!)}，到时还没结束会被停掉、记未达成。命令：${line}`
          : replaces
            ? `${who}要重启一直留着的进程「${record.name}」：先停掉正在运行的同一条命令，再启动一份新的。命令：${line}`
            : `${who}要 PalDock 启动一个一直留着的进程「${record.name}」（任务结束后还在运行，直到你停掉）。命令：${line}`,
        impact:
          (job
            ? `${OP_TEXT.start_process}：程序在沙箱外运行，能读写这台电脑上你能访问的文件；跑的时候${who}这一轮已经结束，不占会话、不花模型额度，跑完 PalDock 叫醒${who}看结果。脚本自己调用大模型的费用 PalDock 记不到，不在用量页里。`
            : `${OP_TEXT.start_process}：程序在沙箱外运行，能读写这台电脑上你能访问的文件；任务结束后还在运行，可以在任务群、项目页停掉，或在飞书 / Telegram 单聊里发「/stop ${record.name}」。`) +
          (inWorktree ? `它在这个任务的独立工作目录里运行：${job ? '' : '任务合并后这个目录还在、跑的仍是这里的代码；'}有它在用时清理工作树会保留这个目录。` : ''),
        askWhy: policy.remote
          ? `命令里有远程变更（${REMOTE_CHANGE_TEXT[policy.remote.kind]}），每次都要你决定，不按「本任务内同范围」记住。`
          : replaces ? '同一条命令已经在运行，替换要你确认。' : `启动${job ? '长任务' : '常驻进程'}按规则要你决定（第一次）。`,
      },
    });
    const asked = store.processes.update(record.id, record.version, 'asking', { approvalId: change.record.id });
    this.deps.publish([...change.events, ...asked.events]);
  }

  private whoOf(role: string): string {
    const profile = AgentRole.safeParse(role);
    return (profile.success && this.store.agents.getProfile(profile.data)?.displayName) || role;
  }

  /** 审批有了结论：批了就启动（要替换的先停旧的），被拒、过期、撤销都记未达成。 */
  private onDecided(approvalId: string): void {
    const record = this.store.processes.byApproval(approvalId);
    const approval = this.store.runs.getApproval(approvalId);
    if (!record || !approval || record.status !== 'asking') return;
    if (approval.status !== 'approved') return this.settle(record, 'denied', DENIED_TEXT[approval.status] ?? DENIED_TEXT.denied!);
    // 批的时候任务已经结束或在停：不再启动（撤销没赶上的那一刻）
    const task = this.store.tasks.getTask(record.taskId);
    if (!task || taskMachine.isTerminal(task.status) || task.stopRequestedAt) return this.settle(record, 'denied', DENIED_TEXT.cancelled!, approval);
    const old = record.replaces ? this.store.processes.get(record.replaces) : undefined;
    if (old && (old.status === 'running' || old.status === 'starting' || old.status === 'stopping')) {
      // 旧的确认停掉了才起新的；没停掉的不起（等批的时候你停过、没能确认的，再停一次），免得两份抢同一个端口
      this.background(
        this.stopProcess(old, 'replaced').then((stopped) => {
          const now = this.store.processes.get(record.id)!;
          if (stopped) this.launch(now, approval);
          else if (now.status === 'asking') this.settle(now, 'denied', `旧的「${old.name}」没能确认停掉，没有启动新的`, approval);
        }),
        `replace ${record.id}`,
      );
      return;
    }
    this.launch(record, approval);
  }

  /** 没启动就结束（被拒、过期、撤销）：未达成，带原因。 */
  private settle(record: HostedProcessRecord, status: 'denied', reason: string, approval?: ApprovalRecord): void {
    const events = this.store.processes.update(record.id, record.version, status, { outcome: 'unmet', outcomeText: reason, endedAt: nowIso() }).events;
    const settled = approval && this.store.runs.settleApproval(approval.id, 'failed', reason);
    this.deps.publish([...events, ...(settled?.events ?? [])]);
  }

  /** 经启动包装启动；记下包装的身份，aliveMs 后核实。起不来的直接记未达成。 */
  private launch(record: HostedProcessRecord, approval?: ApprovalRecord): void {
    if (this.stopping || record.status !== 'asking') return;
    const dir = join(this.deps.dataRoot, 'logs', 'hosted');
    const logPath = join(dir, `${record.id}.log`);
    const launchedAt = nowIso();
    let pid: number;
    try {
      mkdirSync(dir, { recursive: true });
      const plan = planSpawn(record.command, childEnv());
      pid = (this.deps.launch ?? launchHosted)({ file: plan.file, args: plan.args, verbatim: plan.verbatim, cwd: record.cwd, logPath });
      this.spawned.set(record.id, Date.now());
    } catch (error) {
      return this.finish(record, 'exited', 'unmet', `没有启动起来：${(error as Error).message}`, { logPath, launchedAt }, approval);
    }
    // 长任务起来就算在跑（跑完再判）；常驻进程存活满 aliveMs 后核实
    this.deps.publish(this.store.processes.update(record.id, record.version, record.kind === 'job' ? 'running' : 'starting', { pid, logPath, launchedAt }).events);
    this.background(this.identify(record.id), `identify ${record.id}`);
    if (record.kind === 'job') {
      this.say(this.sessionOf(record), `长任务「${record.name}」开始运行${this.taskText(record)}，最长 ${minutesText(record.maxMinutes!)}；跑完、超时被停时叫醒发起的成员看结果。脚本自己调用大模型的费用 PalDock 记不到，不在用量页里。${stopHint(record.name)}。`, record.taskId);
    }
    if (record.kind === 'service') this.later(() => this.background(this.verify(record.id), `verify ${record.id}`), this.limits.aliveMs);
    // 长任务不再核实；命令的 PID 是包装起了它之后才写的，过一会儿再记一次身份
    else this.later(() => this.background(this.identify(record.id), `identify ${record.id}`), this.limits.aliveMs);
  }

  /** 记下包装和命令的身份（PID + 创建时间）：命令的 PID 由包装写进 `<日志>.pid`。只记能证明是我们起的（见 oursIn），已经记下的不动。 */
  private async identify(id: string): Promise<void> {
    const record = this.store.processes.get(id);
    if (!record?.pid || !record.logPath) return;
    const read = async () => {
      let list = await this.ops.list(10_000);
      for (let i = 1; !list.ok && i < 3 && this.ops.exists(record.pid!); i++) list = await this.ops.list(10_000);
      return list.ok ? this.oursIn(record, list.processes) : undefined;
    };
    let ours = await read();
    // 列完以后包装才写下命令的进程号：再列一次
    if (ours && !ours.child && readHostedChildPid(record.logPath)) ours = (await read()) ?? ours;
    const { wrapper, child } = ours ?? {};
    this.store.processes.mark(id, { ...(wrapper ? { processStartedAt: wrapper.startedAt } : {}), ...(child ? { childPid: child.pid, childStartedAt: child.startedAt } : {}) });
  }

  private oursIn(record: HostedProcessRecord, processes: readonly ProcessInfo[]): Ours {
    return oursIn(record, processes, this.spawned.get(record.id));
  }

  /**
   * 存活满 aliveMs 后核实：包装写了退出码的是启动即退出（带退出码和最后几行输出）；还活着的按就绪检查等到 readyTimeoutMs，
   * 通过才算达成，没通过的还在运行但记未达成。
   */
  private async verify(id: string): Promise<void> {
    let record = this.store.processes.get(id);
    if (!record || record.status !== 'starting' || this.stopping) return;
    if (!record.childStartedAt) await this.identify(id);
    record = this.store.processes.get(id)!;
    const gone = await this.exitedOrGone(record);
    if (gone) return this.finish(record, 'exited', 'unmet', gone.text, { exitCode: gone.code, endedAt: nowIso() });
    const deadline = Date.parse(record.launchedAt!) + this.limits.readyTimeoutMs;
    while (record.readyCheck && !(await ready(record.readyCheck, record.cwd))) {
      // PalDock 在退出：不写结论，重启后再核实
      if (this.stopping) return;
      if (Date.now() >= deadline) {
        const now = this.store.processes.get(id)!;
        if (now.status !== 'starting') return;
        return this.finish(now, 'running', 'unmet', `在运行，但就绪检查 ${Math.round(this.limits.readyTimeoutMs / 1000)} 秒内没有通过（${readyText(record.readyCheck)}）`);
      }
      await new Promise<void>((r) => this.later(r, this.limits.readyPollMs));
      const now = this.store.processes.get(id)!;
      if (now.status !== 'starting') return;
      const exited = await this.exitedOrGone(now);
      if (exited) return this.finish(now, 'exited', 'unmet', exited.text, { exitCode: exited.code, endedAt: nowIso() });
    }
    const now = this.store.processes.get(id)!;
    if (now.status !== 'starting' || this.stopping) return;
    const seconds = Math.round(this.limits.aliveMs / 1000);
    this.finish(now, 'running', 'met', record.readyCheck ? `存活满 ${seconds} 秒，就绪检查通过` : `存活满 ${seconds} 秒`, { readyAt: nowIso() });
    this.say(this.sessionOf(now), `常驻进程「${now.name}」已启动并保持运行${this.taskText(now)}，目录 ${now.cwd}。PalDock 核实过：存活满 ${seconds} 秒${now.readyCheck ? '、就绪检查通过' : ''}。${stopHint(now.name)}。`, now.taskId, begunAt(now));
  }

  /** 包装写了退出码，或包装和命令都已不在（按身份核实）：返回退出码和给人看的原因。 */
  private async exitedOrGone(record: HostedProcessRecord): Promise<{ code: number | null; text: string } | undefined> {
    const readExit = () => (record.logPath ? readHostedExit(record.logPath) : undefined);
    let exit = readExit();
    if (!exit) {
      const list = await this.ops.list();
      if (!list.ok) return undefined;
      const { wrapperAround, childAround } = this.oursIn(record, list.processes);
      if (wrapperAround || childAround) return undefined;
      // 列进程之前包装可能刚写完退出码就退出了：都不在了再读一次（2026-12-03 Windows CI 上撞到过）
      exit = readExit();
    }
    const tail = record.logPath ? tailLog(record.logPath, TAIL_LINES) : '';
    const output = tail ? `。最后几行输出：\n${tail}` : '';
    return exit ? { code: exit.code, text: `启动后就退出了，退出码 ${codeText(exit)}${output}` } : { code: null, text: `启动后就不在了，退出码没记到${output}` };
  }

  /** 记结论；批准过的启动审批一并记实际结果（AU-06：决定和结果分两层）。 */
  private finish(
    record: HostedProcessRecord,
    status: 'running' | 'exited' | 'stopped' | 'stopping',
    outcome: 'met' | 'unmet',
    text: string,
    patch: Parameters<StorePort['processes']['update']>[3] = {},
    approval?: ApprovalRecord,
  ): void {
    const events = this.store.processes.update(record.id, record.version, status, { ...patch, outcome, outcomeText: text.slice(0, 4000) }).events;
    const approvalId = approval?.id ?? record.approvalId;
    const settled = approvalId ? this.store.runs.settleApproval(approvalId, outcome === 'met' ? 'succeeded' : 'failed', text) : undefined;
    this.deps.publish([...events, ...(settled?.events ?? [])]);
  }

  /** 长任务醒着跑了多久：睡着的时间不算。重启过的接不上之前睡没睡，从启动那一刻的墙上时间算起。 */
  private ran(record: HostedProcessRecord): number {
    const now = this.awakeNow();
    const from = this.launched.get(record.id) ?? now - (Date.now() - Date.parse(record.launchedAt!));
    this.launched.set(record.id, from);
    return now - from;
  }

  /** 定时看在运行的进程退出没有（包装写了退出码）；隔 aliveCheckMs 再按身份核实一次（包装不在了的写不出退出码）。 */
  private watch(): void {
    const active = this.store.processes.active();
    for (const times of [this.launched, this.spawned]) for (const id of times.keys()) if (!active.some((p) => p.id === id)) times.delete(id);
    for (const record of active) {
      if (record.status !== 'running' || !record.logPath) continue;
      this.capLog(record);
      const exit = readHostedExit(record.logPath);
      if (record.kind === 'service') {
        if (exit) this.exited(record, exit.code, `自己退出了，退出码 ${codeText(exit)}`);
      } else if (exit) this.background(this.conclude(record, exit), `conclude ${record.id}`);
      // 长任务到了最长运行时间还没结束：停掉，记未达成
      else if (this.ran(record) > record.maxMinutes! * this.limits.minuteMs) this.background(this.stopProcess(record, 'timeout'), `timeout ${record.id}`);
    }
    if (Date.now() - this.lastCheck >= this.limits.aliveCheckMs) this.background(this.checkAlive(), 'alive check');
  }

  /**
   * 按身份核实在运行的和没确认停掉的进程（定时，以及重启后马上一次）。只核实，不补杀、不拉起（规则 5，和 P4-21 重启后只核实一致）：
   * - 包装和命令都不在了：在运行的记「自己退出了」（包装写了退出码就带上），停止中的记「已停止」；认不准还在不在的，停止中的接着留着，除非电脑重启过；
   * - 包装不在、命令还在（包装被单独结束了）：仍在运行，记 wrapperGone，之后退出时记不到退出码。
   * 重启后那一次：在这次开机之前启动、现在不在了的，是电脑重启或关机带走的，合并成一条说明，不逐个提醒「自己退出了」。
   */
  private async checkAlive(restart = false): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    this.lastCheck = Date.now();
    try {
      const watched = () => this.store.processes.active().filter((p) => (p.status === 'running' || p.status === 'stopping') && !this.stops.has(p.id));
      if (watched().length === 0) return;
      const list = await this.ops.list();
      if (!list.ok || this.stopping) return;
      const booted = (this.deps.bootTime ?? (() => Date.now() - uptime() * 1000))();
      const boot = restart ? booted : 0;
      const rebooted: HostedProcessRecord[] = [];
      for (const record of watched()) {
        const { wrapperAround, childAround, gaps } = this.oursIn(record, list.processes);
        // 这次开机以前起的一定不在了：进程号对得上的也是别的程序
        const outlived = record.launchedAt !== null && Date.parse(record.launchedAt) < booted;
        if (record.status === 'stopping' && gaps.length > 0 && !outlived) continue;
        if ((wrapperAround || childAround) && !(gaps.length > 0 && outlived)) {
          if (!wrapperAround && !record.wrapperGone && record.status === 'running') this.deps.publish(this.store.processes.update(record.id, record.version, 'running', { wrapperGone: true }).events);
          continue;
        }
        const exit = record.logPath ? readHostedExit(record.logPath) : undefined;
        if (record.status === 'running' && record.launchedAt && Date.parse(record.launchedAt) < boot) {
          if (record.kind === 'job') this.finish(record, 'exited', 'unmet', '电脑重启或关机后不在了，没有跑完', { exitCode: exit?.code ?? null, endedAt: nowIso() });
          else this.exited(record, exit?.code ?? null, '电脑重启或关机后不在了', false);
          rebooted.push(record);
        } else if (record.status === 'running' && record.kind === 'job') this.background(this.conclude(record, exit), `conclude ${record.id}`);
        else if (record.status === 'running') this.exited(record, exit?.code ?? null, exit ? `自己退出了，退出码 ${codeText(exit)}` : '已经不在了，退出码没记到（启动包装也不在了）');
        else this.deps.publish(this.store.processes.update(record.id, record.version, 'stopped', { endedAt: nowIso(), ...(exit ? { exitCode: exit.code } : {}), outcomeText: '之后核实已经停掉了' }).events);
      }
      for (const [sessionId, list] of this.bySession(rebooted)) {
        this.say(sessionId, `电脑重启或关机后，这些托管的进程不在了，PalDock 不会自动重新启动（要用时让助手再启动）：\n${list.map((p) => `- 「${p.name}」${this.taskText(p)}`).join('\n')}`, null, newest(list));
      }
      for (const p of rebooted) this.store.processes.mark(p.id, { notifiedAt: nowIso() });
    } finally {
      this.checking = false;
    }
  }

  /**
   * 在运行的进程自己退出了（规则 3）：记退出码，不自动重启；在发起任务的对话和任务群里提醒一次（notify 为假时由调用方合并着说）。
   * 只改进程自己的结论，不回头改已经判完的任务。
   */
  private exited(record: HostedProcessRecord, code: number | null, text: string, notify = true): void {
    this.deps.publish(this.store.processes.update(record.id, record.version, 'exited', { exitCode: code, endedAt: nowIso(), outcome: 'unmet', outcomeText: text }).events);
    if (record.notifiedAt || !notify) return;
    const tail = record.logPath ? tailLog(record.logPath, TAIL_LINES) : '';
    const body = `常驻进程「${record.name}」${text}${this.taskText(record)}。PalDock 不会自动重启它，要用时让助手再启动。${tail ? `\n最后几行输出：\n${tail}` : ''}`;
    this.say(this.sessionOf(record), body, record.taskId, begunAt(record));
    this.store.processes.mark(record.id, { notifiedAt: nowIso() });
  }

  /**
   * 日志到了 logWarnBytes（都不停进程）：常驻进程的删掉旧的、只留最近 logKeepBytes，第一次说一声，以后到了照删不再说（P6-04）；
   * 删不掉的照旧提醒一次、说清没删成，以后每次看到再试；
   * 长任务的整份输出要交给发起的成员看，不删，提醒你一次。
   */
  private capLog(record: HostedProcessRecord): void {
    if (!record.logPath || (record.logWarnedAt && record.kind === 'job')) return;
    let size: number;
    try {
      size = statSync(record.logPath).size;
    } catch {
      return;
    }
    if (size < this.limits.logWarnBytes) return;
    const did = record.kind === 'job' ? 'job' : this.trimLog(record) ? 'trimmed' : 'stuck';
    if (record.logWarnedAt) return;
    const what = {
      job: '还在涨。PalDock 不会停它、也不截断日志；不需要了就停掉',
      trimmed: `PalDock 删掉了旧的，只留最近 ${megabytes(this.limits.logKeepBytes)}；以后每次到 ${megabytes(this.limits.logWarnBytes)} 都这样，不再说。进程照常在跑，不需要了就停掉`,
      stuck: '还在涨。PalDock 想删掉旧的，没删成（可能被别的程序占着），会接着试；不需要了就停掉',
    }[did];
    this.say(this.sessionOf(record), `${KIND_TEXT[record.kind]}「${record.name}」的输出日志已经 ${megabytes(size)}${this.taskText(record)}，${what}。${stopHint(record.name)}。`, record.taskId, begunAt(record));
    this.store.processes.mark(record.id, { logWarnedAt: nowIso() });
  }

  /** 截一次；截不动（比如被别的程序占着）的下次看到再试，日志里只记第一次。 */
  private trimLog(record: HostedProcessRecord): boolean {
    try {
      return trimLog(record.logPath!, this.limits.logKeepBytes, `[PalDock 在 ${nowIso()} 删掉了更早的输出，只留最近 ${megabytes(this.limits.logKeepBytes)}]`);
    } catch (error) {
      if (!this.untrimmed.has(record.id)) this.deps.log(`trim hosted log ${record.id}: ${(error as Error).message}`);
      this.untrimmed.add(record.id);
      return false;
    }
  }

  /** 任务完成或失败时还在运行的进程：在发起任务的对话里点名一次，写清在哪停。 */
  private nameStillRunning(taskId: string): void {
    const live = this.store.processes.ofTask(taskId).filter((p) => p.status === 'starting' || p.status === 'running' || p.status === 'stopping');
    if (live.length === 0) return;
    const task = this.store.tasks.getTask(taskId);
    const lines = live.map((p) => `- 「${p.name}」（${KIND_TEXT[p.kind]}，目录 ${p.cwd}）：${stopHint(p.name)}`);
    this.say(this.sessionOf(live[0]!), `任务「${task?.title ?? taskId}」结束了，它启动的这些进程还在运行：\n${lines.join('\n')}`, taskId, newest(live));
  }

  /**
   * 你在桌面或飞书 / Telegram 上停一个进程：在运行、启动中、没确认停掉的都能停（再停一次）；按进程树核实。
   * 返回停后的记录；停不掉的留在「停止中」，写着原因。
   */
  async stopByUser(id: string): Promise<HostedProcessRecord> {
    const record = this.store.processes.get(id);
    if (!record) throw new CodedError('not_found', '这个进程的记录不在了');
    if (record.status !== 'starting' && record.status !== 'running' && record.status !== 'stopping') throw new CodedError('conflict', `「${record.name}」已经不在运行了`);
    await this.stopProcess(record, 'user');
    return this.store.processes.get(id)!;
  }

  /** 启动时列一次「上次退出 PalDock 时停掉了这些」（规则 4），按发起任务的对话分组；不自动拉起。 */
  private reportQuit(): void {
    const rows = this.store.processes.quitUnreported();
    for (const [sessionId, list] of this.bySession(rows)) {
      const lines = list.map((p) => `- 「${p.name}」：${p.status === 'stopped' ? '已停止' : `${p.outcomeText ?? '没能确认停掉'}；可以在项目页再停一次`}`);
      this.say(sessionId, `上次退出 PalDock 时停掉了这些常驻进程，没有自动重新启动（要用时让助手再启动）：\n${lines.join('\n')}`, null, newest(list));
    }
    for (const p of rows) this.store.processes.mark(p.id, { reportedAt: nowIso() });
  }

  /** 按发起任务的对话分组（合并着说的那几种）。 */
  private bySession(rows: readonly HostedProcessRecord[]): Map<string, HostedProcessRecord[]> {
    const groups = new Map<string, HostedProcessRecord[]>();
    for (const p of rows) {
      const sessionId = this.sessionOf(p);
      groups.set(sessionId, [...(groups.get(sessionId) ?? []), p]);
    }
    return groups;
  }

  private taskText(record: HostedProcessRecord): string {
    const task = this.store.tasks.getTask(record.taskId);
    return task ? `（任务「${task.title}」启动的）` : '';
  }

  /** 发起这个任务的对话；没有（直接建的任务、对话删了）就用项目的落点会话。 */
  private sessionOf(record: HostedProcessRecord): string {
    return (originSession(this.store, record.taskId) ?? landingSession(this.store, record.workspaceId, (events) => this.deps.publish(events))).sessionId;
  }

  /**
   * 宿主写进对话的一句话；带任务的也记到任务上，任务群里看得到。
   * since 是说的那几个进程启动（没启动的按提出）的时刻：从备份恢复之前就有的（P6-02）只留在对话里，不带来源，渠道就不转发。
   */
  private say(sessionId: string, text: string, taskId: string | null = null, since: string | null = null): void {
    const source = since !== null && beforeRestore(this.store, since) ? null : HOST_SOURCE;
    this.deps.publish(this.store.messages.append(sessionId, 'system', text, null, null, source, 'paldock', taskId).events);
  }

  /** 停掉一个进程（同一个正在停的不重复停）：按包装和命令的身份往下找整棵树，从叶子到根逐个结束并核实。确认停掉返回 true。 */
  stopProcess(record: HostedProcessRecord, reason: string): Promise<boolean> {
    const running = this.stops.get(record.id);
    if (running) return running;
    const work = this.stopTree(record.id, reason).finally(() => this.stops.delete(record.id));
    this.stops.set(record.id, work);
    return work;
  }

  /**
   * 没确认停掉的（列不出进程、补杀后还在）留在 stopping，写上「没能确认停掉」和原因，endedAt 记这次停的时间（叫停回执据此知道停过了）；
   * 之后定时核实到它不在了再记「已停止」，也可以再停一次。
   */
  private async stopTree(id: string, reason: string): Promise<boolean> {
    const record = this.store.processes.get(id)!;
    if (record.status !== 'starting' && record.status !== 'running' && record.status !== 'stopping') return record.status !== 'asking';
    this.deps.publish(this.store.processes.update(record.id, record.version, 'stopping', { stopReason: reason, endedAt: null }).events);
    const verdict = await this.killTree(record);
    const current = this.store.processes.get(record.id)!;
    const exit = record.logPath ? readHostedExit(record.logPath) : undefined;
    const stopped = verdict.state === 'exited';
    const stuck = stopped ? undefined : `没能确认停掉${verdict.note ? `：${verdict.note}` : ''}`;
    // 长任务被停掉就是没跑完：记未达成（超时、你停的、叫停、退出 PalDock），停不掉的也一样
    const job = record.kind === 'job' ? `${jobStopText(record, reason)}${stuck ? `；${stuck}` : ''}` : undefined;
    const patch = { endedAt: nowIso(), ...(exit ? { exitCode: exit.code } : {}) };
    if (job) this.finish(current, stopped ? 'stopped' : 'stopping', 'unmet', job, patch);
    else this.deps.publish(this.store.processes.update(current.id, current.version, stopped ? 'stopped' : 'stopping', { ...patch, ...(stuck ? { outcomeText: stuck } : {}) }).events);
    return stopped;
  }

  /**
   * 结束整棵树并核实。只动能证明是我们起的；列不出进程、或者有认不准的，记成缺口，结论就是没能确认停掉。
   * 停在刚启动那一刻：列的时候命令还没起来，结束包装之前它起来了，没算进树里，就再来一遍。
   */
  private async killTree(record: HostedProcessRecord, again = true): Promise<ExitVerdict> {
    let list = await this.ops.list();
    if (!list.ok) list = await this.ops.list();
    if (!list.ok) return verdictOf({ members: [], gaps: [{ kind: list.reason, detail: `${GAP_LABEL[list.reason]}（${list.detail}）` }] }, null, 0);
    const { wrapper, child, gaps } = this.oursIn(record, list.processes);
    const members = [wrapper, child].filter((p) => p !== undefined);
    const { tree, verdict } = await verifyAndKill(this.ops, { members, gaps }, { deadline: 0, pollMs: 300, rounds: 3, roundWaitMs: 3_000 });
    if (verdict.state !== 'exited') return verdict;
    const late = record.logPath && !readHostedExit(record.logPath) ? readHostedChildPid(record.logPath) : undefined;
    if (again && late && !tree.members.some((m) => m.pid === late) && this.ops.exists(late)) return this.killTree(record, false);
    return verdict;
  }

  /**
   * 长任务结束了（包装写了退出码，或包装和命令都不在了）：退出码为 0 且结果检查通过才算完成；
   * 非 0、包装不在了记不到退出码的都是未达成，带退出码和最后一段输出。结论由调度器交给发起的成员（叫醒一次）。
   */
  private async conclude(record: HostedProcessRecord, exit: HostedExit | undefined): Promise<void> {
    if (this.concluding.has(record.id)) return;
    this.concluding.add(record.id);
    try {
      const tail = record.logPath ? tailLog(record.logPath, TAIL_LINES) : '';
      const output = tail ? `。最后几行输出：\n${tail}` : '';
      let outcome: 'met' | 'unmet' = 'unmet';
      let text: string;
      if (!exit) text = `${record.wrapperGone ? '启动包装中途不在了' : '启动包装和命令都不在了'}，退出码没记到，不能算完成${output}`;
      else if (exit.code !== 0) text = `退出码 ${codeText(exit)}，没有跑完${output}`;
      else if (!record.resultCheck) [outcome, text] = ['met', '跑完了，退出码 0'];
      else if (await resultPassed(record.resultCheck, record.cwd)) [outcome, text] = ['met', `跑完了，退出码 0，结果检查通过（${resultText(record.resultCheck)}）`];
      else text = `退出码 0，但结果检查没通过（${resultText(record.resultCheck)}）${output}`;
      const current = this.store.processes.get(record.id)!;
      if (current.status !== 'running' || this.stopping) return;
      this.finish(current, 'exited', outcome, text, { exitCode: exit?.code ?? null, endedAt: nowIso() });
    } finally {
      this.concluding.delete(record.id);
    }
  }

  /** 不等结果的异步步骤：出错只记日志（版本冲突说明别处已经改了它），不让服务崩掉。 */
  private background(work: Promise<unknown>, label: string): void {
    work.catch((error: unknown) => this.deps.log(`hosted ${label} failed: ${(error as Error).message}`));
  }

  private later(fn: () => void, ms: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    this.timers.add(timer);
  }
}

const JOB_WAIT = '这一轮到此结束：照常交接（submit_result 可以不调），不要等它、不要轮询日志；它跑完、超时被停或没被批准时，PalDock 会叫醒你一次，交给你退出码、输出末尾和结果文件位置。';
const NEXT: Record<HostedKind, { started: string; asking: string }> = {
  service: {
    started: 'PalDock 已按本任务里批过的同一范围启动它，正在核实（存活满 10 秒、就绪检查通过才算达成）。这一轮照常交接，达成与否以 PalDock 的核实为准，不要自己再启动一份。',
    asking: '已提交给用户批准；批了由 PalDock 启动并核实（存活满 10 秒、就绪检查通过才算达成）。这一轮照常交接，达成与否以 PalDock 的核实为准，不要自己再启动一份。',
  },
  job: {
    started: `PalDock 已按本任务里批过的同一范围启动它（退出码为 0 且结果检查通过才算完成）。${JOB_WAIT}`,
    asking: `已提交给用户批准；批了由 PalDock 启动（退出码为 0 且结果检查通过才算完成）。${JOB_WAIT}`,
  },
};

const begunAt = (p: HostedProcessRecord) => p.launchedAt ?? p.createdAt;
/** 几个进程里最晚的那个是什么时候启动的。 */
const newest = (list: readonly HostedProcessRecord[]) => list.map(begunAt).reduce((a, b) => (a > b ? a : b));
const nowIso = () => new Date().toISOString();

/** 退出码给人看的写法：没有退出码时写信号或启动错误。 */
const codeText = (exit: HostedExit): string => (exit.code === null ? `没有（${exit.signal ?? exit.error ?? '未知'}）` : String(exit.code));

/** 一条记录的包装和命令，在进程表里对出来的样子。 */
interface Ours {
  /** 能证明是我们起的、还在的。只有这两个（和它们的后代）可以结束。 */
  wrapper?: TrackedProcess;
  child?: TrackedProcess;
  /** 还在，或者那个进程号上有进程、认不准是不是它：都不能说「不在了」。 */
  wrapperAround: boolean;
  childAround: boolean;
  /** 认不准的地方，给人看。 */
  gaps: TreeGap[];
}

/** 列出来的启动时间最多比真的早这么多：macOS、Linux 只精确到秒，开机时刻也按整秒算。 */
const START_ROUNDING_MS = 3_000;
/** Windows 上文件时间和进程启动时间按时钟节拍走，各差十几毫秒：刚起来就写下的，写下的时间可能显得更早。 */
const CLOCK_TICK_MS = 100;

/**
 * 在进程表里找一条记录的包装和命令。记下过身份的按身份（PID + 创建时间）。没记下的不能只看进程号（会被别的程序复用），
 * 要启动时间落在「准备启动」到「进程号确实在我们手里」之间：拿到包装的进程号那一刻、包装写下命令的进程号那一刻，
 * 那个号是我们的；在那之前就启动、现在还占着这个号的，只能是同一个。对不上的记缺口，不当成我们的，也不当成不在了。
 * 包装写了退出码：命令已经退出，包装跟着就退，没记下身份的不用再找。
 */
function oursIn(record: HostedProcessRecord, processes: readonly ProcessInfo[], spawnedAt: number | undefined): Ours {
  const ended = !!record.logPath && readHostedExit(record.logPath) !== undefined;
  const writtenAt = record.logPath ? hostedChildPidAt(record.logPath) : undefined;
  const from = record.launchedAt ? Date.parse(record.launchedAt) - START_ROUNDING_MS : NaN;
  const look = (pid: number | null | undefined, startedAt: string | null, heldAt: number | undefined, name: string): { ours?: TrackedProcess; unsure?: ProcessInfo } => {
    if (!pid) return {};
    const found = startedAt ? findSame({ pid, startedAt }, processes) : ended ? undefined : processes.find((p) => p.pid === pid);
    if (!found) return {};
    const at = found.startedAt ? Date.parse(found.startedAt) : NaN;
    if (!startedAt && !(heldAt !== undefined && at >= from && at <= heldAt + CLOCK_TICK_MS)) return { unsure: found };
    return { ours: { pid, ppid: found.ppid, name, startedAt: found.startedAt! } };
  };
  const wrapper = look(record.pid, record.processStartedAt, spawnedAt ?? writtenAt, '启动包装');
  const childPid = record.childStartedAt ? record.childPid : record.logPath ? readHostedChildPid(record.logPath) : undefined;
  const child = look(childPid, record.childStartedAt, writtenAt, basename(record.command.executable));
  const gaps: TreeGap[] = [];
  const unsure = (p: ProcessInfo) => gaps.push({ kind: 'root_unknown', detail: `${p.name}（PID ${p.pid}）认不准是不是 PalDock 启动的，没有动它` });
  if (wrapper.unsure) unsure(wrapper.unsure);
  // 包装还在的话，命令是它的子进程，跟着它找得到
  if (child.unsure && child.unsure.ppid !== wrapper.ours?.pid) unsure(child.unsure);
  if (!childPid && !wrapper.ours && !wrapper.unsure && !ended) gaps.push({ kind: 'root_unknown', detail: '命令的进程号没记下，不知道它还在不在' });
  return {
    ...(wrapper.ours ? { wrapper: wrapper.ours } : {}),
    ...(child.ours ? { child: child.ours } : {}),
    wrapperAround: !!(wrapper.ours ?? wrapper.unsure),
    childAround: !!(child.ours ?? child.unsure),
    gaps,
  };
}

/** 结果检查：文件存在（相对工作目录），或检查命令退出码为 0（最多 5 分钟）。 */
async function resultPassed(check: ResultCheck, cwd: string): Promise<boolean> {
  if ('file' in check) return existsSync(resolve(cwd, check.file));
  return (await runCheck(check.command, { cwd, timeoutMs: 5 * 60_000, maxOutputBytes: 16 * 1024 })).status === 'passed';
}

const JOB_STOP: Record<string, string> = {
  user: '你停掉了它，没有跑完',
  task_cancelled: '任务叫停，一并停掉了，没有跑完',
  quit: '退出 PalDock 时停掉了，没有跑完',
};

function jobStopText(record: HostedProcessRecord, reason: string): string {
  return reason === 'timeout' ? `超过最长运行时间 ${minutesText(record.maxMinutes!)}，PalDock 停掉了它，没有跑完` : (JOB_STOP[reason] ?? '被停掉了，没有跑完');
}

function resultText(check: ResultCheck): string {
  return 'file' in check ? `跑完后文件 ${check.file} 存在` : `跑完后 ${commandLine(check.command)} 退出码为 0`;
}

const minutesText = (minutes: number): string => (minutes % 60 === 0 ? `${minutes / 60} 小时` : minutes > 60 ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟` : `${minutes} 分钟`);

function readyText(check: ReadyCheck): string {
  return 'port' in check ? `本机端口 ${check.port} 能连上` : `${commandLine(check.command)} 退出码为 0`;
}

/** 就绪检查一次：端口能连上，或检查命令退出码为 0（最多 30 秒）。 */
async function ready(check: ReadyCheck, cwd: string): Promise<boolean> {
  if ('port' in check) return (await connects('127.0.0.1', check.port)) || connects('::1', check.port);
  const outcome = await runCheck(check.command, { cwd, timeoutMs: 30_000, maxOutputBytes: 16 * 1024 });
  return outcome.status === 'passed';
}

/** 本机端口能不能连上（开发服务器常常只听 IPv6 的 ::1，两个都试）。 */
function connects(host: string, port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = createConnection({ host, port });
    const end = (ok: boolean) => {
      socket.destroy();
      done(ok);
    };
    socket.setTimeout(2_000, () => end(false));
    socket.once('connect', () => end(true));
    socket.once('error', () => end(false));
  });
}
