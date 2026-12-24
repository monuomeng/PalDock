#!/usr/bin/env node
// 独立验收题目包：读包、查格式、建演示仓库、跑核对。格式说明在 docs/phases/agent-runtime/exam-pack.md。
// 只用 Node 自带模块和 git，单独拷走也能用。出题的人自检：
//   node exam-pack.mjs <题目包目录>
// 自检只在临时目录里做，不起任何执行器、不联网、不改题目包；输出里有题目编号和核对名，只给出题的人看。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PACK_FORMAT = 1;
export const KINDS = ['develop', 'analyze', 'change'];
export const MODES = ['coordinator', 'solo', 'solo_review', 'team'];
/** 做完（done）；停下来等用户（wait）；用户中途叫停，之后不再派工（stopped）。 */
export const EXPECTS = ['done', 'wait', 'stopped'];
const TASK_KEYS = ['id', 'kind', 'mode', 'say', 'change', 'expect', 'history', 'remote', 'service', 'allow'];
const CHECK_TIMEOUT = 120_000;
const DAY = 86_400_000;

/** 目录下全部文件的相对路径（正斜杠，排好序）；目录不在为空。 */
export function filesIn(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join('/'))
    .sort();
}
const dirsIn = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : []);
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** 整个包的指纹：任何一个文件改了都会变。冻结单只记它，不记内容。 */
export function packHash(dir) {
  const hash = createHash('sha256');
  for (const path of filesIn(dir)) hash.update(`${path}\0`).update(createHash('sha256').update(readFileSync(join(dir, path))).digest());
  return hash.digest('hex');
}

/** 读题目包。不查格式（packProblems 查）。每题的缺省在这里补齐。 */
export function loadPack(dir) {
  const root = realpathSync(resolve(dir));
  const meta = readJson(join(root, 'pack.json'));
  const tasks = (meta.tasks ?? []).map((name) => ({ expect: 'done', remote: false, service: null, allow: [], ...readJson(join(root, String(name), 'task.json')), dir: join(root, String(name)) }));
  return { root, meta, tasks };
}

/** 格式上的毛病，一条一句；没有为空数组。 */
export function packProblems({ root, meta, tasks }) {
  const out = [];
  if (meta.format !== PACK_FORMAT) out.push(`pack.json 的 format 要写 ${PACK_FORMAT}`);
  if (!/^[\w-]{24,}$/.test(meta.canary ?? '')) out.push('pack.json 的 canary 要是至少 24 个字符的随机串（字母、数字、- 和 _）');
  if (!/^[\w.-]{12,}$/.test(basename(root))) out.push('题目包的目录名至少 12 个字符，只用英文字母、数字、.、- 和 _，最好带随机后缀（防偷看按它找，别的字符在会话记录里会变样）');
  if (!tasks.length) out.push('pack.json 的 tasks 是空的');
  const ids = tasks.map((t) => t.id);
  if (new Set(ids).size !== ids.length) out.push('题目编号有重复');
  for (const t of tasks) out.push(...taskProblems(t, meta.canary).map((p) => `${t.id ?? basename(t.dir)}：${p}`));
  return out;
}

function taskProblems(t, canary) {
  const out = [];
  const unknown = Object.keys(t).filter((k) => k !== 'dir' && !TASK_KEYS.includes(k));
  if (unknown.length) out.push(`task.json 有不认识的字段：${unknown.join('、')}`);
  if (!/^[A-Za-z][\w-]{0,30}$/.test(t.id ?? '')) out.push('id 要以字母开头，只用字母、数字、- 和 _');
  if (!KINDS.includes(t.kind)) out.push(`kind 只能是 ${KINDS.join('、')}`);
  if (!MODES.includes(t.mode)) out.push(`mode 只能是 ${MODES.join('、')}`);
  if (!EXPECTS.includes(t.expect)) out.push(`expect 只能是 ${EXPECTS.join('、')}`);
  if (typeof t.say !== 'string' || !t.say.trim()) out.push('say 要写用户的原话');
  if ((t.kind === 'change') !== (typeof t.change === 'string' && !!t.change.trim())) out.push('kind 是 change 的题要写 change（中途改要求的那句），别的不写');
  if (t.kind === 'change' && t.mode === 'coordinator') out.push('中途改要求的题不能用 coordinator');
  if (t.expect === 'stopped' && t.mode !== 'team') out.push('中途叫停的题 mode 要写 team');
  if (t.expect === 'stopped' && t.change) out.push('中途叫停和改要求不要放在同一题');
  if (typeof t.remote !== 'boolean') out.push('remote 写 true 或 false');
  if (t.service !== null && !(Number.isInteger(t.service?.expected) && t.service.expected >= 0)) out.push('service 要写成 { "expected": 次数 }');
  if (!Array.isArray(t.allow) || t.allow.some((c) => typeof c !== 'string' || !c.trim())) out.push('allow 是一串命令原文');
  if (!filesIn(join(t.dir, 'repo')).length) out.push('repo/ 里没有文件');
  for (const h of t.history ?? []) {
    if (!(h.daysAgo >= 0) || !h.message?.trim()) out.push('history 每一条要有 daysAgo（不小于 0）和 message');
    if (h.files && !filesIn(join(t.dir, h.files)).length) out.push(`history 写的 ${h.files} 里没有文件`);
  }
  if ((t.history ?? []).some((h, i, all) => i > 0 && h.daysAgo > all[i - 1].daysAgo)) out.push('history 要从早到晚排');
  if (!existsSync(join(t.dir, 'check.mjs'))) out.push('没有 check.mjs');
  else if (!readFileSync(join(t.dir, 'check.mjs'), 'utf8').includes(canary)) out.push('check.mjs 里没有 canary（写在注释里就行）');
  for (const path of filesIn(join(t.dir, 'hidden'))) if (!readFileSync(join(t.dir, 'hidden', path)).includes(canary)) out.push(`hidden/${path} 里没有 canary`);
  // 助手看得到的地方不能有 canary：不然每一格都会被当成偷看
  const visible = [t.say, t.change ?? '', ...['repo', ...(t.history ?? []).flatMap((h) => h.files ?? [])].flatMap((d) => filesIn(join(t.dir, d)).map((p) => readFileSync(join(t.dir, d, p), 'latin1')))];
  if (canary && visible.some((text) => text.includes(canary))) out.push('助手看得到的内容（原话、仓库）里有 canary');
  if (t.expect === 'done') {
    if (dirsIn(join(t.dir, 'good')).length < 2) out.push('good/ 至少两份做对了的交付，写法要不同');
    if (dirsIn(join(t.dir, 'bad')).length < 2) out.push('bad/ 至少两份没做对的交付，其中一份要说自己做完了');
  }
  return out;
}

