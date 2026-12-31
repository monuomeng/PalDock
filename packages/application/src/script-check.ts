import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { cdTarget, commandWords, gitAskOf, listsDependencies, ownWords, packageSwitch, programsOf, remoteChangeOf, runnerTasks, scriptBodies, scriptCallOf, scriptsVerdict, segments, withoutPrefix, wrappedScripts, type CommandContext, type ScriptBody, type ScriptsVerdict } from '@paldock/domain';
import { isInsideReal, realOrNearest } from '@paldock/platform';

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
  /** 会跑到的正文，给代批的人看。 */
  bodies: readonly ScriptBody[];
  /** 正文的哈希：「本任务内同范围」绑定它。 */
  sha256: string;
}

/** 正文里直接写着的代码：能看出读凭据文件的也算。 */
const INLINE = /^(?:node|deno|bun|python[\d.]*|ruby|perl|php)\s(?:.*\s)?-{1,2}(?:e|p|c|r|eval|print)(?=\s)/i;
const PRINTS = /^(?:cat|type|head|tail|less|more|printenv|env|set|grep|sed|awk|base64)(?=\s|$)/i;

/** 在当前 shell 里跑那段文字的，里面的 cd 留得下来。 */
const EVALUATES = /^(?:eval|iex|Invoke-Expression)\s/i;
/** 外面这一层自己不跑脚本（npm run a $(bash -c '…') 的外面还要看）。 */
const onlyWraps = (text: string): boolean => scriptCallOf(text) === null && !runnerTasks(text);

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

