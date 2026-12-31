/** 用量只记这一轮自己的（0.6.0-p6.2）：整个本地服务，Claude 适配器接模拟的 CLI（照官方说明报累计值），不花额度。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandArgsOf, CommandName, CommandResultOf } from '@paldock/contracts';
import { LocalService } from '@paldock/local-service';
import { createIpcPath, createToken, IpcClient } from '@paldock/platform';
import { ClaudeAdapter, MOCK_CLAUDE_PATH } from '@paldock/runtime-claude';
import type { Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';

let root: string;
let service: LocalService | undefined;
let client: IpcClient | undefined;
let sessionId: string;

const call = <N extends CommandName>(name: N, args: CommandArgsOf<N>): Promise<CommandResultOf<N>> => client!.request(name, args) as Promise<CommandResultOf<N>>;
const store = () => (service as unknown as { store: Store }).store;
interface Row { input: number | null; cost: number | null; ended: string | null; thread: string }
const runs = () => store().db.all<Row>(`SELECT input_tokens AS input, cost_usd AS cost, ended_at AS ended, native_thread_id AS thread FROM runs WHERE session_id = ? ORDER BY rowid`, sessionId);

async function start(): Promise<void> {
  const token = createToken();
  const ipcPath = createIpcPath(root);
  const claude = new ClaudeAdapter({ configuredPath: MOCK_CLAUDE_PATH, configDir: join(root, 'claude') });
  service = await LocalService.start({ dataRoot: join(root, 'data'), ipcPath, token, runtime: claude, log: () => {} });
  client = new IpcClient(() => {});
  await client.connect(ipcPath, token);
}
async function quit(): Promise<void> {
  await client?.close();
  await service?.stop();
  client = service = undefined;
}
/** 说一句，等它回完。 */
async function say(text: string): Promise<void> {
  const before = runs().length;
  await call('chat.send', { sessionId, text, idempotencyKey: `usage-${before}-${text}` });
  for (const end = Date.now() + 20_000; !(runs().length > before && runs().every((r) => r.ended)); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error('没等到回复');
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'paldock-usage-'));
  const repo = join(root, 'repo');
  mkdirSync(join(root, 'data'));
  mkdirSync(repo);
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']]) execFileSync('git', ['-C', repo, ...args]);
  await start();
  const workspace = store().tasks.ensureWorkspace('repo', repo);
  sessionId = store().coordinator.createMainSession(workspace.id, '主对话').record.sessionId;
});
afterEach(async () => {
  await quit();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

it('同一会话续用几轮、中间重开过 PalDock：每一轮记自己那份，换会话的判断也按这个数', async () => {
  await say('第一句');
  await say('第二句');
  await quit();
  await start();
  await say('第三句');
  expect(new Set(runs().map((r) => r.thread)).size).toBe(1);
  expect(runs().map((r) => r.input)).toEqual([12, 12, 12]);
  for (const { cost } of runs()) expect(cost).toBeCloseTo(0.011);
});

it('升级前的会话接着用：那时每一轮记的是累计值，从那里减起；以前的数不改', async () => {
  await say('第一句');
  await say('第二句');
  // 老版本记下的样子：第二轮记的是两轮的累计，没有另外记会话的
  store().db.run(`UPDATE runs SET input_tokens = 24, output_tokens = 68, cache_read_tokens = 10, cache_write_tokens = 12, cost_usd = 0.022 WHERE rowid = (SELECT max(rowid) FROM runs WHERE session_id = ?)`, sessionId);
  store().db.run(`DELETE FROM audit_log WHERE action = 'usage.total'`);
  await say('第三句');
  expect(runs().map((r) => r.input)).toEqual([12, 24, 12]);
});
