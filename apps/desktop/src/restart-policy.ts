import { ServiceExitCode } from '@paldock/contracts';

/** 初始值来自参考项目（ADR 0002），均可配置。 */
export const RESTART_DELAY_MS = 3_000;
export const CRASH_WINDOW_MS = 5 * 60 * 1000;
export const MAX_CRASHES_IN_WINDOW = 5;
export const SHUTDOWN_GRACE_MS = 35_000;

/** 重启也没用的退出码：停下，把原因告诉用户。 */
const NO_RESTART = {
  [ServiceExitCode.locked]: 'data_root_locked',
  [ServiceExitCode.newerData]: 'newer_data',
  [ServiceExitCode.upgradeFailed]: 'upgrade_failed',
  [ServiceExitCode.damaged]: 'damaged',
  [ServiceExitCode.dataMissing]: 'data_missing',
  [ServiceExitCode.indexDamaged]: 'index_damaged',
  [ServiceExitCode.damageSuspected]: 'damage_suspected',
  [ServiceExitCode.restoreUnreadable]: 'restore_unreadable',
} as const;
type NoRestartReason = (typeof NO_RESTART)[keyof typeof NO_RESTART];

export type RestartDecision =
  | { action: 'restart'; delayMs: number }
  | { action: 'stop'; reason: 'normal_exit' | NoRestartReason | 'too_many_crashes' | 'action_failed' };

/**
 * 服务退出后的处理：只有主进程主动要求的退出算正常；数据根被锁、库比程序新、升级数据没成功、库坏了、库不见了不重启；
 * 其余固定等待 3 秒重启，5 分钟内崩溃超过 5 次则停止并提示用户。
 * once：恢复页上点的那一步、换过去试的文件夹。没起来就停下说原因，自动重启不会再做那一步，只会让原因一闪而过。
 * 退出码 0 不能当作正常：Windows 上被外部结束的 utilityProcess 退出码也是 0（P0-04 实测）。
 */
export class RestartPolicy {
  private crashes: number[] = [];

  onExit(code: number | null, nowMs: number, requested: boolean, once = false): RestartDecision {
    if (requested) return { action: 'stop', reason: 'normal_exit' };
    const reason = (NO_RESTART as Record<number, NoRestartReason | undefined>)[code ?? -1];
    if (reason) return { action: 'stop', reason };
    if (once) return { action: 'stop', reason: 'action_failed' };
    this.crashes = [...this.crashes.filter((t) => nowMs - t < CRASH_WINDOW_MS), nowMs];
    return this.crashes.length > MAX_CRASHES_IN_WINDOW
      ? { action: 'stop', reason: 'too_many_crashes' }
      : { action: 'restart', delayMs: RESTART_DELAY_MS };
  }
}
