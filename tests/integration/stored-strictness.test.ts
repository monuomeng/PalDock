// 库里留着的审批严格度「每条都审批」（all）实际怎么走（0.4.0 挡发布 #6 的余项，监督线程 2026-12-16 审 ca8cb0b 时实测、要求写成用例）：
// 0.3.11 项目页能按角色和单人设，P4 去掉了入口，库里的值还在。high_only 已按 worktree_auto 算（runPolicy）；all 没动。
// 同一组命令在 all 和默认 worktree_auto 下各跑一遍，逐条对：
// - 有任务授权的那一轮（成员干活）：结果和默认逐条相同，只有审计代码不同——默认按工作目录内放行（allow:run_command_in_worktree），
//   all 按任务授权放行（allow:grant:run_commands）；
// - 没有任务授权的那一轮（审阅那一轮、单人模式下协调助手那一轮）：Claude 时 all 让每条命令都问你，默认时只读命令（审阅）或工作目录内的命令（单人）
//   直接放行；Codex 来问的（要越过沙箱）：只看东西的两边都放行，别的 all 时问你、默认时交代批。
import type { AgentRole } from '@paldock/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { command, harness, type Executor, type FakeRun, type Harness } from './approval-harness.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const COMMANDS = ['ls', 'cat package.json', 'pnpm test', 'rm a.txt', 'echo a > f', 'npm install', 'mkdir -p x'];
type Stored = 'all' | 'worktree_auto';

async function handledAll(run: FakeRun): Promise<Record<string, string>> {
  const got: Record<string, string> = {};
  for (const c of COMMANDS) got[c] = await h!.handling(run, command(c, run.request.cwd));
  return got;
}

/** 成员干活的那一轮（有任务授权），角色设置里存的是 approval。 */
async function work(role: AgentRole, executor: Executor, approval: Stored): Promise<Record<string, string>> {
  await h?.close();
  h = await harness('worktree');
  h.store.projectSettings.setRole(h.workspaceId, role, h.store.projectSettings.role(h.workspaceId, role).version, { approval });
  return handledAll(await h.roundOf('work', role, executor));
}

/** 没有任务授权的那一轮：审阅那一轮（审阅的角色设置），或单人模式下协调助手那一轮（单人设置）。 */
async function noGrant(round: 'review' | 'solo', executor: Executor, approval: Stored): Promise<Record<string, string>> {
  await h?.close();
  h = await harness('worktree', { solo: round === 'solo' });
  const settings = h.store.projectSettings;
  if (round === 'solo') settings.set(h.workspaceId, settings.get(h.workspaceId).version, { soloApproval: approval });
  else settings.setRole(h.workspaceId, 'reviewer', settings.role(h.workspaceId, 'reviewer').version, { approval });
  return handledAll(round === 'solo' ? await h.coordinatorTurn(executor) : await h.roundOf('review', 'reviewer', executor));
}

const ASK = '问你:null';
const everyAsk = Object.fromEntries(COMMANDS.map((c) => [c, ASK]));
/** 只看东西的：以前 Claude 自己放行、根本不来问；2026-12-31 起都先来问宿主，由宿主放行，结果和以前一样。 */
const LOOKS = { ls: '放行:allow:look', 'cat package.json': '放行:allow:look' };

/** Codex 来问的都是要越过沙箱的：审阅跑测试交代批，看得出要写的问你。 */
const CODEX_REVIEW = { ...LOOKS, 'pnpm test': '交协调助手:launch_outside_sandbox', 'rm a.txt': '问你:launch_outside_sandbox', 'echo a > f': '问你:launch_outside_sandbox', 'mkdir -p x': '问你:launch_outside_sandbox', 'npm install': '问你:install_dependencies' };
/** 单人能写：跑测试放行，别的命令交代批。 */
const CODEX_SOLO = { ...Object.fromEntries(COMMANDS.map((c) => [c, '交协调助手:launch_outside_sandbox'])), ...LOOKS, 'pnpm test': '放行:allow:run_command_in_worktree', 'npm install': '交协调助手:install_dependencies' };

describe('库里留着的审批严格度 all', () => {
  it('有任务授权的那一轮（开发、调研，Claude、Codex）：结果和默认逐条相同，只有审计代码 allow:run_command_in_worktree 换成 allow:grant:run_commands', async () => {
    for (const role of ['developer', 'researcher'] as const) {
      for (const executor of ['claude', 'codex'] as const) {
        const all = await work(role, executor, 'all');
        const byDefault = await work(role, executor, 'worktree_auto');
        const relabelled = Object.fromEntries(Object.entries(byDefault).map(([c, r]) => [c, r.replace('allow:run_command_in_worktree', 'allow:grant:run_commands')]));
        expect(all, `${role} ${executor}`).toEqual(executor === 'claude' ? { ...relabelled, ...LOOKS } : byDefault);
      }
    }
    // 差别只在审计代码：开发用 Claude 时默认按工作目录内放行，all 按授权放行
    expect((await work('developer', 'claude', 'worktree_auto'))['rm a.txt']).toBe('放行:allow:run_command_in_worktree');
    expect((await work('developer', 'claude', 'all'))['rm a.txt']).toBe('放行:allow:grant:run_commands');
  });

  it('审阅那一轮（没有任务授权）：Claude 时 all 除了只看东西的每条都问你，默认只读命令和跑测试直接放行；Codex 默认时跑测试交代批', async () => {
    expect(await noGrant('review', 'claude', 'all')).toEqual({ ...everyAsk, ...LOOKS });
    expect(await noGrant('review', 'claude', 'worktree_auto')).toEqual({
      'rm a.txt': '问你:write', 'echo a > f': '问你:write', 'npm install': '拒绝:deny:readonly_install', 'mkdir -p x': '问你:write',
      ls: '放行:allow:run_command_in_worktree',
      'cat package.json': '放行:allow:run_command_in_worktree',
      'pnpm test': '放行:allow:run_command_in_worktree',
    });
    expect(await noGrant('review', 'codex', 'all')).toEqual({ ...everyAsk, ...LOOKS });
    expect(await noGrant('review', 'codex', 'worktree_auto')).toEqual(CODEX_REVIEW);
  });

  it('单人模式下协调助手那一轮（没有任务授权）：Claude 时 all 除了只看东西的每条都问你，默认工作目录内的命令直接放行、装依赖交代批；Codex 默认时认不全的交代批', async () => {
    expect(await noGrant('solo', 'claude', 'all')).toEqual({ ...everyAsk, ...LOOKS });
    expect(await noGrant('solo', 'claude', 'worktree_auto')).toEqual({ ...Object.fromEntries(COMMANDS.map((c) => [c, '放行:allow:run_command_in_worktree'])), 'npm install': '交协调助手:install_dependencies' });
    expect(await noGrant('solo', 'codex', 'all')).toEqual({ ...everyAsk, ...LOOKS });
    expect(await noGrant('solo', 'codex', 'worktree_auto')).toEqual(CODEX_SOLO);
  });
});
