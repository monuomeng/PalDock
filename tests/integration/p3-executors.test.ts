/**
 * P3-02 验收（离线）：本地服务同时接入模拟 Codex 与模拟 Claude，子任务按角色在项目里的执行器选用，
 * 改默认执行器、按项目覆盖都生效；能力检查不通过时不启动执行器，子任务阻塞并写明原因。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalService } from '@paldock/local-service';
import type { AgentSettings, CommandArgsOf, CommandName, RuntimeAdapter, TaskDetail } from '@paldock/contracts';
import { CachedRuntime } from '@paldock/application';
import { IpcClient, createIpcPath, createToken } from '@paldock/platform';
import { ClaudeAdapter, MOCK_CLAUDE_PATH } from '@paldock/runtime-claude';
import { CodexAdapter, MOCK_APP_SERVER_PATH } from '@paldock/runtime-codex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let root: string;
let repo: string;
let service: LocalService | undefined;
let client: IpcClient;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' });

/**
 * 检测结果按 answers 依次给（true 可用、false 不可用，用完重复最后一个），外面包上本地服务用的缓存（AU-01②）。
 * calls 记检测了几次（不含适配器启动时自己的版本检查）。
 */
function scriptedClaude(answers: boolean[]) {
  const inner = new ClaudeAdapter({ configuredPath: MOCK_CLAUDE_PATH, configDir: join(root, 'claude-home') });
  const calls = { discover: 0 };
  const scripted: RuntimeAdapter = {
    name: inner.name,
    discover: async () => {
      const available = answers[Math.min(calls.discover++, answers.length - 1)];
      const found = await inner.discover();
      return available ? found : { ...found, available: false, reason: '没找到 Claude Code' };
    },
    start: inner.start.bind(inner),
    checkTurn: inner.checkTurn.bind(inner),
    listModels: inner.listModels.bind(inner),
  };
  return { claude: new CachedRuntime(scripted), calls };
}

