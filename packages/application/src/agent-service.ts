import {
  AgentRole,
  CodedError,
  EXECUTORS,
  type AgentOverrideRecord,
  type AgentSettings,
  type ConnectionTest,
  type Executor,
  type ModelOption,
  type PersistentEvent,
  type ProjectAssistantsView,
  type ProjectGrantPatch,
  type ProjectRolePatch,
  type ProjectSettingsPatch,
  type RuntimeAdapter,
  type StorePort,
} from '@paldock/contracts';
import { accessOf, assertDirectConfirmed } from './project-policy.js';
import { hasRolePrompt } from './prompts.js';
import { lockReason } from './role-roster.js';
import { roleName } from './task-service.js';
import { checkCapability, deriveScope, enforcementGaps, projectGrantRule } from '@paldock/domain';
import { isPersonalSpace, PERSONAL_SETTINGS_FIXED } from './personal-space.js';

export interface AgentServiceDeps {
  store: StorePort;
  runtimes: Readonly<Record<string, RuntimeAdapter>>;
  publish(events: PersistentEvent[]): void;
}

/** 设置页「助手」：角色的执行器、按项目的覆盖，以及每个角色当前执行器的能力检查。 */
export class AgentService {
  /** 每个执行器最近一次「测试连接」：只在内存里（AU-07，不存库）。 */
  private readonly tests = new Map<string, ConnectionTest>();

  constructor(private readonly deps: AgentServiceDeps) {}

  /** 设置页「助手」：执行器检测有缓存（AU-01②），refresh 即「重新检测」（刚装好或登录后）；两个执行器并行检查。 */
  async settings(refresh = false): Promise<AgentSettings> {
    const adapters = EXECUTORS.flatMap((name) => (this.deps.runtimes[name] ? [this.deps.runtimes[name]] : []));
    if (refresh) for (const adapter of adapters) adapter.refresh?.();
    const runtimes = await Promise.all(adapters.map((adapter) => adapter.discover()));
    const discovered = new Map(runtimes.map((d) => [d.runtime, d]));
    const agents = this.deps.store.agents
      .listProfiles()
      .map((profile) => ({ profile, check: checkCapability(profile.workspaceAccess, profile.executor, discovered.get(profile.executor)) }));
    return { agents, runtimes, tests: Object.fromEntries(this.tests) };
  }

  /**
   * 「测试连接」（AU-07）：清掉这个执行器的检测缓存再检测一次。检测只跑程序自己的 --version 和登录状态命令，
   * 不起会话、不发模型请求；模型列表的缓存不动。
   */
  async testConnection(executor: Executor): Promise<ConnectionTest> {
    const adapter = this.deps.runtimes[executor];
    if (!adapter) throw new CodedError('not_found', '没有这个执行器');
    adapter.refreshDiscovery?.();
    const started = performance.now();
    const found = await adapter.discover();
    // 登录只在这里查（Codex）：版本能用、检测里还没有登录结果时才跑，结果只进这次测试，不进检测缓存
    const loggedIn = found.available && found.loggedIn === undefined ? await adapter.checkLogin?.() : undefined;
    const discovery = loggedIn === undefined ? found : { ...found, loggedIn };
    const test = { discovery, testedAt: new Date().toISOString(), ms: Math.round(performance.now() - started) };
    this.tests.set(executor, test);
    return test;
  }

  setExecutor(role: AgentRole, expectedVersion: number, executor: Executor, model: string | null = null): void {
    this.deps.publish(this.deps.store.agents.setExecutor(role, expectedVersion, executor, model).events);
  }

  /**
   * 执行器里可选的模型（P4-11）；拿不到时为空，界面仍可手填。缓存和合并同时请求在 CachedRuntime 里（AU-01②），
   * refresh 即「重新读取」。
   */
  async models(executor: Executor, refresh = false): Promise<ModelOption[]> {
    const adapter = this.deps.runtimes[executor];
    if (!adapter?.listModels) return [];
    if (refresh) adapter.refresh?.();
    return adapter.listModels().catch(() => []);
  }

  overrides(workspaceId: string): AgentOverrideRecord[] {
    return this.deps.store.agents.listOverrides(workspaceId);
  }

  setOverride(workspaceId: string, role: AgentRole, executor: Executor | null, model: string | null = null): void {
    this.deps.publish(this.deps.store.agents.setOverride(workspaceId, role, executor, model).events);
  }

