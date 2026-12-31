import type { RuntimeErrorKind } from './runtime-errors.js';

/**
 * 执行器适配器契约。供应商差异（Codex JSON-RPC、Claude stream-json）在适配器内转换，
 * 应用层只看这里的类型。
 */

/**
 * 执行器显式报告的能力。派单前按角色需要逐项检查，缺失则拒绝启动并提示，
 * 不伪装成功（02「适配器契约」）。
 */
export interface RuntimeCapabilities {
  resume: boolean;
  streaming: boolean;
  approvals: boolean;
  cancel: boolean;
  workingDirectoryRestriction: boolean;
  attachments: boolean;
}

export interface RuntimeDiscovery {
  runtime: string;
  available: boolean;
  version?: string;
  /** 不可用时的原因，例如未安装、未登录。 */
  reason?: string;
  /** 找到的可执行文件及来源（例如 PATH、桌面版自带），设置页据此提示；找到了但版本或登录不行时也给。 */
  executable?: { path: string; source: string };
  /** 登录状态（AU-07「测试连接」）：查出来了才有；没有这个字段 = 没查出来（版本不够时也不再查）。Codex 的只在「测试连接」时查、只报给界面，不影响 available。 */
  loggedIn?: boolean;
  /** PalDock 要求的最低版本（低于它拒绝启动）。 */
  minimumVersion?: string;
  /** 找到的版本比 PalDock 实测过的新时才有：实测过的最新一版。不拦，只告诉他没测过。 */
  testedVersion?: string;
  capabilities: RuntimeCapabilities;
}

export interface RunStartRequest {
  runId: string;
  /** 已规范化的工作目录（worktree）；执行器的写入限制在这里。 */
  cwd: string;
  prompt: string;
  /**
   * 要续做的原生会话 ID；有值时只尝试恢复，失败即报错，不静默新建会话
   * （上下文和审批边界会因此改变）。是否改为新建由用户决定，新建时开新的 Run。
   */
  resumeThreadId?: string;
  /** 续用会话时：宿主记过的这个会话的累计用量（session_usage 事件报的），从新到旧。执行器报累计值的靠它算出这一轮自己的。 */
  sessionUsage?: readonly RuntimeUsage[];
  /** 只属于这次 Run 的 MCP 服务器（PalDock 的 MCP 桥）；执行器按会话注入，不改用户的全局配置。 */
  mcpServer?: McpServerSpec;
  /**
   * 角色说明：只在新建原生会话时交给执行器（Codex 放进 thread 的 developerInstructions，Claude 放在首条消息前面）；
   * 续用会话时不再重发，免得每一轮都像新会话开头。
   */
  instructions?: string;
  /** 执行器里的模型（P4-11）；不给时用执行器默认。续用会话时也传：两个 CLI 都支持续用时换模型。 */
  model?: string;
  /** 只读（项目设置的隔离方式为只读）：Codex 用 read-only 沙箱；Claude 的写文件请求由宿主拒绝。 */
  readOnly?: boolean;
  /** 这一轮不给执行器用的工具（执行器自己的工具名）；不认的执行器忽略。现在只有评估开关开着时协调助手那一轮用（Claude 不给 PowerShell）。 */
  disallowedTools?: string[];
  /**
   * 这一轮关掉的执行器功能（执行器自己的功能名）；不认的执行器忽略。现在只有评估开关开着时协调助手那一轮用：
   * Codex 起 app-server 时加 --disable multi_agent（不让它起自己的子代理，监督线程 2026-12-09）。
   */
  disabledFeatures?: string[];
  /**
   * 这一轮正常结束后、执行器结束自己的进程树之前调一次（AU-14：宿主记下还活着、将随之被结束的进程）。
   * 执行器等它返回再结束进程树；调用方自己限时，出错不影响结束。
   */
  beforeExit?: () => Promise<void>;
}

