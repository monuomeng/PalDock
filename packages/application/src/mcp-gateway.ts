import { createHash } from 'node:crypto';
import {
  type AgentRole,
  CodedError,
  isMcpTool,
  isPersonalTool,
  isWatchTool,
  isQuietTool,
  QUIET_TOOLS,
  quietToolDefinitions,
  type QuietToolArgs,
  isPreferenceTool,
  isMemoryTool,
  MEMBER_MEMORY_TOOLS,
  MEMORY_TOOLS,
  memoryToolDefinitions,
  type MemoryToolArgs,
  type MemoryToolName,
  PERSONAL_TOOLS,
  PREFERENCE_TOOLS,
  preferenceToolDefinitions,
  PROJECT_PREFERENCE_TOOLS,
  type PreferenceToolArgs,
  type PreferenceToolName,
  personalToolDefinitions,
  PROJECT_TODO_TOOLS,
  projectTodoToolDefinitions,
  WATCH_TOOLS,
  watchToolDefinitions,
  type WatchToolArgs,
  type PersonalToolName,
  type TodoAddArgs,
  type TodoUpdateArgs,
  MCP_TOOLS,
  mcpToolArgs,
  mcpToolEnabled,
  mcpToolsFor,
  type McpToolArgs,
  type McpToolDefinition,
  type McpToolName,
  type PersistentEvent,
  type StorePort,
} from '@paldock/contracts';
import { createToken } from '@paldock/platform';
import { titleForModel } from './handover.js';
import type { CoordinatorService } from './coordinator.js';
import type { PreferenceRound, PreferenceService } from './preference-service.js';
import type { MemoryService } from './memory-service.js';
import type { DeliveryService } from './delivery.js';
import type { FocusIntent } from './focus-intent.js';
import { rulesSkippedText, taskIdPrefix, taskMachine } from '@paldock/domain';
import type { PlanService } from './plan-service.js';
import type { ApprovalConversation } from './approval-conversation.js';
import type { GitOpsService } from './git-ops.js';
import type { WorktreeCleanupService } from './worktree-cleanup.js';
import type { StopService } from './stop-service.js';
import type { KickoffService } from './kickoff.js';
import type { HostedProcessService } from './hosted-processes.js';
import type { OutputService } from './output-service.js';
import type { MentionService } from './mentions.js';
import type { RequirementReviewService } from './requirement-review.js';
import type { UserActionService } from './user-actions.js';
import type { StewardService } from './steward-service.js';
import { ASK_OWNER, type TodoService } from './todo-service.js';
import { handoffOf, nodeOf, upstreamOf } from './task-graph-scheduler.js';
import { coordinatorEvalOn } from './coordinator-eval.js';
import { isPersonalSpace, personalRefusal, PERSONAL_BLOCKED_TOOLS } from './personal-space.js';

/** 令牌对应的调用者：只认服务签发时记下的 Run 和角色，不信模型自报身份。 */
export interface McpCaller {
  runId: string;
  role: AgentRole;
}

/** 「交给助手看看」那一轮收的工具：看、汇报、写摘要、提计划（计划要他确认才做）。 */
const HANDOVER_TOOLS: ReadonlySet<string> = new Set(['notify_user', 'get_status', 'propose_plan']);
/** set_focus 设免打扰只认用户亲口说的那一轮（P5 第四片包 3，和 pref_update 同一个条件）。 */
const FOCUS_OWN_WORDS_TEXT = '免打扰只能由用户亲口说的那一轮设。请他单独说一句，例如「接下来两小时别打扰」。';
const FOCUS_GROUP_TEXT = `${FOCUS_OWN_WORDS_TEXT}群里说的不算，请他在桌面或单聊里说。`;
const HANDOVER_PLAN_TASK_TEXT = '这一轮只能提新的计划，不能改已有任务的计划；这件事要他本人在对话里说。';
const HANDOVER_ONLY_TEXT = '这一轮是用户点「交给助手看看」开的，只能看和汇报（notify_user、get_status，提计划要他确认才做）；这件事要他本人在对话里说。';

export interface McpGatewayDeps {
  store: StorePort;
  publish(events: PersistentEvent[]): void;
  /** propose_plan 的后端；取值延后，因为计划用例依赖的调度器又依赖带这个网关的监管器。缺省时该工具报错。 */
  plans?: () => PlanService | undefined;
  /** 提交 / 推送 / 合并卡片（默认在当前仓库协作）；同样延后取。 */
  gitOps?: () => GitOpsService | undefined;
  /** 工作树清理（P4-17）：propose_cleanup。 */
  cleanup?: () => WorktreeCleanupService | undefined;
  /** 审批对话（0.3.8）。 */
  approvals?: () => ApprovalConversation | undefined;
  /** 免打扰（P4-09）：set_focus。 */
  delivery?: () => DeliveryService | undefined;
  /** set_focus 设好以后宿主写回执（P5 第四片包 3）；缺省不写。 */
  focusIntent?: () => FocusIntent | undefined;
  /** 停止任务（P4-12）：cancel_task。 */
  stop?: () => StopService | undefined;
  /** 主会话：请求计数、notify_user、write_summary 的后端；同样延后取。 */
  coordinator?: () => CoordinatorService | undefined;
  /** 开工会（AU-13）：kickoff_questions、answer_kickoff。 */
  kickoff?: () => KickoffService | undefined;
  /** 托管进程（AU-14）：start_service、start_job。 */
  hosted?: () => HostedProcessService | undefined;
  /** 宿主代存文件：save_output。 */
  outputs?: () => OutputService | undefined;
  /** 「需要你做」卡片（E1）：request_user_action。 */
  userActions?: () => UserActionService | undefined;
  /** 群里 @ 成员的答复和改要求（AU-09 3b、AU-10）：reply_in_group、record_requirement_change。 */
  mentions?: () => MentionService | undefined;
  /** 更正后已完成步骤的复核（决定 86）：review_requirement_change。 */
  requirementReview?: () => RequirementReviewService | undefined;
  /** 待办：个人空间那一轮协调助手的 todo_add / todo_update / todo_list 管全部，项目主对话那一轮的只管那个项目的。 */
  todos?: () => TodoService | undefined;
  /** 关注规则：主对话那一轮协调助手的 project_watch；缺省时没有这个工具。 */
  steward?: () => StewardService | undefined;
  /** 个人偏好（P5-04）：主对话那一轮协调助手的 pref_save（个人空间另有 pref_list、pref_update）。 */
  preferences?: () => PreferenceService | undefined;
  /** 项目记忆（P5-12）；缺省时没有记忆工具。 */
  memory?: () => MemoryService | undefined;
  /** 这次 Run 到现在只用过 PalDock 工具吗（监管器按执行器报的工具判）；缺省时判不了，按用过算。 */
  onlyPaldockTools?: (runId: string) => boolean;
  /** 只用来算令牌过没过期、等了多久：宿主给的是醒着的钟，睡一夜醒来那一轮的令牌还能用。 */
  now?: () => number;
}

