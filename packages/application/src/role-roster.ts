import { DEFAULT_PROJECT_ROLES, type PersistentEvent, type ProjectRoleSetting, type RoleAddition, type StorePort } from '@paldock/contracts';
import { roleName } from './task-service.js';

/**
 * 按任务自动加助手（AU-22）：新项目只有协调和审阅；计划里用到还没启用的角色，你确认计划时宿主在同一个事务里加上，
 * 记下因为哪个任务加的。你撤掉过的角色再被用到时，计划卡片上写明，这份计划不自动确认。
 */

/** 这份计划确认时会加上的助手，按节点里第一次出现的顺序。 */
export function rolesToAdd(store: StorePort, workspaceId: string, roles: readonly string[]): RoleAddition[] {
  return [...new Set(roles)].flatMap((role) => {
    const setting = store.projectSettings.role(workspaceId, role);
    return setting.enabled ? [] : [{ role, name: roleName(store, role), removedByYou: setting.source !== 'default' }];
  });
}

/**
 * 计划里没有一个节点会改文件（各角色在这个项目里都是只读）：这类只读调研协调助手在对话里自己查就行（2026-12-04 Willem 定），
 * 计划卡片上提示「改成直接查」，也不自动确认。
 */
export function writesNothing(store: StorePort, workspaceId: string, roles: readonly string[]): boolean {
  return roles.every((role) => store.projectSettings.role(workspaceId, role).isolation === 'readonly');
}

/** 确认计划时调用（在确认的事务里）：加上没启用的角色，来源记这个任务。 */
export function addRolesForTask(store: StorePort, workspaceId: string, taskId: string, roles: readonly string[]): PersistentEvent[] {
  return [...new Set(roles)].flatMap((role) => store.projectSettings.enableForTask(workspaceId, role, taskId)?.events ?? []);
}

/** 为什么不能撤（项目页启用勾选框旁边写出来）；能撤或没启用为 null。 */
export function lockReason(setting: ProjectRoleSetting, activeSteps: number): string | null {
  if (!setting.enabled) return null;
  if (DEFAULT_PROJECT_ROLES.includes(setting.role)) return setting.role === 'reviewer' ? '判定完成要用，不能撤' : '一直在，不能撤';
  return activeSteps > 0 ? `有 ${activeSteps} 个步骤在排队或在跑，做完才能撤` : null;
}
