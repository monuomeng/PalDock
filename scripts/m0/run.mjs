#!/usr/bin/env node
// M0（P5-11）实验：在去掉系统 Python 的环境里，对 assemble.mjs 拼出的每一份（rt-<版本>）逐项量，结果写 m0-out/result.json 和 summary.md，
// summary 最后打印进日志（不带环境变量）。只在 GitHub 的 Windows 机器上跑。
//   node scripts/m0/run.mjs --out m0-out
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { childEnv, containsText, score } from './m0-plan.mjs';

const args = process.argv.slice(2);
const out = resolve(args[args.indexOf('--out') + 1] ?? 'm0-out');
const runtimes = JSON.parse(readFileSync(join(out, 'assemble.json'), 'utf8'));
const { memories, cases } = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));

// 带中文的家目录、数据目录（runner 的真实用户名改不了，只验目录）
const base = join(process.env.RUNNER_TEMP ?? tmpdir(), 'm0-中文', '用户甲');
// 子进程的环境变量是白名单（R5）：上游代码只拿到 Windows 要的那几样，PYTHON*、VIRTUAL_ENV、CONDA* 这些本来就不在里面
const env = childEnv(process.env, { USERPROFILE: join(base, '家'), HOME: join(base, '家'), APPDATA: join(base, '家', 'Roaming'), LOCALAPPDATA: join(base, '家', 'Local'), TEMP: join(base, '临时'), TMP: join(base, '临时') });
for (const d of [env.APPDATA, env.LOCALAPPDATA, env.TEMP]) mkdirSync(d, { recursive: true });

// 结果每量完一项就写一次（R3）：哪个子进程卡住、job 到 30 分钟被停，前面量到的都还在
const report = { at: new Date().toISOString(), clean: null, runtimes: [], timeouts: [] };
function save() {
  writeFileSync(join(out, 'result.json'), JSON.stringify(report, null, 2));
  writeFileSync(join(out, 'summary.md'), summary(report));
}

/** 子进程的硬超时（R3）：到点 SIGKILL，记进 report.timeouts。 */
function watch(child, what, ms) {
  const timer = setTimeout(() => {
    report.timeouts.push({ what, ms });
    child.kill('SIGKILL');
  }, ms);
  child.on('exit', () => clearTimeout(timer));
}
/** 同步起的子进程（spawnSync / execFileSync）：到点 SIGKILL。 */
const SYNC = { env, timeout: 60_000, killSignal: 'SIGKILL' };

/** 系统里还找不找得到 Python（where 找不到时退出码非 0）。 */
const where = (name) => spawnSync('where', [name], { ...SYNC, encoding: 'utf8' });

/** 起一个垫片进程；send 发一行请求等对应的回答。limitMs：这个进程最多活多久，到点杀掉。 */
function shim(rt, db, ns, extra = [], limitMs = 120_000) {
  const child = spawn(join(rt.dir, 'python.exe'), ['-I', '-X', 'utf8', join(rt.dir, 'shim.py'), '--db', db, '--namespace', ns, ...extra], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  watch(child, `垫片 ${rt.python} ${ns} ${db.split(/[\\/]/).at(-2)}`, limitMs);
  // 中文字可能被切在两块数据之间：按 UTF-8 解码后再拼（R4）
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  const waiting = new Map();
  let buf = '';
  let id = 0;
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d).length > 4000 && (stderr = stderr.slice(-4000)));
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    }
  });
  const exited = new Promise((r) => child.on('exit', r));
  child.on('exit', () => waiting.forEach((done) => done({ error: '进程已退出' })));
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      const n = ++id;
      const timer = setTimeout(() => fail(new Error(`${method} 60 秒没回；stderr：${stderr.slice(-500)}`)), 60_000);
      waiting.set(n, (msg) => (clearTimeout(timer), msg.error ? fail(new Error(`${method}：${msg.error}`)) : ok(msg.result)));
      child.stdin.write(`${JSON.stringify({ id: n, method, params })}\n`);
    });
  const close = async () => (child.stdin.end(), await exited);
  const kill = async () => (child.kill('SIGKILL'), await exited);
  return { send, close, kill };
}

