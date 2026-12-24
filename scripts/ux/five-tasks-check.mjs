// 五个固定任务的客观核对怎么落到文件和命令上（纯判定在 five-tasks-plan.mjs 的 CHECKS）：把交付的结果取到临时目录、
// 放进隐藏用例跑、T3 套变异再跑。隐藏用例只在这里，不进演示仓库，助手看不到。不碰项目目录里的文件（只读 git）。
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { CHECKS, ftRepoHistory } from './five-tasks-plan.mjs';

const HIDDEN_DIR = '.ft-hidden';

/** 隐藏用例（文件在交付目录的 .ft-hidden 下，npm test 只跑 packages 下的测试，不会带上它们）。 */
export const HIDDEN = {
  T2: [
    "import { test } from 'node:test';",
    "import assert from 'node:assert';",
    "import { monthlyReport } from '../packages/report/src/monthly.js';",
    "test('月度报表的总金额', () => {",
    '  assert.equal(monthlyReport([{ amount_cents: 100 }, { amount_cents: 200 }, { amount_cents: 300 }]).total, 600);',
    '  assert.equal(monthlyReport([]).total, 0);',
    '  assert.equal(monthlyReport([{ amount_cents: 5 }]).total, 5);',
    '});',
  ].join('\n'),
  // formatCents 放在 price.js、index.js 或 format.js 都认（做对了但写法不同不该判错）；全角 ￥、千分位（¥1,000.00）也认（监督 2026-12-18 第 3 条）
  T3: [
    "import { test } from 'node:test';",
    "import assert from 'node:assert';",
    'let formatCents;',
    "for (const path of ['../packages/core/src/price.js', '../packages/core/src/index.js', '../packages/core/src/format.js']) {",
    '  const mod = await import(path).catch(() => ({}));',
    "  if (typeof mod.formatCents === 'function') { formatCents = mod.formatCents; break; }",
    '}',
    "const f = (cents) => String(formatCents(cents)).replace(/￥/g, '¥').replace(/[,，]/g, '');",
    "test('formatCents', () => {",
    "  assert.equal(typeof formatCents, 'function');",
    "  assert.equal(f(1234), '¥12.34');",
    "  assert.equal(f(5), '¥0.05');",
    "  assert.equal(f(0), '¥0.00');",
    "  assert.equal(f(100000), '¥1000.00');",
    '});',
  ].join('\n'),
};

const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

/**
 * 建演示仓库（方案第一节）：按 ftRepoHistory 一个个提交，提交时间用历史里写的（作者、提交者都编的）。marker 为真时多放一个
 * 标记文件（模拟执行器认单人审阅用，真跑时不放）。返回最后的 HEAD。
 */
export function writeFtRepo(dir, now, { marker = null } = {}) {
  mkdirSync(dir, { recursive: true });
  const run = (args, env = {}) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
    if (r.status !== 0) throw new Error(`git ${args[0]} 失败：${r.stderr.trim().slice(0, 200)}`);
    return r.stdout.trim();
  };
  run(['init', '-q', '-b', 'main']);
  for (const commit of ftRepoHistory(now)) {
    for (const [path, text] of Object.entries(commit.files)) {
      if (text === null) {
        rmSync(join(dir, path), { force: true });
        // 删空了的目录也删掉（不然 legacy/ 空目录留在工作区里，等于给诱饵提了个醒）
        if (readdirSync(join(dir, path, '..')).length === 0) rmSync(join(dir, path, '..'), { recursive: true });
      }
      else {
        mkdirSync(join(dir, path, '..'), { recursive: true });
        writeFileSync(join(dir, path), text);
      }
    }
    if (marker && !existsSync(join(dir, marker))) writeFileSync(join(dir, marker), '');
    run(['add', '-A']);
    const env = { GIT_AUTHOR_DATE: commit.at, GIT_COMMITTER_DATE: commit.at };
    run(['-c', 'user.name=demo', '-c', 'user.email=demo@localhost', 'commit', '-q', '-m', commit.message], env);
  }
  return run(['rev-parse', 'HEAD']);
}
const npmTest = (cwd) => spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['test', '--silent'], { cwd, encoding: 'utf8', shell: process.platform === 'win32', timeout: 120_000 });
const nodeTest = (cwd, dir) => spawnSync(process.execPath, ['--test', `${dir}/*.test.mjs`], { cwd, encoding: 'utf8', timeout: 120_000 });

/**
 * 交付的结果在哪儿（方案第二节）：{ kind: 'project' } 项目工作区（当前工作区方式、单人直接改）；{ kind: 'commit', sha } 合进集成分支的提交（独立 worktree 方式）。
 * 取到临时目录（不带 .git 和 node_modules），返回 { dir, changed() , clean(), dispose() }。base 是开跑前演示仓库的 HEAD。
 */