/** stdio MCP 服务器的启动方式。env 里带这次 Run 的一次性令牌，只能调用这个角色的编排工具。 */
export interface McpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** 助手的一次写入：patch 为统一补丁；replace 为 JSON {old,new}；content 为写入的全文。path 为绝对路径或相对工作目录。 */
export interface RuntimeWrite {
  path: string;
  kind: 'patch' | 'replace' | 'content';
  detail: string;
  /** 写之前文件的摘要；undefined 表示由宿主在批准时现读（Claude 的写入请求）；null 表示不知道（Codex 事后报告）。 */
  beforeHash?: string | null;
}

export interface RuntimeApprovalRequest {
  /** 执行器侧的请求 ID，回复审批时原样带回。 */
  nativeRequestId: string;
  /** 写文件请求的具体内容（Claude 的 Edit / Write / MultiEdit）：批准后记成写入证据。 */
  writes?: RuntimeWrite[];
  kind: 'command' | 'file_change' | 'permissions';
  /** 一行摘要，例如命令本身或「修改 3 个文件」。 */
  summary: string;
  /** 展示用的细节：完整命令、文件列表、请求的权限。 */
  detail?: string;
  cwd?: string;
  /** 文件改动涉及的路径（file_change），供策略引擎判断是否在 worktree 内。 */
  paths?: string[];
  command?: string;
  /** 除了运行这条命令还要别的（额外权限、给正在跑的程序输入、只问联网没给命令）：只看命令判断不了，一律由用户决定。 */
  beyondCommand?: true;
  /** 命令由哪种 shell 解释。执行器说得清才给；没有就按最严的读法判。 */
  shell?: 'powershell' | 'posix';
  /** 执行器给出的理由，仅供展示，不参与风险判定。 */
  reason?: string;
  /** 只读工具（Read / Glob / Grep 之类，不含 shell）要读的路径：走项目外只读的分层（2026-11-26 已定）。 */
  readPaths?: string[];
  /**
   * 权限扩展请求里结构化的文件系统范围（Codex 的 item/permissions/requestApproval，2026-12-01 Willem 复核）：
   * 批准后执行器会按原请求授予这一轮，所以宿主按这里的每个写路径判断，不只看展示文本。
   * unresolvedWrite 是说不清具体位置的写范围（通配、整个根目录、项目根、未知的特殊位置），按可能包含受保护位置处理。
   */
  fileSystem?: { read: string[]; write: string[]; unresolvedWrite: string[] };
}

/** 「本会话允许」P1 不开放；`cancel` 用于审批过期、任务取消或 Run 结束时收尾。 */
export type RuntimeApprovalDecision = 'allow_once' | 'deny' | 'cancel';

/** 一次 Run 的用量（主会话 + 子代理合计）。执行器不报告时缺省。 */
export interface RuntimeUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** 执行器自己估算的费用（美元），仅供参考；订阅登录时并不按此扣费。 */
  costUsd?: number;
}

