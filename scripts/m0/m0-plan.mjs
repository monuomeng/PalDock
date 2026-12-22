// M0（P5-11）脚本共用的纯函数：不下载、不起进程，单测直接测（tests/scripts/m0.test.ts）。
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** python.org 的 ftp/python/ 目录页里，某条线（如 3.13）的补丁版本，从新到旧。 */
export function versionsOf(indexHtml, line) {
  const re = new RegExp(`href="(${line.replace('.', '\\.')}\\.(\\d+))/"`, 'g');
  const found = [...indexHtml.matchAll(re)].map((m) => ({ version: m[1], patch: Number(m[2]) }));
  return [...new Map(found.map((v) => [v.version, v])).values()].sort((a, b) => b.patch - a.patch).map((v) => v.version);
}

export const embedName = (version) => `python-${version}-embed-amd64.zip`;
export const embedUrl = (version) => `https://www.python.org/ftp/python/${version}/${embedName(version)}`;

/** 校验模式要的东西齐不齐：两个解释器都写到补丁号、都有 sha256，wheel 有 sha256。返回缺的那几样（空 = 齐了）。 */
export function pinsProblems(pins) {
  const out = [];
  if (!/^[0-9a-f]{64}$/.test(pins.octopMemory?.sha256 ?? '')) out.push('octop-memory 的 sha256');
  for (const [i, p] of (pins.pythons ?? []).entries()) {
    if (!/^\d+\.\d+\.\d+$/.test(p.version ?? '')) out.push(`第 ${i + 1} 个解释器的版本`);
    if (!/^[0-9a-f]{64}$/.test(p.sha256 ?? '')) out.push(`第 ${i + 1} 个解释器的 sha256`);
  }
  if ((pins.pythons ?? []).length !== 2) out.push('解释器要两个');
  return out;
}

/**
 * 中文检索的评分（方案 §5）：每条查询看前 3 条结果；expect 里任何一条出现算召回，forbid 里的出现一次算一次误召回。
 * results：查询编号 → 结果的文字（前 3 条）；cases 里 expect / forbid 写的是记忆的编号，memories 给编号 → 文字。
 */
export function score(cases, memories, results) {
  const text = new Map(memories.map((m) => [m.id, m.text]));
  const byCategory = {};
  for (const c of cases) {
    const got = (results[c.id] ?? []).slice(0, 3);
    const hit = (c.expect ?? []).some((id) => got.includes(text.get(id)));
    const wrong = (c.forbid ?? []).filter((id) => got.includes(text.get(id))).length;
    const s = (byCategory[c.category] ??= { queries: 0, recalled: 0, falseRecalls: 0, expectEmpty: 0, emptyOk: 0 });
    s.queries += 1;
    if (c.expect?.length) s.recalled += hit ? 1 : 0;
    else (s.expectEmpty += 1), (s.emptyOk += wrong === 0 ? 1 : 0);
    s.falseRecalls += wrong;
  }
  const all = Object.values(byCategory);
  const withExpect = all.reduce((n, s) => n + s.queries - s.expectEmpty, 0);
  const recalled = all.reduce((n, s) => n + s.recalled, 0);
  const falseRecalls = all.reduce((n, s) => n + s.falseRecalls, 0);
  const recall = withExpect ? Math.round((recalled / withExpect) * 1000) / 1000 : null;
  return { byCategory, recall, falseRecalls, usableAsIs: recall !== null && recall >= 0.9 && falseRecalls === 0 };
}

/** 测试集自查：五类每类至少 10 条查询，A、B 两个项目都有记忆，编号都对得上。返回问题（空 = 没问题）。 */
export function casesProblems({ memories, cases }) {
  const out = [];
  const ids = new Set(memories.map((m) => m.id));
  if (ids.size !== memories.length) out.push('记忆编号重复');
  for (const space of ['A', 'B']) if (!memories.some((m) => m.space === space)) out.push(`没有项目 ${space} 的记忆`);
  for (const cat of [1, 2, 3, 4, 5]) if (cases.filter((c) => c.category === cat).length < 10) out.push(`第 ${cat} 类不到 10 条`);
  for (const c of cases) for (const id of [...(c.expect ?? []), ...(c.forbid ?? []), ...(c.remove ?? []), ...(c.replace ?? [])]) if (!ids.has(id)) out.push(`${c.id} 引用了不存在的 ${id}`);
  return out;
}

/** 删掉的原文还在不在：按 UTF-8 字节在文件里搜。 */
export const containsText = (bytes, text) => bytes.includes(Buffer.from(text, 'utf8'));

/** 去掉系统 Python 的 PATH：含 Python、pypy、conda、hostedtoolcache\Python、WindowsApps（py 启动器和应用商店的 python 别名）的目录拿掉。 */
export function cleanPath(path, sep = ';') {
  return path
    .split(sep)
    .filter((d) => d && !/python|pypy|conda|hostedtoolcache[\\/]+python|windowsapps/i.test(d))
    .join(sep);
}

