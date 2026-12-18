#!/usr/bin/env node
// M0（P5-11）实验：在去掉系统 Python 的环境里，对 assemble.mjs 拼出的每一份（rt-<版本>）逐项量，结果写 m0-out/result.json 和 summary.md，
// summary 最后打印进日志（不带环境变量）。只在 GitHub 的 Windows 机器上跑。
//   node scripts/m0/run.mjs --out m0-out
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { aliveMemories, bridgeCounts, childEnv, containsText, envProblems, firstHalf, insideDir, literalQueries, median, score } from './m0-plan.mjs';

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

/** 系统里还找不找得到某个程序（where 找不到时退出码非 0）：只找路径，不执行找到的东西。 */
function where(name) {
  const r = spawnSync('where', [name], { ...SYNC, encoding: 'utf8' });
  return r.status === 0 ? (r.stdout ?? '').trim().split(/\r?\n/) : null;
}

/** 监督 12-18 M1：先读 sys.path，再 import site 读用户 site-packages 开没开（和垫片一样带 -I）。 */
const ENV_PY = 'import json,sys;p=list(sys.path);import site;print(json.dumps({"path":p,"executable":sys.executable,"prefix":sys.prefix,"basePrefix":sys.base_prefix,"isolated":sys.flags.isolated,"userSite":site.ENABLE_USER_SITE}))';
function pythonEnv(rt) {
  const got = JSON.parse(execFileSync(join(rt.dir, 'python.exe'), ['-I', '-X', 'utf8', '-c', ENV_PY], { ...SYNC, encoding: 'utf8' }));
  const env = { outside: got.path.filter((p) => !insideDir(p, rt.dir)), executable: got.executable, prefix: got.prefix, basePrefix: got.basePrefix, isolated: got.isolated, userSite: got.userSite };
  return { ...env, problems: envProblems(env, rt.dir) };
}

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
      const t = Date.now();
      const n = ++id;
      const timer = setTimeout(() => fail(new Error(`${method} 60 秒没回；stderr：${stderr.slice(-500)}`)), 60_000);
      waiting.set(n, (msg) => {
        clearTimeout(timer);
        timings[method]?.push(Date.now() - t);
        return msg.error ? fail(new Error(`${method}：${msg.error}`)) : ok(msg.result);
      });
      child.stdin.write(`${JSON.stringify({ id: n, method, params })}\n`);
    });
  const close = async () => (child.stdin.end(), await exited);
  const kill = async () => (child.kill('SIGKILL'), await exited);
  return { send, close, kill };
}
/** 检索那一步里每次 save / recall 来回的毫秒（监督 12-18 M2 要中位数）；别的步骤不记。 */
const timings = {};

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

/**
 * 删了以后原文的字节还在不在（监督 12-18 M4）。每种先存标记和两条对照、删前先召回一次（正对照），再删：
 * 照常删、开 secure_delete 删、删完再 VACUUM；scan 列出原文留在哪些表哪一列；
 * 真删甲 = 按 scan 删行 + checkpoint + VACUUM，再看召回和存还好不好用；真删乙 = 剩下的记忆重建进新库文件，旧文件连 -wal / -shm 删掉。
 */
