/**
 * /sessions 相关文案和实际行为一致（2026-12-01 Willem 核对）。离线，真实数据库文件。
 * - 外部 MCP 的 list_sessions 说明：按「调用它会发生什么」——不列已归档的，最近活跃的在前，一个未归档的都没有时新建一个空会话；
 * - /sessions 空列表卡片：按「在电脑上打开对话页会发生什么」——进入最近活跃的会话，一个未归档的都没有时新建一个空会话。
 * 文案里说的每一件事都在这里用真实行为核对一遍。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoordinatorService, sessionsCard } from '@paldock/application';
import { EXTERNAL_TOOLS } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

let root = '';
let store: Store | undefined;

async function setup() {
  root = mkdtempSync(join(tmpdir(), 'paldock-sessions-copy-'));
  mkdirSync(join(root, 'repo'));
  mkdirSync(join(root, 'data'));
  store = await openStore(join(root, 'data'));
  const coordinator = new CoordinatorService({ store, supervisor: undefined as never, publish: () => {}, log: () => {} });
  const workspaceId = store.tasks.ensureWorkspace('repo', join(root, 'repo')).id;
  return { coordinator, workspaceId, s: store };
}

afterEach(() => {
  store?.close();
  store = undefined;
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  root = '';
});

describe('/sessions 文案和实际行为一致', () => {
  it('空列表卡片：说明已归档的不列出，打开对话页进入最近活跃的会话、一个未归档的都没有时新建空会话', () => {
    const card = sessionsCard([], null, null, () => 't', { offset: 0, pages: 1, page: 1 });
    expect(card.title).toBe('没有可以切换的会话');
    expect(card.lines.join('\n')).toBe('已归档的会话不在这里列出。在电脑上的 PalDock 里打开这个项目的对话页，会进入最近活跃的会话；一个未归档的都没有时会新建一个空会话。');
  });

  it('list_sessions 的说明和行为：不列已归档的、最近活跃的在前；一个未归档的都没有时新建一个空会话（不一定叫「默认会话」）', async () => {
    const { coordinator, workspaceId, s } = await setup();
    expect(EXTERNAL_TOOLS.list_sessions.description).toContain('不含已归档的');
    expect(EXTERNAL_TOOLS.list_sessions.description).toContain('新建一个空会话');
    // 一个会话都没有：新建一个空会话（第一个叫「默认会话」）
    const first = coordinator.sessions(workspaceId);
    expect(first.map((x) => x.title)).toEqual(['默认会话']);
    expect(s.coordinator.recentMessages(first[0]!.sessionId, 10)).toHaveLength(0);
    // 再建一个、说一句话：最近活跃的在前
    const second = coordinator.newSession(workspaceId, '第二个');
    s.messages.append(second.sessionId, 'user', '你好');
    expect(coordinator.sessions(workspaceId).map((x) => x.title)).toEqual(['第二个', '默认会话']);
    // 都归档了：不列已归档的，新建一个空会话（这时叫「会话 3」，不是「默认会话」）
    coordinator.archiveSession(first[0]!.sessionId, true);
    coordinator.archiveSession(second.sessionId, true);
    const after = coordinator.sessions(workspaceId);
    expect(after).toHaveLength(1);
    expect(after[0]!.title).toBe('会话 3');
    expect(after[0]!.archivedAt ?? null).toBeNull();
    // /sessions（overview）同样不列已归档的
    expect(coordinator.overview().map((o) => o.session.title)).toEqual(['会话 3']);
  });
});
