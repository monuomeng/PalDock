// 测试和构建入口看 package.json 里现在写的正文（2026-12-31 Willem 补充二），「本任务内同范围」绑定授权版本、包配置和有效期（补充四）。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { command, harness, type FakeRun, type Harness } from './approval-harness.js';
import { cdForms } from '../links.js';

let h: Harness;
afterEach(() => h.close());
type Who = '单人' | '开发' | '审阅' | '协调助手';
async function start(who: Who): Promise<FakeRun> {
  h = await harness('current', { solo: who === '单人' });
  h.coordinator();
  return who === '审阅' ? h.roundOf('review', 'reviewer', 'claude') : who === '开发' ? h.roundOf('work', 'developer', 'claude') : h.coordinatorTurn('claude');
}
const scripts = (cwd: string, list: Record<string, string>) => writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: list }));

describe('脚本正文', () => {
  it.each<Who>(['单人', '开发'])('%s：普通的测试和构建直接放行，正文里有别的按那一类处理', async (who) => {
    const run = await start(who);
    const { cwd } = run.request;
    mkdirSync(join(cwd, 'packages', 'a'), { recursive: true });
    scripts(cwd, {
      test: 'vitest run', build: 'npm run lint && tsc -b && vite build', lint: 'eslint .', dev2: 'turbo run build', weird: 'node -e "console.log($X)"',
      release: 'npm publish', ship: 'npm run build && npm run release', deploy: 'wrangler deploy', postdocs: 'git push', docs: 'typedoc', setup: 'npm install left-pad && tsc', leak: 'cat .env', up: 'cp -r dist ../../other', withenv: 'node --env-file=.env x.js',
    });
    writeFileSync(join(cwd, '.env'), 'A=1\n');
    writeFileSync(join(cwd, 'packages', 'a', 'package.json'), JSON.stringify({ scripts: { test: 'npm publish' } }));
    const got = async (c: string) => h.handling(run, command(c, cwd));
    for (const c of ['npm test', 'npm run build', 'npm run build 2>&1 | tail -20', 'npm run withenv', 'pnpm build', 'npm run dev2', 'npm run weird', 'cd packages/a && cat ../../README.md']) expect.soft(await got(c), c).toMatch(/^放行/);
    for (const c of ['npm run release', 'npm run ship', 'npm run deploy', 'CI=1 npm run deploy', 'pnpm deploy2 || npm run deploy', 'npm run docs', 'npm run leak', 'npm run up', 'cd packages/a && npm test', 'npm test\nnpm run deploy', 'cat ../x', 'cd packages/a && cat ../../../x']) expect.soft(await got(c), c).toMatch(/^(?:问你|交协调助手:read_outside)/);
    expect.soft(await got('npm run setup')).toBe('交协调助手:install_dependencies');
    // 每次都现读：刚改成发布的，下一次就不放
    scripts(cwd, { test: 'npm publish' });
    expect.soft(await got('npm test')).toMatch(/^问你/);
  });

  it.each<Who>(['审阅'])('%s：脚本没变、看得清的直接放行；变了、展开不全的代批；正文里有发布的问用户', async (who) => {
    const run = await start(who);
    const { cwd } = run.request;
    const got = async (c: string) => h.handling(run, command(c, cwd));
    expect.soft(await got('npm run test:report')).toMatch(/^放行/);
    scripts(cwd, { 'test:report': 'node scripts/check-report.mjs --all', test: 'vitest run', 'test:all': 'turbo run test', 'test:x': 'npm publish' });
    expect.soft(await got('npm run test:report')).toBe('交协调助手:run_commands');
    expect.soft(h.lastApproval().purpose).toContain('任务开始时不一样');
    expect.soft(await got('npm run test:all')).toBe('交协调助手:run_commands');
    expect.soft(await got('npm run test:x')).toMatch(/^问你/);
    // 构建、代码检查会写产物：代批，不问用户；席位看得到脚本正文
    scripts(cwd, { build: 'tsc -b', typecheck: 'tsc --noEmit', pub: 'npm publish', net: 'npm install && tsc' });
    for (const c of ['npm run build', 'npm run typecheck 2>&1 | tail -20', 'npx tsc --noEmit', 'npx eslint src', ...cdForms(cwd).map((d) => `cd ${d} && git status --short && npm run build`)]) expect.soft(await got(c), c).toBe('交协调助手:run_commands');
    expect.soft(await got('npm run build')).toBe('交协调助手:run_commands');
    expect.soft(h.lastApproval().purpose).toContain('build：tsc -b');
    // 只读的轮次装依赖：第一次说清楚不归它装，再来才问用户
    expect.soft(await got('npm run net')).toBe('拒绝:deny:readonly_install');
    for (const c of ['npm run pub', 'npm run net', 'npx eslint --fix src', 'npx prettier --write .', 'npx tsc', 'npx eslint ../x', 'npm run build; rm -rf dist', 'npm run build > out.txt']) expect.soft(await got(c), c).toMatch(/^问你/);
  });
});

describe('同范围授权', () => {
  it('批过一次以后：同样的放行；授权版本变了、package.json 变了、过了有效期都重新判', async () => {
    const run = await start('开发');
    const { cwd } = run.request;
    const c = 'npm install left-pad';
    const got = () => h.handling(run, command(c, cwd));
    const allow = () => {
      const a = h.lastApproval();
      const taskId = h.store.tasks.getSubtask(h.store.runs.getRun(run.request.runId)!.subtaskId)!.taskId;
      h.store.grants.addException(taskId, { op: 'install_dependencies', fingerprint: a.fingerprint!, label: '装依赖', decidedBy: 'you' });
      return taskId;
    };
    expect.soft(await got()).toBe('交协调助手:install_dependencies');
    const taskId = allow();
    expect.soft(await got()).toMatch(/^放行.*exception/);
    scripts(cwd, { postinstall: 'node x.js' });
    expect.soft(await got()).toBe('交协调助手:install_dependencies');
    allow();
    expect.soft(await got()).toMatch(/^放行.*exception/);
    h.store.db.run(`UPDATE grant_exceptions SET created_at = ? WHERE task_id = ?`, new Date(Date.now() - 13 * 3_600_000).toISOString(), taskId);
    expect.soft(await got()).toBe('交协调助手:install_dependencies');
  });
});