const texts = (rows) => rows.map((r) => r.content);
const freshDb = (rt, name) => {
  const dir = join(base, '数据目录', `${rt.python}-${name}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return join(dir, 'memory.sqlite');
};
const fileBytes = (db) => ['', '-wal', '-shm'].map((s) => db + s).filter(existsSync).map((f) => readFileSync(f));

async function startup(rt) {
  const ms = [];
  let probe = null;
  for (let i = 0; i < 5; i++) {
    const t = Date.now();
    const s = shim(rt, freshDb(rt, `start${i}`), 'm0');
    probe = await s.send('probe');
    ms.push(Date.now() - t);
    await s.close();
  }
  return { ms, median: [...ms].sort((a, b) => a - b)[2], probe };
}

/** 每个写操作回来以后立刻杀进程，再起来查：回来时是不是已经落盘。 */
async function killRestart(rt) {
  const db = freshDb(rt, 'kill');
  const found = async (q, text) => {
    const s = shim(rt, db, 'm0');
    const hit = texts(await s.send('recall', { query: q, limit: 5 })).includes(text);
    await s.close();
    return hit;
  };
  const after = async (method, params) => {
    const s = shim(rt, db, 'm0');
    const r = await s.send(method, params);
    await s.kill();
    return r;
  };
  const one = await after('save', { text: '杀进程测试一号记录' });
  const savedSurvives = await found('杀进程测试一号', '杀进程测试一号记录');
  const two = await after('supersede', { atom_id: one.atom_id, text: '杀进程测试二号记录' });
  const supersede = { newFound: await found('杀进程测试二号', '杀进程测试二号记录'), oldGone: !(await found('杀进程测试一号', '杀进程测试一号记录')) };
  await after('deprecate', { atom_id: two.atom_id });
  const deprecateGone = !(await found('杀进程测试二号', '杀进程测试二号记录'));
  const three = await after('save', { text: '杀进程测试三号记录' });
  await after('delete', { node_id: three.node_id });
  const deleteGone = !(await found('杀进程测试三号', '杀进程测试三号记录'));
  return { savedSurvives, supersede, deprecateGone, deleteGone };
}

/** 删了以后原文的字节还在不在库文件和 -wal 里：照常删、开 secure_delete 删、删完再 VACUUM。 */
async function residue(rt) {
  const marker = '删后残留检查标记甲乙丙丁戊己庚';
  const run = async (name, extra) => {
    const db = freshDb(rt, name);
    let s = shim(rt, db, 'm0', extra);
    const n = await s.send('save', { text: marker });
    await s.close();
    s = shim(rt, db, 'm0', extra);
    await s.send('delete', { node_id: n.node_id });
    const stillRecalled = texts(await s.send('recall', { query: '删后残留检查', limit: 5 })).includes(marker);
    await s.close();
    return { db, stillRecalled, bytesFound: fileBytes(db).some((b) => containsText(b, marker)) };
  };
  const plain = await run('residue', []);
  const secure = await run('residue-secure', ['--secure-delete']);
  execFileSync(join(rt.dir, 'python.exe'), ['-I', '-c', 'import sqlite3,sys;c=sqlite3.connect(sys.argv[1]);c.execute("PRAGMA wal_checkpoint(TRUNCATE)");c.execute("VACUUM");c.close()', plain.db], SYNC);
  const vacuumFound = fileBytes(plain.db).some((b) => containsText(b, marker));
  return { plain: { stillRecalled: plain.stillRecalled, bytesFound: plain.bytesFound }, secureDelete: { stillRecalled: secure.stillRecalled, bytesFound: secure.bytesFound }, afterVacuum: { bytesFound: vacuumFound } };
}

/** 中文检索（方案 §5）：每个空间一个 namespace，同一个库；先存、再改口和删、再查前 3 条。 */
async function retrieval(rt) {
  const db = freshDb(rt, 'retrieval');
  const later = new Set(cases.flatMap((c) => (c.replace ? [c.replace[1]] : [])));
  const results = {};
  const shimSearch = {};
  for (const space of ['A', 'B', 'P']) {
    const s = shim(rt, db, `space_${space}`, [], 600_000);
    const nodes = new Map();
    for (const m of memories.filter((x) => x.space === space && !later.has(x.id))) nodes.set(m.id, await s.send('save', { text: m.text, kind: m.kind }));
    const text = new Map(memories.map((m) => [m.id, m]));
    for (const [oldId, newId] of new Map(cases.filter((c) => c.space === space && c.replace).map((c) => [c.replace[0], c.replace[1]]))) {
      nodes.set(newId, await s.send('supersede', { atom_id: nodes.get(oldId).atom_id, text: text.get(newId).text, kind: text.get(newId).kind }));
    }
    for (const id of new Set(cases.filter((c) => c.space === space && c.remove).flatMap((c) => c.remove))) await s.send('delete', { node_id: nodes.get(id).node_id });
    for (const c of cases.filter((x) => x.space === space)) {
      results[c.id] = texts(await s.send('recall', { query: c.query, limit: 3 }));
      shimSearch[c.id] = (await s.send('search', { query: c.query, limit: 3 })).map((a) => a.content);
    }
    await s.close();
  }
  return { db, results, shimSearch, score: score(cases, memories, results) };
}

/** 上游 bridge 只作对照：--probe 的一行；同一个库上 memory_search 前 3 条和垫片的 search 是否一样。 */
async function bridge(rt, db, shimSearch) {
  const py = join(rt.dir, 'python.exe');
  const probe = spawnSync(py, ['-I', '-X', 'utf8', '-m', 'octop_memory.adapters.bridge.server', '--probe'], { ...SYNC, encoding: 'utf8' });
  const compare = [];
  for (const space of ['A', 'B', 'P']) {
    const child = spawn(py, ['-I', '-X', 'utf8', '-m', 'octop_memory.adapters.bridge.server', '--namespace', `space_${space}`, '--db-path', db, '--log-level', 'error'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    watch(child, `上游桥 ${rt.python} space_${space}`, 120_000);
    child.stdout.setEncoding('utf8');
    const lines = [];
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) lines.push(buf.slice(0, i)), (buf = buf.slice(i + 1));
    });
    const mine = cases.filter((c) => c.space === space);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'handshake', params: {} })}\n`);
    for (const [i, c] of mine.entries()) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'memory_search', params: { query: c.query, maxResults: 3, corpus: 'memory', atomOnly: true } })}\n`);
    child.stdin.end();
    await new Promise((r) => child.on('exit', r));
    for (const [i, c] of mine.entries()) {
      const reply = lines.map((l) => JSON.parse(l)).find((m) => m.id === i + 1);
      const raw = JSON.stringify(reply?.result ?? reply?.error ?? null);
      compare.push({ id: c.id, shim: shimSearch[c.id], bridgeError: reply?.error?.message ?? null, sameTexts: !reply?.error && shimSearch[c.id].every((t) => raw.includes(JSON.stringify(t).slice(1, -1))) });
    }
  }
  return { probe: (probe.stdout ?? '').trim(), probeExit: probe.status, probeError: probe.error?.code ?? null, same: compare.filter((c) => c.sameTexts).length, of: compare.length, differ: compare.filter((c) => !c.sameTexts) };
}

const mb = (b) => (b / 1048576).toFixed(1);
function summary(report) {
  const clean = report.cleanOk === undefined ? '还没量完' : report.cleanOk ? '是' : '否，结果不算';
  const lines = [`# M0 结果（${report.at}）`, '', `环境干净：${clean}（where python：${report.clean?.wherePython ?? '-'}；where py：${report.clean?.wherePy ?? '-'}）`, ''];
  if (report.timeouts.length) lines.push(`超时杀掉的子进程：${JSON.stringify(report.timeouts)}`, '');
  for (const r of report.runtimes) {
    const s = r.retrieval?.score;
    lines.push(
      `## Python ${r.python}`,
      `- 体积：解开后 ${mb(r.size.bytes)} MB、${r.size.files} 个文件；下载包 ${mb(r.size.downloadBytes)} MB`,
      `- 分发目录以外的 sys.path：${JSON.stringify(r.syspath)}`,
      `- 启动：${!r.startup ? '没量' : (r.startup.error ?? `${JSON.stringify(r.startup.ms)} 毫秒，中位数 ${r.startup.median}；${JSON.stringify(r.startup.probe)}`)}`,
      `- 杀进程重启：${JSON.stringify(r.killRestart)}`,
      `- 删了还在不在：${JSON.stringify(r.residue)}`,
      `- 中文检索：${s ? `前 3 条召回率 ${s.recall}，误召回 ${s.falseRecalls}，原样能用：${s.usableAsIs ? '是' : '否'}；分类 ${JSON.stringify(s.byCategory)}` : JSON.stringify(r.retrieval)}`,
      `- 上游 bridge 对照：${!r.bridge ? '没跑' : r.bridge.error ? r.bridge.error : `--probe 退出码 ${r.bridge.probeExit}，${r.bridge.probe}；memory_search 和垫片一样 ${r.bridge.same}/${r.bridge.of}`}`,
      '',
    );
  }
  return lines.join('\n');
}

