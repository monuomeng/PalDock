/**
 * 分页（监督线程 2026-12-04）：任务详情只带最近 20 次执行的全部内容，更早的折成一行、点开按 runId 取（run.get）；
 * 对话页同一任务只有最新一版计划带节点，被取代的那几版折成一行。内容都是编的。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalService } from '@paldock/local-service';
import { IpcClient, createIpcPath, createToken } from '@paldock/platform';
import { CodexAdapter, MOCK_APP_SERVER_PATH } from '@paldock/runtime-codex';
import type { Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let root: string;
let service: LocalService | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pd-paging-'));
});

afterEach(async () => {
  await service?.stop();
  service = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

async function start() {
  const dataRoot = join(root, 'data');
  mkdirSync(dataRoot);
  mkdirSync(join(root, 'repo'));
  const ipcPath = createIpcPath(dataRoot);
  const token = createToken();
  service = await LocalService.start({ dataRoot, ipcPath, token, runtime: new CodexAdapter({ configuredPath: MOCK_APP_SERVER_PATH, extraEnv: { MOCK_CODEX_HOME: join(root, 'mock-home') } }), log: () => {} });
  const client = new IpcClient(() => {});
  await client.connect(ipcPath, token);
  const store = (service as unknown as { store: Store }).store;
  const workspace = store.tasks.ensureWorkspace('repo', join(root, 'repo'));
  const main = store.coordinator.createMainSession(workspace.id, '会话 1').record;
  return { client, store, workspace, main };
}

describe('任务详情和对话页分页', () => {
  it('25 次执行：最近 20 次带全，更早的折起（没结束的不折），点开取得回全文', async () => {
    const { client, store, main } = await start();
    const ids: string[] = [];
    for (let i = 1; i <= 25; i++) {
      const run = store.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'codex' }).record;
      store.messages.append(main.sessionId, 'assistant', `第 ${i} 次的回复`, run.id);
      store.runs.transitionRun(run.id, 0, 'running');
      if (i !== 3) store.runs.transitionRun(run.id, 1, 'succeeded');
      ids.push(run.id);
    }
    const detail = await client.request('task.get', { taskId: main.taskId });
    expect(detail.runs.map((r) => r.run.id)).toEqual(ids);
    const folded = detail.runs.filter((r) => r.folded).map((r) => r.run.id);
    // 第 3 次还没结束：不折
    expect(folded).toEqual([ids[0], ids[1], ids[3], ids[4]]);
    expect(detail.runs[0]).toMatchObject({ folded: true, messages: [], approvals: [], reviews: [] });
    expect(detail.runs[2]!.messages.map((m) => m.body)).toEqual(['第 3 次的回复']);
    expect(detail.runs.at(-1)!.messages.map((m) => m.body)).toEqual(['第 25 次的回复']);

    const full = await client.request('run.get', { runId: ids[0]! });
    expect(full.folded).toBeUndefined();
    expect(full.run.id).toBe(ids[0]);
    expect(full.messages.map((m) => m.body)).toEqual(['第 1 次的回复']);
    await expect(client.request('run.get', { runId: 'run_不存在' })).rejects.toThrow('这次执行不存在');
  });

  it('对话页：同一任务被新一版取代的那版折成一行（写几步），最新一版和别的任务的计划带节点', async () => {
    const { client, store, workspace, main } = await start();
    const run = store.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'codex' }).record;
    const node = (key: string) => ({ key, role: 'developer', title: `改 ${key}`, goal: `做 ${key}`, paths: [], dependsOn: [] });
    const first = store.plans.propose({ workspaceId: workspace.id, title: '甲', goal: '甲', nodes: [node('a'), node('b')], proposedByRunId: run.id }).record;
    store.plans.reject(first.id, first.version, '只改 a', 'desktop');
    const second = store.plans.propose({ workspaceId: workspace.id, taskId: first.taskId, title: '甲', goal: '甲', nodes: [node('a')], proposedByRunId: run.id }).record;
    const other = store.plans.propose({ workspaceId: workspace.id, title: '乙', goal: '乙', nodes: [node('c')], proposedByRunId: run.id }).record;

    const { plans } = await client.request('chat.get', { sessionId: main.sessionId, limit: 100 });
    // 同一毫秒提的几版先后不定：按 id 取
    const byId = new Map(plans.map((p) => [p.plan.id, p]));
    expect([...byId.keys()].sort()).toEqual([first.id, second.id, other.id].sort());
    expect(byId.get(first.id)).toMatchObject({ folded: { steps: 2 }, nodes: [], actions: { confirm: false } });
    expect(byId.get(second.id)!.folded).toBeUndefined();
    expect(byId.get(second.id)!.nodes.map((n) => n.node.key)).toEqual(['a']);
    expect(byId.get(second.id)!.actions.confirm).toBe(true);
    expect(byId.get(other.id)!.nodes.map((n) => n.node.key)).toEqual(['c']);
  });
});
