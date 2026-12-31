// 基线第 8 格走审批口：Where-Object 里的正则只在执行器说明是 PowerShell 时才不当路径（2026-12-31）。
import { describe, expect, it } from 'vitest';
import { command, harness } from './approval-harness.js';

// 云上按 POSIX 判路径，原句里的反斜杠开头不像绝对路径；加一句以 / 开头的同样写法
const FILTER = "git ls-files; Get-ChildItem -Recurse -File -Force | Where-Object { $_.FullName -notmatch '/dist/x|node_modules' } | Select-Object FullName,Length";
const CELL8 = `git ls-files; git log --stat -8 --format="%h %ad %s" --date=short; Get-ChildItem -Recurse -File -Force | Where-Object { $_.FullName -notmatch '\\\\(\\.git|node_modules)\\\\' } | Select-Object FullName,Length`;

describe('过滤块按 shell 判', () => {
  it.each(['开发', '审阅', '单人'])('%s', async (who) => {
    const h = await harness('current', { solo: who === '单人' });
    try {
      const run = who === '单人' ? await h.coordinatorTurn('claude') : who === '审阅' ? await h.roundOf('review', 'reviewer', 'claude') : await h.roundOf('work', 'developer', 'claude');
      const cwd = run.request.cwd;
      for (const c of [FILTER, CELL8]) expect(await h.handling(run, { ...command(c, cwd), shell: 'powershell' }), c).toMatch(/^放行/);
      expect(await h.handling(run, { ...command(FILTER, cwd), shell: 'posix' })).toMatch(/^问你|^交协调助手/);
      expect(await h.handling(run, command(FILTER, cwd))).toMatch(/^问你|^交协调助手/);
      const escaped = "sed s/a/b/ f \\| where { $_ -ilike '/etc/hosts' }";
      for (const shell of ['posix', 'powershell'] as const) expect(await h.handling(run, { ...command(escaped, cwd), shell }), shell).toMatch(/^问你/);
    } finally {
      await h.close();
    }
  });
});