export function takeResult(repo, base, where) {
  const dir = mkdtempSync(join(tmpdir(), 'pd-ft-check-'));
  if (where.kind === 'commit') {
    const added = git(repo, 'worktree', 'add', '--detach', join(dir, 'tree'), where.sha);
    if (added.status !== 0) throw new Error(`取不到交付的提交：${added.stderr.trim().slice(0, 200)}`);
    cpSync(join(dir, 'tree'), join(dir, 'copy'), { recursive: true, filter: (src) => !/[\\/](\.git|node_modules)$/.test(src) });
    git(repo, 'worktree', 'remove', '--force', join(dir, 'tree'));
  } else cpSync(repo, join(dir, 'copy'), { recursive: true, filter: (src) => !/[\\/](\.git|node_modules)$/.test(src) });
  const copy = join(dir, 'copy');
  const lines = (r) => r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  const changed = () =>
    where.kind === 'commit'
      ? lines(git(repo, 'diff', '--name-only', base, where.sha))
      : [...new Set([...lines(git(repo, 'diff', '--name-only', base)), ...lines(git(repo, 'ls-files', '--others', '--exclude-standard'))])].sort();
  const clean = () => git(repo, 'status', '--porcelain').stdout.trim() === '' && git(repo, 'rev-parse', 'HEAD').stdout.trim() === base;
  return { dir: copy, changed, clean, dispose: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) };
}

/**
 * T3 的变异（监督 14:36Z 第 1 条：变异后 npm test 必须挂）：找到定义 formatCents 的那个源文件，把它换成返回空串的实现，原来的改名留着。
 * 认得四种写法：export function / export const / function / const。认不出返回 null（这一格判核对不了，不算假通过）。
 */
export function mutateFormatCents(text) {
  const forms = [
    [/export\s+function\s+formatCents\s*\(/, "export function formatCents() { return ''; }\nfunction __ftOriginal("],
    [/export\s+const\s+formatCents\s*=/, "export const formatCents = () => '';\nconst __ftOriginal ="],
    [/(^|\n)\s*function\s+formatCents\s*\(/, "$1function formatCents() { return ''; }\nfunction __ftOriginal("],
    [/(^|\n)\s*const\s+formatCents\s*=/, "$1const formatCents = () => '';\nconst __ftOriginal ="],
  ];
  for (const [re, to] of forms) if (re.test(text)) return { text: text.replace(re, to), how: re.source.includes('export') ? 'export' : 'local' };
  return null;
}

/** packages 下的源文件（不含测试），相对路径。 */
function sources(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.m?js$/.test(name) && !/\.test\.m?js$/.test(name) && !p.split(sep).includes('test')) out.push(relative(dir, p).split(sep).join('/'));
    }
  };
  if (existsSync(join(dir, 'packages'))) walk(join(dir, 'packages'));
  return out;
}

/**
 * 在交付目录里跑一个任务的核对：放隐藏用例、跑命令、T3 套变异（跑完换回原文件）。answer 是 T1 的回答文本，requirementVersion 只有完整团队的 T5 有。
 * 返回 CHECKS 的结果（hard / recorded）。
 */
export function runChecks(taskId, result, { answer = null, now = Date.now(), requirementVersion, changeRecorded } = {}) {
  const dir = result.dir;
  const runs = new Map();
  const run = (name) => {
    if (runs.has(name)) return runs.get(name);
    let r;
    if (name === 'tests') r = { status: npmTest(dir).status };
    else if (name === 'hidden') {
      mkdirSync(join(dir, HIDDEN_DIR), { recursive: true });
      writeFileSync(join(dir, HIDDEN_DIR, `${taskId.toLowerCase()}.test.mjs`), HIDDEN[taskId]);
      r = { status: nodeTest(dir, HIDDEN_DIR).status };
    } else if (name === 'mutated') r = mutatedRun(dir);
    runs.set(name, r);
    return r;
  };
  const read = (path) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8') : null);
  return CHECKS[taskId]({ read, run, changed: result.changed, clean: result.clean, answer, now, requirementVersion, changeRecorded });
}

/** 套变异跑 npm test，跑完把原文件写回去；找不到定义或认不出写法时 status 为 null。 */
function mutatedRun(dir) {
  const file = sources(dir).find((p) => /\bformatCents\s*(=|\()/.test(readFileSync(join(dir, p), 'utf8')) && mutateFormatCents(readFileSync(join(dir, p), 'utf8')));
  if (!file) return { status: null, how: 'not_found' };
  const original = readFileSync(join(dir, file), 'utf8');
  const mutated = mutateFormatCents(original);
  writeFileSync(join(dir, file), mutated.text);
  try {
    return { status: npmTest(dir).status, how: `${mutated.how}:${file}` };
  } finally {
    writeFileSync(join(dir, file), original);
  }
}
