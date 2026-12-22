#!/usr/bin/env node
// 项目记忆运行时（P5-12）在 GitHub Windows 机器上的检查：拼好的运行时 + 真的 octop-memory 1.0.7 + 我们的垫片。
// 只在 workflow memory-runtime.yml 里跑（提交说明带 [memrt]），不进产品，不花模型额度，不用任何密钥。结果全部打印进日志。
//   node scripts/memory/runner-checks.mjs --out .cache/memory-runtime
// 量的东西（监督审 V24）：环境判据；上游非公开调用回归；协议测试；崩溃点（V7）；50 条问法的四个数（有筛 / 无筛 × 干净库 / 每个项目另灌 500 条）；
// 真删三种（甲、指定乙、直接走乙）在 500 条时各自的耗时，连接不关时按字节核对。
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { childEnv, envOf, median, score } from '../m0/m0-plan.mjs';
import { filler, retrievalKind } from './retrieval-plan.mjs';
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
const ENV_PY = 'import json,sys;print(json.dumps({"path":list(sys.path),"executable":sys.executable,"prefix":sys.prefix,"basePrefix":sys.base_prefix,"isolated":sys.flags.isolated,"userSite":None if sys.flags.no_user_site else True}))';
try {
  const got = JSON.parse(execFileSync(py, ['-I', '-B', '-X', 'utf8', '-c', ENV_PY], { env, encoding: 'utf8', timeout: 60_000 }));
  const e = envOf(got, rtDir);
  const s = shimAt(freshRoot('probe'));
  const probe = await s.send('probe');
  await s.close();
  const noIsolation = startShim({ rtDir, root: freshRoot('probe2'), env, flags: ['-B', '-X', 'utf8'] });
  const refused = await noIsolation.exited;
  const ok = e.problems.length === 0 && probe.result?.isolation?.length === 0 && probe.result?.fts5 === true && refused.code === 3 && noIsolation.stderr().includes('运行环境不对');
  section('环境判据', ok, { env: e, probe: probe.result ?? probe.error, withoutIsolation: { exit: refused.code, stderr: noIsolation.stderr().trim() } });
} catch (error) {
  section('环境判据', false, { error: String(error?.stack ?? error) });
}

// 2. 上游非公开调用回归（用拼好的运行时跑 upstream-checks.py）
try {
  const r = spawnSync(py, ['-I', '-B', '-X', 'utf8', resolve('scripts/memory/upstream-checks.py'), '--dir', freshRoot('upstream')], { env, encoding: 'utf8', timeout: 120_000 });
  console.log(r.stdout);
  section('上游非公开调用回归', r.status === 0, { exit: r.status, stderr: (r.stderr ?? '').slice(-2000), summary: (r.stdout ?? '').trim().split(/\r?\n/).at(-1) });
} catch (error) {
  section('上游非公开调用回归', false, { error: String(error?.stack ?? error) });
}

// 3. 协议测试（假进程以后跑同一组）
try {
  const root = freshRoot('protocol');
  const s = shimAt(root);
  const results = await runProtocolCases({ send: s.send, files: async (p) => filesOf(root, p), scan: async (p, texts) => scanOf(root, p, texts) });
  const closed = await s.close();
  section('协议测试', results.every((r) => r.ok) && closed.code === 0, { passed: results.filter((r) => r.ok).length, of: results.length, failed: results.filter((r) => !r.ok), exit: closed.code });
} catch (error) {
  section('协议测试', false, { error: String(error?.stack ?? error) });
}

