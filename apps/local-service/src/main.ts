import { join } from 'node:path';
import { ParentToService, ServiceExitCode, type ServiceToParent } from '@paldock/contracts';
import { dailyLog } from '@paldock/platform';
import { DataDamagedError, restoreUndone, unopenedRestoreAt } from '@paldock/storage-sqlite';
import { LocalService } from './service.js';
import { failureText, startFailure } from './start-failure.js';

/**
 * 子进程入口。优先用 Electron utilityProcess 的 parentPort，
 * 退化到 child_process.fork（ELECTRON_RUN_AS_NODE）时用 process.send。
 */
interface ParentPort {
  on(event: 'message', listener: (message: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;

function post(message: ServiceToParent): void {
  if (parentPort) parentPort.postMessage(message);
  else process.send?.(message);
}

function onParentMessage(listener: (message: unknown) => void): void {
  if (parentPort) parentPort.on('message', (event) => listener(event.data));
  else process.on('message', listener);
}

// 日志只写事件类型与结果，不含令牌、路径以外的用户数据。
// 打到输出，收到 init（知道数据目录）后另外落盘到 <数据目录>/logs/service-日期.log，保留 14 天：
// 装好的版本里服务的输出不落盘，2026-12-04 他电脑上出问题时没有任何记录可查
let toFile: ((message: string) => void) | undefined;
const log = (message: string) => {
  console.log(`[local-service] ${message}`);
  toFile?.(message);
};

const stack = (error: unknown) => (error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error));
// 没接住的异常：堆栈写进日志，再按出错退出（原来也是崩，宿主照常按重启策略处理）
process.on('uncaughtException', (error) => {
  log(`uncaughtException: ${stack(error)}`);
  process.exit(ServiceExitCode.error);
});
// 没接住的 promise 拒绝：只记堆栈，不退出。utilityProcess 里原来就只打一行警告接着跑（Electron 45.2.3 实跑确认，
// docs/phases/admin-ux/findings.md），这里改成退出会让一处次要的拒绝变成反复重启、撞上重启上限
process.on('unhandledRejection', (reason) => log(`unhandledRejection: ${stack(reason)}`));

/**
 * 跑着的时候发现库坏了：马上退出，不走正常收尾（收尾还要写库，越写越坏）。没提交的由 SQLite 退回；
 * 锁文件留着，下次启动会从头查一遍，查出来照样停。执行器和崩溃时一样：管道一断自己退出。
 */
function stopDamaged(error: unknown): void {
  log(`database damaged: ${stack(error)}`);
  const found = error instanceof DataDamagedError ? error : new DataDamagedError('unchecked', error);
  const { reason, exitCode } = startFailure(found);
  post({ type: 'fatal', reason, message: found.message });
  process.exit(exitCode);
}

let service: LocalService | undefined;
// 服务启动完成前收到的桌面状态先记下，启动后补上
let presence: { locked: boolean; idle: boolean; busy?: boolean } | undefined;

// 以 child_process.fork 启动时，父进程没了（被强杀、崩溃）IPC 通道会断开：这时正常收尾并退出，
// 不留下没人管的服务和执行器子进程（P3-11 实测发现）。utilityProcess 随宿主一起结束，不走这里。
process.on('disconnect', () => {
  void (async () => {
    log('parent disconnected, shutting down');
    await service?.stop().catch(() => {});
    process.exit(ServiceExitCode.ok);
  })();
});

onParentMessage(async (raw) => {
  const parsed = ParentToService.safeParse(raw);
  if (!parsed.success) return log('ignored invalid parent message');
  const message = parsed.data;

  if (message.type === 'presence') {
    presence = { locked: message.locked, idle: message.idle, ...(message.busy !== undefined ? { busy: message.busy } : {}) };
    return service?.setPresence(presence);
  }
  if (message.type === 'shown') return service?.noteShown(message.matterKey);
  if (message.type === 'shutdown') {
    // 正常退出也留一行（查「它怎么没了」时分得清是正常退出还是被强杀、崩溃）
    const startedAt = Date.now();
    log('shutdown requested by desktop');
    await service?.stop();
    log(`stopped cleanly after ${Date.now() - startedAt} ms`);
    process.exit(ServiceExitCode.ok);
  }
  if (message.type === 'session_end') {
    log('session ending, closing database');
    try {
      service?.closeNow();
    } catch (error) {
      // 没关成就留着锁，下次启动按没正常退出从头查
      log(`close failed: ${stack(error)}`);
    }
    process.exit(ServiceExitCode.ok);
  }
  if (message.type === 'init' && !service) {
    toFile ??= dailyLog(join(message.dataRoot, 'logs'), 'service');
    log(`starting (pid ${process.pid})`);
    try {
      service = await LocalService.start({ ...message, log, onJobs: (running) => post({ type: 'jobs', running }), onChecking: () => post({ type: 'checking' }), onDamaged: stopDamaged });
      if (presence) service.setPresence(presence);
      post({ type: 'ready', interruptedRuns: service.interruptedRuns, ...(restoreUndone(message.dataRoot) ? { restoreUndone: true } : {}) });
    } catch (error) {
      const { reason, exitCode } = startFailure(error);
      log(`start failed (${reason}): ${stack(error)}`);
      if (error instanceof Error && error.cause) log(`caused by: ${stack(error.cause)}`);
      post({ type: 'fatal', reason, message: failureText(error, unopenedRestoreAt(message.dataRoot) !== null) });
      process.exit(exitCode);
    }
  }
});
