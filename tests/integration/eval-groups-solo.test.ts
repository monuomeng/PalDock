// 评估开关按组拆开时定的一条行为改动（监督线程 2026-12-16）：self_research（协调助手自己查：只读命令宿主放行、不跑测试、
// Claude 不给 PowerShell、Codex 不起子代理）只管团队模式下协调助手那一轮；单人模式下主对话里那个助手本来就该能跑测试，
// 照单人设置走，开关开着、关着结果一样。开关关着的安装包不受影响。
import { setCoordinatorEval } from '@paldock/application';
import { afterEach, describe, expect, it } from 'vitest';
import { command, harness, type Executor, type Harness } from './approval-harness.js';

let h: Harness | undefined;
afterEach(async () => {
  setCoordinatorEval(false);
  await h?.close();
  h = undefined;
});

const COMMANDS = ['ls', 'cat package.json', 'pnpm test', 'rm a.txt', 'npm install'];

/** 单人模式下主对话那一轮：启动参数和每条命令宿主怎么处理。 */
async function soloRound(executor: Executor, on: boolean) {
  await h?.close();
  setCoordinatorEval(on);
  h = await harness('worktree', { solo: true });
  const run = await h.coordinatorTurn(executor);
  const handled: Record<string, string> = {};
  for (const c of COMMANDS) handled[c] = await h.handling(run, command(c, run.request.cwd));
  return { disallowedTools: run.request.disallowedTools ?? null, disabledFeatures: run.request.disabledFeatures ?? null, handled };
}

describe('评估开关全开时单人模式那一轮', () => {
  it('Claude、Codex：启动参数和每条命令的处理和开关关着时一样（没有 allow:coordinator_readonly、deny:coordinator_test）', async () => {
    for (const executor of ['claude', 'codex'] as const) {
      const off = await soloRound(executor, false);
      const on = await soloRound(executor, true);
      expect(on, executor).toEqual(off);
      expect(off.disallowedTools, executor).toBeNull();
      expect(Object.values(off.handled).join(' '), executor).not.toMatch(/coordinator_readonly|coordinator_test/);
    }
  });
});