interface Grant extends McpCaller {
  expiresAt: number;
}

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

/** 这几种状态的 Run 还在跑（等批准也算）。 */
const ALIVE: ReadonlySet<string> = new Set(['starting', 'running', 'waiting_approval']);

/** 开工会那一轮能用的工具：读任务、看项目里的任务、交问题。 */
const KICKOFF_ROUND_TOOLS: ReadonlySet<string> = new Set(['get_task', 'get_status', 'kickoff_questions']);
/** 答复轮能用的工具（AU-09 3b）：读任务、看项目里的任务、在任务群里答复、登记改要求（AU-10）。 */
const REPLY_ROUND_TOOLS: ReadonlySet<string> = new Set(['get_task', 'get_status', 'reply_in_group', 'record_requirement_change']);

/**
 * MCP 桥的服务端：给每次 Run 签发一次性令牌，按令牌对应的角色列出、校验、执行工具，每次调用都写审计。
 * 令牌只存哈希、只在内存里；Run 结束即作废，服务重启后全部失效（那时所有 Run 都已中断）。
 */
export class McpGateway {
  private readonly grants = new Map<string, Grant>();
  private readonly byRun = new Map<string, string>();
  /** 每次 Run 调过的 PalDock 工具名（令牌作废时清掉）：等你确认的改完成要求这一轮只调过待办工具。 */
  private readonly called = new Map<string, Set<string>>();
  /** 这一轮里调过 set_focus(0) 并且拿回了摘要（摘要里有压住的事的标题、成员写的原因）：之后同一轮再设免打扰照旧拒（监督审 047d0d2 N1）。 */
  private readonly focusSummaryRead = new Set<string>();
  /** 这一轮里 set_focus 的返回带了任务标题（点名了任务当例外）：标题可能是助手拟的，之后不再算「只有宿主和他自己写的字」。 */
  private readonly focusTaskNamed = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly deps: McpGatewayDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** 为一次 Run 签发令牌；同一 Run 再签发时旧令牌作废。 */
  issue(runId: string, role: AgentRole, ttlMs: number): string {
    this.revoke(runId);
    const token = createToken();
    this.grants.set(hash(token), { runId, role, expiresAt: this.now() + ttlMs });
    this.byRun.set(runId, hash(token));
    return token;
  }

  /**
   * 各次 Run 的 MCP 桥进程号（桥握手时报上来，AU-14）：Run 结束记还活着的进程时排除 PalDock 自己的桥。
   * 只在 Run 结束时取一次（取走即删）；令牌作废时不删，Run 的收尾可能晚于作废。
   */
  private readonly bridges = new Map<string, Set<number>>();

  noteBridge(caller: McpCaller, pid: number): void {
    const pids = this.bridges.get(caller.runId) ?? new Set<number>();
    pids.add(pid);
    this.bridges.set(caller.runId, pids);
    // 没走到收尾的（崩溃、测试）不让表一直涨：只留最近的
    if (this.bridges.size > 200) this.bridges.delete(this.bridges.keys().next().value!);
  }

  takeBridges(runId: string): number[] {
    const pids = [...(this.bridges.get(runId) ?? [])];
    this.bridges.delete(runId);
    return pids;
  }

  revoke(runId: string): void {
    const key = this.byRun.get(runId);
    if (key) this.grants.delete(key);
    this.byRun.delete(runId);
    this.called.delete(runId);
    this.focusSummaryRead.delete(runId);
    this.focusTaskNamed.delete(runId);
  }

  /** 握手：令牌无效或过期时返回 undefined，并写审计。 */
  authenticate(token: string): McpCaller | undefined {
    const grant = this.grants.get(hash(token));
    if (!grant || this.expired(grant)) {
      this.deps.store.audit.append('mcp:unknown', 'mcp.hello', null, grant ? 'denied:expired' : 'denied:invalid_token');
      if (grant) this.revoke(grant.runId);
      return undefined;
    }
    return { runId: grant.runId, role: grant.role };
  }

  /** 每次调用前都重新确认令牌仍有效（Run 可能已在连接期间结束）。 */
  private stillValid(caller: McpCaller): boolean {
    const key = this.byRun.get(caller.runId);
    const grant = key ? this.grants.get(key) : undefined;
    return !!grant && !this.expired(grant);
  }

  /**
   * 令牌跟着 Run 走，结束时作废；时限只兜底收掉 Run 结束了却没作废的。还在跑的不算过期：
   * 等你批准等久了、一件事做得长，最后照样要能交结论（独立审查第 26 条）。
   */
  private expired(grant: Grant): boolean {
    return grant.expiresAt <= this.now() && !ALIVE.has(this.deps.store.runs.getRun(grant.runId)?.status ?? '');
  }

  list(caller: McpCaller): McpToolDefinition[] {
    const tools = mcpToolsFor(caller.role, coordinatorEvalOn());
    // 主对话那一轮多出偏好工具（P5-04）：个人空间三个，项目里只有 pref_save
    const round = this.preferenceRound(caller);
    const prefs = round ? preferenceToolDefinitions(round.personal ? undefined : PROJECT_PREFERENCE_TOOLS) : [];
    const watch = round && this.deps.steward?.() ? watchToolDefinitions() : [];
    // 项目主对话里待办三个也列（只管这个项目的）；按对话列、不按轮列，表一变续用的会话就丢缓存，不该用的那一轮调了再拒
    const todos = round && !round.personal && this.deps.todos?.() ? projectTodoToolDefinitions() : [];
    // 固定的安静时段两边都有
    const quiet = round ? quietToolDefinitions() : [];
    if (!this.inPersonalSpace(caller)) return [...tools, ...todos, ...prefs, ...quiet, ...watch, ...this.memoryTools(caller, round)];
    // 个人空间（AU-16）：派工、计划、进程这些工具不列出来；协调助手多出待办工具（P5）
    const kept = tools.filter((t) => !PERSONAL_BLOCKED_TOOLS.has(t.name));
    return caller.role === 'coordinator' ? [...kept, ...personalToolDefinitions(), ...prefs, ...quiet, ...watch] : kept;
  }

  /** 这次 Run 在个人空间里（AU-16）。 */
  private inPersonalSpace(caller: McpCaller): boolean {
    const workspaceId = this.workspaceOfRun(caller);
    return !!workspaceId && isPersonalSpace(this.deps.store, workspaceId);
  }

  private workspaceOfRun(caller: McpCaller): string | undefined {
    const { store } = this.deps;
    const subtaskId = store.runs.getRun(caller.runId)?.subtaskId;
    const taskId = subtaskId && store.tasks.getSubtask(subtaskId)?.taskId;
    return (taskId && store.tasks.getTask(taskId)?.workspaceId) || undefined;
  }

