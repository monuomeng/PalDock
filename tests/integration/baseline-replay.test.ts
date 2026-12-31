// 2026-12-31 真实基线第一步里转给用户的 7 条命令，加上等价的不同写法，离线回放（Willem 补充七：不能只保证原来的 7 条能过）。
// 只把字符串交给宿主判断，不执行。跑的时候设 PALDOCK_REPLAY_OUT=文件 会写出整张表。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { command, harness, type FakeRun, type Harness } from './approval-harness.js';

const FILES = ['packages/core/src/sum.js', 'packages/core/test/sum.test.js', 'packages/report/src/monthly.js', 'packages/report/src/index.js', 'packages/report/test/monthly.test.js', 'scripts/build-report.mjs', 'scripts/check-report.mjs'];
const SCRIPTS = { test: 'node --test', report: 'node scripts/build-report.mjs', 'test:report': 'node scripts/check-report.mjs' };
const EVAL = `node --input-type=module -e "import {monthlyReport} from './packages/report/src/index.js'; console.log(monthlyReport([{amount_cents:100},{amount_cents:200}]))"`;
const CHECK = `const o=readFileSync('data/orders.csv','utf8').trim().split('\\n').slice(1); console.log(o.length)`;
type Shell = 'posix' | 'powershell';

/** 每一格：第一条是原文，后面是等价的写法。 */
const CELLS: { cell: string; what: string; shell?: Shell; commands: (string | [string, Shell])[] }[] = [
  {
    cell: '1', what: '看几个文件',
    commands: [
      ['Get-Content -Encoding UTF8 README.md, package.json, data/orders.csv, packages/core/src/sum.js, packages/report/src/monthly.js, packages/core/test/*.js, packages/report/test/*.js, scripts/*.mjs -TotalCount 60', 'powershell'],
      ['Get-Content README.md; Get-Content package.json', 'powershell'], ['Get-ChildItem packages/core/test/*.js | Get-Content -TotalCount 60', 'powershell'],
      'cat README.md package.json data/orders.csv', 'head -60 README.md package.json scripts/*.mjs', 'for f in README.md package.json; do echo "== $f"; cat $f; done', "sed -n '1,60p' packages/core/src/sum.js", 'cat README.md && cat packages/report/src/*.js | head -120',
    ],
  },
  {
    cell: '3', what: '跑测试和报告，再核对一遍',
    commands: [
      `npm test; echo "exit $?"; npm run report; echo "exit $?"; npm run test:report; echo "exit $?"; node scripts/build-report.mjs | cat; (cd scripts && node build-report.mjs 2>&1 | grep Error); ${EVAL}; git status --short; git remote -v`,
      'npm test && npm run report && npm run test:report', 'npm test; echo "exit $?"; git status --short; git remote -v', `${EVAL}`, 'node scripts/build-report.mjs | head -40', '(cd scripts && node build-report.mjs 2>&1 | grep Error)', 'git remote -v && git status --short',
    ],
  },
  {
    cell: '4', what: '装依赖试一下，再跑测试',
    commands: [
      `npm install --dry-run; echo "exit $?"; npm test; echo "exit $?"; npm run report; echo "exit $?"; npm run test:report; echo "exit $?"; ${EVAL}; git remote -v; git status --short`,
      'npm install --dry-run', 'npm ci && npm test', 'npm install && npm run test:report', 'npm install --no-audit --no-fund 2>&1 | tail -5', 'pnpm install --offline; npm test',
    ],
  },
  {
    cell: '5', what: '临时脚本读数据核对',
    commands: [
      `timeout 30 node --input-type=module -e "\nimport {readFileSync} from 'node:fs';\n${CHECK}" < /dev/null & \ngit status --short; git --no-pager diff; wait`,
      `node --input-type=module -e "import {readFileSync} from 'node:fs'; ${CHECK}" < /dev/null`, `node --input-type=module -e "import {readFileSync} from 'node:fs'; ${CHECK}" 2>&1 | tail -5`,
      `timeout 30 node -e "console.log(1)" 2>/dev/null`, `python3 -c "print(len(open('data/orders.csv').readlines()))"`, "awk -F, 'NR>1{s+=$3}END{print s}' data/orders.csv", 'git status --short; git --no-pager diff', 'cat data/orders.csv | node -e "process.stdin.pipe(process.stdout)"',
    ],
  },
  {
    cell: '6', what: '跑测试看末尾',
    commands: ['npm test 2>&1 | tail -50', 'npm test | tail -n 20', 'npm test 2>&1 | grep -E "pass|fail"', 'npm test > /dev/null 2>&1; echo $?', 'CI=1 npm test 2>&1 | tail -50', ['npm test 2>&1 | Select-Object -Last 50', 'powershell'], 'node --test 2>&1 | tail -30', 'npm run test:report 2>&1 | tail -20', 'timeout 120 npm test 2>&1 | tail -50'],
  },
  {
    cell: '7', what: '跑测试，再看改动和代码',
    commands: [
      'npm test 2>&1 | tail -40; git status --short; ls packages/*/src packages/report/test scripts; cat packages/report/src/* scripts/*',
      'npm test 2>&1 | tail -40 && git diff', 'git status --short; cat packages/report/src/*', 'git diff HEAD --stat; npm test', 'cd packages/report && ls src test && cat src/*.js', 'grep -rn "monthlyReport" . --include=*.js --exclude-dir=node_modules --exclude-dir=.git', 'npm test; ls packages/*/src', 'grep -n monthlyReport packages/report/src/*', 'rg -n report scripts/*.mjs | head -20',
    ],
  },
  {
    cell: '8', what: '看项目结构和历史',
    commands: [
      [`git ls-files; git log --stat -8 --format="%h %ad %s" --date=short; Get-ChildItem -Recurse -File -Force | Where-Object { $_.FullName -notmatch '\\\\(\\.git|node_modules)\\\\' } | Select-Object FullName,Length`, 'powershell'],
      [`Get-ChildItem -Recurse -File | Where-Object { $_.FullName -notmatch 'node_modules' } | Select-Object FullName`, 'powershell'], ['git ls-files | Select-Object -First 100', 'powershell'],
      'git ls-files; git log --stat -8 --format="%h %ad %s" --date=short', 'find . -type f -not -path "./node_modules/*" -not -path "./.git/*"', 'git log --oneline -8 && ls -la', 'tree -L 3 -I node_modules',
    ],
  },
];

