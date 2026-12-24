import { DEFAULT_ESCALATION_WAIT_MS } from './approval-policy.js';

/**
 * P1 的占位默认值，集中在这里，后续直接改常量（计划「占位默认值」）。
 */
export const P1_DEFAULTS = {
  /** 审批无人处理多久后自动拒绝。 */
  approvalTtlMs: 30 * 60 * 1000,
  /** 审批问到你之后给你的回答时间（从展示起算）。 */
  approvalAnswerWindowMs: 30 * 60 * 1000,
  /** 审批从提出起最长有效多久（绝对上限，展示晚了也不超过它）。 */
  approvalHardCapMs: 2 * 60 * 60 * 1000,
  /** 取消时最多等 turn/started 多久，之后直接结束进程树。 */
  cancelWaitForTurnMs: 10_000,
  /** 叫停后执行器最多多久内结束这一轮（P4-21 看门狗）：到点仍没结束，PalDock 直接按「已取消」收尾并结束进程树。 */
  stopWatchdogMs: 30_000 as number,
  /** 叫停的 Run 收尾后等进程树退出多久（P4-21）：等到了才记「已退出」，等不到记「退出状态待核实」。 */
  exitWaitMs: 15_000 as number,
  /** 叫停后、发中断前拍第一份进程快照的时限（P4-21 补强）：超时也照样中断，记「采集不完整」。 */
  exitSnapshotMs: 3_000 as number,
  /** 收尾核实时多久看一次进程号（便宜的检查；都不在了才列一次进程核实身份）。 */
  exitPollMs: 300 as number,
  /** 到期还有进程在时，按身份逐个补杀几轮、每轮之后再等多久。 */
  exitKillRounds: 2 as number,
  exitKillWaitMs: 2_000 as number,
  /** 同时执行的 Run 上限（02「上限与护栏」：全局同时最多 10 个模型调用）。 */
  maxConcurrentRuns: 10,
  /** 同一任务同时执行的 Run 上限（ADR 0002：每任务最多 4 个并行子任务）。 */
  maxRunsPerTask: 4,
  /** 审阅助手自动退回重做的轮数上限，用完交给人（P3 计划 v2「返工的终止条件」）；人在桌面退回不限次数。 */
  maxAutoReworks: 2,
  /** 多久扫描一次过期审批。 */
  expiryScanMs: 15_000,
  /** 执行器断线后核对 turn 结果的次数与间隔。 */
  confirmAttempts: 3,
  confirmIntervalMs: 2_000,
  /** 流式输出合并为一条持久消息的检查点间隔。 */
  outputCheckpointMs: 5_000,
  /** 检查命令的超时与输出文件上限。 */
  checkTimeoutMs: 10 * 60 * 1000,
  checkOutputMaxBytes: 1024 * 1024,
  /** PalDock 生成的 worktree 分支前缀（统一小写）。 */
  branchPrefix: 'paldock/',
  /** 分支保护：运行中每隔多久读一次 HEAD（fs.watch 之外的兜底）。 */
  branchPollMs: 1000 as number,
  /** 同一次 Run 多久之内的审批合并成一组（一张卡、一条通知）。 */
  approvalGroupMs: 3000 as number,
  /**
   * 一个任务的上限（run_limits，评估开关后面）：额度（输入 + 输出 + 缓存）、有助手在干活的时间、轮数；用到 taskClosing 先请它收尾。
   * 占位值，按之前真实团队任务 400 万到 700 万 token 往上留了余量，基线跑完再定。
   */
  taskMaxTokens: 10_000_000 as number,
  taskMaxActiveMs: 4 * 60 * 60 * 1000 as number,
  taskMaxRounds: 40 as number,
  taskClosing: 0.8 as number,
  /** 多久看一次正在跑的任务到没到上限。 */
  limitPollMs: 5_000 as number,
  /** 交给协调助手判断的项目外只读请求，多久没答复就回到你这里。 */
  coordinatorApprovalMs: 90_000 as number,
} as const;

/**
 * P2 外部渠道的占位默认值（计划「占位默认值」）。
 */
