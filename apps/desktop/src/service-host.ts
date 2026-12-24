import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, utilityProcess, type UtilityProcess } from 'electron';
import { EVAL_GROUPS, ServiceToParent, type DataRepair, type DataRestore, type EvalGroup, type ParentToService } from '@paldock/contracts';
import { createIpcPath, createToken } from '@paldock/platform';
import { memoryRuntimeDir } from './memory-runtime.js';
import type { Presence } from './presence.js';
import { RestartPolicy, SHUTDOWN_GRACE_MS, type RestartDecision } from './restart-policy.js';

export type HostStatus =
  /** checking：正在从头检查数据库，已经超过 1 秒。 */
  | { state: 'starting'; checking?: true; rebuilding?: boolean; restoring?: boolean }
  /** restoreUndone：上次的恢复没做完，已经换回原来的，要告诉他一次。 */
  | { state: 'ready'; ipcPath: string; token: string; interruptedRuns: number; restoreUndone?: boolean | undefined }
  | { state: 'restarting'; inMs: number }
  | { state: 'stopped'; reason: Extract<RestartDecision, { action: 'stop' }>['reason'] | 'fatal'; message?: string };

/** 只在第一次启动带的，自动重启不带。 */
export interface FirstStart {
  /** 恢复页上他点的那一步。 */
  repair?: DataRepair | undefined;
  /** 他选来恢复的那份备份。 */
  restore?: DataRestore | undefined;
  /** 从头查一遍数据库。 */
  check?: boolean | undefined;
  /** 没起来就停下，不自动重启：点的那一步、换过去试的文件夹。 */
  once?: boolean | undefined;
}

/** 检查数据库超过这么久才在窗口上写：一般几百毫秒，闪一下反而吓人。 */
const CHECKING_AFTER_MS = 1000;

const SERVICE_ENTRY = fileURLToPath(import.meta.resolve('@paldock/local-service'));

/** 评估中的协调助手改动（research-task-analysis.md 2.5）：只在没打包的开发构建里认这个环境变量，装好的 PalDock 一直是关的。 */
const coordinatorEval = (): boolean => !app.isPackaged && process.env.PALDOCK_COORDINATOR_EVAL === '1';

/** 按组开的评估开关（逗号分隔的组名，认不出的忽略）：同样只在没打包的开发构建里认，装好的 PalDock 只开代码里定的那几组。 */
const evalGroups = (): EvalGroup[] =>
  app.isPackaged ? [] : (process.env.PALDOCK_EVAL_GROUPS ?? '').split(',').map((g) => g.trim()).filter((g): g is EvalGroup => (EVAL_GROUPS as readonly string[]).includes(g));

/**
 * 在 utilityProcess 中启动并看护本地服务。每次启动生成新的管道名和令牌，
 * 令牌只经 postMessage 下发；服务崩溃后按 RestartPolicy 重启。
 */
export class ServiceHost {
  private child: UtilityProcess | undefined;
  private readonly policy = new RestartPolicy();
  private first: FirstStart | undefined;
  /** 这次启动没起来就停下；起来以后照常重启。 */
  private once = false;
  private stopping = false;
  /** 这次启动失败时服务说的原因：退出后的状态还要带上，不然只剩一个代号。 */
  private fatal: string | undefined;
  private restartTimer: NodeJS.Timeout | undefined;
  private checkingTimer: NodeJS.Timeout | undefined;
  private presence: Presence | undefined;

  constructor(
    private readonly dataRoot: string,
    private readonly onStatus: (status: HostStatus) => void,
    /** 在跑的长任务数变了（AU-14）。服务退出时归零。 */
    private readonly onJobs: (running: number) => void = () => {},
    /** openedBefore：桌面记着这个目录成功打开过；oldCopy：第一次打开这份数据时他说是旧备份。 */
    private readonly data: { openedBefore?: boolean; oldCopy?: boolean | undefined; first?: FirstStart; log?: (message: string) => void } = {},
  ) {
    this.first = data.first;
  }

