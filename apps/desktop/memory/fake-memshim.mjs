#!/usr/bin/env node
// 项目记忆的假进程（P5-12，监督审 V10）：说和 memshim.py 同一套协议，云端和日常 CI 用它，不碰 Python 和 octop-memory。
// 数据落在 <root>/proj-<项目 ID>.json（杀掉重启后还在）；查法照垫片：两字词，按原文数共有词筛。
// 真删、按字节核对这些只对真包有意义：这里 forget 直接删，回 route purge（留着的正当含有时回 rebuild_shared，和垫片一样）。
//   node fake-memshim.mjs --root <数据目录> [--die-after <方法>]
// --die-after：只给测试用，这个方法第一次落盘以后、回话之前进程退出（模拟「写进去了，回话丢了」），只死一次（<root>/died 记着）。
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 按行收一条条 JSON：只按 \n 切，行尾多出的 \r 由 JSON.parse 当空白；和真进程（PalDock 的 readFrames、MCP 桥）切法一样。
 * 不用 readline：Node 24 的 readline 把没转义的 U+2028 / U+2029 也当换行，JSON.stringify 不转义这两个字符。
 * 流结束时没收尾的半行也交出去（和 readline 一样）。
 */
function onLines(stream, handle) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      handle(line);
    }
  });
  stream.on('end', () => {
    const rest = buffer;
    buffer = '';
    if (rest) handle(rest);
  });
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const PROJECT_ID = new RegExp(`^ws_${UUID}$`);
const MEM_ID = new RegExp(`^mem_${UUID}$`);
const OP_ID = new RegExp(`^op_${UUID}$`);
const KINDS = ['Decision', 'Fact'];
const HAN_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const WORD = /[A-Za-z0-9][A-Za-z0-9_-]*/g;

const args = process.argv.slice(2);
const root = args[args.indexOf('--root') + 1];
const dieAfter = args.includes('--die-after') ? args[args.indexOf('--die-after') + 1] : null;
mkdirSync(join(root, 'tmp'), { recursive: true });

class Refused extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function splitTerms(query) {
  const out = [];
  for (const run of query.match(HAN_RUN) ?? []) for (let i = 0; i + 1 < run.length; i += 1) out.push(run.slice(i, i + 2));
  out.push(...(query.match(WORD) ?? []).map((w) => w.toLowerCase()));
  return [...new Set(out)].slice(0, 24);
}
const sharedTerms = (terms, text) => terms.filter((t) => text.toLowerCase().includes(t)).length;
/** 默认至少共有 1 个，不随问话长短变（和垫片一样，监督 12-22）。 */
const needShared = (count, min) => (min === null || min === undefined ? 1 : min);
const needles = (text) => [...new Set([text, text.slice(0, 80), text.slice(0, 200)])];

function badText(text) {
  if (typeof text !== 'string' || !text.trim()) return '内容是空的';
  if (text.length > 300) return '超过 300 字';
  if (text !== text.trim()) return '前后有空白';
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text)) return '带换行或控制字符';
  return null;
}
function param(p, key, pattern) {
  const v = p[key];
  if (typeof v !== 'string' || (pattern && !pattern.test(v))) throw new Refused('bad_request', `${key} 不对`);
  return v;
}
const textParam = (p) => {
  const problem = badText(p.text);
  if (problem) throw new Refused('bad_text', problem);
  return p.text;
};
const kindParam = (p) => {
  if (!KINDS.includes(p.kind)) throw new Refused('bad_request', 'kind 只能是 Decision 或 Fact');
  return p.kind;
};

const fileOf = (project) => join(root, `proj-${project}.json`);
const cache = new Map();
function load(project) {
  if (!cache.has(project)) cache.set(project, existsSync(fileOf(project)) ? JSON.parse(readFileSync(fileOf(project), 'utf8')) : { items: [], applied: {} });
  return cache.get(project);
}
let current = null;
function save(project, db) {
  const tmp = `${fileOf(project)}.new`;
  writeFileSync(tmp, JSON.stringify(db));
  renameSync(tmp, fileOf(project));
  if (current === dieAfter && !existsSync(join(root, 'died'))) {
    writeFileSync(join(root, 'died'), '');
    process.exit(1);
  }
}
const projectOf = (p) => param(p, 'project', PROJECT_ID);

function applied(db, opId) {
  return db.applied[opId] ? { ...db.applied[opId], replayed: true } : null;
}