  /**
   * 「项目 → 助手」页（2026-11-26 已定）：工作模式与单人设置，每个角色的启用、执行器、隔离方式、审批严格度、
   * 是否跳过审阅，以及按项目实际隔离方式算的能力检查。
   */
  async projectAssistants(workspaceId: string): Promise<ProjectAssistantsView> {
    const { store } = this.deps;
    const workspace = store.tasks.getWorkspace(workspaceId);
    if (!workspace) throw new CodedError('not_found', '项目不存在');
    const discovered = new Map(
      (await Promise.all(EXECUTORS.flatMap((name) => (this.deps.runtimes[name] ? [this.deps.runtimes[name].discover()] : [])))).map((d) => [d.runtime, d]),
    );
    const overrides = new Map(store.agents.listOverrides(workspaceId).map((o) => [o.role, o]));
    const settings = store.projectSettings.get(workspaceId);
    const grant = store.grants.project(workspaceId);
    const active = store.projectSettings.activeSteps(workspaceId);
    // 协调助手也在这张表里（执行器、模型、提示词）；启用、隔离那些更多设置界面上只列专业助手
    const roles = store.agents
      .listProfiles()
      .map((profile) => {
        const setting = store.projectSettings.role(workspaceId, profile.role);
        const override = overrides.get(profile.role);
        const executor = override?.executor ?? profile.executor;
        return {
          profile,
          setting,
          executor,
          override: override?.executor ?? null,
          model: override ? override.model : profile.model,
          skipReview: workspace.autoPolicy.skipReviewRoles.includes(profile.role),
          check: checkCapability(accessOf(setting.isolation), executor, discovered.get(executor)),
          promptEdited: hasRolePrompt(store.rolePrompts.get(workspaceId, profile.role)),
          sourceTaskTitle: setting.sourceTaskId ? (store.tasks.getTask(setting.sourceTaskId)?.title ?? null) : null,
          lockReason: lockReason(setting, active[profile.role] ?? 0),
          gaps: enforcementGaps(executor, process.platform, deriveScope(grant, { role: profile.role, workspaceMode: workspace.workspaceMode, cwd: '', projectRoot: '', verify: null })),
        };
      });
    const soloExecutor = (settings.soloExecutor ?? executorOfRole(store, workspaceId, 'coordinator')) as Executor;
    return { workspace, settings, grant, grantRule: projectGrantRule(grant), soloExecutor, roles };
  }

  /** 项目授权（P4-14）：整个项目只配置一次；「完全访问」放宽的是执行器本身的访问边界，要明确确认。 */
  setProjectGrant(workspaceId: string, expectedVersion: number, patch: ProjectGrantPatch, confirmFull: boolean | undefined): void {
    const { store } = this.deps;
    if (!store.tasks.getWorkspace(workspaceId)) throw new CodedError('not_found', '项目不存在');
    if (patch.access === 'full' && store.grants.project(workspaceId).access !== 'full' && !confirmFull) {
      throw new CodedError('bad_request', '「完全访问」会让助手在项目外也能读写，请确认后再开启');
    }
    this.deps.publish(store.grants.setProject(workspaceId, expectedVersion, patch).events);
  }

  /** 工作模式与单人设置；单人模式改成「直接在项目目录里改」要带确认。 */
  setProjectMode(workspaceId: string, expectedVersion: number, patch: ProjectSettingsPatch, confirmDirect?: boolean): void {
    const { store } = this.deps;
    if (!store.tasks.getWorkspace(workspaceId)) throw new CodedError('not_found', '项目不存在');
    if (isPersonalSpace(store, workspaceId)) throw new CodedError('bad_request', PERSONAL_SETTINGS_FIXED);
    const current = store.projectSettings.get(workspaceId);
    // 切到单人模式时，如果它默认就是直接在项目目录里改，同样要确认
    const nextIsolation = patch.soloIsolation ?? (patch.mode === 'solo' && current.mode !== 'solo' ? current.soloIsolation : undefined);
    assertDirectConfirmed(nextIsolation, patch.mode === 'solo' && current.mode !== 'solo' ? 'worktree' : current.soloIsolation, confirmDirect);
    this.deps.publish(store.projectSettings.set(workspaceId, expectedVersion, patch).events);
  }

  /** 角色在项目里的启用、隔离方式、审批严格度；改成「直接在项目目录里改」要带确认。 */
  setProjectRole(workspaceId: string, role: AgentRole, expectedVersion: number, patch: ProjectRolePatch, confirmDirect?: boolean): void {
    const { store } = this.deps;
    if (!store.tasks.getWorkspace(workspaceId)) throw new CodedError('not_found', '项目不存在');
    if (role === 'coordinator') throw new CodedError('bad_request', '协调助手在团队模式下总是启用；单人设置在工作模式里改');
    if (isPersonalSpace(store, workspaceId)) throw new CodedError('bad_request', PERSONAL_SETTINGS_FIXED);
    const current = store.projectSettings.role(workspaceId, role);
    // 撤掉前核对（AU-22）：审阅助手一直在；还有步骤排队或在跑的做完才能撤
    const locked = patch.enabled === false && lockReason(current, store.projectSettings.activeSteps(workspaceId)[role] ?? 0);
    if (locked) throw new CodedError('conflict', `${roleName(store, role)}${locked}`);
    assertDirectConfirmed(patch.isolation, current.isolation, confirmDirect);
    this.deps.publish(store.projectSettings.setRole(workspaceId, role, expectedVersion, patch).events);
  }
}

/** 角色在项目里实际会用的执行器（项目覆盖优先，否则角色默认；不认识的角色原样返回）。 */
export function executorOfRole(store: StorePort, workspaceId: string, role: string): string {
  const parsed = AgentRole.safeParse(role);
  return (parsed.success && store.agents.resolveExecutor(workspaceId, parsed.data)) || role;
}

/**
 * 角色在项目里实际会用的执行器和模型（界面写「谁在用什么」，2026-12-04）。override 是计划节点或单人模式指定的执行器；
 * 模型属于执行器（P4-11，同 RunSupervisor.executorOf）：实际用的执行器就是角色设置的那个时才带设置的模型，否则 null（执行器默认）。
 */
export function agentOfRole(store: StorePort, workspaceId: string, role: string, override?: string | null): { executor: string; model: string | null } {
  const parsed = AgentRole.safeParse(role);
  const resolved = parsed.success ? store.agents.resolveAgent(workspaceId, parsed.data) : undefined;
  const executor = override ?? resolved?.executor ?? role;
  return { executor, model: resolved?.executor === executor ? resolved.model : null };
}