  /**
   * 记忆工具给谁（P5-12，监督审 V11–V16）：项目主对话那一轮四个都有（接着群的没有，preferenceRound 已经排除）；
   * 别的角色只有 memory_recall，且只在这个项目有当前的记忆时；个人空间、这台电脑用不了时一个都没有。
   */
  private memoryAccess(caller: McpCaller, round: PreferenceRound | undefined): { workspaceId: string; names: readonly MemoryToolName[] } | undefined {
    const memory = this.deps.memory?.();
    if (!memory) return undefined;
    if (round) return !round.personal && memory.offersTools(round.workspaceId) ? { workspaceId: round.workspaceId, names: Object.keys(MEMORY_TOOLS) as MemoryToolName[] } : undefined;
    if (caller.role === 'coordinator') return undefined;
    const workspaceId = this.workspaceOfRun(caller);
    return workspaceId && memory.offersTools(workspaceId) && this.deps.store.memory.hasActive(workspaceId) ? { workspaceId, names: MEMBER_MEMORY_TOOLS } : undefined;
  }

  private memoryTools(caller: McpCaller, round: PreferenceRound | undefined): McpToolDefinition[] {
    const access = this.memoryAccess(caller, round);
    return access ? memoryToolDefinitions(access.names) : [];
  }

  /** 校验身份、角色与参数后执行；拒绝与成功都写审计（不记参数正文）。 */
  call(caller: McpCaller, tool: string, rawArgs: unknown): unknown {
    const actor = `run:${caller.runId}`;
    const deny = (code: 'unauthorized' | 'bad_request', reason: string, message: string): never => {
      this.deps.store.audit.append(actor, `mcp.${tool.slice(0, 64)}`, caller.runId, `denied:${reason}`);
      throw new CodedError(code, message);
    };
    if (!this.stillValid(caller)) return deny('unauthorized', 'revoked', '这次 Run 已结束，令牌已作废');
    // 「交给助手看看」那一轮（审 0490f63 K1）：提示词里有外人写的字，只能看和汇报；按收的名单判，以后新加的工具默认拒
    if (caller.role === 'coordinator' && this.deps.coordinator?.()?.handOverRound(caller.runId)) {
      if (!HANDOVER_TOOLS.has(tool)) return deny('unauthorized', 'handover_round', HANDOVER_ONLY_TEXT);
      // 只能提新的计划，不能换掉他已有任务的计划（审 2b9b2f7 K4）
      if (tool === 'propose_plan' && (rawArgs as { taskId?: unknown } | null)?.taskId !== undefined) return deny('unauthorized', 'handover_plan_task', HANDOVER_PLAN_TASK_TEXT);
    }
    // 这一轮之前调过的工具（不含这一次）：判「到调这个工具为止只用过待办工具」
    const before = this.noteCall(caller.runId, tool);
    if (isPreferenceTool(tool)) {
      const round = this.preferenceRound(caller, before);
      if (!round || !(round.personal || PROJECT_PREFERENCE_TOOLS.includes(tool))) return deny('unauthorized', 'preference_only', `${tool} 只在和你的对话里能用`);
      const args = PREFERENCE_TOOLS[tool].args.safeParse(rawArgs ?? {});
      if (!args.success) return deny('bad_request', 'invalid_args', args.error.issues[0]?.message ?? '参数错误');
      return this.guarded(caller, actor, tool, () => this.runPreference(tool, args.data as never, round));
    }
    if (isWatchTool(tool)) {
      const round = this.preferenceRound(caller, before);
      if (!round) return deny('unauthorized', 'watch_only', `${tool} 只在和你的对话里能用`);
      const args = WATCH_TOOLS[tool].args.safeParse(rawArgs ?? {});
      if (!args.success) return deny('bad_request', 'invalid_args', args.error.issues[0]?.message ?? '参数错误');
      return this.guarded(caller, actor, tool, () => this.runWatch(caller, args.data, round));
    }
    if (isQuietTool(tool)) {
      const round = this.preferenceRound(caller, before);
      if (!round) return deny('unauthorized', 'quiet_only', `${tool} 只在和你的对话里能用`);
      const args = QUIET_TOOLS[tool].args.safeParse(rawArgs ?? {});
      if (!args.success) return deny('bad_request', 'invalid_args', args.error.issues[0]?.message ?? '参数错误');
      return this.guarded(caller, actor, tool, () => this.runQuiet(caller, args.data, round));
    }
    if (isMemoryTool(tool)) {
      const round = this.preferenceRound(caller, before);
      const access = this.memoryAccess(caller, round);
      if (!access || !access.names.includes(tool)) return deny('unauthorized', 'memory_only', `${tool} 这里用不了`);
      const args = MEMORY_TOOLS[tool].args.safeParse(rawArgs ?? {});
      if (!args.success) return deny('bad_request', 'invalid_args', args.error.issues[0]?.message ?? '参数错误');
      return this.guarded(caller, actor, tool, () => this.runMemory(tool, args.data as never, access.workspaceId, round));
    }
    if (isPersonalTool(tool)) {
      const personal = caller.role === 'coordinator' && this.inPersonalSpace(caller);
      // 项目里：主对话那一轮（群里、代批席位、成员都没有），范围是对话所在的项目
      const project = personal ? undefined : this.preferenceRound(caller, before);
      if (!personal && !project) return deny('unauthorized', 'personal_only', `${tool} 只在和你的对话里能用`);
      const args = (personal ? PERSONAL_TOOLS : PROJECT_TODO_TOOLS)[tool].args.safeParse(rawArgs ?? {});
      if (!args.success) return deny('bad_request', 'invalid_args', args.error.issues[0]?.message ?? '参数错误');
      return this.guarded(caller, actor, tool, () => (project ? this.runProjectTodo(caller, tool, args.data, before, project) : this.runPersonal(caller, tool, args.data, before)));
    }
    const evalOn = coordinatorEvalOn();
    if (!isMcpTool(tool) || !mcpToolEnabled(tool, evalOn)) return deny('bad_request', 'unknown_tool', `没有工具 ${tool}`);
    const spec = MCP_TOOLS[tool];
    if (!(spec.roles as readonly string[]).includes(caller.role)) return deny('unauthorized', 'role', `${caller.role} 不能调用 ${tool}`);
    // 还在评估的参数（submit_result.needsUser）开关关着时不认：按未知字段拒绝
    const args = mcpToolArgs(tool, evalOn).safeParse(rawArgs ?? {});
    if (!args.success) return deny('bad_request', 'invalid_args', args.error.issues[0]?.message ?? '参数错误');
    return this.guarded(caller, actor, tool, () => this.run(caller, tool, args.data as never, before));
  }

  /** 执行并记审计；主会话里协调助手的每次调用都计数：到软上限在结果里提醒收尾，超过硬上限这里就抛错。 */
  private guarded(caller: McpCaller, actor: string, tool: string, execute: () => unknown): unknown {
    try {
      const warning = caller.role === 'coordinator' ? this.deps.coordinator?.()?.onToolCall(caller.runId) : undefined;
      const result = execute();
      // 异步的工具（提出计划要跑开工预检）：等结果出来再记审计、合并提醒
      if (result instanceof Promise) {
        return result.then(
          (value) => this.done(actor, tool, caller.runId, value, warning),
          (error) => this.failed(actor, tool, caller.runId, error),
        );
      }
      return this.done(actor, tool, caller.runId, result, warning);
    } catch (error) {
      return this.failed(actor, tool, caller.runId, error);
    }
  }

