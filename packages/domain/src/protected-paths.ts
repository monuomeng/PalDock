import { segments, type Segment } from './delegable-shape.js';
import type { CommandShell } from './filter-patterns.js';
import { msys, optionValue, shellWords } from './shell-words.js';
import { readOnlyCheck } from './task-grant.js';
import { textStepOf } from './text-tools.js';

/**
 * 宿主禁止写路径（P4-17，2026-12-01 Willem 定）：按这次 Run 实际获准写入的工作树算，
 * 同仓库其他登记过的工作树、git 管理目录（主仓库的 .git、独立 worktree 根下 .git 文件指向的实际管理目录）不许「直接」写。
 * 命中的文件改动、命令、提权请求由宿主直接拒绝并写原因，不转给你；自己工作树里的编辑、测试、只读查询照旧不加审批；
 * git 命令在自己工作树里正常写 .git（add / commit）不算直接写，按现有 git 写规则判断。
 * 你确认后由 PalDock 宿主执行的提交、推送、合并、清理不经过这里。
 * 这里只有纯函数：受保护的目录由调用方算好传进来，路径是否在目录里也由调用方注入（平台相关）。
 */
export interface ProtectedContext {
  /** 这次 Run 的工作目录（相对路径按它解析）。 */
  cwd: string;
  /** 不许直接写的目录：同仓库其他工作树、git 管理目录、自己工作树根下的 .git 文件。 */
  protectedPaths: readonly string[];
  isInside(root: string, path: string): boolean;
  resolve(base: string, path: string): string;
  /** 命令由哪种 shell 解释；不知道就不给。 */
  shell?: CommandShell | undefined;
}

/** 管理别的工作树和引用的 git 命令：删 / 挪 / 修工作树登记、直接改引用、删改分支、清理对象和 reflog。 */
const GIT_MANAGE = new RegExp(
  String.raw`\bgit\b[^;|&\n]*?\s(?:worktree\s+(?:remove|prune|move|repair|lock|unlock)|update-ref|reflog\s+(?:expire|delete)|gc|prune|branch\b[^;|&\n]*\s(?:-[a-zA-Z]*[dDmM][a-zA-Z]*|--delete|--move))\b`,
  'i',
);

/** 命令文本里像路径的片段：带 / 或 \ 的词，或者单独的 .git。引号、分号、括号、逗号、等号都当分隔。 */
const PATH_TOKEN = /[^\s'"`;|&<>(),=]*[\\/][^\s'"`;|&<>(),]*|(?<=^|[\s'"`;|&<>(),=])\.git(?=$|[\s'"`;|&<>(),])/g;

/** Windows 的长路径前缀：`\\?\C:\…` → `C:\…`，`\\?\UNC\server\…` → `\\server\…`。 */
const stripLong = (path: string) => path.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');

/** 一个路径按这次 Run 的工作目录解析成绝对路径（去掉长路径前缀、MSYS 盘符写法）。大小写、/ 与 \、链接由调用方的 isInside 处理。 */
export function absoluteOf(path: string, cwd: string, resolve: (base: string, path: string) => string): string {
  return resolve(cwd, msys(stripLong(path.trim())));
}

/** 命令里的词按 PATH_TOKEN 的分隔符切开；参数开关（-x）和网址不算。 */
const isWord = (token: string) => !!token && !token.includes('://') && !/^-/.test(token);

/** 命令里提到的路径（相对的按 cwd 解析），去掉网址。 */
export function commandPaths(command: string, cwd: string, resolve: (base: string, path: string) => string): string[] {
  return [...command.matchAll(PATH_TOKEN)]
    .map((m) => m[0])
    .filter(isWord)
    .map((token) => absoluteOf(token, cwd, resolve));
}

/** 命令里的主目录写法（~、$HOME、%USERPROFILE%、$env:USERPROFILE）换成 home。 */
export const expandHome = (word: string, home: string): string => word.replace(/^(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE)(?=$|[\\/])/i, () => home);

/** git 的 <rev>:<path>（git show HEAD:.env）：冒号后面的也算一个路径（2026-12-04 监督线程实测）。盘符（C:\…）不算。 */
const withRevPath = (word: string): string[] => {
  // 第二轮探测：暂存区（:.env、:0:.env）、带斜杠的 rev（origin/main:.env）也要取到。冒号后面每一段都当路径，不要求 rev 的形状
  if (/^[A-Za-z]:[\\/]/.test(word) || !word.includes(':')) return [word];
  return [word, ...word.split(':').slice(1).filter(Boolean)];
};

