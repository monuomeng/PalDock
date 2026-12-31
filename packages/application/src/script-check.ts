import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { cdTarget, gitAskOf, remoteChangeOf, scriptBodies, scriptCallOf, scriptsVerdict, segments, type CommandContext, type ScriptBody, type ScriptsVerdict } from '@paldock/domain';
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

const PRINTS = /^(?:cat|type|head|tail|less|more|printenv|env|set|grep|sed|awk|base64)(?=\s|$)/i;

/** 从 dir 往上到 own，最近的一份 package.json（npm 也是这样找）。 */
function packageOf(dir: string, own: string): { path: string; scripts: Record<string, string> } | null {
  for (let at = dir; isInsideReal(own, at); at = dirname(at)) {
    const path = join(at, 'package.json');
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) {
      try {
        const scripts = (JSON.parse(readFileSync(path, 'utf8')) as { scripts?: unknown }).scripts ?? {};
        return typeof scripts === 'object' && scripts !== null ? { path, scripts: scripts as Record<string, string> } : null;
      } catch {
        return null;
      }
    }
    if (dirname(at) === at) break;
  }
  return null;
}

/** 按真实路径解析（跟随链接，.. 是真实上级）；还不存在的按最近存在的上级算。 */
export const realPath = (base: string, path: string): string | null => {
  try {
    return realOrNearest(resolve(realOrNearest(base), path));
  } catch {
    return null;
  }
};

/** 命令里跑了哪些脚本；一个都没有返回 null。 */
export function lookAtScripts(command: string, own: string, cwd: string | undefined, shell: CommandContext['shell'], hint: string = own): ScriptLook | null {
  let dir = cwd ?? hint;
  let known = cwd !== undefined;
  const bodies: ScriptBody[] = [];
  const verdicts: ScriptsVerdict[] = [];
  const prints: ScriptLook['prints'] = [];
  let unclear: string | undefined;
  // 分不出段的（引号外换行、单个 &）按行、按 & 拆开看，只求多看不求准
  const texts = segments(command)?.map((s) => s.text) ?? command.split(/[\r\n;|&]+/).map((t) => t.trim());
  for (const text of texts) {
    const cd = cdTarget(text);
    if (cd !== null) {
      known ||= isAbsolute(cd);
      dir = resolve(dir, cd);
      continue;
    }
    const call = scriptCallOf(text);
    if (call === null) continue;
    if (call === 'unknown') {
      unclear = '看不出跑的是哪个包的脚本';
      continue;
    }
    const found = packageOf(dir, own);
    if (call.bare && !(found && Object.hasOwn(found.scripts, call.name))) continue;
    // 没有这个脚本：npm 自己会报错，什么都不跑（start 例外，默认跑 server.js）。不知道执行器在哪个目录时，可能是别的包里的
    if (!found || (!Object.hasOwn(found.scripts, call.name) && call.name !== 'start')) {
      if (!known) unclear = '不知道在哪个目录跑，项目根目录的 package.json 里没有这个脚本';
      continue;
    }
    const at = dirname(found.path);
    const full = scriptBodies(call.name, found.scripts);
    if (full) verdicts.push(scriptsVerdict(full, { worktree: own, cwd: at, isInside: isInsideReal, realPath, shell }));
    else unclear = '脚本里有展开不了的写法';
    const read = full ?? [`pre${call.name}`, call.name, `post${call.name}`].flatMap((name) => (typeof found.scripts[name] === 'string' ? [{ name, body: found.scripts[name] }] : []));
    bodies.push(...read);
    for (const { body } of read) for (const s of segments(body) ?? []) if (PRINTS.test(s.text)) prints.push({ text: s.text, dir: at });
  }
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
  if (statSync(rc, { throwIfNoEntry: false })?.isFile()) hash.update(readFileSync(rc));
  return hash.digest('hex');
}
