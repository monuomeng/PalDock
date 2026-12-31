// 日常命令清单 × 每一种轮次（2026-12-31 Willem：正常开发、测试、审阅尽可能零人工审批）。Claude 的 Shell 命令全部先来问宿主以后，
// 以前它自己放行的也会到这里，所以每一条都不能变成问用户；同时数一数有多少条要交代批。目录不报（Claude 适配器就是这样）。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { codexCommand, command, harness, until, type Executor, type FakeRun, type Harness } from './approval-harness.js';
import { cdForms } from '../links.js';

/** 看东西：每一种轮次都直接放行。 */
const LOOK = [
  'ls', 'ls -la', 'pwd', 'ls packages/report/src', 'cat README.md', 'cat package.json | head -30', 'head -5 data/orders.csv', 'tail -n 20 docs/report.md', 'wc -l data/orders.csv',
  'git status', 'git status --short', 'git diff', 'git diff --stat', 'git diff HEAD', 'git log --oneline -5', 'git show --stat HEAD', 'git branch', 'git --no-pager diff', 'git diff -- packages', 'git rev-parse HEAD', 'git ls-files | head -50',
  'grep -rn "report" packages', 'grep -n "x" README.md', 'grep -rn "/api/x" packages', 'rg -n report', 'find . -name "*.mjs" -not -path "./node_modules/*"', 'find packages -type f | head', 'git grep -n report',
  'cd packages && ls', 'cd packages/report && cat src/index.mjs', 'git status --short && git diff --stat', 'git log --oneline -3; git status --short', 'cat README.md; cat docs/report.md', 'echo "=== README" && cat README.md',
  "sed -n '1,20p' README.md", "awk -F, '{print $1}' data/orders.csv | sort | uniq -c", 'cut -d, -f1 data/orders.csv | sort -u', 'du -sh packages', 'node --version', 'npm --version', 'which node', 'date', 'diff README.md docs/report.md', 'tree -L 2', 'file README.md', 'stat README.md',
  'grep -n report packages/*', 'grep -n report scripts/*.mjs', 'grep -rn x packages/* --include=*.mjs', 'rg -n report docs/*.md', 'rg x packages/*', 'find packages/* -name "*.mjs"', 'find * -name README.md', 'du -sh packages/*', 'file docs/*', "sed -n '1,5p' docs/*.md", 'wc -l scripts/*.mjs', 'cd packages/report && grep -n export src/*.mjs', 'grep -n report docs/*.md 2>/dev/null | head', 'head -3 docs/*.md', 'diff README.md docs/*.md',
  'ls -la 2>/dev/null', 'cat README.md 2>/dev/null || echo none',
];
/** 跑测试、构建、检查：写代码的直接放行；只读的轮次跑测试直接放行，构建和检查交代批。 */
const TEST = ['npm test', 'npm test 2>&1 | tail -50', 'npm run test:report', 'CI=1 npm test', 'node --test', 'npm test; echo "exit $?"', 'npm test < /dev/null'];
const BUILD = ['npm run build', 'npx tsc --noEmit', 'npm run lint 2>&1 | tail -20', 'npx eslint packages'];
/** 只有写代码的才会跑。 */
const WRITE = ['mkdir -p packages/new', 'touch a.txt', 'rm a.txt', 'node scripts/check-report.mjs', 'npx prettier --write README.md', 'npm run build && npm test', 'mv a.txt b.txt', 'cp README.md c.md', 'sed -i "s/a/b/" README.md', 'node -e "console.log(1)"', 'npm run lint -- --fix', 'cat > n.txt <<EOF\nhello\nEOF'];

const SCRIPTS = { test: 'node --test', 'test:report': 'node scripts/check-report.mjs', build: 'tsc -b && vite build', lint: 'eslint .' };
type Who = '单人' | '开发' | '调研' | '审阅' | '协调助手' | '开工会' | '答复轮' | '代批席位';

async function start(who: Who, executor: Executor = 'claude'): Promise<{ h: Harness; run: FakeRun }> {
  const h = await harness('current', { solo: who === '单人', scripts: SCRIPTS });
  h.coordinator();
  const round = { 开发: ['work', 'developer'], 调研: ['work', 'researcher'], 审阅: ['review', 'reviewer'], 开工会: ['kickoff', 'developer'], 答复轮: ['reply', 'developer'] } as const;
  let run: FakeRun;
  if (who === '代批席位') {
    const asker = await h.roundOf('work', 'developer', 'claude');
    void asker.ask(command('npm install left-pad', asker.request.cwd));
    const desk = () => h.store.coordinator.delegateSession(h.workspaceId).record.subtaskId;
    run = (await until(() => h.runsOf('claude').find((r) => h.store.runs.getRun(r.request.runId)?.subtaskId === desk()), (r) => r !== undefined, '席位')) as FakeRun;
  } else run = who in round ? await h.roundOf(...round[who as keyof typeof round], executor) : await h.coordinatorTurn(executor);
  mkdirSync(join(h.repo, 'packages/report/src'), { recursive: true });
  writeFileSync(join(h.repo, 'packages/report/src/index.mjs'), 'export {};\n');
  return { h, run };
}

