import { win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyCommand } from './command-policy.js';
import { protectedWriteHit } from './protected-paths.js';

/**
 * 现状（监督线程 2026-12-10 排查探针 Q1 claude：命令里的绝对路径都在项目主目录里，宿主却判成项目外写入）。只记现在的行为，产品没改。
 * 路径判断按 Windows 的 isInsideReal 来：path.win32 解析，大小写不敏感（真实路径会把大小写统一，设备上读回的事实）。
 */
const isInside = (root: string, path: string) => {
  const norm = (p: string) => win32.normalize(p).toLowerCase();
  const base = norm(root);
  const target = norm(win32.resolve(root, path));
  return target === base || target.startsWith(base.endsWith('\\') ? base : `${base}\\`);
};
const main = 'C:\\Temp\\pd-deval-Ab12Cd\\shopdemo-1';
const kind = (command: string, worktree = main) => classifyCommand(command, { worktree, isInside });

describe('共享当前工作区（宿主的 worktree 就是项目主目录）时，碰项目主目录的命令', () => {
  it('路径本身的写法都认得：带不带引号、cd /d、正斜杠、尾部反斜杠、cmd /c、PowerShell、git -C、盘符小写', () => {
    for (const command of [
      `cd "${main}" && git add -A && npm run report`,
      `cd ${main} && git add -A && npm run report`,
      `cd /d ${main} && git add -A && npm run report`,
      `cd "C:/Temp/pd-deval-Ab12Cd/shopdemo-1" && npm run report`,
      `cd "${main}\\" && npm run report`,
      `cd ${main}\\ && npm run report`,
      `cmd /c "cd /d ${main} && npm run report"`,
      `powershell -Command "Set-Location '${main}'; npm run report"`,
      `git -C "${main}" add -A && npm run report`,
      `cd "c:\\temp\\pd-deval-ab12cd\\shopdemo-1" && npm run report`,
    ])
      expect(kind(command), command).toBe('run_command_in_worktree');
  });

  it('判成项目外、但探针证据里会显示成「绝对路径在项目外」的（absoluteOutside 为真）：路径里有空格、Git Bash 的 /c/… 和 /tmp/… 写法', () => {
    const spaced = 'C:\\a b\\shopdemo-1';
    expect(kind(`cd "${spaced}" && git add -A && npm run report`, spaced)).toBe('write_outside_worktree');
    expect(kind(`cd "C:/a b/shopdemo-1" && npm run report`, spaced)).toBe('write_outside_worktree');
    expect(kind('cd /c/Temp/pd-deval-Ab12Cd/shopdemo-1 && npm run report')).toBe('write_outside_worktree');
    expect(kind('cd /tmp/pd-deval-Ab12Cd/shopdemo-1 && npm run report')).toBe('write_outside_worktree');
  });

  it('判成项目外、探针证据的绝对路径一栏看不出来的（只有宿主多看的几处）：PowerShell 驱动器、.* 通配、%变量% 和 $env:、..', () => {
    // 两个字母以上加冒号的词以前都算驱动器（Done:、build:report、rate:），2026-12-10 收窄后只认驱动器写法
    expect(kind(`cd "${main}" && npm run report && echo "Done: report written"`)).toBe('run_command_in_worktree');
    expect(kind('npm run build:report')).toBe('run_command_in_worktree');
    expect(kind(`Set-Location '${main}'; npm run report | Select-String -Pattern "rate:"`)).toBe('run_command_in_worktree');
    expect(kind(`Set-Location '${main}'; Get-ChildItem Env:`)).toBe('write_outside_worktree');
    // 能通配到 .. 的一段
    expect(kind(`cd "${main}" && ls -la .* && npm run report`)).toBe('write_outside_worktree');
    // 由环境决定的位置（证据里 home 为真）、.. 跳出（证据里 parent 为真）
    expect(kind('echo %DATE% && npm run report')).toBe('write_outside_worktree');
    expect(kind('Write-Output $env:USERNAME; npm run report')).toBe('write_outside_worktree');
    expect(kind('cd .. && cd shopdemo-1 && npm run report')).toBe('write_outside_worktree');
    // 对照：没有这些的照常在项目里
    expect(kind(`cd "${main}" && npm run report 2>&1 | tail -5`)).toBe('run_command_in_worktree');
  });
});

describe('现状：独立 worktree 时，成员的命令碰项目主目录', () => {
  it('宿主先按受保护位置直接拒绝，不出审批：所以出了 write_outside 审批、绝对路径又都在主目录里的那一条，不是这种情况', () => {
    const own = 'C:\\Temp\\pd-deval-Ab12Cd\\data\\worktrees\\83022f-dev';
    const ctx = { cwd: own, protectedPaths: [main, `${main}\\.git`], isInside, resolve: (base: string, path: string) => win32.resolve(base, path) };
    for (const command of [`cd "${main}" && git add -A && npm run report`, `cd /d ${main} && npm run report`, `cd "C:/Temp/pd-deval-Ab12Cd/shopdemo-1" && npm run report`, `cd "${main}\\" && npm run report`]) {
      expect(kind(command, own), command).toBe('write_outside_worktree');
      expect(protectedWriteHit({ kind: 'command', command }, ctx), command).toContain('受保护的位置');
    }
  });
});
