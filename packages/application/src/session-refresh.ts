import type { RefreshPlan, StorePort } from '@paldock/contracts';
import { roleName } from './task-service.js';

/**
 * 「现在就让助手换新会话」（AU-20）：使用者档案只在会话开头发一次，要马上用上就让开过会话的助手换新会话。
 * 协调助手：对话记「下次唤醒开新会话」（迁移 050），下次唤醒用滚动摘要和最近的消息开新会话；
 * 专业助手：走现成的轮换（retire_requested），下一轮先写摘要再换。正在跑的那一轮都不打断。没开过会话的不用换。
 */
export function refreshPlan(store: StorePort): RefreshPlan {
  const byProject = new Map<string, RefreshPlan['projects'][number]>();
  const entry = (workspaceId: string) => {
    let row = byProject.get(workspaceId);
    if (!row) {
      row = { workspaceId, name: store.tasks.getWorkspace(workspaceId)?.name ?? workspaceId, conversations: 0, roles: [] };
      byProject.set(workspaceId, row);
    }
    return row;
  };
  for (const chat of store.coordinator.startedChatSessions()) entry(chat.workspaceId).conversations++;
  for (const session of store.roleSessions.started()) {
    const roles = entry(session.workspaceId).roles;
    const same = roles.find((r) => r.role === session.role);
    if (same) same.busy ||= session.status === 'busy';
    else roles.push({ role: session.role, name: roleName(store, session.role), busy: session.status === 'busy' });
  }
  const projects = [...byProject.values()];
  return { projects, sessions: projects.reduce((n, p) => n + p.conversations + p.roles.length, 0) };
}

/** 改了这个项目这个助手的提示词（AU-21）：只让它换新会话。协调助手 = 这个项目开过会话的对话。 */
export function refreshRole(store: StorePort, workspaceId: string, role: string): void {
  if (role === 'coordinator') {
    store.coordinator.requestFresh(store.coordinator.startedChatSessions().filter((s) => s.workspaceId === workspaceId).map((s) => s.sessionId));
    return;
  }
  for (const session of store.roleSessions.started()) if (session.workspaceId === workspaceId && session.role === role) store.roleSessions.requestRetire(session.id);
}

/** 照 refreshPlan 的范围记下换新会话；返回记下的范围。 */
export function requestRefresh(store: StorePort): RefreshPlan {
  return store.transaction(() => {
    const plan = refreshPlan(store);
    store.coordinator.requestFresh(store.coordinator.startedChatSessions().map((s) => s.sessionId));
    for (const session of store.roleSessions.started()) store.roleSessions.requestRetire(session.id);
    return plan;
  });
}