  start(): void {
    if (this.stopping) return;
    const ipcPath = createIpcPath(this.dataRoot);
    const token = createToken();
    this.fatal = undefined;
    const { repair, restore, check, once = false } = this.first ?? {};
    this.first = undefined;
    this.once = once;
    const rebuilding = repair?.kind === 'rebuild_index';
    const restoring = restore !== undefined;
    this.onStatus({ state: 'starting', rebuilding, restoring });

    const child = utilityProcess.fork(SERVICE_ENTRY, [], { serviceName: 'PalDock Local Service', stdio: 'inherit' });
    this.child = child;
    child.on('spawn', () => {
      const memory = memoryRuntimeDir({ platform: process.platform, packaged: app.isPackaged, resourcesPath: process.resourcesPath, env: process.env });
      this.post({ type: 'init', dataRoot: this.dataRoot, ipcPath, token, coordinatorEval: coordinatorEval(), evalGroups: evalGroups(), memoryRuntimeDir: memory, desktopSettingsPath: join(app.getPath('userData'), 'desktop-settings.json'), restoreGuardPath: join(app.getPath('userData'), 'restore-guard.json'), openedBefore: this.data.openedBefore, oldCopy: this.data.oldCopy, repair, restore, check });
      // 服务重启后补发当前桌面状态
      if (this.presence) this.post({ type: 'presence', ...this.presence });
    });
    child.on('message', (raw: unknown) => {
      const message = ServiceToParent.safeParse(raw);
      if (!message.success) return;
      if (message.data.type === 'checking') {
        // 恢复时会来两次（查备份、再查换好的），只留一个
        clearTimeout(this.checkingTimer);
        this.checkingTimer = setTimeout(() => this.onStatus({ state: 'starting', checking: true, rebuilding, restoring }), CHECKING_AFTER_MS);
        return;
      }
      clearTimeout(this.checkingTimer);
      if (message.data.type === 'ready') {
        this.once = false;
        this.onStatus({ state: 'ready', ipcPath, token, interruptedRuns: message.data.interruptedRuns, restoreUndone: message.data.restoreUndone });
      } else if (message.data.type === 'jobs') {
        this.onJobs(message.data.running);
      } else {
        this.fatal = message.data.message;
        this.onStatus({ state: 'stopped', reason: 'fatal', message: this.fatal });
      }
    });
    child.on('exit', (code) => this.onExit(code));
  }

  private onExit(code: number): void {
    this.child = undefined;
    clearTimeout(this.checkingTimer);
    this.onJobs(0);
    const decision = this.policy.onExit(code, Date.now(), this.stopping, this.once);
    if (!this.stopping) this.data.log?.(`local service exited unexpectedly: code ${code}, ${decision.action}`);
    if (this.stopping) return;
    if (decision.action === 'stop') {
      return this.onStatus({ state: 'stopped', reason: decision.reason, ...(this.fatal ? { message: this.fatal } : {}) });
    }
    this.onStatus({ state: 'restarting', inMs: decision.delayMs });
    this.restartTimer = setTimeout(() => this.start(), decision.delayMs);
  }

  private post(message: ParentToService): void {
    this.child?.postMessage(message);
  }

  /** 桌面状态变化（锁屏、空闲）：转给服务，用于审批升级。 */
  setPresence(presence: Presence): void {
    this.presence = presence;
    this.post({ type: 'presence', ...presence });
  }

  /** 普通消息真的弹到眼前了（桌宠气泡或系统通知，没锁屏）：回报给服务算进每日上限（P5 第四片）。 */
  reportShown(matterKey: string): void {
    this.post({ type: 'shown', matterKey });
  }

  /** 正常退出：通知服务收尾（Run 置为 interrupted 并落库），最多等 35 秒后强制结束。 */
  stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    const child = this.child;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => child.kill(), SHUTDOWN_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      this.post({ type: 'shutdown' });
    });
  }

  /** 系统在关机、注销：让服务马上把库关好退出。不等，也不再重启。返回有没有服务要等。 */
  endSession(): boolean {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    this.post({ type: 'session_end' });
    return this.child !== undefined;
  }

  /** 仅供手动验证崩溃恢复：模拟服务崩溃。 */
  crashForTesting(): void {
    this.child?.kill();
  }
}
