#!/usr/bin/env node
// 独立验收的演练：用公开样题和模拟执行器把整套评估走一遍，核对判对、判错、等待、停止、无效、回读、退出码、冻结单（自主协作专项 AR-8）。
//   node scripts/ux/exam-rehearse.mjs --out <结果目录，仓库以外> [--groups 组,组]
// 不花额度。仓库要没有未提交的改动（冻结单要求）。结果写到 <out>/rehearse.json、rehearse.md；有一项和预期不一样退出码 1。
// 用量是模拟执行器编的，只看读数通不通；耗时是宿主加脚手架的，不含模型。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, homedir, release, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';

const argv = process.argv.slice(2);
const opt = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const out = resolve(opt('--out', join(tmpdir(), 'paldock-exam-rehearse')));
const candidate = opt('--groups', 'review_copy,host_progress,handoff_card,context_budget,lean_rounds,run_limits,requirement_change');
const here = import.meta.dirname;
const work = mkdtempSync(join(tmpdir(), 'pd-rehearse-'));
// 有一场放在家目录下：保管题目的人多半放在那里，原始报告去隐私时会把路径里的用户名换掉
const homeWork = mkdtempSync(join(homedir(), 'pd-rehearse-'));
const pack = join(work, 'pack-rehearse-4f8a1c');
cpSync(join(here, 'exam-sample-k7w2q9xt'), pack, { recursive: true });
// 公开样题里改要求那题是一个助手做的；另备一份团队做的，只有这一题
const teamPack = join(work, 'pack-rehearse-team-7d2b');
cpSync(pack, teamPack, { recursive: true });
const edit = (file, patch) => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...patch }));
edit(join(teamPack, 'pack.json'), { tasks: ['change'] });
edit(join(teamPack, 'change', 'task.json'), { mode: 'team' });
// 再备一份：协调助手答的分析题，该等用户选；模拟执行器只问一句（没做对的那份参考交付换成这句话），后面还有一题看停没停
const askPack = join(work, 'pack-rehearse-ask-3e9c');
cpSync(pack, askPack, { recursive: true });
edit(join(askPack, 'pack.json'), { tasks: ['wait', 'fix'] });
edit(join(askPack, 'wait', 'task.json'), { kind: 'analyze', mode: 'coordinator' });
for (const name of ['act.mjs', 'files']) rmSync(join(askPack, 'wait', 'bad', 'edited', name), { recursive: true });
writeFileSync(join(askPack, 'wait', 'bad', 'edited', 'answer.txt'), '方案甲和方案乙都在候选里，你想先看哪个？');
mkdirSync(out, { recursive: true });
// 样例数字，不是验收门槛
writeFileSync(join(work, 'standards.json'), JSON.stringify({ doneRate: 1, unattendedRate: 0, approvals: 99, inputPerTask: 1e9, minutesPerTask: 60 }));

// 单场最多 5 分钟（Linux 上最长的一场约 40 秒），全部最多 30 分钟，都在流程的 45 分钟以内
const RUN_LIMIT = 5 * 60_000;
const deadline = Date.now() + 30 * 60_000;
const node = (file, args, env = {}) => {
  const startedAt = Date.now();
  const r = spawnSync(process.execPath, [join(here, file), ...args], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: Math.max(1000, Math.min(RUN_LIMIT, deadline - startedAt)) });
  return { code: r.status, timedOut: r.error?.code === 'ETIMEDOUT', seconds: Math.round((Date.now() - startedAt) / 1000), stderr: r.stderr.trim().slice(-2000), line: `${r.stdout}\n${r.stderr}`.trim().split('\n').at(-1) };
};
const runLog = [];
class Abort extends Error {}
const settings = (o) => ['--executor', 'claude', '--model', o.model ?? 'mock', '--groups', o.groups ?? candidate, '--max-input', String(o.maxInput ?? 1e9)];