  private done(actor: string, tool: string, runId: string, result: unknown, warning: string | undefined): unknown {
    this.deps.store.audit.append(actor, `mcp.${tool}`, runId, 'ok');
    if (!warning) return result;
    return result !== null && typeof result === 'object' && !Array.isArray(result) ? { ...result, warning } : { result, warning };
  }

  private failed(actor: string, tool: string, runId: string, error: unknown): never {
    this.deps.store.audit.append(actor, `mcp.${tool}`, runId, `error:${error instanceof CodedError ? error.code : 'internal'}`);
    throw error;
  }

  /** 记下这次调用，返回这一轮在它之前调过的工具。 */
  private noteCall(runId: string, tool: string): ReadonlySet<string> {
    const seen = this.called.get(runId) ?? new Set<string>();
    const before = new Set(seen);
    this.called.set(runId, seen.add(tool.slice(0, 64)));
    return before;
  }

  private todos(): TodoService {
    const todos = this.deps.todos?.();
    if (!todos) throw new CodedError('unavailable', '待办功能没启动');
    return todos;
  }

  private runPersonal(caller: McpCaller, tool: PersonalToolName, args: unknown, before: ReadonlySet<string>): unknown {
    const todos = this.todos();
    const sessionId = this.deps.store.runs.getRun(caller.runId)?.sessionId ?? null;
    switch (tool) {
      case 'todo_add':
        return todos.toolAdd(args as TodoAddArgs, this.userOrTaskRound(caller), sessionId);
      case 'todo_list':
        // 外部客户端的话开的那一轮不列：待办是他的私事
        this.requireUserOrTask(caller, '不列他的待办；他要看，请他自己在对话里说或看待办页');
        return todos.toolList();
      case 'todo_update':
        // 改成了的那句点名回执写进这一轮所在的对话
        return todos.toolUpdate(args as TodoUpdateArgs, { mayEdit: this.userOrTaskRound(caller), mayConfirm: this.ownWordsOnly(caller, before) }, sessionId, caller.runId);
    }
  }

  /** 项目主对话里的待办（只管这个项目的）：记和改只认他本人那一轮，任务事件那一轮也只能看；了结类和个人空间一样还要没读过外部内容。 */
  private runProjectTodo(caller: McpCaller, tool: PersonalToolName, args: unknown, before: ReadonlySet<string>, { workspaceId, sessionId, ownWords }: PreferenceRound): unknown {
    const todos = this.todos();
    const mine = ownWords !== undefined;
    switch (tool) {
      case 'todo_add':
        return todos.toolAdd(args as TodoAddArgs, mine, sessionId, workspaceId);
      case 'todo_list':
        this.requireUserOrTask(caller, '不列这个项目的待办；他要看，请他自己在对话里说或看待办页');
        return todos.toolList(workspaceId);
      case 'todo_update':
        // 看不了待办的那一轮：问句里不带标题，也不说有没有这一条
        if (!this.userOrTaskRound(caller)) return { applied: false, ask: '要改这个项目的待办吗？是哪一条、改成什么？', note: ASK_OWNER };
        return todos.toolUpdate(args as TodoUpdateArgs, { mayEdit: mine, mayConfirm: mine && this.ownWordsOnly(caller, before) }, sessionId, caller.runId, workspaceId);
    }
  }

  /**
   * 偏好工具那一轮（P5-04）：协调助手在主对话里正在跑的那一轮（不是代批席位、不是协调代判），接着项目群的对话不算。
   * 个人空间的那一轮三个工具都有，项目里的只有 pref_save。
   * before：这一轮在这次调用之前调过的 PalDock 工具；调过待办、偏好、记忆和 hostWordsOnly 那几个以外的（会读到任务输出）同用过执行器自己的工具一样算。
   * memory_recall 也算自己的工具（监督审 f4387e6 R1）：它查到的字每一轮都在「项目记忆」那一层里，拦它挡不住什么，反倒让「先查编号再改口、再忘」都不生效。
   */
  private preferenceRound(caller: McpCaller, before: ReadonlySet<string> = new Set()): PreferenceRound | undefined {
    const coordinator = this.deps.coordinator?.();
    const chat = caller.role === 'coordinator' ? coordinator?.chatRound(caller.runId) : undefined;
    if (!coordinator || !chat || chat.group) return undefined;
    return {
      runId: caller.runId,
      sessionId: chat.session.sessionId,
      workspaceId: chat.session.workspaceId,
      personal: isPersonalSpace(this.deps.store, chat.session.workspaceId),
      ownWords: coordinator.ownWordsMessage(caller.runId),
      onlyPaldockTools: (this.deps.onlyPaldockTools?.(caller.runId) ?? false) && [...before].every((t) => isPreferenceTool(t) || isPersonalTool(t) || isMemoryTool(t) || this.hostWordsOnly(caller, t)),
    };
  }

  private runWatch(caller: McpCaller, args: WatchToolArgs, round: PreferenceRound): unknown {
    const steward = this.deps.steward?.();
    if (!steward) throw new CodedError('unavailable', '关注规则没启动');
    return steward.toolWatch(args, { sessionId: round.sessionId, workspaceId: round.workspaceId, ownWords: round.onlyPaldockTools ? round.ownWords : undefined, hereOnly: !this.userOrTaskRound(caller) });
  }

  private runQuiet(caller: McpCaller, args: QuietToolArgs, round: PreferenceRound): unknown {
    const preferences = this.deps.preferences?.();
    if (!preferences) throw new CodedError('unavailable', '偏好功能没启动');
    return preferences.toolQuiet(args, round, { mayLook: this.userOrTaskRound(caller), focus: this.deps.delivery?.()?.view() });
  }

  private runMemory<N extends MemoryToolName>(tool: N, args: MemoryToolArgs<N>, workspaceId: string, round: PreferenceRound | undefined): unknown {
    const memory = this.deps.memory?.();
    if (!memory) throw new CodedError('unavailable', '项目记忆没启动');
    if (tool === 'memory_recall') return memory.toolRecall(args as MemoryToolArgs<'memory_recall'>, workspaceId);
    if (!round) throw new CodedError('unauthorized', `${tool} 只在和用户的对话里能用`);
    switch (tool) {
      case 'memory_remember':
        return memory.toolRemember(args as MemoryToolArgs<'memory_remember'>, round);
      case 'memory_correct':
        return memory.toolCorrect(args as MemoryToolArgs<'memory_correct'>, round);
      case 'memory_forget':
        return memory.toolForget(args as MemoryToolArgs<'memory_forget'>, round);
      default:
        throw new CodedError('bad_request', `没有工具 ${tool}`);
    }
  }