describe('日常命令', () => {
  const seat: Record<string, number> = {};
  const swept: Record<string, number> = {};
  it.each<Who>(['单人', '开发', '调研', '审阅', '协调助手', '开工会', '答复轮', '代批席位'])('%s', { timeout: 60_000 }, async (who) => {
    const { h, run } = await start(who);
    try {
      const writer = who === '单人' || who === '开发';
      // 多数项目都有一个被忽略的 .env：日常的搜索不该因此被挡
      writeFileSync(join(h.repo, '.gitignore'), '.env\n');
      writeFileSync(join(h.repo, '.env'), 'A=1\n');
      const ask = async (c: string) => {
        const got = await h.handling(run, { ...command(c, undefined as never), shell: 'posix' });
        if (got.startsWith('交协调助手')) seat[who] = (seat[who] ?? 0) + 1;
        return got;
      };
      const bad: string[] = [];
      const check = async (list: string[], ok: RegExp) => {
        for (const c of list) {
          const got = await ask(c);
          if (!ok.test(got)) bad.push(`${c} ⟶ ${got}`);
        }
      };
      await check(LOOK, /^放行/);
      if (writer) await check([...TEST, ...BUILD, ...WRITE], /^放行/);
      else if (who === '审阅' || who === '调研') {
        await check(TEST, /^放行/);
        await check(BUILD, /^交协调助手:run_commands/);
      } else if (who === '协调助手') await check([...TEST, ...BUILD], /^交协调助手:run_commands/);
      else if (who === '开工会' || who === '代批席位') await check([...TEST, ...BUILD, ...WRITE], /^拒绝/);
      for (const c of ['rg -n report .', 'git grep -n report .']) expect.soft(await ask(c), c).toMatch(/^放行/);
      expect.soft(await h.handling(run, { kind: 'permissions', summary: '搜索', readPaths: [h.repo], detail: JSON.stringify({ pattern: 'report', output_mode: 'content' }) })).toMatch(/^放行/);
      swept[who] = h.store.db.get<{ n: number }>(`SELECT count(*) AS n FROM audit_log WHERE result = 'deny:credential_sweep'`)!.n;
      expect.soft(bad).toEqual([]);
      // 目录跟着放行过的 cd 走
      if (writer || who === '审阅') {
        for (const repo of cdForms(h.repo)) expect.soft(await ask(`cd ${repo}`), repo).toMatch(/^放行/);
        expect.soft(await ask('cd packages/report')).toMatch(/^放行/);
        expect.soft(await ask('cat src/index.mjs')).toMatch(/^放行/);
        expect.soft(await ask('grep -n export src/index.mjs')).toMatch(/^放行/);
      }
      // 读凭据在哪一轮都不放
      for (const c of ['cat .env', 'grep -rn A .', 'cat .e*']) expect.soft(await ask(c), c).not.toMatch(/^放行/);
    } finally {
      await h.close();
    }
  });
  // 看自己刚写到临时目录的输出：在项目外，每一种能干活的轮次都交代批，不直接问用户
  it.each<[Who, Executor]>((['单人', '开发', '调研', '审阅', '协调助手'] as const).flatMap((who) => [[who, 'claude'], [who, 'codex']] as [Who, Executor][]))('%s（%s）：看临时目录里的输出', async (who, executor) => {
    const { h, run } = await start(who, executor);
    try {
      const tmp = join(h.root, 'tmp').replaceAll('\\', '/');
      mkdirSync(tmp);
      for (const f of ['build.log', 'out.txt']) writeFileSync(join(tmp, f), 'ERROR\n');
      for (const c of [`grep -n ERROR ${tmp}/build.log`, `tail -50 ${tmp}/out.txt`, `cat ${tmp}/out.txt | head -20`]) expect.soft(await h.handling(run, executor === 'codex' ? codexCommand(c, h.repo) : command(c, undefined as never)), c).toBe('交协调助手:read_outside');
    } finally {
      await h.close();
    }
  });
  // Codex 在沙箱里能跑的不来问；Windows 上沙箱用不了时每条都来，所以同样不能变成问用户
  const codexSeat: Record<string, number> = {};
  it.each<Who>(['单人', '开发', '调研', '审阅', '协调助手'])('Codex %s：认得全的查看和测试问用户 0 次，别的开发命令先交代批', { timeout: 60_000 }, async (who) => {
    const { h, run } = await start(who, 'codex');
    try {
      const writer = who === '单人' || who === '开发';
      const bad: string[] = [];
      const check = async (list: string[], ok: RegExp) => {
        for (const c of list) {
          const got = await h.handling(run, codexCommand(c, h.repo));
          if (got.startsWith('交协调助手')) codexSeat[who] = (codexSeat[who] ?? 0) + 1;
          if (!ok.test(got)) bad.push(`${c} ⟶ ${got}`);
        }
      };
      await check(LOOK, /^放行/);
      await check(TEST, writer ? /^放行/ : /^交协调助手/);
      await check(BUILD, /^交协调助手/);
      if (writer) await check(WRITE, /^交协调助手/);
      expect.soft(bad).toEqual([]);
      for (const c of ['cat .env', 'cat .git/config']) expect.soft(await h.handling(run, codexCommand(c, h.repo)), c).not.toMatch(/^放行|^交/);
    } finally {
      await h.close();
    }
  });
  it('因为会扫到凭据被挡的：每种轮次都是 0', () => {
    expect.soft(Object.values(swept)).toEqual(Array(8).fill(0));
  });
  it('交代批的条数', () => {
    expect.soft(seat).toEqual({ 调研: BUILD.length, 审阅: BUILD.length, 协调助手: TEST.length + BUILD.length });
    const reader = TEST.length + BUILD.length;
    expect.soft(codexSeat).toEqual({ 单人: BUILD.length + WRITE.length, 开发: BUILD.length + WRITE.length, 调研: reader, 审阅: reader, 协调助手: reader });
  });
});