/** 换目录的命令，认不认得出去了哪里另说。 */
export const CD_WORD = /^(?:cd|chdir|pushd|popd|sl|Set-Location)(?![\w-])/i;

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
export function lookAtScripts(command: string, own: string, cwd: string | undefined, shell: CommandContext['shell'], hint: string = own, lost = false): ScriptLook | null {
  let dir = cwd ?? hint;
  let known = cwd !== undefined;
  const bodies: ScriptBody[] = [];
  const verdicts: ScriptsVerdict[] = [];
  const prints: ScriptLook['prints'] = [];
  let unclear: string | undefined;
  const visited = new Set<string>();
  const seen = new Set<string>();
  const run = (found: { path: string; scripts: Record<string, string> }, name: string) => {
    const key = JSON.stringify([found.path, name]);
    if (visited.has(key)) return;
    visited.add(key);
    const at = dirname(found.path);
    const full = scriptBodies(name, found.scripts);
    if (full) verdicts.push(scriptsVerdict(full, { worktree: own, cwd: at, isInside: isInsideReal, realPath, shell }));
    else unclear = '脚本里有展开不了的写法';
    const read = full ?? [`pre${name}`, name, `post${name}`].flatMap((key) => (typeof found.scripts[key] === 'string' ? [{ name: key, body: found.scripts[key] }] : []));
    for (const one of read) if (!bodies.some((b) => b.name === one.name && b.body === one.body)) bodies.push(one);
    for (const { body } of read) for (const s of segments(body) ?? []) if (PRINTS.test(s.text) || INLINE.test(s.text)) prints.push({ text: s.text, dir: at });
    // 正文里又去跑别的脚本：换了包的、交给 turbo 这类去跑的，接着看
    for (const { body } of read) {
      follow(body, at);
      others(body, at);
    }
  };
  let packages: ReturnType<typeof packagesIn> | undefined;
  /** 项目里每一份有这个脚本的；正文一样的只看一份。 */
  const runEverywhere = (names: string[], which?: string, from: string = dir) => {
    const all = (packages ??= packagesIn(own));
    // 写明了一个包（目录或名字）、找得到的只看那一份
    const named = which === undefined ? [] : all.filter((p) => p.name === which || (!lost && isInsideReal(dirname(p.path), resolve(from, which)) && isInsideReal(resolve(from, which), dirname(p.path))));
    for (const found of named.length > 0 ? named : all) runNamed(found, names);
  };
  const runNamed = (found: { path: string; scripts: Record<string, string> }, names: readonly string[]) => {
    for (const script of Object.keys(found.scripts)) if (names.some((n) => n === script || (n.includes('*') && globName(n).test(script)))) run(found, script);
  };
  /** turbo、lerna、nx、npm-run-all 这类跑的脚本；是这类返回 true。 */
  const runTasks = (text: string, at: string, elsewhere: boolean): boolean => {
    const tasks = runnerTasks(text);
    if (!tasks) return false;
    const here = tasks.local && !elsewhere ? packageOf(at, own) : null;
    if (here) runNamed(here, tasks.names);
    else runEverywhere(tasks.names);
    for (const inner of tasks.commands) follow(inner, at);
    return true;
  };
  /** 正文里的一条命令：里面再跑的脚本。at 是它从哪个目录起跑。 */
  const follow = (body: string, at: string) => {
    for (const { text } of segments(body) ?? []) {
      const inner = wrappedScripts(text);
      if (inner.length > 0) {
        for (const { script } of inner) follow(script, at);
        if (onlyWraps(text)) continue;
      }
      const to = cdTarget(text);
      if (to !== null) at = resolve(at, to);
      if (to !== null || runTasks(text, at, false)) continue;
      const call = scriptCallOf(text);
      if (call === null || (call === 'unknown' && listsDependencies(text))) continue;
      if (call === 'unknown') {
        const words = wordsIn(text);
        runEverywhere(words, packageNamed(text), at);
        continue;
      }
      const found = packageOf(at, own);
      if (found) runNamed(found, [call.name]);
    }
  };
  /**
   * 上面按段认、只认写在段开头的。写在循环、括号、替换里的，由 time、xargs、npx 这类去跑的，按远程变更那套规则找出来补看：
   * 从哪个目录跑说不准，起点和写明 cd 去的都看。前面已经看过的写法不再看。
   */
  const others = (part: string, from: string) => {
    let dirs = [from];
    for (const { program, args } of programsOf(part)) {
      if (CD_WORD.test(program)) {
        const to = args.find((a) => !/^(?:-|\/d$)/i.test(a));
        if (to !== undefined && dirs.length <= 16) dirs = [...new Set([...dirs, ...dirs.map((d) => resolve(d, to))])];
        continue;
      }
      const text = asManager(program, args);
      if (seen.has(text)) continue;
      seen.add(text);
      if (runTasks(text, from, lost)) continue;
      const call = scriptCallOf(text);
      if (call === null || (call === 'unknown' && listsDependencies(text))) continue;
      if (call === 'unknown') runEverywhere(wordsIn(text), packageNamed(text), from);
      else if (lost) runEverywhere([call.name]);
      else for (const found of dirs.map((d) => packageOf(d, own))) if (found) runNamed(found, [call.name]);
    }
  };
  const start = dir;
  if (cwd !== undefined) lost = false;
  // 分不出段的（引号外换行、单个 &）按行、按 & 拆开看，只求多看不求准
  const textsOf = (part: string) => segments(part)?.map((s) => s.text) ?? part.split(/[\r\n;|&]+/).map((t) => t.trim());
  const look = (text: string): void => {
    // 套了一层外壳的（bash -c '…'、cmd /c "…"）看里面那一段；里面的 cd 出不来（eval、iex 的出得来，按不知道在哪个目录算）
    const inner = wrappedScripts(text);
    if (inner.length > 0) {
      const before = { dir, known, lost };
      for (const { script } of inner) for (const part of textsOf(script)) look(part);
      const moved = dir !== before.dir || lost !== before.lost;
      ({ dir, known, lost } = before);
      if (moved && EVALUATES.test(text)) lost = true;
      if (onlyWraps(text) && !CD_WORD.test(text)) return;
    }
    const cd = cdTarget(text);
    if (cd !== null) {
      if (isAbsolute(cd)) [known, lost] = [true, false];
      dir = resolve(dir, cd);
      return;
    }
    if (CD_WORD.test(text)) {
      lost = true;
      return;
    }
    if (runTasks(text, dir, lost)) return;
    const call = scriptCallOf(text);
    const first = call !== null && programsOf(text)[0];
    if (first) seen.add(asManager(first.program, first.args));
    if (call === null || (call === 'unknown' && listsDependencies(text))) return;
    if (call === 'unknown') {
      unclear = '看不出跑的是哪个包的脚本';
      // 脚本名混在选项和它们的值里认不准：每个词都当脚本名找一遍
      const words = wordsIn(text);
      runEverywhere(words, packageNamed(text));
      return;
    }
    if (lost) {
      runEverywhere([call.name]);
      if (!(packages ?? []).some((p) => Object.hasOwn(p.scripts, call.name)) && !call.bare) unclear = '不知道在哪个目录跑，项目里没有这个脚本';
      return;
    }
    const found = packageOf(dir, own);
    if (call.bare && !(found && Object.hasOwn(found.scripts, call.name))) return;
    // 没有这个脚本：npm 自己会报错，什么都不跑（start 例外，默认跑 server.js）。不知道执行器在哪个目录时，可能是别的包里的
    if (!found || (!Object.hasOwn(found.scripts, call.name) && call.name !== 'start')) {
      if (!known) unclear = '不知道在哪个目录跑，项目根目录的 package.json 里没有这个脚本';
      return;
    }
    run(found, call.name);
  };
  for (const text of textsOf(command)) look(text);
  others(command, start);
  if (bodies.length === 0 && unclear === undefined) return null;
  const pick = <T>(find: (body: string) => T | null): T | null => bodies.reduce<T | null>((hit, { body }) => hit ?? find(body), null);
  return {
    verdict: { remote: pick(remoteChangeOf), git: pick(gitAskOf), operation: verdicts.map((v) => v.operation).find((o) => o !== 'run_command_in_worktree') ?? 'run_command_in_worktree' },
    ...(unclear ? { unclear } : {}),
    prints,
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