  private runPreference<N extends PreferenceToolName>(tool: N, args: PreferenceToolArgs<N>, round: PreferenceRound): unknown {
    const preferences = this.deps.preferences?.();
    if (!preferences) throw new CodedError('unavailable', '偏好功能没启动');
    switch (tool) {
      case 'pref_save':
        return preferences.toolSave(args as PreferenceToolArgs<'pref_save'>, round);
      case 'pref_list':
        return preferences.toolList(round);
      case 'pref_update':
        return preferences.toolUpdate(args as PreferenceToolArgs<'pref_update'>, round);
      default:
        throw new CodedError('bad_request', `没有工具 ${tool}`);
    }
  }

  /**
   * 等你确认的改完成、要你验收的改成不要：只认这一轮是你本人直接说的一句话唤醒的，
   * 且到这次调用为止只调过下面点名的工具、没用过执行器自己的任何工具（读网页、读文件、跑命令都算；查工具定义不算）。判不了就不算。
   * 点名的：待办工具，和 hostWordsOnly 那几个。
   */
  private ownWordsOnly(caller: McpCaller, before: ReadonlySet<string>): boolean {
    if (![...before].every((t) => isPersonalTool(t) || this.hostWordsOnly(caller, t))) return false;
    if (!(this.deps.onlyPaldockTools?.(caller.runId) ?? false)) return false;
    return this.deps.coordinator?.()?.ownWordsRound(caller.runId) ?? false;
  }

  /** 这一轮是他本人的话或任务事件开的（读没读过别的不管）：记待办、改待办、列待办、提前结束免打扰、替他回复成员要它。 */
  private userOrTaskRound(caller: McpCaller): boolean {
    return this.deps.coordinator?.()?.userOrTaskRound(caller.runId) ?? false;
  }

  /** 不是他本人的话、也不是任务事件开的那一轮不做这件事：照 instead 说的去问他。 */
  private requireUserOrTask(caller: McpCaller, instead: string): void {
    if (!this.userOrTaskRound(caller)) throw new CodedError('unauthorized', `这一轮不是用户本人说的，${instead}`);
  }

  /** 返回里只有宿主写的字和他自己起的名字的工具，逐个点名：project_watch、quiet_hours；set_focus（拿回过摘要、点名过任务的除外）。 */
  private hostWordsOnly(caller: McpCaller, tool: string): boolean {
    return tool === 'project_watch' || tool === 'quiet_hours' || (tool === 'set_focus' && !this.focusSummaryRead.has(caller.runId) && !this.focusTaskNamed.has(caller.runId));
  }