/** 子进程只拿 Windows 要的这几样（监督 12-18 R5）；PATH 另按 cleanPath 给。 */
export const ENV_KEEP = ['SystemRoot', 'SystemDrive', 'windir', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'];

/** 白名单环境：ENV_KEEP 里有的照抄（Windows 上变量名不分大小写），PATH 去掉系统 Python，再盖上 extra（家目录、临时目录）。 */
export function childEnv(source, extra) {
  const pick = (name) => Object.entries(source).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
  const env = Object.fromEntries(ENV_KEEP.flatMap((k) => (pick(k) === undefined ? [] : [[k, pick(k)]])));
  return { ...env, PATH: cleanPath(pick('PATH') ?? ''), ...extra };
}

export const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] : null);

/** 前一半的字（按字符数，向上取整）：正对照拿它去召回。 */
export const firstHalf = (text) => [...text].slice(0, Math.ceil([...text].length / 2)).join('');

/** 检索时还活着的记忆：没被哪条查询删掉、也不是被改口顶掉的旧的。 */
export function aliveMemories({ memories, cases }) {
  const gone = new Set(cases.flatMap((c) => [...(c.remove ?? []), ...(c.replace ? [c.replace[0]] : [])]));
  return memories.filter((m) => !gone.has(m.id));
}

/**
 * 字面查询（监督 12-18 M2）：整句、连续 4 个汉字、英文词各 5 条，从还活着的记忆里轮着三个空间取，同一个查询不重复。
 * expect 是同一个空间里含这个查询原文的记忆文字（英文词可能不止一条）。
 */
export function literalQueries(data, n = 5) {
  const alive = aliveMemories(data);
  const spaces = [...new Set(alive.map((m) => m.space))];
  const queues = spaces.map((sp) => alive.filter((m) => m.space === sp));
  const turns = Array.from({ length: Math.max(...queues.map((q) => q.length)) }, (_, i) => queues.flatMap((q) => (q[i] ? [q[i]] : []))).flat();
  const pick = (queriesOf) => {
    const seen = new Set();
    const out = [];
    for (const m of turns) {
      for (const query of queriesOf(m)) {
        if (out.length === n || seen.has(`${m.space} ${query}`)) continue;
        seen.add(`${m.space} ${query}`);
        out.push({ space: m.space, query, expect: alive.filter((x) => x.space === m.space && x.text.includes(query)).map((x) => x.text) });
      }
    }
    return out;
  };
  return {
    sentence: pick((m) => [m.text]),
    han4: pick((m) => (m.text.match(/\p{Script=Han}{4}/u) ?? []).slice(0, 1)),
    english: pick((m) => m.text.match(/[A-Za-z][A-Za-z0-9-]+/g) ?? []),
  };
}

/** 垫片 search 和上游桥 memory_search 的前 3 条（监督 12-18 M3）：两边都空、两边都有且一样、不一样，分开数。 */
export function bridgeCounts(pairs) {
  const out = { bothEmpty: 0, sameNonEmpty: 0, differ: 0 };
  for (const { shim, bridge } of pairs) {
    if (!shim.length && !bridge.length) out.bothEmpty += 1;
    else if (shim.length === bridge.length && shim.every((t) => bridge.some((b) => b.includes(t)))) out.sameNonEmpty += 1;
    else out.differ += 1;
  }
  return out;
}

export const insideDir = (path, dir) => {
  const norm = (p) => p.replace(/[\\/]+/g, '\\').replace(/\\$/, '').toLowerCase();
  return norm(path) === norm(dir) || norm(path).startsWith(`${norm(dir)}\\`);
};

/**
 * 环境判据（监督 12-18 M1）：捆绑的解释器只用自己目录里的东西。
 * env 是 python -I 里读到的 {outside, executable, prefix, basePrefix, isolated, userSite}；返回不满足的条目（空 = 满足）。
 */
export function envProblems(env, rtDir) {
  const out = [];
  if (env.outside?.length) out.push(`分发目录以外的 sys.path ${env.outside.length} 条`);
  for (const k of ['executable', 'prefix', 'basePrefix']) if (!insideDir(env[k] ?? '', rtDir)) out.push(`${k} 不在分发目录里`);
  if (env.isolated !== 1) out.push('sys.flags.isolated 不是 1');
  // 嵌入版里 site.ENABLE_USER_SITE 是 None（-I 时没人去判它），只有明说 true 才算开着
  if (env.userSite === true) out.push('用户 site-packages 没关');
  return out;
}

/**
 * python -I 读回来的原始结果 → 环境判据的输入。assemble.json 里的 dir 是相对路径（m0-out/rt-<版本>），
 * sys.path 是绝对路径：先按 base 解析成绝对路径再比，不然每一条都算在分发目录以外。pathResolve 留给测试换成 win32 的。
 */
export function envOf(got, dir, base = process.cwd(), pathResolve = resolve) {
  const rtDir = pathResolve(base, dir);
  const env = { outside: got.path.filter((p) => !insideDir(p, rtDir)), executable: got.executable, prefix: got.prefix, basePrefix: got.basePrefix, isolated: got.isolated, userSite: got.userSite };
  return { ...env, problems: envProblems(env, rtDir) };
}