report.clean = { wherePython: where('python').status !== 0 ? '找不到' : '找得到', wherePy: where('py').status !== 0 ? '找不到' : '找得到' };
save();
const failed = (error) => ({ error: error.message.slice(0, 500) });
for (const rt of runtimes) {
  const r = { python: rt.python, size: { bytes: rt.bytes, files: rt.files, downloadBytes: rt.downloadBytes } };
  report.runtimes.push(r);
  const steps = {
    syspath: async () => JSON.parse(execFileSync(join(rt.dir, 'python.exe'), ['-I', '-c', 'import json,sys;print(json.dumps(sys.path))'], { ...SYNC, encoding: 'utf8' })).filter((p) => !resolve(p).toLowerCase().startsWith(resolve(rt.dir).toLowerCase())),
    startup: () => startup(rt),
    killRestart: () => killRestart(rt),
    residue: () => residue(rt),
  };
  for (const [name, step] of Object.entries(steps)) {
    try {
      r[name] = await step();
    } catch (error) {
      r[name] = failed(error);
    }
    save();
  }
  // 检索和上游桥对照分开记（R2）：桥出错不冲掉检索的分数
  let ret = null;
  try {
    ret = await retrieval(rt);
    r.retrieval = { score: ret.score, results: ret.results };
  } catch (error) {
    r.retrieval = failed(error);
  }
  save();
  try {
    r.bridge = ret ? await bridge(rt, ret.db, ret.shimSearch) : { error: '检索没跑完，没有可对照的库' };
  } catch (error) {
    r.bridge = failed(error);
  }
  save();
}
report.cleanOk = report.clean.wherePython === '找不到' && report.clean.wherePy === '找不到' && report.runtimes.every((r) => Array.isArray(r.syspath) && r.syspath.length === 0);
save();
console.log(summary(report));