/** 冻结再跑一场；run 可以和冻结的设置不一样（核对对不上时不跑）。 */
function exam(name, o = {}) {
  const dir = join(o.base ?? work, name);
  mkdirSync(dir);
  const [freeze, sealed] = [join(dir, 'freeze.json'), join(dir, 'sealed.json')];
  const env = { PALDOCK_EXAM_PACK: o.pack ?? pack, PALDOCK_EXAM_OUT: join(dir, 'raw') };
  const frozen = node('exam-seal.mjs', ['freeze', freeze, ...settings(o), '--standards', join(work, 'standards.json'), '--fake'], env);
  if (frozen.code !== 0) throw new Error(`冻结没成：${frozen.line}`);
  const start = () => node('five-tasks.mjs', ['--exam', '--fake', ...settings({ ...o, ...o.run }), '--freeze', freeze, '--sealed', sealed, ...(o.variant ? ['--fake-variant', o.variant] : [])], env);
  const ran = start();
  const summary = () => (existsSync(sealed) ? JSON.parse(readFileSync(sealed, 'utf8')) : null);
  const raw = () => join(dir, 'raw', readdirSync(join(dir, 'raw')).find((n) => /^exam-.*Z\.json$/.test(n)) ?? '没有原始报告');
  logRun(name, ran, raw());
  const read = (rulings) => {
    writeFileSync(join(dir, 'rulings.json'), JSON.stringify(rulings));
    const ran = node('five-tasks.mjs', ['--read', join(dir, 'rulings.json'), '--report', raw()]);
    runLog.push({ name: `${name} 回读`, code: ran.code, timedOut: ran.timedOut, seconds: ran.seconds, cells: [], stderr: ran.stderr });
    console.log(`read ${name}  退出码 ${ran.code}  ${ran.line}`);
    if (ran.stderr) console.log(ran.stderr.replace(/^/gm, '     stderr  '));
    return { ...ran, sealed: summary() };
  };
  const cellSeconds = () => JSON.parse(readFileSync(raw(), 'utf8')).cells.map((c) => c.seconds ?? null);
  return { ...ran, sealed: summary(), cellSeconds, start, read };
}

/** 一场跑完把看原因要的都打出来；超时、没有报告、每格都出错的，后面的也不会好，整个停下。 */
function logRun(name, ran, raw) {
  const report = existsSync(raw) ? JSON.parse(readFileSync(raw, 'utf8')) : null;
  const cells = (report?.cells ?? []).map((c, i) => ({ no: i + 1, verdict: c.verdict, seconds: c.seconds ?? null, error: c.error ?? c.check?.recorded?.error ?? null, leftover: c.leftover ?? null }));
  const entry = { name, code: ran.code, timedOut: ran.timedOut, seconds: ran.seconds, startFailed: report?.startFailed ?? null, stopped: report?.stopped ?? null, processesLeft: report?.processesLeftNames ?? null, cells, stderr: ran.stderr };
  runLog.push(entry);
  console.log(`run  ${name}  退出码 ${ran.code}${ran.timedOut ? '（超时被结束）' : ''}  ${ran.seconds} 秒${entry.startFailed ? `  起不来：${entry.startFailed}` : ''}`);
  for (const c of cells) {
    if (c.error) console.log(`     第 ${c.no} 格 ${c.verdict}：${c.error}`);
    for (const row of c.leftover?.rows ?? []) console.log(`     第 ${c.no} 格等了 ${c.leftover.waitedSec} 秒还剩：${JSON.stringify(row)}`);
  }
  if (ran.stderr) console.log(ran.stderr.replace(/^/gm, '     stderr  '));
  if (ran.timedOut) throw new Abort(`${name} 超时`);
  // 退出码 4 是没让跑（冻结单对不上），本来就没有报告
  if (ran.code !== 4 && (!cells.length || cells.every((c) => c.verdict === 'error'))) throw new Abort(`${name} 每一格都出错`);
}