export type RuntimeEvent =
  | { type: 'thread'; threadId: string }
  /** turn/start 的响应里就有 turn ID，先于 turn/started 通知送达，便于尽早记录。 */
  | { type: 'turn'; turnId: string }
  /** 执行器报告这一轮实际用的模型（AU-03 运行快照的「模型回报」）；不报的执行器不发。 */
  | { type: 'model'; model: string }
  | { type: 'output_delta'; text: string }
  | { type: 'approval_request'; request: RuntimeApprovalRequest }
  /** 执行器自己收回了挂起的请求（例如 turn 已结束），对应的审批应取消。 */
  | { type: 'approval_withdrawn'; nativeRequestId: string }
  /**
   * 只需记录的说明：unknown_request 执行器发来未识别的请求，适配器已回复错误（等同拒绝）；
   * usage_two_results 一次 Run 有两个 result（插话后），两段的用量都写下来（AU-11）。
   * feature_not_disabled 要关的执行器功能它不认、起不来，去掉这一项重起了（这一轮那个功能照常开着）。
   */
  | { type: 'notice'; code: 'unknown_request' | 'usage_two_results' | 'feature_not_disabled'; detail: string }
  /** 执行器报告的写入（Codex 的 fileChange 条目）：提交时据此决定哪些改动块默认勾选。 */
  | { type: 'file_written'; writes: RuntimeWrite[] }
  /**
   * 批准过的命令 / 工具执行完了（AU-06 结果层）：Codex 命令条目完成时的退出码、Claude 工具结果的 is_error。
   * 执行器没给结果（例如退出码为空）就不发，宿主照旧在 Run 结束时记「没有回报」。detail 是给人看的一句（例如「退出码 1」）。
   * shellReset：命令走到项目外以后，Claude Code 自己把 Shell 退回了哪个目录（结果末尾那一句 Shell cwd was reset to …）。
   */
  | { type: 'approval_result'; nativeRequestId: string; ok: boolean; detail: string; shellReset?: string }
  /** 执行器报的整个会话到现在的累计用量（Claude Code）：宿主记下，下次续用时交回来（RunStartRequest.sessionUsage）。不报的不发。 */
  | { type: 'session_usage'; total: RuntimeUsage }
  /** usage：只算这一轮自己的，不含同一会话以前各轮。下同。 */
  | { type: 'completed'; finalMessage: string | null; usage?: RuntimeUsage }
  /** kind：报错类别，适配器给（不给时应用层按原文猜）。resetsAt：执行器说了额度什么时候恢复（ISO）。 */
  | { type: 'failed'; message: string; kind?: RuntimeErrorKind; resetsAt?: string; usage?: RuntimeUsage }
  /** 叫停时执行器已经回报的用量（Claude 中断后的 result、Codex 中断前的计数）也带上，不然被叫停的 Run 不算用量。 */
  | { type: 'interrupted'; usage?: RuntimeUsage }
  /** 与执行器的连接意外断开：结果未知，交给应用层核对。 */
  | { type: 'disconnected'; message: string; kind?: RuntimeErrorKind }
  /** 执行器在推理（Codex 的 reasoning 增量、Claude 的 thinking 块）：只用来判断有没有进展（4.7 第 2 条），不带内容、不落库。 */
  | { type: 'reasoning' }
  /**
   * 执行器给模型服务的请求没成，它自己等一会儿再试（P6-14；Codex 的 error 通知带 willRetry、Claude 的 system/api_retry）。
   * 不算进展、不落库、宿主不因此重试：只用来分清「连不上」和「没动静」。kind 是没成的原因；delayMs 是多久以后再试，没说为 0。
   */
  | { type: 'retrying'; kind: RuntimeErrorKind; delayMs: number }
  /**
   * 执行器自己的工具调用开始、有输出、结束（4.7 第 2 条）：执行器自己放行的命令、读写文件、MCP 工具，宿主原来看不到。
   * 只用来判断有没有进展、写「最近在做什么」，不带命令原文、不落库。
   */
  | {
      type: 'tool_activity';
      phase: 'start' | 'output' | 'end';
      kind: ToolActivityKind;
      /** 只有 tool_discovery 带：这次 Run 看得到的工具，除了执行器自带的都是 PalDock 给的。还接着别的 MCP、说不清的为 false；没带当 false。 */
      hostToolsOnly?: boolean;
    }
  /** 执行器要问你（Claude 的 AskUserQuestion）：不是审批，转到原对话当作待答问题，答了再交回（2026-11-27 实测）。 */
  | { type: 'user_question'; nativeRequestId: string; questions: RuntimeQuestion[] }
  /**
   * 中途插话（steer）走到哪一步（AU-09，research-task-analysis.md 4.3、4.4）：read = 执行器读进去了（Claude 的回显），
   * handled = 读进去之后执行器开始了新的一段回复，这次 Run 会处理它；unknown = Run 结束时还没处理到（送达未知，不自动重发）。
   */
  | { type: 'steer_status'; id: string; status: 'read' | 'handled' | 'unknown' };