export const P2_DEFAULTS = {
  /** 桌面多久无人处理就把审批升级到外部单聊。 */
  escalationWaitMs: DEFAULT_ESCALATION_WAIT_MS,
  /** 多久扫描一次待升级的审批。 */
  escalationScanMs: 15_000,
  /** 多久看一次回执卡片该不该更新（AU-15；卡片本身更新间隔不小于 15 秒）。 */
  receiptTickMs: 5_000,
  /** 系统空闲多久算「空闲」（升级条件之一）。 */
  idleThresholdSeconds: 5 * 60,
  /** 配对码有效期；全部渠道同时待确认的配对上限（每个账号只有一个，沿用未过期的）。 */
  pairingTtlMs: 60 * 60 * 1000,
  maxPendingPairings: 5,
  /** 每个渠道账号每分钟最多处理的入站消息，超出的等到下一分钟；一个会话最多攒这么多条，再多的不收并记审计。 */
  inboundPerMinute: 10,
  inboundWaitingMax: 100,
  /** 入站事件的处理租约；进程崩溃后超时的事件被重新领取。 */
  inboxLeaseMs: 60_000,
  /**
   * 连不上平台的一直重试：首次退避、最长间隔、最多等多久（和提醒补发的期限一样）。平台回了话说稍后的、适配器自己出错的，
   * 只有那一条退避，最多试 outboxMaxAttempts 次。以及两次发送之间的最小间隔（平台限速）。
   */
  outboxRetryBaseMs: 2_000,
  outboxRetryMaxMs: 60_000,
  outboxMaxAttempts: 5,
  /** 不确定送到没有的，设置页里列多久。 */
  outboxUnsureMs: 7 * 24 * 3_600_000,
  outboxKeepMs: 12 * 60 * 60 * 1000,
  outboxSpacingMs: 300,
  /** 单次发送或更新的超时；超时记为 unknown，不重发。 */
  sendTimeoutMs: 15_000,
  /** 渠道断线恢复后多久内提示「消息可能延迟」（飞书实测补投约 5 分钟）。 */
  recoveryNoticeMs: 6 * 60 * 1000,
  /** 卡片按钮的有效期：建任务确认、取消确认较短，待命中卡片上的继续、结束较长；审批按钮跟随审批本身的过期时间。 */
  confirmActionTtlMs: 10 * 60 * 1000,
  reviewActionTtlMs: 24 * 60 * 60 * 1000,
  /** /tasks 列出的任务数。 */
  taskListSize: 10,
} as const;

export type P2Limits = typeof P2_DEFAULTS;

/**
 * P3-07 协调助手唤醒循环的占位默认值（ADR 0002「自动推进护栏」与 02「唤醒与触发器」）。
 */
export const P3_DEFAULTS = {
  /** 任务事件触发的唤醒：同一会话两次之间至少隔多久、每天（滚动 24 小时）最多几次。你发的消息不受限。 */
  eventWakeMinIntervalMs: 2 * 60 * 1000,
  eventWakesPerDay: 20,
  /** 单次唤醒的请求上限：到软上限提醒收尾，超过硬上限强制停止。按协调助手的 MCP 工具调用计数（模型请求的近似）。 */
  wakeSoftRequests: 20,
  wakeHardRequests: 40,
  /** 每完成多少次唤醒写一次滚动摘要；新开原生会话时注入最近几条消息。 */
  summaryEveryWakes: 20,
  contextMessages: 10,
  /** 新开原生会话时附上的 FTS5 历史片段条数。 */
  historySnippets: 5,
  /** 简单计划提出后等多久自动确认（这段时间里可以撤回，2026-11-26 已定）。 */
  autoConfirmDelayMs: 30 * 1000,
  /**
   * 角色会话轮换（2026-11-26 已定）：一个会话跑满这么多 turn，或累计 token（输入 + 输出 + 缓存，每轮都会重读上下文）
   * 超过这个数，下一轮先写角色摘要，结束后换新会话。
   */
  roleSessionMaxTurns: 30,
  roleSessionMaxTokens: 4_000_000,
  /** 主对话协调助手的会话轮换（context_budget，评估开关后面）：口径和上限同角色会话；到 closing 这个比例先请它写摘要。基线跑完再调。 */
  chatSessionMaxTurns: 30,
  chatSessionMaxTokens: 4_000_000,
  chatSessionClosing: 0.8,
} as const;

export type P3Limits = typeof P3_DEFAULTS;
