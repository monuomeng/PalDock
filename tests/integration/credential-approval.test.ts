// 读真实 .env 和别的凭据要用户批准（2026-12-31 Willem 决定 3）：五种运行方式都一样，代批席位不能放行；第一次读 .env 先给变量名、不给值，
// 还要读的转给用户；递归搜索会扫到凭据的先告诉它怎么排除。
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { command, harness, type FakeRun, type Harness } from './approval-harness.js';

const SECRET = 'sk-not-a-real-value';
type Who = '单人' | '团队开发' | '调研' | '审阅' | '协调助手';
async function start(who: Who): Promise<{ h: Harness; run: FakeRun; cwd: string }> {
  const h = await harness('current', { solo: who === '单人' });
  h.coordinator();
  const run =
    who === '审阅' ? await h.roundOf('review', 'reviewer', 'claude') : who === '团队开发' ? await h.roundOf('work', 'developer', 'claude') : who === '调研' ? await h.roundOf('work', 'researcher', 'claude') : await h.coordinatorTurn('claude');
  const cwd = run.request.cwd;
  mkdirSync(join(cwd, 'conf'), { recursive: true });
  writeFileSync(join(cwd, '.env'), `API_KEY=${SECRET}\nPORT=1\n`);
  writeFileSync(join(cwd, '.env.example'), 'API_KEY=\n');
  writeFileSync(join(cwd, 'conf', 'server.key'), SECRET);
  return { h, run, cwd };
}

describe('读凭据', () => {
  it.each<Who>(['单人', '团队开发', '调研', '审阅', '协调助手'])('%s', async (who) => {
    const { h, run, cwd } = await start(who);
    try {
      const read = (path: string) => ({ kind: 'permissions' as const, summary: '读取', readPaths: [join(cwd, path)] });
      // 第一次：拒绝，带变量名，不带值；第二次：问用户，不交代批
      expect(await h.handling(run, command('cat .env', cwd))).toBe('拒绝:deny:env_names');
      expect(run.notes.at(-1)).toContain('API_KEY、PORT');
      expect(run.notes.at(-1)).not.toContain(SECRET);
      expect(await h.handling(run, command('head -3 .env', cwd))).toMatch(/^问你/);
      expect(await h.handling(run, read('.env'))).toMatch(/^问你/);
      expect(h.lastApproval().routed_to).toBeNull();
      // 没有变量名可给的凭据文件：直接问
      for (const c of ['cat conf/server.key', 'cat conf/*.key', `node -e "console.log(require('fs').readFileSync('conf/server.key','utf8'))"`]) expect(await h.handling(run, command(c, cwd)), c).toMatch(/^问你/);
      expect(await h.handling(run, read('conf/server.key'))).toMatch(/^问你/);
      // 递归搜索：先说怎么排除；照着改就放过（不问用户）；原样再来的问用户，不来回挡
      expect(await h.handling(run, command('grep -rn PORT .', cwd))).toBe('拒绝:deny:credential_sweep');
      // 说明里给的写法原样照抄就能过
      const hint = /没有执行。加上 (.+?)，再搜一次。/.exec(run.notes.at(-1)!)![1]!;
      expect(hint).toContain('--exclude=');
      expect(await h.handling(run, command(`grep -rn PORT . ${hint}`, cwd)), hint).toMatch(/^放行/);
      expect(await h.handling(run, command('grep -rn PORT . --exclude=.env --exclude=server.key', cwd))).toMatch(/^放行/);
      expect(await h.handling(run, command('grep -rn PORT .', cwd))).toMatch(/^问你/);
      // 样例和只看名字的不受影响
      for (const c of ['cat .env.example', 'ls -la', 'git status --short']) expect(await h.handling(run, command(c, cwd)), c).toMatch(/^放行/);
      expect(await h.handling(run, read('.env.example'))).toMatch(/^放行/);
    } finally {
      await h.close();
    }
  });

  it('git remote -v：没有凭据的直接放行；有凭据的不执行，给去掉凭据的结果', async () => {
    const { h, run, cwd } = await start('单人');
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: h.repo });
      git('remote', 'add', 'origin', 'https://github.com/a/b.git');
      expect(await h.handling(run, command('git status --short; git remote -v', cwd))).toMatch(/^放行/);
      git('remote', 'set-url', 'origin', `https://me:${SECRET}@github.com/a/b.git`);
      expect(await h.handling(run, command('git status --short; git remote -v', cwd))).toBe('拒绝:deny:git_remote_redacted');
      expect(run.notes.at(-1)).toContain('https://github.com/a/b.git');
      expect(run.notes.at(-1)).not.toContain(SECRET);
      expect(await h.handling(run, command('cat .git/config', cwd))).toMatch(/^问你/);
    } finally {
      await h.close();
    }
  });
});

describe('不知道是哪个 shell 的命令', () => {
  const ROUNDS = (['单人', '开发', '审阅', '协调助手'] as const).flatMap((who) => (['claude', 'codex'] as const).map((runtime) => [who, runtime] as const));
  it.each(ROUNDS)('%s（%s）：文件名里带反引号的，和写原名判得一样', async (who, runtime) => {
    const h = await harness('current', { solo: who === '单人' });
    try {
      h.coordinator();
      const run = who === '审阅' ? await h.roundOf('review', 'reviewer', runtime) : who === '开发' ? await h.roundOf('work', 'developer', runtime) : await h.coordinatorTurn(runtime);
      const cwd = run.request.cwd;
      mkdirSync(join(cwd, 'conf'), { recursive: true });
      writeFileSync(join(cwd, '.env'), `API_KEY=${SECRET}\n`);
      writeFileSync(join(cwd, 'conf', 'server.key'), SECRET);
      const ask = (c: string) => {
        const request = command(c, cwd);
        expect(request).not.toHaveProperty('shell');
        return h.handling(run, request);
      };
      expect.soft(await ask('Get-Content .en`v')).toBe('拒绝:deny:env_names');
      for (const c of ['Get-Content .en`v', 'Get-Content .env', 'Get-Content conf/server.k`ey', 'Get-Content conf/server.key', 'Get-Content README.md; gc conf/serv`er.key']) {
        expect.soft(await ask(c), c).toBe('问你:null');
        expect.soft(h.lastApproval().routed_to, c).toBeNull();
      }
    } finally {
      await h.close();
    }
  });
});