// 4. 崩溃点（V7）：上游写完、提交之前杀进程，重启以后 atom 和做过的操作都没有；改口同理
try {
  writeFileSync(join(rtDir, 'crashshim.py'), 'import os, sys\nimport memshim\nmemshim.before_commit = lambda: os._exit(9)\nsys.exit(memshim.main())\n');
  const root = freshRoot('crash');
  const p = ids.project();
  const first = { project: p, op_id: ids.op(), mem_id: ids.mem(), text: '记账本的导出按钮放在右上角', kind: 'Decision' };
  let s = shimAt(root);
  const stored = await s.send('remember', first);
  await s.close();
  const lost = { project: p, op_id: ids.op(), mem_id: ids.mem(), text: '记账本的月报每个月一号自动生成', kind: 'Fact' };
  const fix = { project: p, op_id: ids.op(), mem_id: ids.mem(), old_mem_id: first.mem_id, text: '记账本的导出按钮放在左上角', kind: 'Decision' };
  s = shimAt(root, { script: 'crashshim.py' });
  const crash1 = await s.send('remember', lost);
  const exit1 = await s.exited;
  s = shimAt(root, { script: 'crashshim.py' });
  const crash2 = await s.send('correct', fix);
  const exit2 = await s.exited;
  s = shimAt(root);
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
async function retrieval(withFiller) {
  const root = freshRoot(withFiller ? 'retrieval-500' : 'retrieval');
  const s = shimAt(root, { timeoutMs: 600_000 });
  const project = Object.fromEntries(SPACES.map((sp) => [sp, ids.project()]));
  const later = new Set(cases.flatMap((c) => (c.replace ? [c.replace[1]] : [])));
  const memOf = new Map();
  const storeMs = [];
  const send = (method, params) => must(s, method, params);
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
      const r = await s.send('recall', { project: project[c.space], query: c.query, limit: 3, min_shared: minShared });
      recallMs.push(r.ms);
      results[c.id] = (r.result?.items ?? []).map((i) => i.text);
    }
    const sc = score(cases, memories, results);
    scores[label] = { recall: sc.recall, falseRecalls: sc.falseRecalls, byCategory: sc.byCategory, misses: cases.filter((c) => c.expect?.length && !c.expect.some((id) => results[c.id].includes(memories.find((m) => m.id === id).text))).map((c) => c.id) };
  }
  await s.close();
  return { scores, storeMedianMs: median(storeMs), recallMedianMs: median(recallMs) };
}
try {
  const clean = await retrieval(false);
  const full = await retrieval(true);
  const table = FILTERS.map(([label]) => `${label}：干净库 ${clean.scores[label].recall} / 误召回 ${clean.scores[label].falseRecalls}；灌 500 条 ${full.scores[label].recall} / 误召回 ${full.scores[label].falseRecalls}`);
  console.log(table.join('\n'));
  const def = full.scores['默认筛'];
  // 过关线（方案 §5、监督审）：经产品路径，该查到的 ≥ 90%，误召回 0；阈值等这四个数出来由监督定，这里按默认筛报
  section('50 条问法', def.recall >= 0.9 && def.falseRecalls === 0 && clean.scores['默认筛'].recall >= 0.9 && clean.scores['默认筛'].falseRecalls === 0, { table, clean, filler500: full });
} catch (error) {
  section('50 条问法', false, { error: String(error?.stack ?? error) });
}

// 6. 真删三种在 500 条时的耗时；连接不关时按字节核对（V4、V5）
try {
  const root = freshRoot('delete-500');
  const s = shimAt(root, { timeoutMs: 600_000 });
  const p = ids.project();
  for (const text of filler(500)) await must(s, 'remember', { project: p, op_id: ids.op(), mem_id: ids.mem(), text, kind: 'Fact' });
  const runs = [];
  for (const [label, text, route, extra] of [
    ['甲', '测试服务器的登录口令每季度换一次，换完在群里说', 'auto', null],
    ['指定乙', '发票抬头统一写公司全称，不写简称', 'rebuild', null],
    ['直接走乙', '周会改到周二上午', 'auto', '周会改到周二上午，节假日顺延'],
  ]) {
    const mem = ids.mem();
    await must(s, 'remember', { project: p, op_id: ids.op(), mem_id: mem, text, kind: 'Fact' });
    if (extra) await must(s, 'remember', { project: p, op_id: ids.op(), mem_id: ids.mem(), text: extra, kind: 'Fact' });
    const before = scanOf(root, p, [text]);
    const r = await s.send('forget', { project: p, op_id: ids.op(), mem_ids: [mem], route });
    const after = extra ? null : scanOf(root, p, [text]);
    runs.push({ label, ms: r.ms, result: r.result ?? r.error, bytesBefore: before, bytesAfter: after });
  }
  const count = (await s.send('list', { project: p })).result?.items?.length;
  await s.close();
  const want = { 甲: 'purge', 指定乙: 'rebuild', 直接走乙: 'rebuild_shared' };
  const ok = runs.every((r) => r.result?.route === want[r.label] && r.result?.clean === true && r.bytesBefore > 0 && (r.bytesAfter === null || r.bytesAfter === 0)) && count === 501;
  section('真删三种（500 条）', ok, { runs, left: count });
} catch (error) {
  section('真删三种（500 条）', false, { error: String(error?.stack ?? error) });
}

console.log(`\n共 ${Object.keys(report.sections).length} 项，不通过 ${failed} 项`);
process.exit(failed ? 1 : 0);