async function residue(rt) {
  const marker = '删后残留检查标记甲乙丙丁戊己庚';
  const others = ['残留对照第一条记录内容', '残留对照第二条记录内容'];
  const has = async (s, query, text) => texts(await s.send('recall', { query, limit: 5 })).includes(text);
  const prepare = async (name, extra = []) => {
    const db = freshDb(rt, name);
    let s = shim(rt, db, 'm0', extra);
    const n = await s.send('save', { text: marker });
    for (const t of others) await s.send('save', { text: t });
    const recalledBefore = await has(s, '删后残留检查', marker);
    await s.close();
    s = shim(rt, db, 'm0', extra);
    await s.send('delete', { node_id: n.node_id });
    const stillRecalled = await has(s, '删后残留检查', marker);
    const scan = await s.send('scan', { marker });
    await s.close();
    return { db, out: { recalledBefore, stillRecalled, bytesFound: fileBytes(db).some((b) => containsText(b, marker)), scan } };
  };
  /** 删完以后这个库还好不好用：对照那条还召回得到，新存一条也召回得到。 */
  const stillWorks = async (db) => {
    const s = shim(rt, db, 'm0');
    const other = await has(s, firstHalf(others[0]), others[0]);
    await s.send('save', { text: '真删以后新存的一条记录' });
    const fresh = await has(s, '真删以后新存', '真删以后新存的一条记录');
    await s.close();
    return { otherRecalled: other, newSaveRecalled: fresh };
  };
  const plain = await prepare('residue');
  const secure = await prepare('residue-secure', ['--secure-delete']);
  execFileSync(join(rt.dir, 'python.exe'), ['-I', '-c', 'import sqlite3,sys;c=sqlite3.connect(sys.argv[1]);c.execute("PRAGMA wal_checkpoint(TRUNCATE)");c.execute("VACUUM");c.close()', plain.db], SYNC);
  const afterVacuum = { bytesFound: fileBytes(plain.db).some((b) => containsText(b, marker)) };

  const a = await prepare('residue-purge');
  let s = shim(rt, a.db, 'm0');
  const purged = await s.send('purge', { marker });
  await s.close();
  const purge = { deleted: purged.deleted, scanAfter: purged.after, bytesFound: fileBytes(a.db).some((b) => containsText(b, marker)), ...(await stillWorks(a.db)) };

  const b = await prepare('residue-rebuild');
  s = shim(rt, b.db, 'm0');
  const kept = await s.send('export');
  await s.close();
  const rebuilt = freshDb(rt, 'residue-rebuilt');
  s = shim(rt, rebuilt, 'm0');
  for (const t of kept) await s.send('save', { text: t });
  await s.close();
  for (const f of ['', '-wal', '-shm']) rmSync(b.db + f, { force: true });
  const rebuild = { kept: kept.length, oldFilesLeft: ['', '-wal', '-shm'].filter((f) => existsSync(b.db + f)).length, bytesFound: fileBytes(rebuilt).some((x) => containsText(x, marker)), ...(await stillWorks(rebuilt)) };
  return { plain: plain.out, secureDelete: secure.out, afterVacuum, purge, rebuild };
}

/** 500 条不同的短句（监督 12-18 M4）：存的总毫秒、一次召回的毫秒，再按乙的办法重建一遍的毫秒。 */
async function scale(rt) {
  const db = freshDb(rt, 'scale');
  let s = shim(rt, db, 'm0', [], 600_000);
  let t = Date.now();
  for (let i = 1; i <= 500; i++) await s.send('save', { text: `规模测试第${i}条，编号${i}号的事项要记下来` });
  const saveMs = Date.now() - t;
  t = Date.now();
  const hit = texts(await s.send('recall', { query: '编号250号的事项', limit: 3 })).includes('规模测试第250条，编号250号的事项要记下来');
  const recallMs = Date.now() - t;
  t = Date.now();
  const kept = await s.send('export');
  await s.close();
  s = shim(rt, freshDb(rt, 'scale-rebuilt'), 'm0', [], 600_000);
  for (const x of kept) await s.send('save', { text: x });
  await s.close();
  return { saveMs, recallMs, recallHit: hit, rebuildMs: Date.now() - t, rebuilt: kept.length };
}

/**
 * 中文检索（方案 §5）：每个空间一个 namespace，同一个库；先存、再改口和删、再查前 3 条。
 * 监督 12-18 M2 加的：几条查询回来非空、每类前 3 条查询实际回了什么、整句 / 4 个连续汉字 / 英文词的字面查询、存和召回的毫秒中位数。
 */