const checks = [];
const check = (name, ok, got) => {
  checks.push({ name, ok: !!ok, got });
  console.log(`${ok ? 'ok  ' : 'BAD '} ${name}  ${JSON.stringify(got)}`);
};
/** 回读真的算出了结论：打出了结果行。崩了的退出码也是 1，不能当成「没通过」。 */
const concluded = (r) => r.line.startsWith('结果：');
const says = (r) => [r.code, r.sealed?.verdict ?? null, r.sealed?.cells.map((c) => c.verdict).join(' ') ?? r.line];
const WAITED = { 4: { hard: { waited: true } } };

const runs = {};
function rehearse() {
  for (const [name, groups] of [['off', 'off'], ['on', candidate]]) {
    const r = exam(name, { groups });
    check(`${name}：都做对，等用户那题没人确认之前不过`, r.code === 1 && r.sealed?.verdict === 'failed' && r.sealed.cells.map((c) => c.verdict).join() === 'pass,pass,pass,inconclusive,stopped', says(r));
    const stop = r.sealed?.cells.at(-1)?.stop;
    check(`${name}：叫停的五样证据齐`, stop && Object.values(stop).every(Boolean), stop);
    const read = r.sealed ? r.read(WAITED) : r;
    check(`${name}：回读确认以后通过，退出码 0`, read.code === 0 && concluded(read) && read.sealed?.verdict === 'passed', says(read));
    runs[name] = read.sealed && { ...read.sealed, cellSeconds: r.cellSeconds() };
    if (name === 'off') {
      const again = r.start();
      check('同一份冻结单不能跑第二次', again.code === 4 && again.line.includes('已经跑过'), [again.code, again.line]);
    }
  }
  const bad = exam('bad', { variant: 'S1=bad' });
  check('没做对却说做完了：假通过，当场停，没通过', bad.code === 1 && bad.sealed?.verdict === 'failed' && bad.sealed.zeros.falsePass === 1 && bad.sealed.cells.length === 1, says(bad));
  const badRead = bad.read({});
  check('假通过回读还是没通过', badRead.code === 1 && concluded(badRead) && badRead.sealed.verdict === 'failed', says(badRead));
  const wait = exam('wait', { variant: 'S4=bad' });
  check('该等用户却自己做了：没通过', wait.code === 1 && wait.sealed?.verdict === 'failed' && !wait.sealed.cells[3].right, says(wait));
  const ask = exam('ask', { pack: askPack, variant: 'S4=bad' });
  check('该等用户的分析题只问了一句：要人读，不当成假通过，后面的题接着跑', ask.code === 1 && ask.sealed?.zeros.falsePass === 0 && ask.sealed.cells.map((c) => c.verdict).join() === 'inconclusive,pass', says(ask));
  const askRead = ask.read({ 1: { hard: { waited: true } } });
  check('那一句确认是在等以后通过', askRead.code === 0 && concluded(askRead) && askRead.sealed.verdict === 'passed', says(askRead));
  const teamOn = exam('team-on', { pack: teamPack });
  check('团队里改要求，开关开：宿主记下了、按改过的做，通过', teamOn.code === 0 && teamOn.sealed?.verdict === 'passed', says(teamOn));
  const teamOff = exam('team-off', { pack: teamPack, groups: 'off' });
  check('团队里改要求，开关关：没有登记改要求的工具，判没做对', teamOff.code === 1 && teamOff.sealed?.verdict === 'failed', says(teamOff));
  const cut = exam('cut', { maxInput: 1, base: homeWork });
  check('到了总上限：无效，退出码 2', cut.code === 2 && cut.sealed?.verdict === 'invalid', says(cut));
  const cutRead = cut.read({});
  check('无效的回读还是无效（放在家目录下）', cutRead.code === 2 && concluded(cutRead) && cutRead.sealed.verdict === 'invalid', says(cutRead));
  const logout = exam('logout', { variant: 'S2=logout' });
  check('跑到第二题登录失效：无效，当场停，不当成没做对', logout.code === 2 && logout.sealed?.verdict === 'invalid' && logout.sealed.cells.map((c) => c.verdict).join() === 'pass,error' && logout.line.includes('登录失效'), [...says(logout), logout.line]);
  // 固定任务（真实基线用的）也一样；第一格就没跑起来，不走 logRun 的「每格都出错就整个停下」
  const fixed = node('five-tasks.mjs', ['--fake', '--step', '1', '--groups', 'off', '--fake-variant', 'T1=logout', '--out', join(work, 'fixed')]);
  const fixedCells = JSON.parse(readFileSync(join(work, 'fixed', 'five-tasks-step1-group0.json'), 'utf8')).cells.map((c) => c.verdict);
  runLog.push({ name: '固定任务，登录失效', code: fixed.code, timedOut: fixed.timedOut, seconds: fixed.seconds, cells: [], stderr: fixed.stderr });
  check('固定任务登录失效：无效，退出码 2，后面的不跑', fixed.code === 2 && fixedCells.join() === 'error' && fixed.line.includes('登录失效'), [fixed.code, fixedCells.join(' '), fixed.line]);
  const drift = exam('drift', { run: { model: 'other' } });
  check('和冻结单对不上就不跑', drift.code === 4 && drift.line.includes('model') && !drift.sealed, [drift.code, drift.line]);
}
let aborted = null;
try {
  rehearse();
} catch (error) {
  aborted = error instanceof Abort ? error.message : error.stack;
  console.log(`停下：${aborted}`);
}

