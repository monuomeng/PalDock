import { CodedError, type ApprovalStrictness, type ProjectAgentSettings, type RoleIsolation, type StorePort, type TaskRecord, type WorkspaceAccess } from '@paldock/contracts';

/** 任务实际用的工作区方式：开工预检里选了「这个任务改用共享当前分支」的按任务（AU-00），其余跟项目设置走。 */
export type TaskModeSource = Pick<TaskRecord, 'workspaceId' | 'workspaceMode'>;
export function modeOf(store: StorePort, task: TaskModeSource): 'current' | 'worktree' {
  return task.workspaceMode ?? store.tasks.getWorkspace(task.workspaceId)?.workspaceMode ?? 'worktree';
}

/** 开工预检里能不能选「这个任务改用共享当前分支」：节点还没开工（任务是草稿），而且现在用独立工作目录。 */
export const canShareTask = (store: StorePort, task: TaskModeSource & Pick<TaskRecord, 'status'>) => task.status === 'draft' && modeOf(store, task) !== 'current';

/** 这个任务改用了共享当前分支，而项目默认是独立工作目录（卡片和任务详情上要写明）。 */
export const sharedOverride = (store: StorePort, task: TaskModeSource) => task.workspaceMode === 'current' && store.tasks.getWorkspace(task.workspaceId)?.workspaceMode !== 'current';

/** 一次 Run 在项目里的写入方式与审批严格度（2026-11-26 已定，项目级助手设置）。 */
export interface RunPolicy {
  isolation: RoleIsolation;
  approval: ApprovalStrictness;
}

/**
 * 库里的审批严格度怎么用（0.4.0 挡发布 #6，监督线程 2026-12-16 定）：0.3.11 项目页能按角色和单人设，P4 团队委托改版去掉了入口
 * （Willem 2026-11-27，team-delegation/plan.md 4.1），库里留着的值界面上看不到也改不回。high_only（只审批高风险）一律按
 * worktree_auto 算，不再让只读角色越过沙箱的写命令直接放行；all（每条都审批）原样传：有任务授权的那一轮结果和默认相同（只是按授权放行），
 * 没有任务授权的那一轮（审阅、单人模式的对话）Claude 时每条都问你（tests/integration/stored-strictness.test.ts）。没有入口改回，写在已知限制里。
 */
const strictness = (stored: ApprovalStrictness): ApprovalStrictness => (stored === 'high_only' ? 'worktree_auto' : stored);

/**
 * 按项目设置算这次 Run 的隔离与审批：
 * - 主会话（对话）：团队模式下协调助手只读、每条都审批（现行规则）；单人模式按单人设置。
 * - 工作 Run、审阅 Run：按角色在这个项目里的设置（没有设置行时按默认）。
 */
export function runPolicy(store: StorePort, task: TaskModeSource, role: string, mode: 'work' | 'review' | 'conversation'): RunPolicy {
  const { workspaceId } = task;
  // 个人空间（AU-16）：只有协调助手，一律只读（不看单人模式的设置）
  if (store.tasks.getWorkspace(workspaceId)?.kind === 'personal') return { isolation: 'readonly', approval: 'all' };
  if (mode === 'conversation') {
    const settings = store.projectSettings.get(workspaceId);
    return settings.mode === 'solo' ? { isolation: settings.soloIsolation, approval: strictness(settings.soloApproval) } : { isolation: 'readonly', approval: 'all' };
  }
  const setting = store.projectSettings.role(workspaceId, role);
  // 当前工作区方式（2026-11-26 已定，新项目默认）：所有角色都在项目目录里，可写角色直接改，只读角色只读
  if (modeOf(store, task) === 'current') {
    return { isolation: setting.isolation === 'readonly' ? 'readonly' : 'direct', approval: strictness(setting.approval) };
  }
  return { isolation: setting.isolation, approval: strictness(setting.approval) };
}

/** 这个角色的计划节点是不是在项目目录里干活（当前工作区方式，或角色设成直接改）。 */
export function worksInProject(store: StorePort, task: TaskModeSource, role: string): boolean {
  return modeOf(store, task) === 'current' || store.projectSettings.role(task.workspaceId, role).isolation === 'direct';
}

export const isSolo = (store: StorePort, workspaceId: string) => store.projectSettings.get(workspaceId).mode === 'solo';

/** 能力检查用的访问级别：只读按只读检查，其余按可写。 */
export const accessOf = (isolation: RoleIsolation): WorkspaceAccess => (isolation === 'readonly' ? 'read' : 'worktree_write');

/** 「直接在项目目录里改」改的是你当前的分支：改成它时要明确确认。 */
export function assertDirectConfirmed(next: RoleIsolation | undefined, current: RoleIsolation, confirmed: boolean | undefined): void {
  if (next === 'direct' && current !== 'direct' && !confirmed) {
    throw new CodedError('bad_request', '「直接在项目目录里改」会改你当前的分支和工作区，请确认后再开启');
  }
}

export type { ProjectAgentSettings };