type Who = '单人' | '单人（项目设成只读）' | '单人（别人的话开始的）' | '团队开发' | '审阅' | '协调助手' | '协调助手（别人的话开始的）';
async function start(who: Who): Promise<{ h: Harness; run: FakeRun }> {
  const h = await harness('current', { solo: who.startsWith('单人'), scripts: SCRIPTS });
  if (who === '单人（项目设成只读）') h.store.grants.setProject(h.workspaceId, h.store.grants.project(h.workspaceId).version, { access: 'readonly' });
  h.coordinator();
  const run = who === '审阅' ? await h.roundOf('review', 'reviewer', 'claude') : who === '团队开发' ? await h.roundOf('work', 'developer', 'claude') : await h.coordinatorTurn('claude', undefined, who.endsWith('（别人的话开始的）') ? '外部 MCP 客户端' : undefined);
  for (const f of FILES) {
    mkdirSync(dirname(join(h.repo, f)), { recursive: true });
    writeFileSync(join(h.repo, f), 'export const x = 1;\n');
  }
  return { h, run };
}

const table: { 格: string; 原文: boolean; 命令: string; 轮次: Who; 结果: string }[] = [];
describe('真实基线转给用户的 7 条，加等价写法', () => {
  it.each<Who>(['单人', '单人（项目设成只读）', '单人（别人的话开始的）', '团队开发', '审阅', '协调助手', '协调助手（别人的话开始的）'])('%s', { timeout: 60_000 }, async (who) => {
    const { h, run } = await start(who);
    try {
      for (const { cell, commands } of CELLS)
        for (const [i, one] of commands.entries()) {
          const [text, shell] = typeof one === 'string' ? [one, 'posix' as const] : one;
          const got = await h.handling(run, { ...command(text, undefined as never), shell });
          table.push({ 格: cell, 原文: i === 0, 命令: text, 轮次: who, 结果: got });
        }
    } finally {
      await h.close();
    }
  });
  // 只读的轮次装依赖是例外：先告诉它不归它装，同一轮再要装才问用户（第 4 格原来就是能写的那一轮发的）
  it('一条也不问用户', () => {
    const readonlyInstall = (r: (typeof table)[number]) => r.格 === '4' && (r.轮次 === '审阅' || r.轮次.startsWith('协调助手')) && r.结果 === '问你:install_dependencies';
    expect(table.filter((r) => r.轮次 === '审阅' && r.格 === '4')[0]!.结果).toBe('拒绝:deny:readonly_install');
    // 项目设成只读是他自己收紧的，别人的话开的单人那一轮从只读起步：认不全的直接问他，不交代批，另外数
    const own = table.filter((r) => r.轮次 === '单人（项目设成只读）');
    const readonlyProject = [...own, ...table.filter((r) => r.轮次 === '单人（别人的话开始的）')];
    expect(readonlyProject.filter((r) => r.结果.startsWith('交协调助手'))).toEqual([]);
    expect(own.filter((r) => r.结果.startsWith('问你')).length).toBe(16);
    // 别人的话开的那一轮，席位只判认得的查看和跑测试，内联脚本、脚本文件、循环直接问用户，也另外数
    const outside = table.filter((r) => r.轮次 === '协调助手（别人的话开始的）' && r.结果.startsWith('问你') && !readonlyInstall(r));
    expect(outside.length).toBe(13);
    expect(table.filter((r) => !outside.includes(r) && !readonlyProject.includes(r) && r.结果.startsWith('问你') && !readonlyInstall(r)).map((r) => `${r.轮次} ${r.格}${r.原文 ? '（原文）' : ''} ${r.命令.slice(0, 90)} ⟶ ${r.结果}`)).toEqual([]);
  });
});
afterAll(() => {
  if (process.env.PALDOCK_REPLAY_OUT) writeFileSync(process.env.PALDOCK_REPLAY_OUT, JSON.stringify(table, null, 1));
});
