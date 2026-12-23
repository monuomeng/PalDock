#!/usr/bin/env node
// 项目记忆运行时（P5-12）在 GitHub Windows 机器上的检查：拼好的运行时 + 真的 octop-memory 1.0.7 + 我们的垫片。
// 只在 workflow memory-runtime.yml 里跑（提交说明带 [memrt]），不进产品，不花模型额度，不用任何密钥。结果全部打印进日志。
//   node scripts/memory/runner-checks.mjs --out .cache/memory-runtime
// 每一项开始先打一行「开始：<项名>」；每个等待都有上限，到时杀掉、这一项记不通过并写明等的是什么，任何一项都不能把 job 拖到超时（监督 12-22 R1、R2、R5）。
// 量的东西（监督审 V24）：环境判据；上游非公开调用回归；协议测试；崩溃点（V7）；50 条问法的四个数（有筛 / 无筛 × 干净库 / 每个项目另灌 500 条）；
// 真删三种（甲、指定乙、直接走乙）在 500 条时各自的耗时，连接不关时按字节核对。
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { childEnv, envOf, median, score } from '../m0/m0-plan.mjs';
import { filler, rankOf, rankSummary, retrievalKind } from './retrieval-plan.mjs';
import { ids, runProtocolCases } from './protocol-cases.mjs';
import { startShim } from './shim-client.mjs';

const args = process.argv.slice(2);
const out = resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : '.cache/memory-runtime');
const rtDir = join(out, 'memory-runtime');
const { memories, cases } = JSON.parse(readFileSync(new URL('../m0/cases.json', import.meta.url), 'utf8'));

// 带中文的家目录、数据目录；子进程的环境变量是白名单（和 M0 的 R5 一样），家目录、临时目录都指到这里
const base = join(process.env.RUNNER_TEMP ?? tmpdir(), 'memrt-中文', '用户甲');
const env = childEnv(process.env, { USERPROFILE: join(base, '家'), HOME: join(base, '家'), APPDATA: join(base, '家', 'Roaming'), LOCALAPPDATA: join(base, '家', 'Local'), TEMP: join(base, '数据', 'tmp'), TMP: join(base, '数据', 'tmp') });
for (const d of [env.APPDATA, env.LOCALAPPDATA, env.TEMP]) mkdirSync(d, { recursive: true });