async function startService(claudeEnv: Record<string, string> = {}, claude?: RuntimeAdapter, codexEnv: Record<string, string> = {}) {
  const dataRoot = join(root, 'data');
  const ipcPath = createIpcPath(dataRoot);
  const token = createToken();
  service = await LocalService.start({
    dataRoot,
    ipcPath,
    token,
    runtimes: {
      codex: new CodexAdapter({ configuredPath: MOCK_APP_SERVER_PATH, extraEnv: { MOCK_CODEX_HOME: join(root, 'codex-home'), ...codexEnv } }),
      claude: claude ?? new ClaudeAdapter({ configuredPath: MOCK_CLAUDE_PATH, configDir: join(root, 'claude-home'), extraEnv: claudeEnv }),
    },
    limits: { confirmIntervalMs: 50, expiryScanMs: 50, outputCheckpointMs: 50 },
  });
  client = new IpcClient(() => {}, () => {});
  await client.connect(ipcPath, token);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'paldock-p3-'));
  repo = join(root, 'repo');
  mkdirSync(join(root, 'data'), { recursive: true });
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
});
afterEach(async () => {
  await client?.close();
  await service?.stop();
  service = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const call = <N extends CommandName>(name: N, args: CommandArgsOf<N>) => client.request(name, args);
let seq = 0;
const create = (goal: string) => call('task.create', { rootPath: repo, goal, idempotencyKey: `p3-${++seq}-${Date.now()}` }) as Promise<TaskDetail>;
async function settled(taskId: string): Promise<TaskDetail> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const d = (await call('task.get', { taskId })) as TaskDetail;
    if (d.subtask.status === 'review' || d.subtask.status === 'blocked') return d;
    if (Date.now() > deadline) throw new Error(`等待超时：${d.subtask.status}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

describe('P3 按角色选执行器', () => {
  it('开发助手默认用 Claude；改成 Codex 后新任务用 Codex；项目覆盖优先于默认', async () => {
    await startService();
    const first = await settled((await create('第一件事')).task.id);
    expect(first.subtask.status).toBe('review');
    expect(first.runs.at(-1)!.run.runtime).toBe('claude');

    const settings = (await call('agent.settings', {})) as AgentSettings;
    const dev = settings.agents.find((a) => a.profile.role === 'developer')!;
    expect(dev.check).toMatchObject({ ok: true });
    expect(settings.runtimes.map((r) => r.runtime)).toEqual(['codex', 'claude']);
    await call('agent.setExecutor', { role: 'developer', expectedVersion: dev.profile.version, executor: 'codex' });
    const second = await settled((await create('第二件事')).task.id);
    expect(second.runs.at(-1)!.run.runtime).toBe('codex');

    await call('agent.setOverride', { workspaceId: second.workspace.id, role: 'developer', executor: 'claude' });
    const third = await settled((await create('第三件事')).task.id);
    expect(third.runs.at(-1)!.run.runtime).toBe('claude');
  });

  it('模型（P4-11）：角色设了模型，Run 记下并传给执行器；项目覆盖成别的执行器时不带过去', async () => {
    await startService();
    const settings = (await call('agent.settings', {})) as AgentSettings;
    const dev = settings.agents.find((a) => a.profile.role === 'developer')!;
    await call('agent.setExecutor', { role: 'developer', expectedVersion: dev.profile.version, executor: 'claude', model: 'opus' });
    const first = await settled((await create('[mock:model] 报告模型')).task.id);
    const run = first.runs.at(-1)!;
    expect(run.run).toMatchObject({ runtime: 'claude', model: 'opus' });
    expect(run.result?.finalMessage).toBe('model=opus');

    await call('agent.setOverride', { workspaceId: first.workspace.id, role: 'developer', executor: 'codex' });
    const second = await settled((await create('[mock:model] 再报告一次')).task.id);
    expect(second.runs.at(-1)!.run).toMatchObject({ runtime: 'codex', model: null });
    expect((await call('agent.models', { executor: 'claude' })).map((m) => m.id)).toContain('sonnet');
    await expect(call('agent.setExecutor', { role: 'developer', expectedVersion: dev.profile.version + 1, executor: 'claude', model: '--dangerous' })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('执行器不可用（Claude 未登录）时不启动，子任务阻塞并写明原因', async () => {
    await startService({ MOCK_CLAUDE_LOGGED_OUT: '1' });
    const settings = (await call('agent.settings', {})) as AgentSettings;
    expect(settings.agents.find((a) => a.profile.role === 'developer')!.check).toMatchObject({ ok: false, problems: [expect.stringContaining('未登录')] });
    const blocked = await settled((await create('做不了')).task.id);
    expect(blocked.subtask.status).toBe('blocked');
    expect(blocked.subtask.statusReason).toBe('开发助手不能用 Claude Code：Claude Code 未登录，请先在终端运行 claude 登录。处理好后在设置的「执行器」里点「测试连接」');
  });

  it('测试连接（AU-07）：只重新检测这一个执行器，只跑 --version 和登录状态命令；测完的时间和用了多久留在内存里，设置页读得到', async () => {
    const log = join(root, 'argv.log');
    await startService({ MOCK_ARGV_LOG: log, MOCK_CLAUDE_LOGGED_OUT: '1' });
    await call('agent.settings', {});
    writeFileSync(log, '');
    const test = await call('agent.testConnection', { executor: 'claude' });
    expect(test.discovery).toMatchObject({ runtime: 'claude', available: false, loggedIn: false, minimumVersion: '2.1.325', executable: { path: MOCK_CLAUDE_PATH } });
    expect(test.ms).toBeGreaterThanOrEqual(0);
    expect(readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])).toEqual([['--version'], ['auth', 'status']]);
    expect(((await call('agent.settings', {})) as AgentSettings).tests.claude).toEqual(test);
  });

  it('测试连接（AU-07）Codex：加载设置只跑 --version，点测试连接才跑 login status；没登录写进这次测试结果、不进检测', async () => {
    const log = join(root, 'codex-argv.log');
    await startService({}, undefined, { MOCK_ARGV_LOG: log });
    const settings = (await call('agent.settings', {})) as AgentSettings;
    expect(settings.runtimes.find((d) => d.runtime === 'codex')).not.toHaveProperty('loggedIn');
    expect(readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])).toEqual([['--version']]);
    writeFileSync(log, '');
    const test = await call('agent.testConnection', { executor: 'codex' });
    expect(test.discovery).toMatchObject({ runtime: 'codex', available: true, loggedIn: false });
    expect(readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])).toEqual([['--version'], ['login', 'status']]);
    expect(((await call('agent.settings', {})) as AgentSettings).runtimes.find((d) => d.runtime === 'codex')).not.toHaveProperty('loggedIn');
  });

  it('检测结果有缓存（AU-01②）：缓存里说不可用时，启动前重新检测一次，这时可用就照常启动', async () => {
    const { claude, calls } = scriptedClaude([false, true]);
    await startService({}, claude);
    // 打开设置页：检测到不可用，结果进了缓存
    const settings = (await call('agent.settings', {})) as AgentSettings;
    expect(settings.runtimes.find((d) => d.runtime === 'claude')?.available).toBe(false);
    const done = await settled((await create('刚装好 Claude Code')).task.id);
    expect(done.subtask.status).toBe('review');
    expect(calls.discover).toBe(2);
  });

  it('重新检测仍然不可用：只重检一次，子任务阻塞并写明原因和去哪里重新检测', async () => {
    const { claude, calls } = scriptedClaude([false]);
    await startService({}, claude);
    await call('agent.settings', {});
    const blocked = await settled((await create('还是没装')).task.id);
    expect(blocked.subtask.status).toBe('blocked');
    expect(blocked.subtask.statusReason).toMatch(/没找到 Claude Code。处理好后在设置的「执行器」里点「测试连接」/);
    expect(calls.discover).toBe(2);
  });
});