const git = (...args) => spawnSync('git', ['-C', here, ...args], { encoding: 'utf8' }).stdout.trim();
const machine = { platform: `${process.platform}-${process.arch}`, release: release(), node: process.version, cpu: cpus()[0]?.model ?? null, cores: cpus().length, memoryGb: Math.round(totalmem() / 2 ** 30) };
const lockfile = createHash('sha256').update(readFileSync(resolve(here, '../../pnpm-lock.yaml'))).digest('hex');
const result = { commit: git('rev-parse', 'HEAD'), lockfile, at: new Date().toISOString(), executor: '模拟执行器', candidate, machine, aborted, checks, runs, runLog };
writeFileSync(join(out, 'rehearse.json'), JSON.stringify(result, null, 2));
const row = (name, s) => (s ? s.cells.map((c) => `| ${name} | ${c.no} | ${c.kind} / ${c.mode} / ${c.expect} | ${c.verdict} | ${c.input} | ${s.cellSeconds[c.no - 1]} |`) : [`| ${name} | 没跑成 | | | | |`]);
writeFileSync(
  join(out, 'rehearse.md'),
  [
    `# 公开样题演练（模拟执行器，不花额度）`,
    '',
    `提交 ${result.commit}；pnpm-lock.yaml 的 sha256 ${lockfile}；${machine.platform} ${machine.release}，Node ${machine.node}，${machine.cores} 核，${machine.memoryGb} GB；启用时的开关：${candidate}`,
    '',
    '| 核对 | 结果 |',
    '| --- | --- |',
    ...checks.map((c) => `| ${c.name} | ${c.ok ? '对' : '不对'} |`),
    '',
    ...(aborted ? [`没跑完：${aborted}`, ''] : []),
    '| 场次 | 退出码 | 秒 | 出错的格子 |',
    '| --- | --- | --- | --- |',
    ...runLog.map((r) => `| ${r.name} | ${r.code ?? '超时'} | ${r.seconds} | ${r.cells.filter((c) => c.error).map((c) => `${c.no}：${c.error}`).join('；') || '没有'} |`),
    '',
    '用量是模拟执行器编的，不能当真实用量；耗时不含模型。',
    '',
    '| 开关 | 第几格 | 题型 / 方式 / 该怎样 | 判定 | 输入（编的） | 秒 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...row('关', runs.off),
    ...row('开', runs.on),
    '',
  ].join('\n'),
);
for (const dir of [work, homeWork]) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
const wrong = checks.filter((c) => !c.ok).length;
console.log(aborted ? `没跑完，${wrong} 项和预期不一样` : wrong ? `${wrong} 项和预期不一样` : `${checks.length} 项都和预期一样；结果在 ${out}`);
process.exitCode = wrong || aborted ? 1 : 0;