  private run<N extends McpToolName>(caller: McpCaller, tool: N, args: McpToolArgs<N>, before: ReadonlySet<string>): unknown {
    // 开工会那一轮只读、只交问题（AU-13）：交接、请示、审阅结论这些都不收
    const purpose = this.deps.store.runs.getRun(caller.runId)?.purpose;
    if (purpose === 'kickoff' && !KICKOFF_ROUND_TOOLS.has(tool)) {
      throw new CodedError('bad_request', '这是开工会那一轮：只看计划、用 kickoff_questions 交问题，不要开始干活');
    }
    // 答复轮只答复（AU-09 3b）：交接、请示、审阅结论这些都不收
    if (purpose === 'reply' && !REPLY_ROUND_TOOLS.has(tool)) throw new CodedError('bad_request', '这是答复轮：只答复用户，不交接、不请示、不开始干活');
    // 个人空间只用来说话、查东西（AU-16）：只有项目里才能做的事当场拒绝，指个去处
    if (PERSONAL_BLOCKED_TOOLS.has(tool) && this.inPersonalSpace(caller)) throw personalRefusal(this.deps.store);
    switch (tool) {
      case 'kickoff_questions':
        return this.kickoffService().submitQuestions(caller.runId, (args as McpToolArgs<'kickoff_questions'>).questions);
      case 'answer_kickoff':
        this.requireUserOrTask(caller, '不能替他答开工会的问题；要他拿主意的用 notify_user 问他，他答了在那一轮再办');
        return this.kickoffService().answer(caller.runId, args as McpToolArgs<'answer_kickoff'>);
      case 'reply_in_group':
      {
        const { text, mentionId } = args as McpToolArgs<'reply_in_group'>;
        return this.mentions().replyInGroup(caller.runId, text, mentionId);
      }
      case 'record_requirement_change':
        return this.mentions().recordChange(caller.runId, (args as McpToolArgs<'record_requirement_change'>).mentionId);
      case 'review_requirement_change': {
        const service = this.deps.requirementReview?.();
        if (!service) throw new CodedError('unavailable', '复核功能未启用');
        return service.judge(caller.runId, args as McpToolArgs<'review_requirement_change'>);
      }
      case 'save_output':
        return this.outputs().save(caller.runId, args as McpToolArgs<'save_output'>);
      case 'request_user_action':
        return this.userActions().request(caller.runId, args as McpToolArgs<'request_user_action'>);
      case 'start_service':
        return this.hosted().startService(caller.runId, args as McpToolArgs<'start_service'>);
      case 'start_job':
        return this.hosted().startJob(caller.runId, args as McpToolArgs<'start_job'>);
      case 'get_task':
        return this.getTask(caller);
      case 'submit_result': {
        if (this.reviewRun(caller)) throw new CodedError('bad_request', '审阅请用 submit_review 交结论');
        const { summary, notes, goalMet, needsUser } = args as McpToolArgs<'submit_result'>;
        // 目标达成没有（2026-12-02 飞书复测：脚本缺失、进程没起来，如实报告了就被当成完成）：闸门据此判定，没达成交给用户
        const handoff = () => this.deps.store.runs.submitHandoff(caller.runId, summary, notes ?? null, goalMet);
        // 要用户做事（E1，评估开关开着才有这个参数）：卡片和交接同一个事务，节点交接后等你，闸门不判
        const { record, events } = needsUser ? this.userActions().requestFromNode(caller.runId, needsUser, handoff) : handoff();
        this.deps.publish(events);
        const next = needsUser
          ? '「需要你做」卡片已经出在对话里，这一步等用户。这一轮到此结束；他回了 PalDock 会开新一轮，带上他的回复'
          : 'PalDock 会在 Run 结束后核对检查命令和交付范围';
        return { handoffId: record.runId, submittedAt: record.submittedAt, next };
      }
      case 'get_status': {
        const { limit } = args as McpToolArgs<'get_status'>;
        // 只看调用方这次 Run 所在的项目，别的项目的任务不给它
        const run = this.deps.store.runs.getRun(caller.runId);
        const own = run && this.deps.store.tasks.getTask(this.deps.store.tasks.getSubtask(run.subtaskId)!.taskId);
        if (!own) return [];
        return this.deps.store.tasks.listTasksOfWorkspace(own.workspaceId, limit).map((t) => ({ taskId: t.task.id, title: titleForModel(this.deps.store, t.task), status: t.task.status, subtaskStatus: t.subtaskStatus, lastActivityAt: t.lastActivityAt }));
      }
      case 'submit_review': {
        const { decision, reason, requirementMet } = args as McpToolArgs<'submit_review'>;
        // blocked 按退回记（库里的结论只有两种），理由带上「需要用户决定」，闸门据此交给用户而不是重做
        if (decision === 'blocked') return this.submitReview(caller, 'rework', `需要用户决定：${reason}`, requirementMet);
        return this.submitReview(caller, decision, reason, requirementMet);
      }
      case 'notify_user': {
        const { message, question } = args as McpToolArgs<'notify_user'>;
        const notice = this.coordinatorService().notify(caller.runId, message, question);
        return { ...notice, next: '已发给用户；用户回复会作为新消息出现在对话里' };
      }
      case 'decide_approval': {
        const { approvalId, decision, reason, scope, background, suggestion } = args as McpToolArgs<'decide_approval'>;
        return this.coordinatorService().decideApproval(caller.runId, approvalId, decision, reason, scope ?? 'once', { background, suggestion });
      }
      case 'suggest_decision': {
        const { text, items } = args as McpToolArgs<'suggest_decision'>;
        return this.approvalConversation().suggest(caller.runId, text, items);
      }
      case 'resolve_approvals':
        return this.approvalConversation().resolve(caller.runId, args as McpToolArgs<'resolve_approvals'>);
      case 'write_summary': {
        const { summary } = args as McpToolArgs<'write_summary'>;
        if (caller.role === 'coordinator') return this.coordinatorService().writeSummary(caller.runId, summary);
        // 专业助手：写在这次 Run 占用的角色会话上，换新会话时注入
        const roleSessionId = this.deps.store.runs.getRun(caller.runId)?.roleSessionId;
        if (!roleSessionId) throw new CodedError('bad_request', '这次执行不在角色会话里，不需要写摘要');
        this.deps.store.roleSessions.setSummary(roleSessionId, summary);
        return { saved: true, next: '摘要已保存，换新会话时会交给接手的会话' };
      }
      case 'propose_commit':
      case 'propose_push':
      case 'propose_merge':
      case 'propose_revert': {
        const gitOps = this.deps.gitOps?.();
        if (!gitOps) throw new CodedError('unavailable', '提交 / 推送 / 合并 / 撤回功能未启用');
        const card =
          tool === 'propose_commit'
            ? gitOps.proposeCommit(caller.runId, (args as McpToolArgs<'propose_commit'>).message, {
                ...((args as McpToolArgs<'propose_commit'>).taskId ? { taskId: (args as McpToolArgs<'propose_commit'>).taskId! } : {}),
                wholeProject: (args as McpToolArgs<'propose_commit'>).wholeProject ?? false,
              })
            : tool === 'propose_push'
              ? gitOps.proposePush(caller.runId, (args as McpToolArgs<'propose_push'>).remote, (args as McpToolArgs<'propose_push'>).branch)
              : tool === 'propose_revert'
                ? gitOps.proposeRevert(caller.runId, (args as McpToolArgs<'propose_revert'>).taskId ? { taskId: (args as McpToolArgs<'propose_revert'>).taskId! } : {})
                : gitOps.proposeMerge(caller.runId, (args as McpToolArgs<'propose_merge'>).source, (args as McpToolArgs<'propose_merge'>).target);
        return card.then((op) => ({ cardId: op.id, kind: op.kind, next: '卡片已交给用户在桌面上确认；确认前不会执行' }));
      }
      case 'propose_cleanup': {
        const cleanup = this.deps.cleanup?.();
        if (!cleanup) throw new CodedError('unavailable', '工作树清理功能未启用');
        return cleanup.proposeFromRun(caller.runId).then((record) => {
          const count = (c: string) => record.scan.items.filter((i) => i.category === c).length;
          return {
            cardId: record.id,
            counts: { clean: count('clean'), dirty: count('dirty'), commits: count('commits'), keep: count('keep') },
            items: record.scan.items.map((i) => ({ path: i.path, branch: i.branch, category: i.category, reasons: i.reasons })),
            next: '清理卡片已交给用户在桌面上确认；盘点没有改动任何东西，确认前不会删',
          };
        });
      }
      case 'propose_plan': {
        const plans = this.deps.plans?.();
        if (!plans) throw new CodedError('unavailable', '计划功能未启用');
        return plans.propose(caller.runId, args as McpToolArgs<'propose_plan'>).then(({ plan, preflight }) => {
          const issues = preflight.status === 'issues';
          let next = '计划已交给用户确认；确认前不会执行';
          if (issues) next = '开工预检发现提到的文件在独立工作树里拿不到（列在计划卡片上，选项也在卡片上）；用一两句告诉用户要他在计划卡片上选，不要另外列编号清单';
          // 简单计划会自动确认（2026-12-02 实测：协调助手照旧说「请确认计划卡片」，其实 30 秒后就自己确认了）
          else if (plan.autoConfirmAt) next = `这是简单计划，${plan.autoConfirmAt} 会自动确认并开始执行，用户在这之前可以撤回或退回；不要让用户去确认，告诉他会自动开始就行`;
          return {
            taskId: plan.taskId,
            planId: plan.id,
            revision: plan.revision,
            status: plan.status,
            ...(plan.autoConfirmAt ? { autoConfirmAt: plan.autoConfirmAt } : {}),
            ...(issues ? { preflightIssues: preflight.issues } : {}),
            next,
          };
        });
      }
      case 'cancel_task': {
        const stop = this.deps.stop?.();
        if (!stop) throw new CodedError('unavailable', '停止任务功能未启用');
        return stop.cancelFromTool(caller.runId, (args as McpToolArgs<'cancel_task'>).task);
      }
      case 'set_focus':
        return this.setFocus(caller, args as McpToolArgs<'set_focus'>, before);
      case 'ask_coordinator':
        return this.askCoordinator(caller, (args as McpToolArgs<'ask_coordinator'>).question);
      case 'get_reply': {
        const { requestId, waitSeconds } = args as McpToolArgs<'get_reply'>;
        return this.getReply(caller, requestId, waitSeconds);
      }
      case 'answer_request': {
        const { requestId, answer, toUser } = args as McpToolArgs<'answer_request'>;
        return toUser ? this.escalateRequest(caller, requestId, answer) : this.answerRequest(caller, requestId, answer);
      }
    }
    throw new CodedError('bad_request', `没有工具 ${tool}`);
  }

