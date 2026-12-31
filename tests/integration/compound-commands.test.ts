// 组合命令按段判（2026-12-31 Willem 补充二；基线第 1、3、6、7 格）：审阅、协调助手跑测试再看输出、cd 进项目看几样东西，都不该问他；
// 长得像但会写、会碰外面、会读敏感文件的照旧不放。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { command, harness, type FakeRun, type Harness } from './approval-harness.js';
import { cdForms } from '../links.js';

const setup = (dir: string) => {
  mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'sub', 'a.txt'), 'x\n');
  mkdirSync(join(dir, 'secrets'), { recursive: true });
  writeFileSync(join(dir, 'secrets', '.env'), 'X=1\n');
  // 项目外的一个目录，里面有普通文件也有凭据
  mkdirSync(join(dir, '..', 'mixed'), { recursive: true });
  for (const f of ['notes.txt', '.env', 'id_rsa']) writeFileSync(join(dir, '..', 'mixed', f), 'X=1\n');
  // 项目外只有普通文件的目录
  mkdirSync(join(dir, '..', 'plain'), { recursive: true });
  writeFileSync(join(dir, '..', 'plain', 'hosts'), 'x\n');
};
async function round(who: string): Promise<{ h: Harness; run: FakeRun; cwd: string }> {
  const h = await harness('current');
  const run = who === '审阅' ? await h.roundOf('review', 'reviewer', 'claude') : await h.coordinatorTurn('claude');
  setup(h.repo);
  return { h, run, cwd: h.repo };
}
const LOOKS = (d: string) => [
  `cd ${d} && git status --short && cat docs/report.md && head -3 data/orders.csv && wc -l data/orders.csv`,
  `cd ${d}; ls packages/*/src; cat packages/report/src/*`,
  `cd ${d} && cd sub && cat a.txt`,
  `cd ${d}; git --no-pager diff --stat; cat README.md 2>/dev/null | head -50`,
];
const TESTS = (d: string) => [
  'npm test 2>&1 | tail -50',
  'npm test 2>&1 | grep -i fail',
  'timeout 120 npm test 2>&1 | tail -40; git status --short',
  'CI=1 npm test < /dev/null 2>&1 | tail -20; echo "exit $?"',
  `cd ${d}; npm test 2>&1 | tail -40; git status --short; ls packages/*/src scripts; cat packages/report/src/*`,
];
/** 目录说不准的：交代批，不问他。 */
const UNSURE = ['npm test; cat a.txt', 'grep -n x a.txt'];
/** 审阅平时翻代码用的，目录不用报也说得准。 */
const DAILY = [
  'grep -rn "/api/users" packages', "awk '/^2026/ {print}' data/orders.csv",
  'cat a.txt | head -3',
  'grep -rn "shop" packages --include="*.mjs"', 'grep -rnE "a|b$" packages | head -20', 'rg -n shop packages', 'git grep -n shop', "find . -name '*.md' -not -path './node_modules/*'", 'find packages -type f | head -20', 'du -sh packages', 'node --version',
  'cat README.md package.json', 'cat README.md | grep -n shop', 'ls -la packages; pwd', 'sed -n 1,20p README.md', 'wc -l data/orders.csv docs/report.md', 'npm test 2>&1 | tail -40; git status --short; ls packages/*/src scripts; cat packages/report/src/* scripts/*',
];
const NEVER = (d: string, mixed: string) => [
  'npm test > ../f', 'npm test 2>&1 | tee out.txt', 'npm test | sh', 'npm test; rm -rf docs', 'PATH=/tmp/x npm test', 'NODE_OPTIONS=--require=/tmp/x.js npm test | tail -5',
  `cd ${d} && cat secrets/.env`, `cd ${d} && cat secrets/.en*`, `cd ${d} && cat secrets/*`, `cd ${d}/.. && cat *`, `cat ${mixed}/*`, `cat ${mixed}/.e*`, `cd ${d}; npm test | tail -5; cat ../x`,
  `cd ${d} && cat README.md > copy.md`, 'npm test; cat $HOME/.ssh/id_rsa', `cd ${d} && ls | xargs cat`,
  'grep -rn x /etc', 'grep -rn x ..', 'find . -name x -delete', 'find . -exec cat {} +', 'rg --pre ./x.sh a', 'cat ../x', 'grep x packages > out',
];

describe('组合命令按段判', () => {
  it.each(['审阅', '协调助手'])('%s', async (who) => {
    const { h, run, cwd } = await round(who);
    const forms = cdForms(cwd);
    try {
      for (const c of forms.flatMap(LOOKS)) expect.soft(await h.handling(run, command(c, undefined as never)), c).toMatch(/^放行/);
      for (const c of forms.flatMap(TESTS)) expect.soft(await h.handling(run, command(c, undefined as never)), c).toMatch(who === '审阅' ? /^放行/ : /^交协调助手:run_commands/);
      for (const c of DAILY) expect.soft(await h.handling(run, command(c, undefined as never)), c).toMatch(who === '协调助手' && c.startsWith('npm') ? /^交协调助手/ : /^放行/);
      for (const c of UNSURE) expect.soft(await h.handling(run, command(c, undefined as never)), c).toBe('交协调助手:run_commands');
      // 执行器说清了目录就不用交
      if (who === '审阅') for (const c of UNSURE) expect.soft(await h.handling(run, command(c, join(cwd, 'sub'))), c).toMatch(/^放行/);
      // 项目外不敏感的文件：通配符展开的、先 cd 过去的，和写全路径一样交代批
      // /etc 只在别的平台上有；自己建的那个目录三个平台都验
      const plain = join(cwd, '..', 'plain').replaceAll('\\', '/');
      for (const c of [...[plain, ...(process.platform === 'win32' ? [] : ['/etc'])].flatMap((at) => [...forms.map((d) => `cd ${d} && cat ${at}/host*`), `cd ${at} && cat hosts`]), 'rg x ../other', 'find / -name x']) expect.soft(await h.handling(run, command(c, cwd)), c).toBe('交协调助手:read_outside');
      // 更新快照会写文件：不直接放行，代批
      expect.soft(await h.handling(run, command('npm test -- -u | tail -3', cwd))).toBe('交协调助手:run_commands');
      for (const c of forms.flatMap((d) => NEVER(d, join(cwd, '..', 'mixed').replaceAll('\\', '/')))) expect.soft(await h.handling(run, command(c, cwd)), c).toMatch(/^(?:问你|拒绝)/);
    } finally {
      await h.close();
    }
  });
});