async function retrieval(rt) {
  const db = freshDb(rt, 'retrieval');
  const later = new Set(cases.flatMap((c) => (c.replace ? [c.replace[1]] : [])));
  const literal = literalQueries({ memories, cases });
  const results = {};
  const shimSearch = {};
  const termResults = {};
  const literalGot = { sentence: [], han4: [], english: [] };
  timings.save = [];
  timings.recall = [];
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
      termResults[c.id] = (await s.send('terms', { query: c.query, limit: 3 })).map((a) => a.content);
    }
    for (const [kind, list] of Object.entries(literal)) {
      for (const q of list.filter((x) => x.space === space)) {
        const got = texts(await s.send('recall', { query: q.query, limit: 3 }));
        literalGot[kind].push({ query: q.query, got, hit: q.expect.some((t) => got.includes(t)) });
      }
    }
    await s.close();
  }
  const ms = { saveMedian: median(timings.save), recallMedian: median(timings.recall) };
  delete timings.save;
  delete timings.recall;
  const nonEmpty = { recall: cases.filter((c) => results[c.id].length).length, search: cases.filter((c) => shimSearch[c.id].length).length, of: cases.length };
  const samples = [...new Set(cases.map((c) => c.category))].map((cat) => ({
    category: cat,
    first: cases.filter((c) => c.category === cat).slice(0, 3).map((c) => ({ query: c.query, recall: results[c.id], search: shimSearch[c.id] })),
  }));
  const literalScore = Object.fromEntries(Object.entries(literalGot).map(([k, v]) => [k, { hits: v.filter((x) => x.hit).length, of: v.length, items: v }]));
  // 额外的一种查法（不是监督要的那几项）：我们自己切两字词、交给 search_atom_terms 按词 OR，看换个查法差多少
  const terms = { score: score(cases, memories, termResults), results: termResults };
  return { db, results, shimSearch, score: score(cases, memories, results), nonEmpty, samples, literal: literalScore, ms, terms };
}

/** 正对照（监督 12-18 M2）：四种 kind 各存一条，拿它前一半的字去召回，看存进去的东西本身查不查得到。 */
async function control(rt) {
  const picked = [...new Set(memories.map((m) => m.kind))].map((kind) => aliveMemories({ memories, cases }).find((m) => m.kind === kind));
  const s = shim(rt, freshDb(rt, 'control'), 'm0');
  for (const m of picked) await s.send('save', { text: m.text, kind: m.kind });
  const items = [];
  for (const m of picked) {
    const got = texts(await s.send('recall', { query: firstHalf(m.text), limit: 3 }));
    items.push({ kind: m.kind, query: firstHalf(m.text), got, hit: got.includes(m.text) });
  }
  await s.close();
  return { hits: items.filter((x) => x.hit).length, of: items.length, items };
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
      const hits = (reply?.result?.hits ?? []).slice(0, 3).map((h) => String(h.snippet ?? ''));
      compare.push({ id: c.id, query: c.query, shim: shimSearch[c.id], bridge: hits, bridgeError: reply ? (reply.error?.message ?? null) : '没回' });
    }
  }
  // 监督 12-18 M3：空对空恒算一样，所以三个数分开报
  const answered = compare.filter((c) => !c.bridgeError);
  return { probe: (probe.stdout ?? '').trim(), probeExit: probe.status, probeError: probe.error?.code ?? null, counts: bridgeCounts(answered), errors: compare.length - answered.length, of: compare.length, bridgeNonEmpty: answered.filter((c) => c.bridge.length).length, differ: answered.filter((c) => bridgeCounts([c]).differ).slice(0, 10) };
}

