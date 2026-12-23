// 独立审查第 4 条（2026-12-23 监督线程定，评估开关外面）：git 命令认不得的一律问你。从执行器的请求一路跑到宿主的处理。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setCoordinatorEval } from '@paldock/application';
import { gitAskOf, gitFindings, isGitWrite } from '@paldock/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { command, harness, type Harness } from './approval-harness.js';
import cases from './git-recognition-cases.json' with { type: 'json' };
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

  it('监督线程的对抗和日常清单加上自己补的：该问的都问，认得的本地写不多问，其余不算写', () => {
    // 和清单标注不同的四句：git help -w 只开浏览器（记作候选）；
    // checkout 本来就是写；开头就是替换的（$(npm bin)/eslint）接受会问
    expect(cases.ask.filter((c) => gitAskOf(c) === null)).toEqual([]);
    expect([...cases.write, ...cases.fine].filter((c) => gitAskOf(c) !== null)).toEqual([]);
    expect(cases.write.filter((c) => !isGitWrite(c))).toEqual([]);
    expect(cases.fine.filter((c) => gitFindings(c).length > 0)).toEqual([]);
  });

  it('仓库写死在项目外（GIT_DIR、GIT_WORK_TREE、-C）的本地写：由碰项目外那条规则问你', async () => {
    h = await harness('worktree');
    const run = await h.roundOf('work', 'developer', 'claude');
    for (const c of ['GIT_DIR=/other/.git GIT_WORK_TREE=/other git commit -am x', 'GIT_WORK_TREE=/other git checkout .', 'git -C /other commit -am x', 'git -C /home/me/other commit -am x', 'GIT_DIR=/home/me/other/.git git commit -am x', 'git --work-tree=../other checkout .']) {
      const seen = await h.handling(run, command(c, run.request.cwd));
      expect(seen, c).toMatch(/^问你/);
    }
  });

  it('强改引用的别的写法：独立 worktree 问你，当前工作区拒绝；普通的 源:目标 当前工作区也拒绝', async () => {
    const forced = ['git checkout -B main HEAD~3', 'git switch -C main HEAD~3', 'git fetch . +HEAD~3:main', 'git branch --forc main HEAD~3'];
    h = await harness('worktree');
    let run = await h.roundOf('work', 'developer', 'claude');
    for (const c of forced) expect(await h.handling(run, command(c, run.request.cwd)), c).toBe(ASK);
    await h.close();
    h = await harness('current');
    run = await h.roundOf('work', 'developer', 'claude');
    for (const c of [...forced, 'git fetch . a:main']) expect(await h.handling(run, command(c, run.request.cwd)), c).toBe(DENY);
  });

  it('第三轮：删暂存、前一句设到别处的仓库、管道喂给 shell 的脚本：独立 worktree 问你；前两种当前工作区拒绝', async () => {
    const writes = ['git stash clear', 'export GIT_WORK_TREE=/other && git checkout .', 'git init /other'];
    const hidden = ['cat cmds.txt | bash', '& (gcm git) config core.pager calc'];
    h = await harness('worktree');
    let run = await h.roundOf('work', 'developer', 'claude');
    for (const c of [...writes, ...hidden]) expect(await h.handling(run, command(c, run.request.cwd)), c).toBe(ASK);
    await h.close();
    h = await harness('current');
    run = await h.roundOf('work', 'developer', 'claude');
    for (const c of writes) expect(await h.handling(run, command(c, run.request.cwd)), c).toBe(DENY);
    for (const c of hidden) expect(await h.handling(run, command(c, run.request.cwd)), c).toBe(ASK);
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
    // 这条规则自己一次也没问
    expect(h.store.db.all(`SELECT result FROM audit_log WHERE result LIKE 'ask:git:%'`)).toEqual([]);
    // 改之前在 86c3264 上量的（Linux）：这 60 条里有 50 条由宿主直接放行。
    // 带盘符路径（D:\…、C:/…）的分开数：Windows 上那是项目外的绝对路径，由碰项目外那条规则问，改之前也一样；
    // Linux、macOS 不认盘符，照旧放行。不带盘符的，各个系统上一样。
    const allowed = commands.filter((_, i) => seen[i]!.startsWith('放行'));
    const drive = (c: string): boolean => /(?<![A-Za-z])[A-Za-z]:[\\/]/.test(c);
    expect(commands.filter(drive).length).toBe(8);
    expect(allowed.filter((c) => !drive(c)).length).toBe(44);
    expect(allowed.filter(drive).length).toBe(process.platform === 'win32' ? 0 : 6);
  });
});