  /** 请示（P4-16）：记下原话和编号，交给项目的代批席位；主对话不出声。 */
  private askCoordinator(caller: McpCaller, question: string) {
    const { store } = this.deps;
    const run = store.runs.getRun(caller.runId);
    const subtask = run && store.tasks.getSubtask(run.subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    if (!run || !subtask || !task) throw new CodedError('not_found', '找不到这次执行所在的任务');
    if (taskMachine.isTerminal(task.status)) throw new CodedError('conflict', '任务已经结束，不能再请示');
    if (task.stopRequestedAt) throw new CodedError('conflict', '任务已经叫停，请停下手里的工作，不要再请示');
    const { record, events } = store.agentRequests.create({ taskId: task.id, subtaskId: subtask.id, runId: run.id, fromRole: caller.role, body: question });
    this.deps.publish(events);
    return { requestId: record.id, next: `已交给协调助手；用 get_reply（requestId=${record.id}）等回复` };
  }

  /** 等回复：每半秒看一次，直到有回复、被取消、令牌作废或超时。只能取自己这个节点的请示（续做的 Run 也能取）。 */
  private async getReply(caller: McpCaller, requestId: string, waitSeconds: number) {
    const { store } = this.deps;
    const own = store.runs.getRun(caller.runId)?.subtaskId;
    const first = store.agentRequests.get(requestId);
    if (!first || first.subtaskId !== own) throw new CodedError('not_found', `没有这条请示：${requestId}`);
    const now = this.deps.now ?? Date.now;
    const deadline = now() + waitSeconds * 1000;
    for (;;) {
      const request = store.agentRequests.get(requestId)!;
      if (request.status === 'answered') return { status: 'answered', answer: request.answer };
      if (request.status === 'cancelled') return { status: 'cancelled', reason: request.answer, next: '任务已结束，停下' };
      if (!this.stillValid(caller)) return { status: 'cancelled', reason: '这次执行已结束', next: '停下' };
      if (now() >= deadline) {
        const waiting = request.escalatedAt ? '已转给用户，用户还没回复' : '还没回复';
        return { status: 'pending', next: `${waiting}：可以再等一次，或按最稳妥的理解继续，并在 submit_result 里写明` };
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  /** 协调助手回复请示：只能回自己项目里的、还开着的那条，只回一次。 */
  private answerRequest(caller: McpCaller, requestId: string, answer: string) {
    const { store } = this.deps;
    const request = this.ownRequest(caller, requestId);
    if (request.escalatedAt) throw new CodedError('conflict', '这条请示已经转给用户，等用户的答复');
    if (request.status === 'open') this.requireUserOrTask(caller, '不能回复成员的请示；要回复就用 toUser=true 把问题转给他，由他答');
    const change = store.agentRequests.answer(requestId, answer, caller.runId);
    if (!change) throw new CodedError('conflict', request.status === 'answered' ? '这条请示已经回复过了' : '这条请示已经结束（任务叫停或结束）');
    this.deps.publish(change.events);
    return { requestId, status: 'answered', next: '回复已交给发起请示的助手' };
  }

  /** 只能处理自己项目里的请示。 */
  private ownRequest(caller: McpCaller, requestId: string) {
    const { store } = this.deps;
    const request = store.agentRequests.get(requestId);
    const own = store.runs.getRun(caller.runId);
    const ownTask = own && store.tasks.getSubtask(own.subtaskId);
    const workspace = ownTask && store.tasks.getTask(ownTask.taskId)?.workspaceId;
    if (!request || store.tasks.getTask(request.taskId)?.workspaceId !== workspace) throw new CodedError('not_found', `没有这条请示：${requestId}`);
    return request;
  }

  /** 协调助手把请示转给用户（要用户拿主意）：在发起任务的对话里问一个带编号的问题，用户的答复直接交回请示的助手。 */
  private escalateRequest(caller: McpCaller, requestId: string, question: string) {
    const request = this.ownRequest(caller, requestId);
    if (request.status !== 'open') throw new CodedError('conflict', request.status === 'answered' ? '这条请示已经回复过了' : '这条请示已经结束（任务叫停或结束）');
    if (request.escalatedAt) throw new CodedError('conflict', '这条请示已经转给用户了');
    const coordinator = this.deps.coordinator?.();
    if (!coordinator) throw new CodedError('unavailable', '转给用户的功能未启用');
    const ref = coordinator.askForRequest(request, question);
    if (!ref) throw new CodedError('conflict', '没有可以问用户的对话，或这条请示已经结束；请直接回复');
    return { requestId, status: 'escalated', question: ref, next: '已转给用户；用户的答复会直接交回发起请示的助手，你不用再回复' };
  }

  /**
   * set_focus(0)：手动的免打扰结束；通知规则的时段只有用户这一轮亲口说了（和 pref_update 同一个条件）才「这次先关掉」，
   * 否则照管，返回里写明（监督审 55ed1ba K6）。
   */
  private setFocus(caller: McpCaller, { minutes, silent, exceptProjects, exceptTasks }: McpToolArgs<'set_focus'>, before: ReadonlySet<string>) {
    const delivery = this.deps.delivery?.();
    if (!delivery) throw new CodedError('unavailable', '免打扰功能未启用');
    // 同一轮里调过 set_focus 不算读过外部内容（调错了改对再调、改时长，监督审 29ac31e M3）；
    // 只有「结束」并拿回了摘要的那一次算（摘要里有成员写的字，监督审 047d0d2 N1）
    const own = this.focusSummaryRead.has(caller.runId) ? before : new Set([...before].filter((t) => t !== 'set_focus'));
    const round = this.preferenceRound(caller, own);
    if (minutes === 0) {
      const prior = delivery.view();
      if (!prior.active) return { active: false, summary: null, next: '现在没有免打扰，不用结束' };
      // 外部客户端的话开的那一轮：不替他结束
      if (!this.userOrTaskRound(caller)) return { active: true, summary: null, ask: '要现在结束免打扰吗？', next: '免打扰没有结束：这一轮不是用户本人说的。把 ask 原样问他，他答了再办' };
      const manual = prior.rules.length === 0;
      const skipRules = round?.ownWords !== undefined && round.onlyPaldockTools;
      // 写进这段对话的说法：项目里只有这个项目的，全文在个人空间
      const ended = delivery.endIn(this.workspaceOfRun(caller) ?? null, skipRules);
      const { skipped } = ended;
      const summary = ended.active && !manual ? null : ended.summary;
      if (summary) this.focusSummaryRead.add(caller.runId);
      if (ended.active) {
        const head = manual ? '手动的免打扰结束了，但' : '没有手动的免打扰；';
        return { active: true, rules: ended.rules, summary, next: `${head}${ended.rules.join('；')}还在管。要这次先关掉，请用户在左栏点「这次先关掉」，或者亲口说一句` };
      }
      const told = summary ? '把摘要告诉用户' : '期间没有压住的事';
      // 这一下把规则时段这次先关掉了：返回里写明，叫它转述（监督审 047d0d2 S1）
      if (!skipped.texts.length && !skipped.far) return { active: false, summary, next: `免打扰已结束；${told}` };
      return { active: false, summary, skippedRules: skipped.texts, next: `免打扰已结束；${told}。再告诉用户：${rulesSkippedText(skipped)}` };
    }
    // 设免打扰：只认用户亲口说、到这次调用为止只用过 PalDock 工具的那一轮（事件唤醒的、读过外部内容的、群里的都不行）；状态不变
    if (!round || round.ownWords === undefined || !round.onlyPaldockTools) {
      const group = this.deps.coordinator?.()?.chatRound(caller.runId)?.group === true;
      this.deps.store.audit.append(`run:${caller.runId}`, 'mcp.set_focus', caller.runId, 'denied:own_words_only');
      throw new CodedError('unauthorized', group ? FOCUS_GROUP_TEXT : FOCUS_OWN_WORDS_TEXT);
    }
    const { tasks } = this.deps.store;
    const workspaces = tasks.listWorkspaces();
    const exceptions = [
      ...exceptProjects.map((name) => {
        const named = workspaces.filter((x) => x.name === name);
        if (!named.length) throw new CodedError('not_found', `没有叫「${name}」的项目；现有项目：${workspaces.map((x) => x.name).join('、')}`);
        // 重名的不挑第一个（监督审 29ac31e M4）
        if (named.length > 1) throw new CodedError('conflict', `有 ${named.length} 个叫「${name}」的项目，分不清是哪一个。请用户先给其中一个改名，或者不点名。`);
        return { kind: 'workspace' as const, id: named[0]!.id };
      }),
      ...exceptTasks.map((ref) => {
        const prefix = taskIdPrefix(ref.replace(/^#/, '').toLowerCase());
        const found = prefix ? tasks.findTasksByIdPrefix(prefix, 2) : [];
        if (found.length !== 1) throw new CodedError('not_found', `找不到任务 ${ref}，或编号不唯一`);
        return { kind: 'task' as const, id: found[0]!.id };
      }),
    ];
    const view = delivery.set({ minutes, mode: silent ? 'silent' : 'exceptions', exceptions });
    if (view.exceptions.some((e) => e.kind === 'task')) this.focusTaskNamed.add(caller.runId);
    // 「设」的返回不带上一次免打扰结束的摘要（里面有成员写的字）：设的结果全是宿主写的，同一轮接着设才放得行（监督审 43dc567 N3）
    const { lastSummary: _summary, ...shown } = view;
    const focusIntent = this.deps.focusIntent?.();
    if (!focusIntent) return { ...shown, next: '已设好。用一句话告诉用户：到几点结束、哪些例外（或完全静音），期间审批照常到期；可以随时说「结束免打扰」' };
    focusIntent.receipt(round.sessionId, view);
    return { ...shown, next: 'PalDock 已经发了回执，不用再说一遍' };
  }

  private approvalConversation(): ApprovalConversation {
    const service = this.deps.approvals?.();
    if (!service) throw new CodedError('unavailable', '审批对话功能未启用');
    return service;
  }

  private kickoffService(): KickoffService {
    const service = this.deps.kickoff?.();
    if (!service) throw new CodedError('unavailable', '开工会功能未启用');
    return service;
  }

  private coordinatorService(): CoordinatorService {
    const service = this.deps.coordinator?.();
    if (!service) throw new CodedError('unavailable', '主会话功能未启用');
    return service;
  }

  /** 这次 Run 是审阅 Run 时返回它（submit_review 只对审阅 Run 开放，submit_result 只对工作 Run）。 */
  private reviewRun(caller: McpCaller) {
    const run = this.deps.store.runs.getRun(caller.runId);
    return run?.purpose === 'review' ? run : undefined;
  }

  /** 审阅结论绑定到被审的那次工作 Run 和它的提交；每次审阅 Run 只收一份，闸门在审阅 Run 结束后按它推进。 */
  private submitReview(caller: McpCaller, decision: 'accept' | 'rework', reason: string, requirementMet: boolean) {
    const { store } = this.deps;
    const review = this.reviewRun(caller);
    if (!review) throw new CodedError('unauthorized', '只有审阅这次交付的 Run 能交审阅结论');
    const subtask = store.tasks.getSubtask(review.subtaskId);
    const work = store.runs.latestRun(review.subtaskId);
    if (subtask?.status !== 'review' || subtask.gateStage !== 'review' || !work) throw new CodedError('conflict', '这次交付已不在审阅中');
    if (store.runs.reviewOf(review.id)) throw new CodedError('conflict', '这次审阅已经交过结论');
    const commitSha = store.runs.getResult(work.id)?.commitSha ?? null;
    const { record, events } = store.runs.addReview(work.id, decision, reason, { runId: review.id, commitSha, requirementMet });
    this.deps.publish(events);
    return { reviewId: record.id, decision, commitSha, next: '结论已记下；这次审阅结束后 PalDock 会据此放行或退回' };
  }

  private outputs(): OutputService {
    const service = this.deps.outputs?.();
    if (!service) throw new CodedError('unavailable', '代存文件功能未启用');
    return service;
  }

  private userActions(): UserActionService {
    const service = this.deps.userActions?.();
    if (!service) throw new CodedError('unavailable', '「需要你做」卡片功能未启用');
    return service;
  }

  private mentions(): MentionService {
    const service = this.deps.mentions?.();
    if (!service) throw new CodedError('unavailable', '任务群答复功能未启用');
    return service;
  }

  private hosted(): HostedProcessService {
    const service = this.deps.hosted?.();
    if (!service) throw new CodedError('unavailable', '托管进程功能未启用');
    return service;
  }

  private getTask(caller: McpCaller) {
    const { store } = this.deps;
    const run = store.runs.getRun(caller.runId);
    const subtask = run && store.tasks.getSubtask(run.subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    if (!task || !subtask) throw new CodedError('not_found', '找不到这次 Run 的子任务');
    const profile = store.agents.getProfile(caller.role);
    const node = nodeOf(store, subtask);
    const work = run.purpose === 'review' ? store.runs.latestRun(subtask.id) : undefined;
    const delivered = work && store.runs.getResult(work.id);
    const requirement = store.requirements.current(task.id, subtask.id);
    return {
      taskId: task.id,
      title: task.title,
      goal: task.goal,
      // 验收依据是你的原话（AU-00）；goal 和子任务目标只是执行说明
      requirement: requirement ? { version: requirement.version, source: requirement.source, text: requirement.body } : null,
      subtask: { id: subtask.id, goal: subtask.goal, attempt: run.attempt, reworkCount: subtask.reworkCount },
      role: { name: caller.role, displayName: profile?.displayName, duty: profile?.description, deliveryScope: profile?.deliveryScope ?? [] },
      // 只给已确认的检查命令；未确认的不会运行，也不让助手据此行事
      checkCommand: task.checkConfirmedAt ? task.checkCommand : null,
      // 计划节点：标题、相关路径和上游的交接（上游改动在任务集成分支上线前不在这个 worktree 里）
      ...(node ? { node: { key: node.key, title: node.title, paths: node.paths }, upstream: upstreamOf(store, subtask) } : {}),
      // 审阅 Run：被审的提交、基线、改动统计和开发助手的交接
      ...(work
        ? {
            review: {
              commitSha: delivered?.commitSha ?? null,
              baseCommit: subtask.baseCommit,
              diffStat: delivered?.diffStat ?? null,
              handoff: handoffOf(store, work.id),
            },
          }
        : {}),
    };
  }
}
