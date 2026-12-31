// 项目授权「只读」是所有角色和运行方式的上限（2026-12-31 Willem 补充一，P0）：改文件、会写的命令一律先问他，自动放行绕不过去。
import { join } from 'node:path';
import type { ProjectGrantPatch } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { command, harness, type Ask, type Executor, type FakeRun, type Harness } from './approval-harness.js';

const ROUNDS: Record<string, { solo?: boolean; start(h: Harness, executor: Executor): Promise<FakeRun> }> = {
  团队开发: { start: (h, e) => h.roundOf('work', 'developer', e) },
  团队测试: { start: (h, e) => h.roundOf('work', 'tester', e) },
  调研: { start: (h, e) => h.roundOf('work', 'researcher', e) },
  审阅: { start: (h, e) => h.roundOf('review', 'reviewer', e) },
  单人: { solo: true, start: (h, e) => h.coordinatorTurn(e) },
  协调助手: { start: (h, e) => h.coordinatorTurn(e) },
};
const setGrant = (h: Harness, patch: ProjectGrantPatch) => h.store.grants.setProject(h.workspaceId, h.store.grants.project(h.workspaceId).version, patch);
const edit = (cwd: string): Ask => ({ kind: 'file_change', summary: '改 README.md', paths: [join(cwd, 'README.md')], cwd });
const WRITES = ['echo a > f', 'mkdir -p x', 'node -e "require(\'fs\').writeFileSync(\'a\',\'b\')"', 'sed -i s/a/b/ README.md', 'node scripts/check-report.mjs', 'npm install', 'rm -rf docs'];

describe.each(['current', 'worktree'] as const)('只读项目·%s', (mode) => {
  for (const [name, round] of Object.entries(ROUNDS)) {
    it.each(['claude', 'codex'] as const)(`${name}：改文件和会写的命令没有一条直接放行，也不交协调助手（%s）`, async (executor) => {
      const h = await harness(mode, round.solo ? { solo: true } : {});
      try {
        setGrant(h, { access: 'readonly' });
        const run = await round.start(h, executor);
        const cwd = run.request.cwd;
        // Codex 沙箱里的改动不来问宿主：只能靠只读沙箱挡
        expect(run.request.readOnly).toBe(true);
        for (const ask of [edit(cwd), ...WRITES.map((c) => command(c, cwd))]) expect(await h.handling(run, ask), ask.summary).toMatch(/^(?:问你|拒绝)/);
        if (executor === 'codex') expect(await h.handling(run, command('git status --short', cwd))).toMatch(/^放行/);
        if (executor === 'codex') expect(await h.handling(run, command('npm test', cwd))).toMatch(/^问你/);
        if (executor === 'claude' && name !== '协调助手') {
          expect(await h.handling(run, command('git status --short', cwd))).toMatch(/^放行/);
          expect(await h.handling(run, command('npm test', cwd))).toMatch(/^放行/);
        }
      } finally {
        await h.close();
      }
    });
  }

  it.each(['团队开发', '单人'])('%s：干活途中改成只读，下一个请求就按只读判', async (name) => {
    const round = ROUNDS[name]!;
    const h = await harness(mode, round.solo ? { solo: true } : {});
    try {
      const run = await round.start(h, 'claude');
      const cwd = run.request.cwd;
      expect(run.request.readOnly).toBeUndefined();
      expect(await h.handling(run, edit(cwd))).toMatch(/^放行/);
      expect(await h.handling(run, command('echo a > f', cwd))).toMatch(/^放行/);
      setGrant(h, { access: 'readonly' });
      expect(await h.handling(run, edit(cwd))).toBe('问你:write');
      expect(await h.handling(run, command('echo a > f', cwd))).toBe('问你:write');
      expect(h.lastApproval().fingerprint === null).toBe(name === '单人');
    } finally {
      await h.close();
    }
  });
});