const mb = (b) => (b / 1048576).toFixed(1);
const yes = (b) => (b ? '是' : '否');
const err = (x) => (x?.error ? `出错：${x.error}` : null);
const where1 = (list) => (list ? list[0] : '找不到');
/** scan 的结果缩成一行：表.列 × 行数（虚表、影子表标出来）。 */
const scanLine = (scan) => (Array.isArray(scan) ? (scan.map((h) => (h.error ? `${h.table}.${h.column} 读不了` : `${h.table}.${h.column}×${h.rows}${h.virtual ? '（FTS 虚表）' : h.shadow ? '（FTS 影子表）' : ''}`)).join('，') || '没有') : JSON.stringify(scan));
const deleteLine = (x) => err(x) ?? `删前召回到：${yes(x.recalledBefore)}；删后还召回到：${yes(x.stillRecalled)}；文件里还有原文：${yes(x.bytesFound)}；留在：${scanLine(x.scan)}`;

function envLines(r) {
  const e = r.env;
  if (!e || e.error) return [`- 环境：${e ? e.error : '没量'}`];
  return [`- 环境：${e.problems.length ? `不满足（${e.problems.join('；')}）` : '满足'}；executable ${e.executable}；prefix ${e.prefix}；base_prefix ${e.basePrefix}；isolated ${e.isolated}；用户 site ${e.userSite}；分发目录以外的 sys.path ${JSON.stringify(e.outside)}`];
}

function residueLines(x) {
  if (!x || x.error) return [`- 删除：${x ? x.error : '没量'}`];
  const works = (y) => `对照那条还召回到：${yes(y.otherRecalled)}，新存一条召回到：${yes(y.newSaveRecalled)}`;
  return [
    `- 删除·照常删：${deleteLine(x.plain)}`,
    `- 删除·secure_delete：${deleteLine(x.secureDelete)}`,
    `- 删除·照常删再 VACUUM：文件里还有原文：${yes(x.afterVacuum.bytesFound)}`,
    `- 真删甲（删行 + checkpoint + VACUUM）：删了 ${JSON.stringify(x.purge.deleted)}；之后还留在：${scanLine(x.purge.scanAfter)}；文件里还有原文：${yes(x.purge.bytesFound)}；${works(x.purge)}`,
    `- 真删乙（重建新库，旧文件删掉）：搬了 ${x.rebuild.kept} 条；旧文件还剩 ${x.rebuild.oldFilesLeft} 个；新库里有原文：${yes(x.rebuild.bytesFound)}；${works(x.rebuild)}`,
  ];
}

function retrievalLines(ret) {
  if (!ret || ret.error) return [`- 中文检索：${ret ? ret.error : '没量'}`];
  const s = ret.score;
  const lines = [`- 中文检索：前 3 条召回率 ${s.recall}，误召回 ${s.falseRecalls}，原样能用：${yes(s.usableAsIs)}；回来非空 recall ${ret.nonEmpty.recall}/${ret.nonEmpty.of}、search ${ret.nonEmpty.search}/${ret.nonEmpty.of}；存中位数 ${ret.ms.saveMedian} 毫秒、召回中位数 ${ret.ms.recallMedian} 毫秒`];
  for (const [cat, c] of Object.entries(s.byCategory)) lines.push(`  - 第 ${cat} 类：${c.queries} 条，召回 ${c.recalled}/${c.queries - c.expectEmpty}，该空的空着 ${c.emptyOk}/${c.expectEmpty}，误召回 ${c.falseRecalls}`);
  for (const g of ret.samples) lines.push(`  - 第 ${g.category} 类前 3 条实际回的：${g.first.map((q) => `「${q.query}」recall ${JSON.stringify(q.recall)} search ${JSON.stringify(q.search)}`).join('；')}`);
  const names = { sentence: '整句', han4: '连续 4 个汉字', english: '英文词' };
  for (const [k, v] of Object.entries(ret.literal)) lines.push(`  - 字面查询·${names[k]}：${v.hits}/${v.of}（${v.items.map((i) => `「${i.query}」${i.hit ? '中' : '没中'}`).join('，')}）`);
  const t = ret.terms.score;
  lines.push(`  - 额外·自己切两字词再按词 OR（search_atom_terms）：前 3 条召回率 ${t.recall}，误召回 ${t.falseRecalls}；${Object.entries(t.byCategory).map(([cat, c]) => `第 ${cat} 类 召回 ${c.recalled}/${c.queries - c.expectEmpty}、该空的空着 ${c.emptyOk}/${c.expectEmpty}、误召回 ${c.falseRecalls}`).join('；')}`);
  return lines;
}

