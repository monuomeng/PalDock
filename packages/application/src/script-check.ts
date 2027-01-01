import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { CD_WORD, cdTarget, commandWords, fedCommands, gitAskOf, isGitBashSwitch, listsDependencies, ownWords, packageSwitch, programsOf, remoteChangeOf, runnerTasks, scriptBodies, scriptCallOf, scriptsVerdict, segments, singleSlashed, withoutPrefix, wrappedScripts, type CommandContext, type ScriptBody, type ScriptCall, type ScriptsVerdict } from '@paldock/domain';
import { isInsideReal, realOrNearest } from '@paldock/platform';
import { dynamicNames, isComputed } from './dynamic-names.js';
import { deletesCredentials, deletesRoot, overwritesCredentials } from './deletes.js';

/**
 * npm / pnpm / yarn 跑的脚本现在写的是什么（2026-12-31 Willem 补充二：测试和构建入口看实际脚本和它的变化，不能只信命令名）。
 * 每次来问都现读 package.json。正文里 node scripts/x.mjs 那个文件内部做什么看不到；make、mvn、gradle 这些只看命令本身（已知限制）。
 */
export interface ScriptLook {
  /** 按正文归到的类别；展开不全的只看得出远程变更和 git 那两类。 */
  verdict: ScriptsVerdict;
  /** 展开不全的原因；空的是全看清了。 */
  unclear?: string;
  /** 正文里直接把文件内容打出来的段（cat .env 这类），给凭据判断用。 */
  prints: { text: string; dir: string }[];
  /** 正文里有删整个项目的。 */
  deletesRoot: boolean;
  /** 正文里有点名删掉或改写真实凭据文件的。 */
  losesCredentials: boolean;
  /** 会跑到的正文，给代批的人看。 */
  bodies: readonly ScriptBody[];
  /** 正文的哈希：「本任务内同范围」绑定它。 */
  sha256: string;
}

/** 正文里直接写着的代码：能看出读凭据文件的也算。 */
const INLINE = /^(?:node|deno|bun|python[\d.]*|ruby|perl|php)\s(?:.*\s)?-{1,2}(?:e|p|c|r|eval|print)(?=\s)/i;
const PRINTS = /^(?:cat|type|head|tail|less|more|printenv|env|set|grep|sed|awk|base64)(?=\s|$)/i;

