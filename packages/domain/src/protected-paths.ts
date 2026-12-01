import { readOnlyCheck } from './task-grant.js';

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
}

/** 管理别的工作树和引用的 git 命令：删 / 挪 / 修工作树登记、直接改引用、删改分支、清理对象和 reflog。 */
const GIT_MANAGE = new RegExp(
  String.raw`\bgit\b[^;|&\n]*?\s(?:worktree\s+(?:remove|prune|move|repair|lock|unlock)|update-ref|reflog\s+(?:expire|delete)|gc|prune|branch\b[^;|&\n]*\s(?:-[a-zA-Z]*[dDmM][a-zA-Z]*|--delete|--move))\b`,
  'i',
);

/** 命令文本里像路径的片段：带 / 或 \ 的词，或者单独的 .git。引号、分号、括号、逗号、等号都当分隔。 */
const PATH_TOKEN = /[^\s'"`;|&<>(),=]*[\\/][^\s'"`;|&<>(),]*|(?<=^|[\s'"`;|&<>(),=])\.git(?=$|[\s'"`;|&<>(),])/g;
/** MSYS / Git Bash 的盘符路径 `/c/Users/…` → `C:/Users/…`。 */
const msys = (path: string) => path.replace(/^\/([A-Za-z])(?=\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:`);

/** 命令里提到的路径（相对的按 cwd 解析），去掉网址。 */
export function commandPaths(command: string, cwd: string, resolve: (base: string, path: string) => string): string[] {
  return [...command.matchAll(PATH_TOKEN)]
    .map((m) => m[0])
    .filter((token) => token && !token.includes('://') && !/^-/.test(token))
    .map((token) => resolve(cwd, msys(token)));
}

/**
 * 一次审批请求有没有直接写受保护的位置：返回给人看的原因，没有返回 null。
 * - 文件改动：任何一个路径在受保护目录里；
 * - 命令：管理别的工作树或引用的 git 命令；或者不是只读查看、却提到了受保护目录里的路径（rm -rf、Remove-Item、node -e fs.rmSync、重定向写入……）。
 * 只读查看（git status / log、Get-Content……）不在这里拦，照旧按盘点规则放行。
 */
export function protectedWriteHit(
  request: { kind: 'command' | 'file_change' | 'permissions'; command?: string | undefined; paths?: readonly string[] | undefined; cwd?: string | undefined },
  ctx: ProtectedContext,
): string | null {
  const hitOf = (path: string) => ctx.protectedPaths.find((root) => ctx.isInside(root, path));
  if (request.kind === 'file_change') {
    for (const path of request.paths ?? []) {
      const root = hitOf(path);
      if (root) return `要直接改受保护的位置 ${path}（在 ${root} 里）`;
    }
    return null;
  }
  if (request.kind !== 'command') return null;
  const command = request.command ?? '';
  if (GIT_MANAGE.test(command)) return `要运行管理工作树或引用的 git 命令（${command.slice(0, 120)}）`;
  if (readOnlyCheck(command).kind === 'readonly') return null;
  for (const path of commandPaths(command, request.cwd ?? ctx.cwd, ctx.resolve)) {
    const root = hitOf(path);
    if (root) return `命令要动受保护的位置 ${path}（在 ${root} 里）`;
  }
  return null;
}