const report = { at: new Date().toISOString(), head: process.env.GITHUB_SHA ?? null, sections: {} };
const py = join(rtDir, 'python.exe');
let failed = 0;
function begin(name) {
  console.log(`\n开始：${name}（${new Date().toISOString()}）`);
}
/** 等一个进程退出，最多 ms 毫秒；到时杀掉，回 { timedOut: true }。 */
async function exitWithin(s, ms, what) {
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(() => resolve({ timedOut: true, what, waitedMs: ms }), ms)));
  const r = await Promise.race([s.exited, late]);
  clearTimeout(timer);
  if (r.timedOut) {
    s.kill();
    await Promise.race([s.exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  }
  return r;
}
/** 一项的总上限：过了就抛，带上已经量到的东西。 */
class OverBudget extends Error {
  constructor(what, partial) {
    super(`超过总上限：${what}`);
    this.partial = partial;
  }
}
/** 整个脚本的上限（job 30 分钟，前面取包、拼目录还要几分钟）：每一项的上限都不超过它剩下的。 */
const SCRIPT_END = Date.now() + 24 * 60_000;
const deadlineOf = (ms) => Math.min(Date.now() + ms, SCRIPT_END);
const left = (deadline) => Math.max(1_000, deadline - Date.now());
/** 单个请求最多等多久：2 分钟（和产品里忘掉的上限一样），也不超过这一项剩下的。 */
const perCall = (deadline) => Math.min(120_000, left(deadline));
/** 一项整体的上限：到时杀掉这一项起的垫片，抛 OverBudget。 */
async function within(ms, what, shims, run) {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new OverBudget(what, null)), left(deadlineOf(ms)))));
  try {
    return await Promise.race([run(), late]);
  } catch (error) {
    if (error instanceof OverBudget) for (const s of shims) s.kill();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
function section(name, ok, detail) {
  report.sections[name] = { ok, ...detail };
  if (!ok) failed += 1;
  console.log(`\n== ${ok ? '通过' : '不通过'}  ${name}`);
  console.log(JSON.stringify(detail, null, 2));
  writeFileSync(join(out, 'runner-report.json'), JSON.stringify(report, null, 2));
}

/** 每个用法一个新的数据目录（白名单环境里 TEMP 指到 <数据>/tmp，和产品一样）。 */
function freshRoot(name) {
  const root = join(base, '数据', name);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  return root;
}
const filesOf = (root, project) => readdirSync(root).filter((n) => n.startsWith(`proj-${project}.db`));
/** 按 UTF-8 字节找：这个项目的全部文件和数据目录的 tmp 里，找到几处（文件 × 串）。 */
function scanOf(root, project, texts) {
  const paths = filesOf(root, project).map((n) => join(root, n));
  const tmp = join(root, 'tmp');
  try {
    paths.push(...readdirSync(tmp).map((n) => join(tmp, n)));
  } catch {}
  let n = 0;
  for (const p of paths) {
    let bytes;
    try {
      bytes = readFileSync(p);
    } catch {
      continue;
    }
    for (const t of texts) if (bytes.includes(Buffer.from(t, 'utf8'))) n += 1;
  }
  return n;
}
const shimAt = (root, extra = {}) => startShim({ rtDir, root, env, ...extra });
/** 准备数据用的请求：没成功就抛错（这一项算不通过），不让后面的数在错的前提上量。 */
async function must(s, method, params) {
  const r = await s.send(method, params);
  if (!r.result) throw new Error(`${method} 失败：${JSON.stringify(r.error)}`);
  return r;
}

// 1. 环境判据：和垫片一样带 -I；嵌入版里 user site 是 None
const ENV_PY =
  'import json,sys;print(json.dumps({"path":list(sys.path),"executable":sys.executable,"prefix":sys.prefix,"basePrefix":sys.base_prefix,"isolated":sys.flags.isolated,"userSite":None if sys.flags.no_user_site else True,' +
  '"flags":{"isolated":sys.flags.isolated,"no_user_site":sys.flags.no_user_site,"ignore_environment":sys.flags.ignore_environment,"safe_path":sys.flags.safe_path},"pathCount":len(sys.path)}))';
/** 起一次 python 打出 sys.flags 和 sys.path（R3：带 -I 和不带 -I 两种都打，先拿事实）。 */
const flagsOf = (exe, flags, extraEnv = {}) => JSON.parse(execFileSync(exe, [...flags, '-c', ENV_PY], { env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 30_000 }));
/** 不带 -I 起一个垫片，要它在 30 秒内以退出码 3 拒绝（等不到就杀，记不通过）。 */
async function refusedWithout(dir, extraEnv) {
  const s = startShim({ rtDir: dir, root: freshRoot(`refuse-${Math.random().toString(36).slice(2, 8)}`), env: { ...env, ...extraEnv }, flags: ['-B', '-X', 'utf8'] });
  const r = await exitWithin(s, 30_000, '不带 -I 的垫片退出');
  return { exit: r.timedOut ? null : r.code, timedOut: !!r.timedOut, stderr: s.stderr().trim().slice(-500), ok: !r.timedOut && r.code === 3 && s.stderr().includes('运行环境不对') };
}
begin('环境判据');
try {
  const got = flagsOf(py, ['-I', '-B', '-X', 'utf8']);
  const plain = flagsOf(py, ['-B', '-X', 'utf8']);
  console.log(`带 -I：${JSON.stringify({ flags: got.flags, pathCount: got.pathCount })}\n不带 -I：${JSON.stringify({ flags: plain.flags, pathCount: plain.pathCount, path: plain.path })}`);
  const e = envOf(got, rtDir);
  // 起进程到第一次应答（监督审 f4387e6 R3：产品里等记忆封顶 5 秒，超过 1.5 秒要重定）：第一次是冷的，再起两次看热的；只记数，不算判据
  const startupMs = [];
  let probe;
  for (let i = 0; i < 3; i += 1) {
    const t0 = Date.now();
    const s = shimAt(freshRoot(`probe-${i}`), { timeoutMs: 60_000 });
    const reply = await s.send('probe');
    startupMs.push(Date.now() - t0);
    await s.close();
    probe ??= reply;
  }
  console.log(`起进程到第一次应答：${startupMs.join(' / ')} 毫秒${startupMs.some((ms) => ms > 1500) ? '（有超过 1500 的，告诉监督）' : ''}`);
  // R4：嵌入版自带 ._pth，不带 -I 也可能是隔离的；真会出事的反例是去掉 ._pth、PYTHONPATH 指到目录外
  const copy = join(base, '数据', 'rt-no-pth');
  rmSync(copy, { recursive: true, force: true });
  cpSync(rtDir, copy, { recursive: true });
  const pth = readdirSync(copy).filter((n) => n.endsWith('._pth'));
  for (const n of pth) rmSync(join(copy, n));
  const outside = join(base, '外面');
  mkdirSync(outside, { recursive: true });
  const noPthFlags = flagsOf(join(copy, 'python.exe'), ['-B', '-X', 'utf8'], { PYTHONPATH: outside });
  console.log(`去掉 ${pth.join('、') || '（没有 ._pth）'}、PYTHONPATH 在外面、不带 -I：${JSON.stringify({ flags: noPthFlags.flags, pathCount: noPthFlags.pathCount })}`);
  const noPth = await refusedWithout(copy, { PYTHONPATH: outside });
  rmSync(copy, { recursive: true, force: true });
  // 原来的反例（不带 -I、原样的运行时）只在不带 -I 时确实不隔离才要求拒绝
  const original = plain.flags.isolated === 0 ? await refusedWithout(rtDir, {}) : { skipped: '嵌入版不带 -I 时 sys.flags.isolated 也是 1，原来的反例不适用' };
  const ok = e.problems.length === 0 && probe.result?.isolation?.length === 0 && probe.result?.fts5 === true && pth.length > 0 && noPth.ok && (original.skipped !== undefined || original.ok);
  section('环境判据', ok, { startupMs, env: e, flags: { withI: got.flags, withoutI: plain.flags, noPth: noPthFlags.flags }, probe: probe.result ?? probe.error, noPth, original });
} catch (error) {
  section('环境判据', false, { error: String(error?.stack ?? error) });
}

// 2. 上游非公开调用回归（用拼好的运行时跑 upstream-checks.py）
begin('上游非公开调用回归');
try {
  const r = spawnSync(py, ['-I', '-B', '-X', 'utf8', resolve('scripts/memory/upstream-checks.py'), '--dir', freshRoot('upstream')], { env, encoding: 'utf8', timeout: 120_000 });
  console.log(r.stdout);
  section('上游非公开调用回归', r.status === 0, { exit: r.status, stderr: (r.stderr ?? '').slice(-2000), summary: (r.stdout ?? '').trim().split(/\r?\n/).at(-1) });
} catch (error) {
  section('上游非公开调用回归', false, { error: String(error?.stack ?? error) });
}

// 3. 协议测试（假进程以后跑同一组）
begin('协议测试');
try {
  const root = freshRoot('protocol');
  const s = shimAt(root, { timeoutMs: 60_000 });
  const results = await within(3 * 60_000, '协议测试的用例', [s], () => runProtocolCases({ send: s.send, files: async (p) => filesOf(root, p), scan: async (p, texts) => scanOf(root, p, texts) }));
  const closed = await s.close();
  section('协议测试', results.every((r) => r.ok) && closed.code === 0, { passed: results.filter((r) => r.ok).length, of: results.length, failed: results.filter((r) => !r.ok), notes: results.filter((r) => r.notes).map((r) => ({ name: r.name, notes: r.notes })), exit: closed.code });
} catch (error) {
  section('协议测试', false, { error: String(error?.stack ?? error) });
}

// 4. 崩溃点（V7）：上游写完、提交之前杀进程，重启以后 atom 和做过的操作都没有；改口同理
begin('崩溃点：提交前杀进程，要么全有要么全无');
try {
  writeFileSync(join(rtDir, 'crashshim.py'), 'import os, sys\nimport memshim\nmemshim.before_commit = lambda: os._exit(9)\nsys.exit(memshim.main())\n');
  const root = freshRoot('crash');
  const p = ids.project();
  const first = { project: p, op_id: ids.op(), mem_id: ids.mem(), text: '记账本的导出按钮放在右上角', kind: 'Decision' };
  let s = shimAt(root, { timeoutMs: 30_000 });
  const stored = await s.send('remember', first);
  await s.close();
  const lost = { project: p, op_id: ids.op(), mem_id: ids.mem(), text: '记账本的月报每个月一号自动生成', kind: 'Fact' };
  const fix = { project: p, op_id: ids.op(), mem_id: ids.mem(), old_mem_id: first.mem_id, text: '记账本的导出按钮放在左上角', kind: 'Decision' };
  s = shimAt(root, { script: 'crashshim.py', timeoutMs: 30_000 });
  const crash1 = await s.send('remember', lost);
  const exit1 = await exitWithin(s, 30_000, '崩溃点垫片（remember）退出');
  s = shimAt(root, { script: 'crashshim.py', timeoutMs: 30_000 });
  const crash2 = await s.send('correct', fix);
  const exit2 = await exitWithin(s, 30_000, '崩溃点垫片（correct）退出');
  s = shimAt(root, { timeoutMs: 30_000 });
  const items = (await s.send('list', { project: p })).result?.items ?? [];
  const replayLost = await s.send('remember', lost);
  const replayFix = await s.send('correct', fix);
  await s.close();
  rmSync(join(rtDir, 'crashshim.py'), { force: true });
  const ok =
    !!stored.result && exit1.code === 9 && exit2.code === 9 && crash1.error?.code === 'exited' && crash2.error?.code === 'exited' &&
    items.length === 1 && items[0].mem_id === first.mem_id && items[0].state === 'current' &&
    replayLost.result && !replayLost.result.replayed && replayFix.result && !replayFix.result.replayed;
  section('崩溃点：提交前杀进程，要么全有要么全无', ok, { exits: [exit1.code, exit2.code], afterRestart: items.map((i) => ({ state: i.state, kind: i.kind })), replayLost: replayLost.result ?? replayLost.error, replayFix: replayFix.result ?? replayFix.error });
} catch (error) {
  section('崩溃点：提交前杀进程，要么全有要么全无', false, { error: String(error?.stack ?? error) });
}

// 5. 50 条问法：经产品自己的路（垫片 → search_atom_terms → 按原文数共有词），干净库 / 每个项目另灌 500 条，各种筛
const SPACES = ['A', 'B', 'P'];
const FILTERS = [['无筛', 0], ['默认筛', null], ['至少 1 个', 1], ['至少 2 个', 2], ['至少 3 个', 3]];
async function retrieval(withFiller, deadline) {
  const root = freshRoot(withFiller ? 'retrieval-500' : 'retrieval');
  const s = shimAt(root, { timeoutMs: perCall(deadline) });
  const partial = { withFiller, stored: 0, scores: {} };
  try {
    const check = (what) => {
      if (Date.now() > deadline) {
        s.kill();
        throw new OverBudget(what, partial);
      }
    };
    const project = Object.fromEntries(SPACES.map((sp) => [sp, ids.project()]));
    const later = new Set(cases.flatMap((c) => (c.replace ? [c.replace[1]] : [])));
    const memOf = new Map();
    const storeMs = [];
    const send = (method, params) => {
      check(`${withFiller ? '灌 500 条' : '干净库'}：准备数据（已存 ${partial.stored} 条）`);
      partial.stored += method === 'remember' ? 1 : 0;
      return must(s, method, params);
    };
    for (const sp of SPACES) {
      if (withFiller) for (const text of filler(500)) await send('remember', { project: project[sp], op_id: ids.op(), mem_id: ids.mem(), text, kind: 'Fact' });
      for (const m of memories.filter((x) => x.space === sp && !later.has(x.id))) {
        const mem = ids.mem();
        storeMs.push((await send('remember', { project: project[sp], op_id: ids.op(), mem_id: mem, text: m.text, kind: retrievalKind(m.kind) })).ms);
        memOf.set(m.id, mem);
      }
      const text = new Map(memories.map((m) => [m.id, m]));
      for (const [oldId, newId] of new Map(cases.filter((c) => c.space === sp && c.replace).map((c) => [c.replace[0], c.replace[1]]))) {
        const mem = ids.mem();
        await send('correct', { project: project[sp], op_id: ids.op(), mem_id: mem, old_mem_id: memOf.get(oldId), text: text.get(newId).text, kind: retrievalKind(text.get(newId).kind) });
        memOf.set(newId, mem);
      }
      for (const id of new Set(cases.filter((c) => c.space === sp && c.remove).flatMap((c) => c.remove))) await send('forget', { project: project[sp], op_id: ids.op(), mem_ids: [memOf.get(id)] });
    }
    const recallMs = [];
    const scores = {};
    for (const [label, minShared] of FILTERS) {
      const results = {};
      for (const c of cases) {
        check(`${withFiller ? '灌 500 条' : '干净库'}：${label} 查到第 ${Object.keys(results).length} 条`);
        const r = await s.send('recall', { project: project[c.space], query: c.query, limit: 3, min_shared: minShared });
        recallMs.push(r.ms);
        results[c.id] = (r.result?.items ?? []).map((i) => i.text);
      }
      const sc = score(cases, memories, results);
      scores[label] = { recall: sc.recall, falseRecalls: sc.falseRecalls, byCategory: sc.byCategory, misses: cases.filter((c) => c.expect?.length && !c.expect.some((id) => results[c.id].includes(memories.find((m) => m.id === id).text))).map((c) => c.id) };
      partial.scores[label] = { recall: sc.recall, falseRecalls: sc.falseRecalls };
      console.log(`${withFiller ? '灌 500 条' : '干净库'} ${label}：${sc.recall} / 误召回 ${sc.falseRecalls}`);
    }
    // 只量不判（监督 12-22 第 4 条）：默认筛、上游先取 200 条、最多回 20 条，期望那条排第几；应为空的问法各带出几条
    const ranks = {};
    const emptyCounts = {};
    for (const c of cases) {
      check(`${withFiller ? '灌 500 条' : '干净库'}：排位 查到第 ${Object.keys(ranks).length + Object.keys(emptyCounts).length} 条`);
      const r = await s.send('recall', { project: project[c.space], query: c.query, limit: 20, coarse: 200 });
      const got = (r.result?.items ?? []).map((i) => i.text);
      if (c.expect?.length) ranks[c.id] = rankOf(c.expect.map((id) => memories.find((m) => m.id === id).text), got);
      else emptyCounts[c.id] = got.length;
    }
    const rank = { summary: rankSummary(Object.values(ranks)), ranks, emptyCounts };
    partial.rank = rank.summary;
    console.log(`${withFiller ? '灌 500 条' : '干净库'} 排位：${JSON.stringify(rank.summary)}；应为空的带出 ${Object.values(emptyCounts).reduce((a, b) => a + b, 0)} 条`);
    await s.close();
    return { scores, rank, storeMedianMs: median(storeMs), recallMedianMs: median(recallMs) };
  } catch (error) {
    // 不是超总上限的错（某个请求超时、垫片退了）也带上已经量到的数
    s.kill();
    error.partial ??= partial;
    throw error;
  }
}
begin('50 条问法');
try {
  // 总上限：干净库 4 分钟，灌 500 条 7 分钟（单个请求的上限不超过剩下的时间，也不超过整个脚本剩下的）
  const clean = await retrieval(false, deadlineOf(4 * 60_000));
  const full = await retrieval(true, deadlineOf(7 * 60_000));
  const table = FILTERS.map(([label]) => `${label}：干净库 ${clean.scores[label].recall} / 误召回 ${clean.scores[label].falseRecalls}；灌 500 条 ${full.scores[label].recall} / 误召回 ${full.scores[label].falseRecalls}`);
  console.log(table.join('\n'));
  // 过关线（监督 12-22 看第二次运行的数后定）：默认筛（至少共有 1 个）在干净库该查到的 ≥ 90%、误召回 0；
  // 灌 500 条只要求误召回 0，召回照打、不设线（线是看数字前定的干净库那条，不事后补）
  const def = clean.scores['默认筛'];
  section('50 条问法', def.recall >= 0.9 && def.falseRecalls === 0 && full.scores['默认筛'].falseRecalls === 0, { table, clean, filler500: full });
} catch (error) {
  section('50 条问法', false, { error: String(error?.stack ?? error), ...(error?.partial ? { partial: error.partial } : {}) });
}

// 6. 真删三种在 500 条时的耗时；连接不关时按字节核对（V4、V5）。总上限 4 分钟
begin('真删三种（500 条）');
const runs = [];
let deleteStored = 0;
try {
  const deadline = deadlineOf(4 * 60_000);
  const root = freshRoot('delete-500');
  const s = shimAt(root, { timeoutMs: perCall(deadline) });
  const check = (what) => {
    if (Date.now() > deadline) {
      s.kill();
      throw new OverBudget(what, { stored: deleteStored, runs });
    }
  };
  const p = ids.project();
  for (const text of filler(500)) {
    check(`准备数据（已存 ${deleteStored} 条）`);
    await must(s, 'remember', { project: p, op_id: ids.op(), mem_id: ids.mem(), text, kind: 'Fact' });
    deleteStored += 1;
  }
  for (const [label, text, route, extra] of [
    ['甲', '测试服务器的登录口令每季度换一次，换完在群里说', 'auto', null],
    ['指定乙', '发票抬头统一写公司全称，不写简称', 'rebuild', null],
    ['直接走乙', '周会改到周二上午', 'auto', '周会改到周二上午，节假日顺延'],
  ]) {
    check(`${label}（已做 ${runs.length} 种）`);
    const mem = ids.mem();
    await must(s, 'remember', { project: p, op_id: ids.op(), mem_id: mem, text, kind: 'Fact' });
    if (extra) await must(s, 'remember', { project: p, op_id: ids.op(), mem_id: ids.mem(), text: extra, kind: 'Fact' });
    const before = scanOf(root, p, [text]);
    const r = await s.send('forget', { project: p, op_id: ids.op(), mem_ids: [mem], route });
    const after = extra ? null : scanOf(root, p, [text]);
    runs.push({ label, ms: r.ms, result: r.result ?? r.error, bytesBefore: before, bytesAfter: after });
    console.log(`${label}：${r.ms} 毫秒，${JSON.stringify(r.result?.route ?? r.error)}`);
  }
  const count = (await s.send('list', { project: p })).result?.items?.length;
  await s.close();
  const want = { 甲: 'purge', 指定乙: 'rebuild', 直接走乙: 'rebuild_shared' };
  const ok = runs.every((r) => r.result?.route === want[r.label] && r.result?.clean === true && r.bytesBefore > 0 && (r.bytesAfter === null || r.bytesAfter === 0)) && count === 501;
  section('真删三种（500 条）', ok, { runs, left: count });
} catch (error) {
  section('真删三种（500 条）', false, { error: String(error?.stack ?? error), partial: { stored: deleteStored, runs } });
}

// 7. 手动备份（P6-02）：垫片开着、正一条接一条地写，另一个连接只读在线备份，抄出来的那份能用真的 octop-memory 打开。
// 做法和 packages/storage-sqlite/src/backup.ts 的 copyDatabase 一样；这里不装依赖，用不了那个文件。总上限 2 分钟
begin('垫片开着写时在线备份');
try {
  const root = freshRoot('backup-live');
  const s = shimAt(root, { timeoutMs: 60_000 });
  const p = ids.project();
  const done = [];
  let writing = true;
  const { copies, wrote } = await within(2 * 60_000, '开着写时在线备份', [s], async () => {
    const store = async (text) => {
      const mem = ids.mem();
      await must(s, 'remember', { project: p, op_id: ids.op(), mem_id: mem, text, kind: 'Fact' });
      done.push(mem);
    };
    const texts = filler(300);
    for (const text of texts.slice(0, 50)) await store(text);
    const writer = (async () => {
      for (const text of texts.slice(50)) if (writing) await store(text);
    })();
    // 等着的时候出错也算到这一项里，不当成没人接的错
    writer.catch(() => {});
    const copies = [];
    for (let i = 0; i < 3; i += 1) {
      const to = join(freshRoot(`backup-copy-${i}`), `proj-${p}.db`);
      const before = done.length;
      const source = new DatabaseSync(join(root, `proj-${p}.db`), { readOnly: true, timeout: 5000 });
      const t0 = Date.now();
      try {
        await backup(source, to, { rate: 0x7fffffff });
      } finally {
        source.close();
      }
      copies.push({ root: dirname(to), ms: Date.now() - t0, before, after: done.length });
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    writing = false;
    await writer;
    return { copies, wrote: (await must(s, 'list', { project: p })).result.items.length };
  });
  await s.close();
  const checked = [];
  for (const c of copies) {
    const again = shimAt(c.root, { timeoutMs: 60_000 });
    const items = (await must(again, 'list', { project: p })).result.items.map((i) => i.mem_id);
    const stored = await again.send('remember', { project: p, op_id: ids.op(), mem_id: ids.mem(), text: '恢复以后接着记的一条', kind: 'Fact' });
    await again.close();
    // 应该正好是写入次序里最前面的那几条：不缺中间的，也不少于开始抄之前就写完的
    const prefix = new Set(done.slice(0, items.length));
    checked.push({ ms: c.ms, before: c.before, after: c.after, items: items.length, ok: items.length >= c.before && items.length <= c.after + 1 && items.every((id) => prefix.has(id)) && !!stored.result });
  }
  section('垫片开着写时在线备份', wrote === done.length && checked.some((c) => c.after > 50) && checked.every((c) => c.ok), { wrote, copies: checked });
} catch (error) {
  section('垫片开着写时在线备份', false, { error: String(error?.stack ?? error) });
}

console.log(`\n共 ${Object.keys(report.sections).length} 项，不通过 ${failed} 项`);
process.exit(failed ? 1 : 0);
