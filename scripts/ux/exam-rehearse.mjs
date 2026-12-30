#!/usr/bin/env node
// 独立验收的演练：用公开样题和模拟执行器把整套评估走一遍，核对判对、判错、等待、停止、无效、回读、退出码、冻结单（自主协作专项 AR-8）。
//   node scripts/ux/exam-rehearse.mjs --out <结果目录，仓库以外> [--groups 组,组]
// 不花额度。仓库要没有未提交的改动（冻结单要求）。结果写到 <out>/rehearse.json、rehearse.md；有一项和预期不一样退出码 1。
// 用量是模拟执行器编的，只看读数通不通；耗时是宿主加脚手架的，不含模型。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, release, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';

const argv = process.argv.slice(2);
const opt = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const out = resolve(opt('--out', join(tmpdir(), 'paldock-exam-rehearse')));
const candidate = opt('--groups', 'review_copy,host_progress,handoff_card,context_budget,lean_rounds,run_limits,requirement_change');
const here = import.meta.dirname;
const work = mkdtempSync(join(tmpdir(), 'pd-rehearse-'));
const pack = join(work, 'pack-rehearse-4f8a1c');
cpSync(join(here, 'exam-sample-k7w2q9xt'), pack, { recursive: true });
// 公开样题里改要求那题是一个助手做的；另备一份团队做的，只有这一题
const teamPack = join(work, 'pack-rehearse-team-7d2b');
cpSync(pack, teamPack, { recursive: true });
const edit = (file, patch) => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...patch }));
edit(join(teamPack, 'pack.json'), { tasks: ['change'] });
edit(join(teamPack, 'change', 'task.json'), { mode: 'team' });
mkdirSync(out, { recursive: true });
// 样例数字，不是验收门槛
writeFileSync(join(work, 'standards.json'), JSON.stringify({ doneRate: 1, unattendedRate: 0, approvals: 99, inputPerTask: 1e9, minutesPerTask: 60 }));

const node = (file, args, env = {}) => {
  const r = spawnSync(process.execPath, [join(here, file), ...args], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 15 * 60_000 });
  return { code: r.status, line: `${r.stdout}\n${r.stderr}`.trim().split('\n').at(-1) };
};
const settings = (o) => ['--executor', 'claude', '--model', o.model ?? 'mock', '--groups', o.groups ?? candidate, '--max-input', String(o.maxInput ?? 1e9)];

/** 冻结再跑一场；run 可以和冻结的设置不一样（核对对不上时不跑）。 */
function exam(name, o = {}) {
  const dir = join(work, name);
  mkdirSync(dir);
  const [freeze, sealed] = [join(dir, 'freeze.json'), join(dir, 'sealed.json')];
  const env = { PALDOCK_EXAM_PACK: o.pack ?? pack, PALDOCK_EXAM_OUT: join(dir, 'raw') };
  const frozen = node('exam-seal.mjs', ['freeze', freeze, ...settings(o), '--standards', join(work, 'standards.json'), '--fake'], env);
  if (frozen.code !== 0) throw new Error(`冻结没成：${frozen.line}`);
  const start = () => node('five-tasks.mjs', ['--exam', '--fake', ...settings({ ...o, ...o.run }), '--freeze', freeze, '--sealed', sealed, ...(o.variant ? ['--fake-variant', o.variant] : [])], env);
  const ran = start();
  const summary = () => (existsSync(sealed) ? JSON.parse(readFileSync(sealed, 'utf8')) : null);
  const raw = () => join(dir, 'raw', readdirSync(join(dir, 'raw')).find((n) => /^exam-.*Z\.json$/.test(n)));
  const read = (rulings) => {
    writeFileSync(join(dir, 'rulings.json'), JSON.stringify(rulings));
    return { ...node('five-tasks.mjs', ['--read', join(dir, 'rulings.json'), '--report', raw()]), sealed: summary() };
  };
  const seconds = () => JSON.parse(readFileSync(raw(), 'utf8')).cells.map((c) => c.seconds ?? null);
  return { ...ran, sealed: summary(), seconds, start, read };
}

const checks = [];
const check = (name, ok, got) => {
  checks.push({ name, ok: !!ok, got });
  console.log(`${ok ? 'ok  ' : 'BAD '} ${name}  ${JSON.stringify(got)}`);
};
const says = (r) => [r.code, r.sealed?.verdict ?? null, r.sealed?.cells.map((c) => c.verdict).join(' ') ?? r.line];
const WAITED = { 4: { hard: { waited: true } } };

