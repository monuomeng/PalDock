import { AgentRole, type RefreshPlan, type StorePort } from '@paldock/contracts';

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
    else roles.push({ role: session.role, name: nameOf(store, session.role), busy: session.status === 'busy' });
  }
  const projects = [...byProject.values()];
  return { projects, sessions: projects.reduce((n, p) => n + p.conversations + p.roles.length, 0) };
}

const nameOf = (store: StorePort, role: string) => {
  const parsed = AgentRole.safeParse(role);
  return (parsed.success && store.agents.getProfile(parsed.data)?.displayName) || role;
};

/** 照 refreshPlan 的范围记下换新会话；返回记下的范围。 */
export function requestRefresh(store: StorePort): RefreshPlan {
  return store.transaction(() => {
    const plan = refreshPlan(store);
    store.coordinator.requestFresh(store.coordinator.startedChatSessions().map((s) => s.sessionId));
    for (const session of store.roleSessions.started()) store.roleSessions.requestRetire(session.id);
    return plan;
  });
}