/**
 * 命令里所有可能是路径的词（不要求带斜杠：`cat .env` 里的 .env 也算），主目录写法展开后按 cwd 解析、去重。
 * 用来判断命令碰没碰敏感路径（AU-06）：引号里的说明文字也会被当成路径，宁可多问。git 的 <rev>:<path> 另外取出冒号后面的路径。
 * 两种切法都取（只会更严）：按引号、等号、逗号切开的片段，和按 shell 规则去引号拼起来的词（反斜杠两种读法，见 shellWords）。
 * 通配符、~- 这类说不准的不在这里判断，调用方另看 shellWords(command).uncertain。
 */
export function commandWords(
  command: string,
  cwd: string,
  home: string,
  resolve: (base: string, path: string) => string,
  windows: boolean = typeof process !== 'undefined' && process.platform === 'win32',
): string[] {
  const pieces = command.split(/[\s'"`;|&<>(),=]+/);
  // -参数:值、--参数=值 的值也当路径（第三轮探测：Get-Content -Path:.env）
  const all = [...pieces, ...shellWords(command).words];
  const words = [...all, ...all.map((w) => optionValue(w) ?? '')].filter(isWord).flatMap(withRevPath);
  // /e、/c/Users 这类（第二轮探测）：Windows 上按 Git Bash 的盘符读（/e 是 E: 盘根目录）；
  // 别处按根目录下的路径读，不换成 E:（不在 Windows 上时 E: 会被当成相对路径，跑进工作目录）
  const toPath = (w: string) => {
    const word = expandHome(w, home);
    return windows ? absoluteOf(word, cwd, resolve) : resolve(cwd, stripLong(word.trim()));
  };
  return [...new Set(words.map(toPath))];
}

/** 会执行别的程序或写文件的 find 动作。 */
const FIND_ACTS = /\s-(?:exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)\b/;
/** 把前一段给的文件名交给只读的程序看。 */
const XARGS_READS = /^xargs(?:\s+-(?:0|r|0r|r0|n\s*\d+))*\s+(?:wc|cat|head|tail|ls|stat|grep|md5sum|sha256sum)(?:\s+[\w.,:=/@+-]+)*$/;
/** 一个目录名，或写成 {a,b}。 */
const DIR_NAMES = String.raw`[\w.@+*-]+|\{[\w.@+*,-]+\}`;
/** 整个目录都不进去的搜索选项（2026-12-31 基线第 7 格：grep … --exclude-dir=.git 被当成要动 .git 拒了）。 */
const GREP_SKIPS = new RegExp(String.raw`(?<=\s)--exclude-dir(?:=|\s+)(?:"(?:${DIR_NAMES})"|'(?:${DIR_NAMES})'|${DIR_NAMES})(?=\s|$)`, 'g');

/**
 * 去掉一段里「整个目录都不进去」的选项，后面接什么都碰不到那个目录。别的排除写法不算：find -not -path './.git/*' 会列出 ./.git 本身，
 * -not -name .git 照样列出里面的文件，grep --exclude 只管文件名（监督线程 2026-12-31 审 da644a2a）。
 * rg 的 -g '!.git' 不用管：! 和名字连在一起，本来就不会被认成 .git 这个位置。
 */
const withoutSkippedDirs = (segment: string): string => (/^(?:grep|egrep|fgrep)\s/.test(segment) ? segment.replace(GREP_SKIPS, ' ') : segment);

const readsOnlySegment = ({ text, piped }: Segment) =>
  readOnlyCheck(text).kind === 'readonly' ||
  textStepOf(text, piped) !== null ||
  (/^find\s/.test(text) && !FIND_ACTS.test(text) && !/[$`<>()]/.test(text)) ||
  (piped && XARGS_READS.test(text));

/**
 * 命令里可能是写入目标的文字：去掉整个目录都不进去的搜索选项，再去掉每一段都只读的整条管道（cat .git/HEAD; npm test）。
 * 管道里有一段不是只读的就整条留下（echo .git | xargs rm -rf）；别的段里有变量、反引号时也都留下，
 * 免得前面读到、存下的名字被拿去写（D=.git; rm -rf $D、ls .git; rm -rf $_）。分不了段的原样返回。
 */
function writableText(command: string, shell: CommandShell | undefined): string {
  const parts = segments(command);
  if (!parts) return command;
  const pipelines: Segment[][] = [];
  for (const part of parts) {
    if (part.piped) pipelines.at(-1)!.push(part);
    else pipelines.push([part]);
  }
  const textOf = (line: Segment[]) => line.map((p) => p.text).join(' | ');
  // 整条再判一遍：过滤块里的正则要连着前面的 | 才认得出
  const acting = pipelines.filter((line) => !line.every(readsOnlySegment) && readOnlyCheck(textOf(line), shell).kind !== 'readonly');
  const kept = acting.some((line) => /[$`]/.test(textOf(line))) ? pipelines : acting;
  return kept.map((line) => line.map((p) => withoutSkippedDirs(p.text)).join(' | ')).join(' ; ');
}

/**
 * 一次审批请求有没有直接写受保护的位置：返回给人看的原因，没有返回 null。
 * - 文件改动：任何一个路径在受保护目录里；
 * - 命令：管理别的工作树或引用的 git 命令；或者不是只读查看、却提到了受保护目录里的路径（rm -rf、Remove-Item、node -e fs.rmSync、重定向写入……）。
 * 只读查看（git status / log、Get-Content……）不在这里拦，照旧按盘点规则放行。
 */
export function protectedWriteHit(
  request: {
    kind: 'command' | 'file_change' | 'permissions';
    command?: string | undefined;
    paths?: readonly string[] | undefined;
    cwd?: string | undefined;
    fileSystem?: { write: readonly string[]; unresolvedWrite: readonly string[] } | undefined;
  },
  ctx: ProtectedContext,
): string | null {
  const base = request.cwd ?? ctx.cwd;
  // 先按这次 Run 的工作目录把路径解析成绝对路径再判断（2026-12-01 复核：相对路径 src/notes.md 曾被当成 .git 里的路径）
  const hitOf = (path: string) => {
    const full = absoluteOf(path, base, ctx.resolve);
    const root = ctx.protectedPaths.find((r) => ctx.isInside(r, full));
    return root ? { full, root } : null;
  };
  /**
   * 范围重叠（2026-12-01 Willem 定）：申请的路径在受保护目录里，或者申请的目录覆盖了受保护目录
   * （例如申请写仓库的上级目录、数据目录下的 worktrees、整个盘）。文件改动的 grantRoot、权限扩展的写范围都按这个判断。
   */
  const overlapOf = (path: string) => {
    const inner = hitOf(path);
    if (inner) return `${inner.full}（在 ${inner.root} 里）`;
    const full = absoluteOf(path, base, ctx.resolve);
    const covered = ctx.protectedPaths.find((r) => ctx.isInside(full, r));
    return covered ? `${full}（覆盖了 ${covered}）` : null;
  };
  if (request.kind === 'file_change') {
    for (const path of request.paths ?? []) {
      const hit = overlapOf(path);
      if (hit) return `要直接改受保护的位置 ${hit}`;
    }
    return null;
  }
  if (request.kind === 'permissions') {
    // 权限扩展（Codex 批准后会把请求的写权限授予这一轮）：逐个写路径判断重叠；说不清位置的写范围按可能包含受保护位置处理
    for (const path of request.fileSystem?.write ?? []) {
      const hit = overlapOf(path);
      if (hit) return `要申请写受保护位置的权限 ${hit}`;
    }
    const vague = request.fileSystem?.unresolvedWrite ?? [];
    if (vague.length > 0 && ctx.protectedPaths.length > 0) return `要申请说不清范围的写权限（${vague.slice(0, 3).join('、')}），可能包含同仓库其他工作树或 git 管理目录`;
    return null;
  }
  if (request.kind !== 'command') return null;
  const command = request.command ?? '';
  if (GIT_MANAGE.test(command)) return `要运行管理工作树或引用的 git 命令（${command.slice(0, 120)}）`;
  if (readOnlyCheck(command, ctx.shell).kind === 'readonly') return null;
  for (const path of commandPaths(writableText(command, ctx.shell), request.cwd ?? ctx.cwd, ctx.resolve)) {
    // 2026-12-01 P4-08 F3：hitOf 返回 { full, root }，原因里写受保护目录的路径（以前显示成 [object Object]）
    const hit = hitOf(path);
    if (hit) return `命令要动受保护的位置 ${hit.full}（在 ${hit.root} 里）`;
  }
  return null;
}