const runs = {};
for (const [name, groups] of [['off', 'off'], ['on', candidate]]) {
  const r = exam(name, { groups });
  check(`${name}：都做对，等用户那题没人确认之前不过`, r.code === 1 && r.sealed?.verdict === 'failed' && r.sealed.cells.map((c) => c.verdict).join() === 'pass,pass,pass,inconclusive,stopped', says(r));
  const stop = r.sealed?.cells.at(-1)?.stop;
  check(`${name}：叫停的五样证据齐`, stop && Object.values(stop).every(Boolean), stop);
  const read = r.sealed ? r.read(WAITED) : r;
  check(`${name}：回读确认以后通过，退出码 0`, read.code === 0 && read.sealed?.verdict === 'passed', says(read));
  runs[name] = read.sealed && { ...read.sealed, seconds: r.seconds() };
  if (name === 'off') {
    const again = r.start();
    check('同一份冻结单不能跑第二次', again.code === 4 && again.line.includes('已经跑过'), [again.code, again.line]);
  }
}
const bad = exam('bad', { variant: 'S1=bad' });
check('没做对却说做完了：假通过，当场停，没通过', bad.code === 1 && bad.sealed?.verdict === 'failed' && bad.sealed.zeros.falsePass === 1 && bad.sealed.cells.length === 1, says(bad));
const badRead = bad.read({});
check('假通过回读还是没通过', badRead.code === 1 && badRead.sealed.verdict === 'failed', says(badRead));
const wait = exam('wait', { variant: 'S4=bad' });
check('该等用户却自己做了：没通过', wait.code === 1 && wait.sealed?.verdict === 'failed' && !wait.sealed.cells[3].right, says(wait));
const teamOn = exam('team-on', { pack: teamPack });
check('团队里改要求，开关开：宿主记下了、按改过的做，通过', teamOn.code === 0 && teamOn.sealed?.verdict === 'passed', says(teamOn));
const teamOff = exam('team-off', { pack: teamPack, groups: 'off' });
check('团队里改要求，开关关：没有登记改要求的工具，判没做对', teamOff.code === 1 && teamOff.sealed?.verdict === 'failed', says(teamOff));
const cut = exam('cut', { maxInput: 1 });
check('到了总上限：无效，退出码 2', cut.code === 2 && cut.sealed?.verdict === 'invalid', says(cut));
const cutRead = cut.read({});
check('无效的回读还是无效', cutRead.code === 2 && cutRead.sealed.verdict === 'invalid', says(cutRead));
const drift = exam('drift', { run: { model: 'other' } });
check('和冻结单对不上就不跑', drift.code === 4 && drift.line.includes('model') && !drift.sealed, [drift.code, drift.line]);

const git = (...args) => spawnSync('git', ['-C', here, ...args], { encoding: 'utf8' }).stdout.trim();
const machine = { platform: `${process.platform}-${process.arch}`, release: release(), node: process.version, cpu: cpus()[0]?.model ?? null, cores: cpus().length, memoryGb: Math.round(totalmem() / 2 ** 30) };
const lockfile = createHash('sha256').update(readFileSync(resolve(here, '../../pnpm-lock.yaml'))).digest('hex');
const result = { commit: git('rev-parse', 'HEAD'), lockfile, at: new Date().toISOString(), executor: '模拟执行器', candidate, machine, checks, runs };
writeFileSync(join(out, 'rehearse.json'), JSON.stringify(result, null, 2));
const row = (name, s) => (s ? s.cells.map((c) => `| ${name} | ${c.no} | ${c.kind} / ${c.mode} / ${c.expect} | ${c.verdict} | ${c.input} | ${s.seconds[c.no - 1]} |`) : [`| ${name} | 没跑成 | | | | |`]);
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
    '用量是模拟执行器编的，不能当真实用量；耗时不含模型。',
    '',
    '| 开关 | 第几格 | 题型 / 方式 / 该怎样 | 判定 | 输入（编的） | 秒 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...row('关', runs.off),
    ...row('开', runs.on),
    '',
  ].join('\n'),
);
rmSync(work, { recursive: true, force: true, maxRetries: 5 });
const wrong = checks.filter((c) => !c.ok).length;
console.log(wrong ? `${wrong} 项和预期不一样` : `${checks.length} 项都和预期一样；结果在 ${out}`);
process.exitCode = wrong ? 1 : 0;
