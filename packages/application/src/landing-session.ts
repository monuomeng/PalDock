import type { MainSessionRecord, PersistentEvent, StorePort } from '@paldock/contracts';
import { personalSpaceOf } from './personal-space.js';

/**
 * 项目的「落点会话」（2026-11-30 Willem 定：默认会话也能删）：要往项目里放一条通知、一张卡片，
 * 或者打开对话页、外部聊天没连着会话时，用最近活跃（最后一条消息最新，没有消息按创建时间）的未归档会话；
 * 一个都没有（都删了或都归档了）就新建一个空会话。不再认「项目里最早建的那个会话」。
 */
export function recentSessions(store: StorePort, workspaceId: string): MainSessionRecord[] {
  // 同一毫秒时：说过话的在前，再按后建的在前
  return store.coordinator
    .mainSessions(workspaceId)
    .filter((s) => !s.archivedAt)
    .map((s, i) => {
      const last = store.coordinator.recentMessages(s.sessionId, 1)[0];
      return { s, i, at: last?.createdAt ?? s.createdAt, spoke: last ? 1 : 0 };
    })
    .sort((a, b) => b.at.localeCompare(a.at) || b.spoke - a.spoke || b.i - a.i)
    .map(({ s }) => s);
}

/**
 * 发起这个任务的对话：tasks.from_conversation_task_id（迁移 048，提出第一版计划的那次协调助手回合所在的对话）。
 * 新建任务页直接建的、没经过协调助手的任务没有；对话删了也没有。任务群的输入框、叫停回报、对话页右栏都认这一处。
 */
export function originSession(store: StorePort, taskId: string): MainSessionRecord | undefined {
  return store.coordinator.originSession(taskId);
}

export function landingSession(store: StorePort, workspaceId: string, publish: (events: PersistentEvent[]) => void): MainSessionRecord {
  return recentSessions(store, workspaceId)[0] ?? createSession(store, workspaceId, publish);
}

/** 个人空间里只有他自己看得到的那段对话：最近活跃、没接着群的；没有就新建一个。没有个人空间（只有测试里会）返回 undefined。 */
export function privateSession(store: StorePort, publish: (events: PersistentEvent[]) => void): MainSessionRecord | undefined {
  const personal = personalSpaceOf(store);
  return personal && (recentSessions(store, personal.id).find((s) => store.channels.conversationOfMainSession(s.sessionId)?.kind !== 'group') ?? createSession(store, personal.id, publish));
}

/** 新建会话：项目里还没有会话时叫「默认会话」，否则「会话 N」（发出第一句话后自动改名）。 */
export function createSession(store: StorePort, workspaceId: string, publish: (events: PersistentEvent[]) => void, title?: string): MainSessionRecord {
  const count = store.coordinator.mainSessions(workspaceId).length;
  const { record, events } = store.coordinator.createMainSession(workspaceId, title ?? (count === 0 ? '默认会话' : `会话 ${count + 1}`));
  publish(events);
  return record;
}