/** 工具调用的类别：命令、改文件、看文件、PalDock 自己的工具、工具发现（查工具定义，Claude 的 ToolSearch）、别的工具（联网搜索、其他 MCP）。 */
export type ToolActivityKind = 'command' | 'edit' | 'read' | 'paldock' | 'tool_discovery' | 'other';

export interface RuntimeQuestion {
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
}

/** 一次 Run 的控制句柄。事件经 start 时传入的回调按顺序送达。 */
export interface RuntimeRun {
  /** 取消：turn 已开始则中断，否则等到开始或超时后结束进程树。 */
  cancel(): Promise<void>;
  /** note：拒绝时告诉执行器为什么、可以怎么换（宿主写的固定句子）；执行器收不了的忽略。 */
  respondApproval(nativeRequestId: string, decision: RuntimeApprovalDecision, note?: string): void;
  /** 结束执行器进程（整个进程树）；进程树退出后才 resolve，叫停时据此核实「已停止」（P4-21）。 */
  dispose(): Promise<void>;
  /** 执行器根进程的 PID（重启后核实退出用）；拿不到时为 undefined。 */
  readonly pid?: number | undefined;
  /** 交回你对 user_question 的答复；answer 为 null 表示问不到你（执行器按最稳妥的理解继续）。 */
  answerQuestion?(nativeRequestId: string, answer: string | null): void;
  /** 这一轮进行中追加一条你的话（AU-09）；id 是宿主的投递编号。 */
  steer?(id: string, text: string): Promise<SteerAck>;
}

/**
 * 插话交出去的结果（AU-09）：handed = 执行器收下了（Codex turn/steer 返回；Claude 写进了 stdin，读没读到看之后的 steer_status）；
 * ended = 这一轮已经结束、没交出去（宿主另开一轮）；not_sent = 这一轮还没开始好、什么都没发出去（宿主排队重投）；
 * rejected = 执行器明确拒绝（未送达）；unknown = 发出去了但没拿到答复（送达未知，不自动重发）。
 */
export type SteerAck = 'handed' | 'ended' | 'not_sent' | 'rejected' | 'unknown';

/** 核对某个 turn 的结果：只认这个 turn，不拿同一 thread 里别的 turn 顶替。 */
export type TurnCheck =
  | { status: 'completed'; finalMessage: string | null }
  | { status: 'failed'; message: string; kind?: RuntimeErrorKind }
  | { status: 'interrupted' }
  | { status: 'in_progress' }
  | { status: 'not_found' };

export interface RuntimeAdapter {
  readonly name: string;
  discover(): Promise<RuntimeDiscovery>;
  /** 启动失败（找不到执行器、恢复失败）时拒绝 Promise，不发事件。 */
  start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void): Promise<RuntimeRun>;
  checkTurn(threadId: string, turnId: string): Promise<TurnCheck>;
  /** 归档 PalDock 换下的原生会话（Codex thread/archive）；不支持的执行器不实现。 */
  archiveThread?(threadId: string): Promise<void>;
  /** 可选的模型（P4-11）；拿不到时返回空，界面上仍可手填。 */
  listModels?(): Promise<ModelOption[]>;
  /** 登录状态（AU-07「测试连接」时才查）：discover 不查登录的执行器实现它；查不出来为 undefined。 */
  checkLogin?(): Promise<boolean | undefined>;
  /** 清掉检测和模型列表的缓存（「重新检测」「重新读取」，AU-01②）；没有缓存的适配器不实现。 */
  refresh?(): void;
  /** 只清掉检测的缓存（设置首页「测试连接」，AU-07）：不动模型列表，免得多起一次执行器进程。 */
  refreshDiscovery?(): void;
}

export interface ModelOption {
  id: string;
  label: string;
  isDefault: boolean;
}