function summary(report) {
  const clean = report.cleanOk === undefined ? '还没量完' : report.cleanOk ? '满足' : '不满足，结果不算';
  const pyLauncher = report.clean?.wherePy ? `机器上另有 Python 启动器（${where1(report.clean.wherePy)}），捆绑的解释器没有用到它（只记路径，没执行）` : '机器上没找到 Python 启动器';
  const lines = [`# M0 结果（${report.at}）`, '', `环境判据：${clean}（where python：${where1(report.clean?.wherePython)}；${pyLauncher}）`, ''];
  if (report.timeouts.length) lines.push(`超时杀掉的子进程：${JSON.stringify(report.timeouts)}`, '');
  for (const r of report.runtimes) {
    const b = r.bridge;
    const c = r.control;
    const sc = r.scale;
    lines.push(
      `## Python ${r.python}`,
      `- 体积：解开后 ${mb(r.size.bytes)} MB、${r.size.files} 个文件；下载包 ${mb(r.size.downloadBytes)} MB`,
      ...envLines(r),
      `- 启动：${!r.startup ? '没量' : (r.startup.error ?? `${JSON.stringify(r.startup.ms)} 毫秒，中位数 ${r.startup.median}；${JSON.stringify(r.startup.probe)}`)}`,
      `- 杀进程重启：${JSON.stringify(r.killRestart)}`,
      ...residueLines(r.residue),
      `- 500 条：${!sc ? '没量' : (err(sc) ?? `存 ${sc.saveMs} 毫秒，一次召回 ${sc.recallMs} 毫秒（召回到：${yes(sc.recallHit)}），按乙重建 ${sc.rebuilt} 条 ${sc.rebuildMs} 毫秒`)}`,
      `- 正对照（四种 kind 各一条，前一半的字去召回）：${!c ? '没量' : (err(c) ?? `${c.hits}/${c.of}（${c.items.map((i) => `${i.kind}「${i.query}」${i.hit ? '中' : '没中'}`).join('，')}）`)}`,
      ...retrievalLines(r.retrieval),
      `- 上游 bridge 对照：${!b ? '没跑' : (err(b) ?? `--probe 退出码 ${b.probeExit}，${b.probe}；两边都空 ${b.counts.bothEmpty}、都有且一样 ${b.counts.sameNonEmpty}、不一样 ${b.counts.differ}，出错 ${b.errors}，共 ${b.of}；桥回来非空 ${b.bridgeNonEmpty}`)}`,
      '',
    );
  }
  return lines.join('\n');
}

// 监督 12-18 M1：py 启动器只记路径，不执行
report.clean = { wherePython: where('python'), wherePy: where('py') };
save();
const failed = (error) => ({ error: error.message.slice(0, 500) });
for (const rt of runtimes) {
  const r = { python: rt.python, size: { bytes: rt.bytes, files: rt.files, downloadBytes: rt.downloadBytes } };
  report.runtimes.push(r);
  const steps = {
    env: async () => pythonEnv(rt),
    startup: () => startup(rt),
    killRestart: () => killRestart(rt),
    residue: () => residue(rt),
    scale: () => scale(rt),
    control: () => control(rt),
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
    const { db: _db, shimSearch: _s, ...kept } = ret;
    r.retrieval = kept;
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
report.cleanOk = report.clean.wherePython === null && report.runtimes.every((r) => r.env && !r.env.error && r.env.problems.length === 0);
save();
console.log(summary(report));
