// 独立审查第 4 条（2026-12-23 监督线程定，评估开关外面）：git 命令认不得的一律问你。从执行器的请求一路跑到宿主的处理。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setCoordinatorEval } from '@paldock/application';
import { gitAskOf } from '@paldock/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { command, harness, type Harness } from './approval-harness.js';
import daily from './git-daily-commands.json' with { type: 'json' };

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const ALLOW = '放行:allow:run_command_in_worktree';
const ASK = '问你:null';
const DENY = '拒绝:deny:git_write';

/** 真实跑过的命令：六次探针留下的、P4-08 验收记录里的请求。 */
function realCommands(): string[] {
  const dir = join(import.meta.dirname, 'probe-commands');
  const probes = readdirSync(dir).filter((f) => f.endsWith('.txt')).map((f) => readFileSync(join(dir, f), 'utf8').trim());
  const transcripts = readFileSync(join(import.meta.dirname, '../../docs/phases/p4-desktop-pet/p4-08-transcripts.md'), 'utf8').replace(/\r\n/g, '\n');
  return [...new Set([...probes, ...[...transcripts.matchAll(/请求「([\s\S]*?)」/g)].map((m) => m[1]!.trim())])];
}

/** 以前直接放行的（表一）。 */
const EVASIONS = [
  'git -c alias.p=push p origin main', 'git p origin main', 'git http-push x', 'g=git; $g push', '$x="git"; & $x push', 'git p$(echo ush)', 'echo push | xargs git', 'git-push origin main', 'cmd /c git p', 'powershell -Command "git p"',
  'git remote set-url origin x', 'git bisect run npm t', 'git submodule foreach ls', 'git difftool -x calc', 'git grep -Ocalc x', 'git archive --remote=ssh://h/x HEAD', 'git imap-send', 'git -c core.pager=calc log', 'sh -c "$c"',
];
const FORCED = ['git branch -f main HEAD~3', 'git tag -f v1', 'git symbolic-ref HEAD refs/heads/x', 'git filter-branch --tree-filter ls'];

describe('git 认不得的一律问你（独立审查第 4 条）', () => {
  it('可写角色、独立 worktree：问你，高风险，不交协调助手、不带授权和指纹；卡片说清是哪一处', async () => {
    h = await harness('worktree');
    for (const role of ['developer', 'tester'] as const) {
      const run = await h.roundOf('work', role, 'claude');
      for (const on of [false, true]) {
        setCoordinatorEval(on);
        for (const c of [...EVASIONS, ...FORCED]) {
          expect(await h.handling(run, command(c, run.request.cwd)), `${role} ${c}`).toBe(ASK);
          const row = h.lastApproval();
          expect([row.routed_to, row.grant_op, row.fingerprint, row.risk_level], c).toEqual([null, null, null, 'high']);
        }
      }
      expect(await h.handling(run, command('git p origin main', run.request.cwd))).toBe(ASK);
      expect(JSON.stringify(h.store.db.all(`SELECT * FROM approvals WHERE id = ?`, h.lastApproval().id))).toContain('（git p）');
      expect(h.store.db.all(`SELECT 1 FROM audit_log WHERE result = 'ask:git:unknown'`).length).toBeGreaterThan(0);
    }
  });

  it('当前工作区：强改引用和认得的本地写拒绝；不认得的、拿不准的问你', async () => {
    h = await harness('current');
    const run = await h.roundOf('work', 'developer', 'claude');
    for (const c of [...FORCED, 'git branch newb', 'git init', 'git notes add -m x', 'git -C $MAIN commit -am x']) expect(await h.handling(run, command(c, run.request.cwd)), c).toBe(DENY);
    for (const c of EVASIONS) expect(await h.handling(run, command(c, run.request.cwd)), c).toBe(ASK);
  });

  it('只读角色（审阅、调研）：借 git 另起程序、写文件、带配置的都不放行；平常的查看照旧放行', async () => {
    h = await harness('worktree');
    const borrowed = [
      ...EVASIONS, ...FORCED,
      'git -c diff.external=calc diff', 'git -c core.fsmonitor=calc status', 'git -c core.pager=cat log', 'GIT_EXTERNAL_DIFF=calc git diff', 'git diff --ext-diff', 'git diff --output=o.txt', 'git log --output=o.txt', 'git show --output o.txt', 'git format-patch -1', 'git archive -o x.zip HEAD',
      'git bundle create x.bundle HEAD', 'git credential fill', 'git --git-dir=/w/main/.git log', 'git worktree add x', 'git worktree remove x', 'git worktree prune', 'git commit -m x', 'git config user.name x',
    ];
    for (const [round, role] of [['review', 'reviewer'], ['work', 'researcher']] as const) {
      const run = await h.roundOf(round, role, 'claude');
      for (const c of borrowed) expect(await h.handling(run, command(c, run.request.cwd)), `${role} ${c}`).not.toMatch(/^放行/);
      for (const c of ['git status', 'git log --oneline -5', 'git diff --stat HEAD~1 -- src', 'git branch -a', 'git stash list']) expect(await h.handling(run, command(c, run.request.cwd)), `${role} ${c}`).toBe(ALLOW);
    }
  });

  it('真实跑过的 19 条和 41 条日常命令：这条规则一条也不多问（套上 powershell、pwsh 外壳也一样）', async () => {
    const commands = [...realCommands(), ...daily];
    expect(commands.length).toBe(60);
    for (const c of commands) {
      for (const wrapped of [c, `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command ${JSON.stringify(c)}`, `powershell.exe -NoProfile -Command '${c.replace(/'/g, "''")}'`]) expect(gitAskOf(wrapped), wrapped).toBeNull();
    }
    h = await harness('worktree');
    const run = await h.roundOf('work', 'developer', 'claude');
    const seen: string[] = [];
    for (const c of commands) seen.push(await h.handling(run, command(c, run.request.cwd)));
    // 改之前在 86c3264 上量的：这 60 条里有 50 条由宿主直接放行
    expect(seen.filter((s) => s.startsWith('放行')).length).toBe(50);
  });
});
