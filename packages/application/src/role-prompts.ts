import { CodedError, type RolePromptParts, type RolePromptView, type StorePort } from '@paldock/contracts';
import { COORDINATOR_ROLE } from './members.js';
import { mainInstructions, personalSpaceInstructions, roleInstructions, withProfile, withRolePrompt } from './prompts.js';
import { refreshRole } from './session-refresh.js';
import { roleName } from './task-service.js';


/** 这个角色的基础运行约定（不带档案和补充）：协调助手按项目的工作模式，其余按角色。 */
function baseOf(store: StorePort, workspaceId: string, role: string, executor?: string): string {
  const project = store.tasks.getWorkspace(workspaceId);
  if (!project) throw new CodedError('not_found', '项目不存在');
  // 个人空间（AU-16）：只有协调助手，说明另加个人空间的补充；没有单人模式
  if (project.kind === 'personal') return personalSpaceInstructions(project);
  return role === COORDINATOR_ROLE ? mainInstructions(project, store.projectSettings.get(workspaceId), undefined, executor) : roleInstructions({ name: role, displayName: roleName(store, role) }, project);
}

/**
 * 这个项目这个助手开新会话时拿到的说明（AU-20 / AU-21）：基础运行约定 → 使用者档案 → 这个助手的三段。
 * 协调助手（主对话，团队或单人）和各专业助手都走这里；代批席位不走。executor：协调助手这一轮用的执行器（评估开关开着时 Claude 多一条命令写法的规则）。
 */
export function instructionsFor(store: StorePort, workspaceId: string, role: string, draft?: RolePromptParts, executor?: string): string {
  const profile = store.userProfile.get()?.body;
  return withRolePrompt(withProfile(baseOf(store, workspaceId, role, executor), profile), draft ?? store.rolePrompts.get(workspaceId, role));
}

/** 项目页「编辑提示词」弹框（AU-21）。单人模式下协调助手那一行叫「单人助手」（两种模式共用这三段）。draft：还没保存的三段，用来预览拼好的全文。 */
export function rolePromptView(store: StorePort, workspaceId: string, role: string, draft?: RolePromptParts): RolePromptView {
  // base 先算：项目不存在时在这里报 not_found
  const base = baseOf(store, workspaceId, role);
  return {
    workspaceId,
    role,
    roleName: role === COORDINATOR_ROLE && store.projectSettings.get(workspaceId).mode === 'solo' ? '单人助手' : roleName(store, role),
    base,
    profile: store.userProfile.get()?.body ?? null,
    prompt: store.rolePrompts.get(workspaceId, role),
    final: instructionsFor(store, workspaceId, role, draft),
  };
}

/** 存三段，再让这个项目的这个助手换新会话（AU-20 的同一条路）。 */
export function saveRolePrompt(store: StorePort, input: RolePromptParts & { workspaceId: string; role: string; expectedVersion: number }): RolePromptView {
  return store.transaction(() => {
    store.rolePrompts.set(input);
    refreshRole(store, input.workspaceId, input.role);
    return rolePromptView(store, input.workspaceId, input.role);
  });
}