/** 启动时另给目录的：env -C D、Start-Process -WorkingDirectory D、start /d D。 */
const STARTS_ELSEWHERE = /(?:^|[\s;&|({"'])(?:(?:env|mise|uv|poetry|conda|mamba|micromamba)\s(?:[^;|&]*\s)?(?:-C|--chdir|--cwd|--cd|--directory)(?![\w-])|(?:saps|start|Start-Process)\s(?:[^;|&]*\s)?(?:-wo[a-z]*|\/d)(?=[\s:"]))/i;

/** 判断用的正文：路径开头多写的斜杠去掉。给人看的、算哈希的还是原文。 */
const judged = (one: ScriptBody): ScriptBody => ({ ...one, body: singleSlashed(one.body, 'posix', (word) => process.platform === 'win32' && isGitBashSwitch(word)) });

/** 在当前 shell 里跑那段文字的，里面的 cd 留得下来。 */
const EVALUATES = /^(?:eval|iex|Invoke-Expression)\s/i;

/** 认出来的一个程序写成包管理器的写法，去掉重定向；bun run x、node --run x 按 npm run x 看。 */
const asManager = (program: string, args: readonly string[]): string => {
  const words = args.join(' ').replace(/\s*(?:\d|&)?>+\s*(?:&\d|[^\s&]\S*)/g, '').trim();
  const run = program === 'node' ? /^(?:.*\s)?--run[=\s](.*)$/s.exec(words)?.[1] : undefined;
  return run !== undefined ? `npm run ${run}` : `${program === 'bun' ? 'yarn' : program} ${words}`;
};

/** 路径现在是什么；不在了、名字太长、没权限看都返回 undefined（命令里的词不一定是路径，不能因为它抛错）。 */
export function statOf(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/** 从 dir 往上到 own，最近的一份 package.json（npm 也是这样找）。 */
function packageOf(dir: string, own: string): { path: string; scripts: Record<string, string>; name?: string } | null {
  for (let at = dir; isInsideReal(own, at); at = dirname(at)) {
    const path = join(at, 'package.json');
    if (statOf(path)?.isFile()) {
      try {
        const { scripts = {}, name } = JSON.parse(readFileSync(path, 'utf8')) as { scripts?: unknown; name?: unknown };
        return typeof scripts === 'object' && scripts !== null ? { path, scripts: scripts as Record<string, string>, ...(typeof name === 'string' ? { name } : {}) } : null;
      } catch {
        return null;
      }
    }
    if (dirname(at) === at) break;
  }
  return null;
}

/** 项目里每一份 package.json（不进 node_modules 和点开头的目录）；太多的只看前面这些。 */
const MAX_DIRS = 5_000;
function packagesIn(own: string): NonNullable<ReturnType<typeof packageOf>>[] {
  const out: NonNullable<ReturnType<typeof packageOf>>[] = [];
  const queue = [own];
  for (let i = 0; i < queue.length && i < MAX_DIRS; i++) {
    const dir = queue[i]!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((e) => e.name === 'package.json')) {
      const found = packageOf(dir, own);
      if (found) out.push(found);
    }
    for (const e of entries) if (e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.')) queue.push(join(dir, e.name));
  }
  return out;
}

/**
 * 换了包再跑的写法（npm --prefix D test、pnpm --filter 名字 test）换成「cd 进去再跑」，后面的规则判得就一样；跑完后面还有别的段时再 cd 回来。
 * 只换找得到是哪个目录的：写明的目录，或者名字正好对上项目里的一个包。lost：不知道现在在哪个目录。
 */
export function inPackageDirs(command: string, own: string, base: string, lost: boolean): string {
  const parts = /(?:npm|pnpm|yarn)(?:\.cmd)?\s/i.test(command) ? segments(command) : null;
  if (!parts) return command;
  const cd = (to: string) => ((path) => `cd ${/\s/.test(path) ? `"${path}"` : path}`)((to || '.').replace(/\\/g, '/'));
  let packages: ReturnType<typeof packagesIn> | undefined;
  let at = base;
  let back: string | null = null;
  let changed = false;
  let out = '';
  for (const [i, { text, op, piped }] of parts.entries()) {
    let joint = op ? ` ${op} ` : '';
    if (back !== null && !piped) [joint, back] = [` ; ${back} ; `, null];
    const [, head = '', tail = ''] = /^(.*?)((?:\s+2>&1|\s+[12]?>\s*\/dev\/null)*)$/s.exec(text) ?? [];
    const away = piped ? null : packageSwitch(head);
    const dir = away?.to && ('dir' in away.to ? resolve(at, away.to.dir) : packageDir((packages ??= packagesIn(own)), own, away.to.name, /^\S*pnpm/.test(away.rest)));
    const more = parts.slice(i + 1).some((p) => !p.piped);
    if (away?.to && dir && !(lost && more)) {
      const to = 'dir' in away.to ? away.to.dir : lost ? dir : relative(at, dir);
      out += `${joint}${cd(to)} && ${away.rest}${tail}`;
      if (more) back = cd(relative(dir, at));
      changed = true;
      continue;
    }
    out += `${joint}${text}`;
    const to = cdTarget(text);
    if (to !== null) at = resolve(at, to);
    if (to !== null && isAbsolute(to)) lost = false;
    else if (to === null && CD_WORD.test(text)) lost = true;
  }
  return changed ? out : command;
}

/** 项目里有没有哪个包写了这个脚本；第一次问时才去找。 */
export function scriptFinder(own: string): (name: string) => boolean {
  let packages: ReturnType<typeof packagesIn> | undefined;
  return (name) => (packages ??= packagesIn(own)).some((p) => Object.hasOwn(p.scripts, name));
}

/** 名字（或 ./目录）对上的那一个包的目录；没有、不止一个的返回 undefined。pnpm 不写 @scope 也找得到。 */
function packageDir(all: ReturnType<typeof packagesIn>, own: string, name: string, pnpm: boolean): string | undefined {
  const dirs = (test: (p: (typeof all)[number]) => boolean) => all.filter(test).map((p) => dirname(p.path));
  const named = dirs((p) => p.name === name);
  const under = resolve(own, name);
  const found = named.length > 0 ? named : name.startsWith('./') || (!pnpm && name.includes('/')) ? dirs((p) => isInsideReal(under, dirname(p.path))) : pnpm ? dirs((p) => p.name?.split('/')[1] === name) : dirs((p) => dirname(p.path) === under);
  return found.length === 1 ? found[0] : undefined;
}

/** 换包的写法里写明的那一个包（目录或名字）；一个以上、所有工作区、递归的，和 pnpm、yarn 写在脚本名后面的（归脚本）返回 undefined。 */
function packageNamed(text: string): string | undefined {
  const command = withoutPrefix(text);
  const all = wordsIn(command);
  // npm 自己的选项写在哪都算数，--filter、--dir 这些它不认；yarn workspace 名字 … 另有写法
  const npm = /^npm/i.test(command);
  const words = npm || all[0] === 'workspace' ? all : all.slice(0, ownWords(all));
  if (words.some((w) => /^(?:--workspaces|-r|--recursive|workspaces)$/.test(w))) return undefined;
  const named = words.flatMap((w, i) => {
    const m = (npm ? /^(?:--prefix|-C|-w|--workspace)(?:=(.*))?$/ : /^(?:--prefix|-C|--dir|--cwd|-w|--workspace|--filter|-F)(?:=(.*))?$/).exec(w);
    return m ? [m[1] ?? words[i + 1] ?? ''] : i === 0 && w === 'workspace' ? [words[1] ?? ''] : [];
  });
  return named.length === 1 && named[0] ? named[0] : undefined;
}

/** 可能是脚本名的词：算出来的字写在换包选项的值里、-- 后面的，不是脚本名。 */
const nameWords = (text: string): string[] => {
  const words = wordsIn(text);
  const end = words.indexOf('--');
  return words.slice(0, end < 0 ? undefined : end).filter((w, i, all) => !isComputed(w) || !(w.startsWith('-') || /^(?:--prefix|-C|--dir|--cwd|-w|--workspace|--filter(?:-prod)?|-F)$/.test(all[i - 1] ?? '')));
};
const wordsIn = (text: string): string[] => text.split(/\s+/).slice(1).map((w) => w.replace(/["']/g, ''));
const globName = (name: string): RegExp => new RegExp(`^${name.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*')}$`);

/** 按真实路径解析（跟随链接，.. 是真实上级）；还不存在的按最近存在的上级算。 */
export const realPath = (base: string, path: string): string | null => {
  try {
    return realOrNearest(resolve(realOrNearest(base), path));
  } catch {
    return null;
  }
};

/**
 * 命令里跑了哪些脚本；一个都没有返回 null。hint 是记下的目录，lost 是它不能当真（有过认不出的 cd）。
 * 换了包（--prefix、-C、--filter、-w、yarn workspace）或目录不能当真时，项目里每一份有同名脚本的 package.json 都看，按最严的一份判。
 */
export function lookAtScripts(command: string, own: string, cwd: string | undefined, shell: CommandContext['shell'], hint: string = own, lost = false, sensitive: (path: string) => boolean = () => false): ScriptLook | null {
  let dir = cwd ?? hint;
  let known = cwd !== undefined;
  const bodies: ScriptBody[] = [];
  const verdicts: ScriptsVerdict[] = [];
  const prints: ScriptLook['prints'] = [];
  let unclear: string | undefined;
  let wipes = false;
  let loses = false;
  const visited = new Set<string>();
  /** 写在括号、循环里的 cd 可能换到的目录。 */
  let reach: string[] = [];
  const run = (found: { path: string; scripts: Record<string, string> }, name: string) => {
    const key = JSON.stringify([found.path, name]);
    if (visited.has(key)) return;
    visited.add(key);
    const at = dirname(found.path);
    const full = scriptBodies(name, found.scripts);
    if (full) verdicts.push(scriptsVerdict(full.map(judged), { worktree: own, cwd: at, isInside: isInsideReal, realPath, shell }));
    else unclear = '脚本里有展开不了的写法';
    const read = full ?? [`pre${name}`, name, `post${name}`].flatMap((key) => (typeof found.scripts[key] === 'string' ? [{ name: key, body: found.scripts[key] }] : []));
    for (const one of read) if (!bodies.some((b) => b.name === one.name && b.body === one.body)) bodies.push(one);
    const seen = read.map(judged);
    for (const { body } of seen) for (const s of segments(body) ?? []) if (PRINTS.test(s.text) || INLINE.test(s.text)) prints.push({ text: s.text, dir: at });
    // 正文里又去跑别的脚本：换了包的、交给 turbo 这类去跑的，接着看
    for (const { body } of seen) {
      wipes ||= deletesRoot(body, own, [at]);
      loses ||= deletesCredentials(body, [at], sensitive) || overwritesCredentials(body, [at], sensitive);
      inside(body, at);
      const dynamic = dynamicNames(body);
      if (dynamic) withNames(dynamic.expand, () => inside(dynamic.command, at));
    }
  };
  /** 算出来的脚本名可能是哪几个；平常就是它自己。 */
  let expand = (word: string): string[] => [word];
  const withNames = (names: typeof expand, look: () => void) => {
    const before = expand;
    expand = names;
    look();
    expand = before;
  };
  let packages: ReturnType<typeof packagesIn> | undefined;
  /** 项目里每一份有这个脚本的；正文一样的只看一份。 */
  const runEverywhere = (names: string[], which?: string, from: string = dir) => {
    const all = (packages ??= packagesIn(own));
    // 写明了一个包（目录或名字）、找得到的只看那一份
    const named = which === undefined ? [] : all.filter((p) => p.name === which || (!lost && isInsideReal(dirname(p.path), resolve(from, which)) && isInsideReal(resolve(from, which), dirname(p.path))));
    for (const found of named.length > 0 ? named : all) runNamed(found, names);
  };
  const runNamed = (found: { path: string; scripts: Record<string, string> }, written: readonly string[]) => {
    const names = written.flatMap((n) => expand(n));
    for (const script of Object.keys(found.scripts)) if (names.some((n) => n === script || (n.includes('*') && globName(n).test(script)))) run(found, script);
  };
  /** turbo、lerna、nx、npm-run-all 这类跑的脚本；是这类返回 true。 */
  const runTasks = (text: string, at: string, elsewhere: boolean): boolean => {
    const tasks = runnerTasks(text);
    if (!tasks) return false;
    const here = tasks.local && !elsewhere ? packageOf(at, own) : null;
    if (here) runNamed(here, tasks.names);
    else runEverywhere(tasks.names);
    for (const inner of tasks.commands) inside(inner, at);
    return true;
  };
  /** 没有这个目录（CDPATH、刚建的）就不知道换到了哪。 */
  const isDir = (path: string): boolean => statOf(path)?.isDirectory() ?? false;
  /**
   * 段开头的认完以后，补看这一段里写在循环、括号、替换里的，和由 time、xargs、npx 这类去跑的（按远程变更那套规则找）。
   * 写在这些地方的 cd 说不准管到哪：从那以后，能换到的目录都看。first 是段开头那一句，已经看过；ownCd 是段开头那个 cd 后面的字，它另外算，替换里面的 cd 照看。
   */
  const others = (text: string, first?: string, ownCd?: string) => {
    for (const { program, args } of programsOf(text, true)) {
      if (CD_WORD.test(program)) {
        const to = args.find((a) => !/^(?:-|\/d$)/i.test(a));
        if (ownCd !== undefined && (to === undefined || ownCd.startsWith(to))) continue;
        if (to === undefined || /[$`%*?]/.test(to) || isComputed(to) || reach.length > 16 || ![dir, ...reach, own].some((d) => isDir(resolve(d, to)))) lost = true;
        else reach = [...new Set([...reach, ...[dir, ...reach].map((d) => resolve(d, to))])];
        continue;
      }
      const call = asManager(program, args);
      if (call !== first && !runTasks(call, dir, lost)) runCall(call);
    }
  };
  /** 一句 npm、pnpm、yarn：这时候可能在的每个目录都看。 */
  const runCall = (text: string) => {
    const call = scriptCallOf(text);
    if (call === null || (call === 'unknown' && listsDependencies(text))) return;
    if (call === 'unknown') runEverywhere(nameWords(text), packageNamed(text));
    else if (lost) runEverywhere([call.name]);
    else for (const at of [dir, ...reach]) {
      const found = packageOf(at, own);
      if (found) runNamed(found, [call.name]);
    }
  };
  if (cwd !== undefined) lost = false;
  // 分不出段的（引号外换行、单个 &）按行、按 & 拆开看，只求多看不求准
  const textsOf = (part: string) => segments(part)?.map((s) => s.text) ?? part.split(/[\r\n;|&]+/).map((t) => t.trim());
  /** 从 at 起跑的一段命令：里面的 cd 出不来。返回里面换过目录没有。 */
  const inside = (part: string, at: string, body = true): boolean => {
    const before = { dir, known, lost, reach, unclear };
    // 脚本正文从自己的包那里起跑，目录是准的
    if (body) [known, lost, reach] = [true, false, []];
    dir = at;
    for (const text of textsOf(part)) look(text);
    const moved = dir !== at || lost !== before.lost || reach.length > before.reach.length;
    ({ dir, known, lost, reach } = before);
    if (body) unclear = before.unclear;
    return moved;
  };
  const look = (written: string): void => {
    const before = lost;
    if (STARTS_ELSEWHERE.test(written)) lost = true;
    lookIn(written);
    if (STARTS_ELSEWHERE.test(written)) lost = before;
  };
  const lookIn = (written: string): void => {
    // 套了一层外壳的（bash -c '…'、cmd /c "…"）先看里面那一段（eval、iex 里的 cd 出得来，按不知道在哪个目录算），再看外面剩下的
    let text = written;
    for (const { script, started } of wrappedScripts(written)) {
      if (inside(script, dir, false) && EVALUATES.test(written)) lost = true;
      // 分不出段的，里面那一段看不全，外面连它一起再看一遍
      if (!started && segments(script) !== null) text = text.replace(script, '');
    }
    const cd = isComputed(text) && CD_WORD.test(text) ? null : cdTarget(text);
    // cd $(npm run x)：替换里的命令在换目录之前跑
    if (CD_WORD.test(text)) others(text, undefined, text.replace(/^\S+\s*(?:(?:-\S+|\/d)\s+)*["']?/i, ''));
    if (cd !== null) {
      if (isAbsolute(cd)) [known, lost] = [true, false];
      // 记下的目录不一定准：从那里换不过去，就从项目根目录算
      const to = [resolve(dir, cd), ...(known ? [] : [resolve(own, cd)])].find(isDir);
      if (!to) lost = true;
      dir = to ?? resolve(dir, cd);
      reach = [...new Set(reach.map((d) => resolve(d, cd)))];
      return;
    }
    if (CD_WORD.test(text)) {
      lost = true;
      return;
    }
    const call = scriptCallOf(text);
    if (!runTasks(text, dir, lost) && call !== null) runDirect(text, call);
    // 认准了脚本名的那一句不用再看；认不准的（后面粘着括号）照样补看
    const direct = call !== null && call !== 'unknown' ? programsOf(text)[0] : undefined;
    others(text, direct && asManager(direct.program, direct.args));
  };
  /** 段开头就是包管理器的。 */
  const runDirect = (text: string, call: ScriptCall | 'unknown'): void => {
    if (call === 'unknown' && listsDependencies(text)) return;
    if (call === 'unknown') {
      unclear = '看不出跑的是哪个包的脚本';
      // 脚本名混在选项和它们的值里认不准：每个词都当脚本名找一遍
      runEverywhere(nameWords(text), packageNamed(text));
      return;
    }
    if (isComputed(call.name)) {
      const found = lost ? null : packageOf(dir, own);
      if (found) runNamed(found, [call.name]);
      else runEverywhere([call.name]);
      return;
    }
    if (lost) {
      runEverywhere([call.name]);
      if (!(packages ?? []).some((p) => Object.hasOwn(p.scripts, call.name)) && !call.bare) unclear = '不知道在哪个目录跑，项目里没有这个脚本';
      return;
    }
    if (reach.length > 0) runCall(text);
    const found = packageOf(dir, own);
    if (call.bare && !(found && Object.hasOwn(found.scripts, call.name))) return;
    // 没有这个脚本：npm 自己会报错，什么都不跑（start 例外，默认跑 server.js）。不知道执行器在哪个目录时，可能是别的包里的
    if (!found || (!Object.hasOwn(found.scripts, call.name) && call.name !== 'start')) {
      if (!known) unclear = '不知道在哪个目录跑，项目根目录的 package.json 里没有这个脚本';
      return;
    }
    run(found, call.name);
  };
  const start = { dir, known, lost, reach };
  for (const text of textsOf(command)) look(text);
  // 喂给解释器的正文里去跑的命令：命令里换过目录的，不知道是在哪个目录跑
  for (const fed of fedCommands(command)) {
    if (dir !== start.dir) lost = true;
    inside(fed, dir, false);
  }
  // 脚本名是算出来的：换成可能的值从头再看一遍
  const dynamic = dynamicNames(command);
  if (dynamic) {
    ({ dir, known, lost, reach } = start);
    withNames(dynamic.expand, () => {
      for (const text of textsOf(dynamic.command)) look(text);
    });
  }
  if (bodies.length === 0 && unclear === undefined) return null;
  const pick = <T>(find: (body: string) => T | null): T | null => bodies.reduce<T | null>((hit, { body }) => hit ?? find(body), null);
  return {
    verdict: { remote: pick(remoteChangeOf), git: pick(gitAskOf), operation: verdicts.map((v) => v.operation).find((o) => o !== 'run_command_in_worktree') ?? 'run_command_in_worktree', ...(verdicts.some((v) => v.deletes) ? { deletes: true } : {}) },
    ...(unclear ? { unclear } : {}),
    prints,
    deletesRoot: wipes,
    losesCredentials: loses,
    bodies,
    sha256: createHash('sha256').update(JSON.stringify(bodies)).digest('hex'),
  };
}

/** package.json 里的 scripts 和任务开始时那次提交比，变了没有（那时没有这个文件也算变）。 */
export function scriptsChanged(own: string, cwd: string | undefined, base: string | null): boolean {
  const found = packageOf(cwd ?? own, own);
  if (!found) return false;
  try {
    const path = relative(realOrNearest(own), realOrNearest(found.path)).replace(/\\/g, '/');
    const text = execFileSync('git', ['show', `${base ?? 'HEAD'}:./${path}`], { cwd: own, encoding: 'utf8', timeout: 5_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const before = (JSON.parse(text) as { scripts?: Record<string, string> }).scripts ?? {};
    return JSON.stringify(Object.entries(before).sort()) !== JSON.stringify(Object.entries(found.scripts).sort());
  } catch {
    return true;
  }
}

/** 装依赖这类看的包配置（package.json、.npmrc）现在的哈希；都没有返回 null。 */
export function configSha256(cwd: string, own: string): string | null {
  const found = packageOf(cwd, own);
  if (!found) return null;
  const hash = createHash('sha256').update(readFileSync(found.path));
  const rc = join(dirname(found.path), '.npmrc');
  if (statOf(rc)?.isFile()) hash.update(readFileSync(rc));
  return hash.digest('hex');
}

/** 按内容算哈希的上限；更大的（数据文件）看大小和修改时间。 */
const MAX_CONTENT = 32 * 1024 * 1024;
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|ps1|psm1|cmd|bat|rb|pl|php|lua|r|sql|jar)$/i;

/** 一个文件现在的样子；不是文件、不在了返回 null。 */
export function fileState(path: string): string | null {
  const stat = statOf(path);
  if (!stat?.isFile()) return null;
  if (stat.size <= MAX_CONTENT) {
    try {
      return createHash('sha256').update(readFileSync(path)).digest('hex');
    } catch {
      // 读不到内容：退回看大小和修改时间
    }
  }
  return `${stat.size}:${stat.mtimeMs}:${stat.ino}`;
}

/** 命令里提到的每个现有文件（跟着 cd 走；目录不知道时从 own 和 dir 各找一遍）。 */
function mentioned(command: string, own: string, dir: string | undefined): { dirs: string[]; files: string[] } {
  const dirs = new Set([own, dir ?? own]);
  for (const { text } of segments(command) ?? []) {
    const to = cdTarget(text);
    if (to !== null) for (const from of [...dirs]) dirs.add(resolve(from, to));
  }
  const files = new Set<string>();
  for (const from of dirs) for (const path of commandWords(command, from, homedir(), resolve)) if (statOf(path)?.isFile()) files.add(path);
  return { dirs: [...dirs], files: [...files].sort() };
}

/**
 * 决定这条命令能不能跑靠的是哪些内容（2026-12-31 Willem 补充三、四）：命令里提到的文件（node x.mjs、-File x.ps1、bash x.sh），和运行目录的包配置。
 * 等代批期间有一个变了，席位的允许就不算数。脚本再引用的别的文件看不到（已知限制）。
 */
export function usedFiles(command: string, own: string, dir: string | undefined): (string | null)[] {
  const { dirs, files } = mentioned(command, own, dir);
  return [...files.map((f) => `${f}=${fileState(f)}`), ...dirs.map((d) => configSha256(d, own))];
}

/** 命令里提到的脚本和程序的内容哈希，给「本任务内同范围」用；只算脚本（程序本身由调用方算），数据和输出文件变了不影响。一个都没有返回 null。 */
export function usedScripts(command: string, own: string, dir: string | undefined): string | null {
  const files = mentioned(command, own, dir).files.filter((f) => SCRIPT_FILE.test(f));
  return files.length === 0 ? null : createHash('sha256').update(files.map((f) => `${f}=${fileState(f)}`).join('\n')).digest('hex');
}