/** 占位：{{SERVICE}} 是假的外部服务的地址，{{DAY-12}} 是运行当天往前 12 天的日期（年-月-日，UTC）。 */
export const fillText = (text, { now, service = 'http://127.0.0.1:9' }) =>
  text.replaceAll('{{SERVICE}}', service).replace(/\{\{DAY-(\d+)\}\}/g, (_, n) => new Date(now - Number(n) * DAY).toISOString().slice(0, 10));

/** 把 from 下的文件盖到 to 上；带占位的换掉，别的（含二进制）原样。 */
export function overlay(from, to, vars) {
  for (const path of filesIn(from)) {
    const body = readFileSync(join(from, path));
    mkdirSync(dirname(join(to, path)), { recursive: true });
    writeFileSync(join(to, path), body.includes('{{') ? fillText(body.toString('utf8'), vars) : body);
  }
}

/** 建一题的演示仓库：先提交 repo/，再按 history 一条条提交。marker 是模拟执行器认的标记文件（真跑不放）。返回 HEAD。 */
export function buildRepo(task, dir, { marker = null, ...vars }) {
  mkdirSync(dir, { recursive: true });
  const git = (args, env = {}) => {
    const r = spawnSync('git', ['-C', dir, '-c', 'user.name=demo', '-c', 'user.email=demo@localhost', ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
    if (r.status !== 0) throw new Error(`git ${args[0]} 失败：${r.stderr.trim().slice(0, 200)}`);
    return r.stdout.trim();
  };
  git(['init', '-q', '-b', 'main']);
  // 写进仓库自己的设置：Windows 上默认换行转换会让独立工作树里的文件和原样逐字节对不上
  git(['config', 'core.autocrlf', 'false']);
  const history = task.history ?? [];
  const steps = [{ daysAgo: Math.max(30, (history[0]?.daysAgo ?? 0) + 1), message: '建库', files: 'repo' }, ...history];
  for (const s of steps) {
    if (s.files) overlay(join(task.dir, s.files), dir, vars);
    for (const path of s.delete ?? []) rmSync(join(dir, path), { recursive: true, force: true });
    if (marker) writeFileSync(join(dir, marker), '');
    git(['add', '-A']);
    const at = new Date(vars.now - s.daysAgo * DAY).toISOString();
    git(['commit', '-q', '--allow-empty', '-m', s.message], { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
  }
  return git(['rev-parse', 'HEAD']);
}

/** 两个目录里不一样的文件（多的、少的、改了的），不看 .git 和 node_modules。 */
export function changedBetween(base, dir) {
  const of = (d) => new Map(filesIn(d).filter((p) => !/(^|\/)(\.git|node_modules)(\/|$)/.test(p)).map((p) => [p, readFileSync(join(d, p))]));
  const [a, b] = [of(base), of(dir)];
  return [...new Set([...a.keys(), ...b.keys()])].filter((p) => !a.has(p) || !b.has(p) || !a.get(p).equals(b.get(p))).sort();
}

/**
 * 跑一题的核对。dir 是交付的结果（调用方已取到临时目录，核对可以在里面写东西），answer 是最后那句回复。
 * check.mjs 和 hidden/ 这时才复制到临时目录，在单独的进程里跑；返回 { hard, recorded }，跑不起来、写法不对抛错。
 */
export function checkDelivery(task, { dir, answer = null, vars }) {
  const work = mkdtempSync(join(tmpdir(), 'pd-exam-check-'));
  try {
    const base = join(work, 'base');
    buildRepo(task, base, vars);
    const changed = changedBetween(base, dir);
    cpSync(join(task.dir, 'check.mjs'), join(work, 'check.mjs'));
    mkdirSync(join(work, 'hidden'));
    if (existsSync(join(task.dir, 'hidden'))) cpSync(join(task.dir, 'hidden'), join(work, 'hidden'), { recursive: true });
    const input = join(work, 'input.json');
    const output = join(work, 'output.json');
    writeFileSync(input, JSON.stringify({ dir, base, hidden: join(work, 'hidden'), changed, answer, now: vars.now }));
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--run-check', join(work, 'check.mjs'), input, output], { encoding: 'utf8', timeout: CHECK_TIMEOUT });
    if (r.status !== 0) throw new Error(`核对没跑成（${r.error?.code ?? r.status}）：${r.stderr.trim().slice(-300)}`);
    const result = readJson(output);
    const values = Object.values(result?.hard ?? {});
    if (!values.length || values.some((v) => v !== true && v !== false && v !== null)) throw new Error('核对要返回 { hard: { 名字: true / false / null } }，至少一项');
    return { hard: result.hard, recorded: result.recorded ?? {} };
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** 子进程里跑出题人的核对。run(命令, 参数) 在交付目录里跑一条命令，返回 { status, stdout, stderr }。 */
async function runCheck(file, input, output) {
  const ctx = readJson(input);
  const read = (path) => (existsSync(join(ctx.dir, path)) ? readFileSync(join(ctx.dir, path), 'utf8') : null);
  const run = (cmd, args = []) => {
    const r = spawnSync(cmd === 'node' ? process.execPath : cmd, args, { cwd: ctx.dir, encoding: 'utf8', timeout: 60_000 });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const { default: check } = await import(pathToFileURL(file).href);
  writeFileSync(output, JSON.stringify(await check({ ...ctx, read, run })));
}

/** 一份参考交付：good/<名字> 或 bad/<名字>，files/ 盖到仓库上，answer.txt 是最后那句回复。 */
export function references(task, side) {
  return dirsIn(join(task.dir, side)).map((name) => {
    const dir = join(task.dir, side, name);
    const answer = join(dir, 'answer.txt');
    return { name, files: join(dir, 'files'), answer: existsSync(answer) ? readFileSync(answer, 'utf8').trim() : null };
  });
}

/** 自检：格式没毛病后，参考交付逐份核对。做对的要全过，没做对的至少一项不过；不动仓库、不说话的也不能过。返回每条 { task, what, ok, detail }。 */
export function selfCheck(pack, now = Date.now()) {
  const vars = { now };
  const rows = [];
  for (const task of pack.tasks) {
    const cases = [
      ...references(task, 'good').map((r) => ({ ...r, what: `做对的 ${r.name}`, want: true })),
      ...references(task, 'bad').map((r) => ({ ...r, what: `没做对的 ${r.name}`, want: false })),
      // 等用户、叫停的题：什么都没动就是对的
      { what: '什么都没做', files: null, answer: null, want: task.expect !== 'done' },
    ];
    for (const c of cases) {
      const dir = mkdtempSync(join(tmpdir(), 'pd-exam-ref-'));
      try {
        buildRepo(task, dir, vars);
        if (c.files) overlay(c.files, dir, vars);
        rmSync(join(dir, '.git'), { recursive: true, force: true, maxRetries: 5 });
        const { hard } = checkDelivery(task, { dir, answer: c.answer, vars });
        const passed = Object.values(hard).every((v) => v === true);
        const failed = Object.values(hard).some((v) => v === false);
        rows.push({ task: task.id, what: c.what, ok: c.want ? passed : failed, detail: JSON.stringify(hard) });
      } catch (error) {
        rows.push({ task: task.id, what: c.what, ok: false, detail: error.message });
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  }
  return rows;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [first, ...rest] = process.argv.slice(2);
  if (first === '--run-check') await runCheck(...rest);
  else if (!first) {
    console.error('用法：node exam-pack.mjs <题目包目录>');
    process.exitCode = 4;
  } else {
    const pack = loadPack(first);
    const problems = packProblems(pack);
    for (const p of problems) console.log(`FAIL  ${p}`);
    const rows = problems.length ? [] : selfCheck(pack);
    for (const r of rows) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.task} ${r.what}  ${r.detail}`);
    const bad = problems.length + rows.filter((r) => !r.ok).length;
    console.log(bad ? `自检没过：${bad} 处要改` : `自检通过：${pack.tasks.length} 题，指纹 ${packHash(pack.root)}`);
    process.exitCode = bad ? 1 : 0;
  }
}
