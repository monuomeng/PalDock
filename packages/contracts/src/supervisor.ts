import { z } from 'zod';

/**
 * Electron 主进程与本地服务子进程之间的控制消息（经 utilityProcess 的 parentPort 传递）。
 * 令牌只走这条通道，不写盘、不进环境变量或命令行参数。
 */
export const ParentToService = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('init'),
    dataRoot: z.string().min(1),
    ipcPath: z.string().min(1),
    token: z.string().min(32),
    /** 评估中的协调助手改动（research-task-analysis.md 2.5）：只有没打包的开发构建、设了 PALDOCK_COORDINATOR_EVAL=1 时为 true。 */
    coordinatorEval: z.boolean().optional(),
    /** 项目记忆运行时目录（P5-12）：只有 Windows 安装版是 <resources>/memory-runtime；别的情况不给或 null，服务回「用不了」。 */
    memoryRuntimeDir: z.string().min(1).nullable().optional(),
    /** 桌面设置文件在哪（userData）：手动备份时抄一份，服务不读内容。 */
    desktopSettingsPath: z.string().min(1).optional(),
  }),
  z.object({ type: z.literal('shutdown') }),
  /** 桌面状态（powerMonitor）：只在变化时发送；审批升级据此判断用户是否在电脑前。 */
  /** busy：前台有全屏程序（只有 Windows 的桌宠全屏观察报；P5 第四片）。 */
  z.object({ type: z.literal('presence'), locked: z.boolean(), idle: z.boolean(), busy: z.boolean().optional() }),
  /** 普通消息真的弹到你眼前了（桌宠气泡或系统通知，没锁屏）：服务这时才算进每日上限（P5 第四片）。 */
  z.object({ type: z.literal('shown'), matterKey: z.string().min(1).max(200) }),
]);
export type ParentToService = z.infer<typeof ParentToService>;

export const ServiceToParent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), interruptedRuns: z.number().int().nonnegative() }),
  z.object({ type: z.literal('fatal'), reason: z.enum(['locked', 'newer_data', 'upgrade_failed', 'error']), message: z.string() }),
  /** 在跑的长任务数（AU-14）：变化时发送；主进程据此在退出前问你、长任务运行时不让电脑睡眠。 */
  z.object({ type: z.literal('jobs'), running: z.number().int().nonnegative() }),
]);
export type ServiceToParent = z.infer<typeof ServiceToParent>;

/** 服务退出码：看护程序据此判断是否重启。数据根被锁、库比程序新、升级数据没成功，重启也没用。 */
export const ServiceExitCode = {
  ok: 0,
  error: 1,
  locked: 75,
  newerData: 76,
  upgradeFailed: 77,
} as const;