const METHODS = {
  probe: () => ({ python: null, sqlite: null, fts5: true, octop_memory: 'fake', isolation: [], open: cache.size }),
  remember(p) {
    const project = projectOf(p);
    const opId = param(p, 'op_id', OP_ID);
    const memId = param(p, 'mem_id', MEM_ID);
    const text = textParam(p);
    const kind = kindParam(p);
    const db = load(project);
    const done = applied(db, opId);
    if (done) return done;
    if (db.items.some((i) => i.mem_id === memId)) throw new Refused('conflict', '这个编号已经有记忆了');
    db.items.push({ mem_id: memId, text, kind, state: 'current', supersedes: null, superseded_by: null });
    db.applied[opId] = { mem_id: memId };
    save(project, db);
    return db.applied[opId];
  },
  correct(p) {
    const project = projectOf(p);
    const opId = param(p, 'op_id', OP_ID);
    const memId = param(p, 'mem_id', MEM_ID);
    const oldMem = param(p, 'old_mem_id', MEM_ID);
    const text = textParam(p);
    const kind = kindParam(p);
    const db = load(project);
    const done = applied(db, opId);
    if (done) return done;
    const old = db.items.find((i) => i.mem_id === oldMem);
    if (!old) throw new Refused('not_found', '没有这条记忆');
    if (old.state !== 'current') throw new Refused('conflict', '那条已经不是当前的了');
    old.state = 'superseded';
    old.superseded_by = memId;
    db.items.push({ mem_id: memId, text, kind, state: 'current', supersedes: oldMem, superseded_by: null });
    db.applied[opId] = { mem_id: memId, supersedes: oldMem };
    save(project, db);
    return db.applied[opId];
  },
  recall(p) {
    const project = projectOf(p);
    if (typeof p.query !== 'string') throw new Refused('bad_request', 'query 不对');
    const terms = splitTerms(p.query);
    if (!terms.length) throw new Refused('too_short', '问得太短，换个说法');
    const need = needShared(terms.length, p.min_shared);
    // coarse：垫片先从上游取多少条再筛；假进程全在内存里，只校验范围
    if (p.coarse !== undefined && !(Number.isInteger(p.coarse) && p.coarse >= 1 && p.coarse <= 200)) throw new Refused('bad_request', 'coarse 不对');
    const items = load(project)
      .items.filter((i) => i.state === 'current')
      .map((i) => ({ mem_id: i.mem_id, text: i.text, shared: sharedTerms(terms, i.text) }))
      .filter((i) => i.shared > 0 && i.shared >= need)
      .reverse()
      .slice(0, p.limit ?? 5);
    return { terms: terms.length, items };
  },
  list(p) {
    const db = load(projectOf(p));
    return { items: [...db.items].reverse().map((i) => ({ mem_id: i.mem_id, text: i.text, kind: i.kind, state: i.state, supersedes: i.supersedes, superseded_by: i.superseded_by })) };
  },
  forget(p) {
    const project = projectOf(p);
    const opId = param(p, 'op_id', OP_ID);
    const ids = p.mem_ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 || new Set(ids).size !== ids.length || !ids.every((m) => typeof m === 'string' && MEM_ID.test(m))) throw new Refused('bad_request', 'mem_ids 不对');
    const db = load(project);
    const done = applied(db, opId);
    if (done) return { ...done, route: 'rebuild', clean: true, scan: false, kept: db.items.length };
    const targets = ids.map((id) => db.items.find((i) => i.mem_id === id));
    if (targets.some((t) => !t)) throw new Refused('not_found', '没有这条记忆');
    const strings = targets.flatMap((t) => needles(t.text));
    const others = db.items.filter((i) => !ids.includes(i.mem_id));
    // 留着那条的 JSON 转义形态也比（和垫片一样，监督审 61d036f W1）
    const shared = others.some((o) => [o.text, JSON.stringify(o.text).slice(1, -1)].some((form) => strings.some((s) => form.includes(s))));
    for (const t of targets) {
      for (const o of db.items) {
        if (o.superseded_by === t.mem_id) o.superseded_by = t.superseded_by;
        if (o.supersedes === t.mem_id) o.supersedes = t.supersedes;
      }
    }
    db.items = others;
    db.applied[opId] = { mem_ids: ids };
    save(project, db);
    const route = p.route === 'rebuild' ? 'rebuild' : shared ? 'rebuild_shared' : 'purge';
    // scan 照垫片的路写：甲、指定乙按字节扫过（假进程的数据是 JSON，删了就没了，不真扫），直接走乙靠构造保证、不扫
    const scanned = route !== 'rebuild_shared';
    return { mem_ids: ids, route, clean: true, scan: scanned, control: true, ...(route === 'purge' ? {} : { kept: db.items.length }), ...(route === 'rebuild' ? { hits: [] } : {}) };
  },
  close(p) {
    cache.delete(projectOf(p));
    return { closed: true };
  },
  drop(p) {
    const project = projectOf(p);
    cache.delete(project);
    for (const n of readdirSync(root)) if (n.startsWith(`proj-${project}.`)) rmSync(join(root, n), { force: true });
    return { dropped: true };
  },
};

function answer(line) {
  let req = {};
  try {
    req = JSON.parse(line);
    if (!req || typeof req !== 'object' || !Object.hasOwn(METHODS, req.method)) throw new Refused('bad_request', '没有这个方法');
    const params = req.params ?? {};
    if (typeof params !== 'object' || Array.isArray(params)) throw new Refused('bad_request', 'params 不对');
    current = req.method;
    return { id: req.id, result: METHODS[req.method](params) };
  } catch (error) {
    return { id: req?.id ?? null, error: { code: error instanceof Refused ? error.code : 'internal', message: error instanceof Refused ? error.message : `${error.name}: ${error.message}` } };
  }
}

onLines(process.stdin, (line) => {
  if (line.trim()) process.stdout.write(`${JSON.stringify(answer(line))}\n`);
});
process.stdin.on('end', () => process.exit(0));
