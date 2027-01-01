import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { AgentRole, errorKindOf, REMOTE_CHANGE_PURPOSE, runtimeErrorKind } from '@paldock/contracts';
import type {
  CheckCommand,
  McpServerSpec,
  Executor,
  WorkspaceAccess,
  ApprovalDecision,
  ApprovalKind,
  ApprovalRecord,
  EphemeralEvent,
  GrantOp,
  ProjectGrant,
  NewRunResult,
  PersistentEvent,
  RunRecord,
  DispatchKind,
  DispatchRecord,
  DispatchOrigin,
  RunStatus,
  ReceiptWaitingFor,
  RuntimeQuestion,
  ToolActivityKind,
  RuntimeAdapter,
  RuntimeApprovalDecision,
  RuntimeApprovalRequest,
  RuntimeWrite,
  RuntimeEvent,
  RuntimeRun,
  SteerAck,
  StorePort,
  SubtaskRecord,
  SubtaskStatus,
  TaskGrantScope,
  TaskRecord,
  TurnCheck,
  OldRunLock,
  RunEndCode,
  RunExitTree,
  RuntimeErrorKind,
  LeftoverProcess,
} from '@paldock/contracts';
import {
  REASON,
  ReasonError,
  runtimeLabel,
  checkCapability,
  deriveScope,
  grantEnforcementOf,
  grantOpFor,
  grantContent,
  grantPurpose,
  listOf,
  requestContent,
  elevatesBehind,
  gitAskContent,
  gitAskOf,
  remoteChangeContent,
  hasUpload,
  launchTarget,
  routeByGrant,
  scopeBrief,
  DELEGATE_SHOWN_MAX,
  READONLY_DELEGATE_MAX,
  REASON_MARK,
  cdTarget,
  checksAsTests,
  unwrapShell,
  lookStepOf,
  lookSteps,
  plainEncoded,
  printedCredentials,
  readsWithGit,
  withoutHarmlessVars,
  withoutNullOutput,
  environmentCalls,
  isGitBashSwitch,
  isNetworkPath,
  networkNote,
  plainPatterns,
  singleSlashed,
  plainPowershell,
  CD_WORD,
  userOnly,
  changesSettings,
  SETTINGS_NOTE,
  withoutBackticks,
  type UserOnly,
  withoutTail,
  testShape,
  segments,
  visibleLine,
  tightenScope,
  scopeFingerprint,
  isAutoApproved, isGitWrite, outOfScope, readonlyDelegateBlock, delegableForm, delegableShape, type ShapeStep, testCommandOf, P1_DEFAULTS,
  commandWords,
  protectedWriteHit,
  quotaSaid,
  readOnlyCheck,
  readOnlyPaths,
  remoteChangeOf,
  REMOTE_CHANGE_TEXT,
  routeRead,
  runMachine,
  subtaskMachine,
  taskKey,
  toLf,
  type OperationKind,
  type ReadRoute,
  type ReceiptActivity,
  type WorkProgress,
} from '@paldock/domain';
import { describe, fileKey, isInsideReal, longPath, realOrNearest, relativeReal } from '@paldock/platform';
import { contentDigest } from './attribution.js';
import type { GitOpsService } from './git-ops.js';
import type { OldRuns, StillThere } from './old-runs.js';
import { runCheck } from './check-runner.js';
import {
  addWorktree,
  branchAndHead,
  branchCommit,
  changedFiles,
  commitStaged,
  git,
  gitDirOf,
  headCommit,
  indexTree,
  protectedPathsOf,
  readHeadRef,
  registeredWorktrees,
  snapshotTree,
  treeDiffStat,
  stageAndDiffStat,
  treeChangedFiles,
  workingDiffStat,
} from './git.js';
import { isSolo, accessOf, modeOf, runPolicy, worksInProject, type RunPolicy } from './project-policy.js';
import { redact } from './redact.js';

/** 执行器的审批请求里给人看的文字先脱敏（说明、命令原文、细节、执行器自述）。 */
function redactRequest(request: RuntimeApprovalRequest): RuntimeApprovalRequest {
  return {
    ...request,
    summary: redact(request.summary),
    ...(request.command !== undefined ? { command: redact(request.command) } : {}),
    ...(request.detail !== undefined ? { detail: redact(request.detail) } : {}),
    ...(request.reason !== undefined ? { reason: redact(request.reason) } : {}),
  };
}
import { operationOf, riskOf } from './risk.js';
import type { McpGateway } from './mcp-gateway.js';
import { MEMORY_LATE, MEMORY_WAIT_MS, type MemoryService } from './memory-service.js';
import { CORRECTION_PROMPT, continuedPrompt, HOSTED_HINT, roleTurnPrompt, workBrief } from './prompts.js';
import { instructionsFor } from './role-prompts.js';
import { RoleSessionPool, type RoleSessionLease } from './role-sessions.js';
import { nodeOf } from './task-graph-scheduler.js';
import { READONLY_CHANGED } from './team-timeline.js';
import { coordinatorMember, memberOfDispatch } from './members.js';
import { moveSubtask, settleTask } from './transitions.js';
import { errorText as sharedErrorText, waitAtMost } from './util.js';
import { landingSession } from './landing-session.js';
import { bringsOutsideWords } from './outside-words.js';
import { firstSnapshot, realProcessOps, rootStartedAt, verifyAndKill, type ProcessOps } from './exit-check.js';
import { HOST_SOURCE } from './stop-service.js';
import { credentialRead, envNames, holdsCredentials, isEnvFile, remoteLook, toolRead, withoutExcludes } from './credential-reads.js';
import { isSensitiveFor, SENSITIVE_GIT } from './sensitive-path.js';
import { deletesCredentials, deletesRoot, existingCredential, overwritesCredentials } from './deletes.js';
import { configSha256, fileState, inPackageDirs, lookAtScripts, scriptFinder, scriptsChanged, statOf, usedFiles, usedScripts, type ScriptLook } from './script-check.js';
import { claimMismatch, MISMATCH_SOURCE } from './claim-check.js';
import { isPersonalSpace } from './personal-space.js';
import { nodeTitle } from './task-graph-scheduler.js';
import { repeatedChange, unclearChangesNote } from './repeated-changes.js';
import { coordinatorEvalOn } from './coordinator-eval.js';
import { coordinatorReadOnly } from './coordinator-readonly.js';
import { dirsFrom, windowsWords, plainNames } from './windows-words.js';
import { expandGlobs, expandLooks, followsLinks, globsHit, strayOperand, strayTargets } from './glob-words.js';

/**
 * 只读角色（调研、审阅）的 Claude 命令里，不是宿主判定只读、也不是跑测试的那些怎么处理（Willem 2026-12-04 09:46Z 选定「按授权走」，默认生效，不跟评估开关）：
 * grant = 按项目授权走（命令当改文件算；能代批的交协调助手，否则问你；审阅没有任务授权，一律问你）；ask_user = 一律问你。
 */
const READONLY_ROLE_OTHER_COMMANDS: 'grant' | 'ask_user' = 'grant';

/** 单人模式里这一轮启动的进程随这一轮结束被结束时，宿主在对话里说的一句（AU-14，监督线程选 B）。 */
export const SOLO_LEFTOVER_HINT = '这一轮启动的进程随这一轮结束被结束了；要一直运行，请在项目设置里改用团队模式，由 PalDock 托管';

/**
 * 跑测试的命令（testCommandOf），带 cd 的要 cd 到这一轮自己的工作目录 own 之内（按真实路径，相对路径从 base 算）才算
 * （2026-12-10 第四次探针之后放宽，开关外面的宿主规则：审阅那一轮 `cd 项目目录 && npm run test:report; echo EXIT=$?` 问了你）。
 */
function runsTestsIn(command: string, own: string, base: string): boolean {
  const shape = testCommandOf(command);
  if (!shape) return false;
  if (shape.cd === null) return true;
  // 目录要存在：isInsideReal 对不存在的路径按最近的存在的上级算，目录都不存在时问一下
  const target = resolve(base, shape.cd);
  return !!statOf(target)?.isDirectory() && isInsideReal(own, target);
}

/** 宿主判断时换过几个字的命令（去掉排除的名字、把看远端地址换成只列名字）：original 是要执行的原文，给人和席位看的都是它；script 是 Codex 套在 shell 外壳里的那一段；readsOutside 是每一段都认得是查看、只是看的在项目外；asWrite 是换了读法才认出是查看的，只读的轮次照旧按改文件问；printsCredentials 是会打印名字像凭据的变量（按脱敏之前的原文看，脱敏会把 ${API_KEY:…} 冒号后面换掉）。 */
type Judged = RuntimeApprovalRequest & { original?: string; slashed?: string; script?: string; readsOutside?: true; asWrite?: true; printsCredentials?: true; userOnly?: UserOnly; decoded?: string };
const originalOf = (request: Judged): string => request.original ?? request.command ?? '';
const judgedAs = (request: Judged, command: string): Judged => (command === request.command ? request : { ...request, command, original: originalOf(request) });
/** 去掉路径开头多写的斜杠、拆开连着写的选项和路径以前是另一种读法的（slashed）：两种读法都符合才算。 */
const bothReadings = (request: Judged, test: (request: Judged) => boolean): boolean => {
  const { slashed, ...one } = request;
  return test(one) && (slashed === undefined || test({ ...one, command: slashed }));
};

/** 整条命令一行就能给席位看全：没有换行和看不见的字符，也不超长（席位看到的和要执行的是同一段文字）。 */
const readableWhole = (request: Judged) => {
  const whole = originalOf(request);
  return !!whole && !whole.includes(REASON_MARK.trim()) && request.detail === whole && whole.length <= READONLY_DELEGATE_MAX && visibleLine(whole) === whole;
};

/** 管道里顺手另存一份：tee 只接空设备、Tee-Object 存进变量的不算写。 */
const WRITES_COPY = /(?:^|[;|&(]|\s)\s*(?:tee(?:\.exe)?\s+(?!\/dev\/null(?:\s|$))|Tee-Object(?=\s)(?!\s+-Variable\b))/i;
/** 接到空设备的重定向。 */
const NULL_REDIRECT = /(^|[\s;&|(])(?:[012&]?>>?|0?<)[ \t]*\/dev\/null(?=[\s;&|)]|$)/g;
/** 常用的开发工具带着 .exe 写，不算「在沙箱外启动一个程序」。 */
const DEV_TOOL = /^(?:node|npm|npx|pnpm|yarn|bun|deno|python[\d.]*|py|git|tsc|cargo|go|dotnet|java|make|cmake|rg|powershell|pwsh|cmd|bash|sh)\.exe$/i;
/** 不给看远端地址时的说明：为什么没有执行，哪个目录的结果是什么。 */
function remoteNote(look: { redacted: string; dir: string; others: string[] }, root: string): string {
  const name = (path: string) => relative(root, path).replace(/\\/g, '/') || '项目根目录';
  const why =
    look.others.length > 0
      ? `不确定你的 Shell 现在停在哪个仓库，而项目里另有仓库的远端地址带着凭据（${[...new Set(look.others.map((f) => name(dirname(dirname(f)))))].slice(0, 5).join('、')}），这条命令没有执行。`
      : '远端地址里带着凭据，这条命令没有执行。';
  return `${why}\n${name(look.dir)}的远端${look.redacted ? `（去掉凭据后）：\n${look.redacted}` : '：这个目录的仓库没有配置远端。'}\n去掉看远端地址的那一段，再运行其余部分。`;
}

/** 命令里带着要启动的程序（.exe、.app）：第一次在沙箱外启动由用户决定。 */
const startsProgram = (command: string) => (command.match(/"[^"]+\.(?:exe|app)"|'[^']+\.(?:exe|app)'|[^\s'"=]+\.(?:exe|app)(?![\w.])/gi) ?? []).some((p) => !DEV_TOOL.test(basename(p.replace(/["']/g, '').replace(/\\/g, '/'))));
/** 参数就是代码、或者就是要运行什么的程序：换了参数是另一件事（2026-12-31 审查第 27 条）。 */
const RUNS_ARGUMENTS = /^(?:node|npm|npx|pnpm|yarn|bun|bunx|deno|electron|tsx|python[\d.]*w?|pyw?|ruby|perl|php[\d.]*|lua[\d.]*|java|javaw|dotnet|go|cargo|git|make|cmake|msbuild|powershell|pwsh|cmd|bash|sh|zsh|dash|busybox|wsl|wscript|cscript|mshta|rundll32|regsvr32|env|conhost)\.exe$/i;
/**
 * 同一个程序换参数算同范围，只限整条命令就是启动这个项目里自己的一个程序（做出来的 .exe、.app）；解释器、依赖目录里的、项目外的、
 * 脚本文件（.bat、.cmd、.ps1），和别的命令写在一起、当参数带着的，都按整条命令记。
 */
function launchScope(command: string, own: string, cwd: string): string {
  const target = launchTarget(command);
  const line = command.trim().replace(/^&\s*(?!&)/, '');
  if (!/\.(?:exe|app)$/i.test(target) || RUNS_ARGUMENTS.test(basename(target.replace(/\\/g, '/'))) || /(?:^|[\\/])(?:node_modules|\.venv|venv)[\\/]/i.test(target)) return command;
  const path = resolve(cwd, target);
  if (!statOf(path) || !isInsideReal(own, path)) return command;
  return segments(line)?.length === 1 && line.replace(/^["']/, '').startsWith(target) ? target : command;
}

/** 换个写法席位就能看全的：太长、有换行。带看不见的字符的不算，那种直接问用户。 */
const manyLines = (request: RuntimeApprovalRequest) => (request.command?.length ?? 0) > READONLY_DELEGATE_MAX || /[\r\n]/.test(request.command?.trim() ?? '');

/** 不知道执行器现在在哪个目录时也放心的只读段：不带文件操作数。只对 lookSteps 已经判成只读的段问这一句，自己不放行任何东西（git diff --output=x 单看也对得上，靠 lookSteps 挡）。 */
const NO_OPERANDS =
  /^(?:ls|pwd|echo\b(?:\$\?|[^*?$])*|git(?:\s+--no-pager)?\s+(?:status|diff|log|branch)(?:\s+-[\w-]+(?:=\w+)?)*|(?:head|tail|wc)(?:\s+-\w+(?:\s+\d+)?)*|Select-Object(?:\s+-(?:First|Last|Skip)\s+\d+)+|Measure-Object(?:\s+-\w+)*)$/i;

/**
 * 跑测试、只看东西的组合命令（lookSteps，2026-12-31 基线第 6、7 格 npm test 2>&1 | tail -50）：从 base 起按顺序走，cd 的目录、文件操作数、
 * 搜索的位置、只读段碰到的路径（通配符按现在匹配到的文件）都要在 own 里、不敏感。不成立返回 null；成立时 tests 是有没有跑测试，
 * sure 是目录说不说得准。执行器没说现在在哪（cwd 为空）时：Claude 的 Shell 只会停在项目里（出去了会自己退回来），
 * 所以项目根下就有的相对路径算说得准；找不到的说不准，由调用方交代批。roots 是看的东西要在哪些目录里，缺省只有 own。
 */
interface SafeSteps {
  tests: boolean;
  sure: boolean;
}
function safeSteps(command: string, own: string, cwd: string | undefined, shell: RuntimeApprovalRequest['shell'], sensitive: (path: string) => boolean, hint: string = own, roots: readonly string[] = [own]): SafeSteps | null {
  const anywhere = roots.length > 1 || roots[0] !== own;
  const steps = lookSteps(command, anywhere) ?? lookSteps(expandLooks(command, cwd ?? hint, shell !== 'posix') ?? '', anywhere);
  if (!steps) return null;
  const inside = (path: string) => roots.some((root) => isInsideReal(root, path));
  let dir = cwd ?? hint;
  let known = cwd !== undefined;
  let sure = true;
  for (const step of steps) {
    if (step.kind === 'cd') {
      known ||= isAbsolute(step.dir);
      dir = resolve(dir, step.dir);
      if (!statOf(dir)?.isDirectory() || !inside(dir)) return null;
    } else if (step.kind === 'text') {
      if (!known && step.files.some((f) => !existsSync(resolve(dir, f)))) {
        if (step.files.some((f) => isAbsolute(f) || PARENT_DIR.test(f) || sensitive(resolve(dir, f)))) return null;
        sure = false;
      } else if (!step.files.every((f) => existsSync(resolve(dir, f)) && inside(resolve(dir, f)) && !sensitive(resolve(dir, f)))) return null;
    } else if (step.kind === 'search') {
      if (step.paths.some((p) => !inside(resolve(dir, p)) || sensitive(resolve(dir, p)) || (!known && PARENT_DIR.test(p)))) return null;
      if (!known && step.paths.some((p) => !existsSync(resolve(dir, p)))) sure = false;
    } else if (step.kind === 'readonly' && CHECK_IGNORE.test(step.text)) {
      // 只问这些名字忽略没忽略，不读内容：名字敏感也行，要在项目里
      if (!commandWords(step.text, dir, homedir(), resolve).every(inside)) return null;
    } else if (step.kind === 'readonly' && !NO_OPERANDS.test(step.text)) {
      sure &&= known || /^git\s/.test(step.text) || operandsExist(step.text, dir);
      // -Filter、-Include 的值是给 cmdlet 自己筛的，Shell 不展开：不看它，按整个目录判
      const text = expandGlobs(shell === 'posix' ? step.text : step.text.replace(/(?<=\s)-(?:Filter|Include|Exclude)\s+(?:"[^"]*"|'[^']*'|[^\s"']+)/gi, ''), dir, { dots: shell !== 'posix' });
      if (text === null || !coordinatorReadOnly(text, { cwd: dir, roots, shell, sensitive })) return null;
    }
  }
  return { tests: steps.some((s) => s.kind === 'test'), sure };
}

const CHECK_IGNORE = /^git\s+(?:--no-pager\s+)?check-ignore\s[^$`<>*?[]*$/;
/** 会读文件内容的递归搜索工具。 */
const SEARCHES_TEXT = /(?<![\w.-])(?:[ef]?grep|rg|ag|ack|findstr|Select-String|sls)(?![\w-])/i;
const PARENT_DIR = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
/**
 * 一条放行、批准的命令跑完，Claude 的 Shell 大概停在哪：写明的 cd 按顺序走，走到项目外的也跟着记（之后按在项目外判）；Claude Code 自己退回项目目录时
 * 会在结果里说，那时再改回来（approval_result 的 shellReset）。认不出的写法（cd -、变量、子 shell、后台）、不存在的目录当在项目根目录。只当线索用，找不到文件时照旧交代批。
 * lost：有认不出的 cd，之后又没有写明绝对路径的 cd，不能当真（跑哪一份 package.json 的脚本要按最严的算，见 lookAtScripts）。
 */
interface ShellAt {
  dir: string;
  lost: boolean;
}
function nextShellDir(command: string, { dir, lost }: ShellAt, own: string): ShellAt {
  if (!/(?<![\w-])(?:cd|chdir|pushd|popd|sl|Set-Location)(?![\w-])/i.test(command)) return { dir, lost };
  const parts = segments(command);
  if (!parts) return { dir: own, lost: true };
  let at = dir;
  for (const { text } of parts) {
    const to = cdTarget(text);
    if (to !== null) {
      at = resolve(at, to);
      if (isAbsolute(to)) lost = false;
    } else if (CD_WORD.test(text)) [at, lost] = [own, true];
  }
  return { dir: statOf(at)?.isDirectory() ? at : own, lost };
}

/** 一段里不是选项、数字、通配符的词，都是 dir 下现在就有的东西（通配符另外按现在匹配到的展开）。 */
const operandsExist = (text: string, dir: string): boolean =>
  (text.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? []).slice(1).every((w) => /^-|^\d+$|[*?]/.test(w) || existsSync(resolve(dir, w.replace(/["']/g, ''))));

/**
 * 决定 83 的形状（delegableShape）在自己的目录 own 里成立：从 base 起按顺序走，cd 的目录要真实存在、在 own 之内（之后从它算），
 * 脚本文件、文本工具的文件操作数（决定 84）要真实存在、是文件、真实路径在 own 之内（符号链接指到外面的不算）；有一步不成立返回 false（问你）。
 */
function shapeInOwnDir(steps: ShapeStep[], own: string, base: string): boolean {
  let dir = base;
  const back: string[] = [];
  const fileInside = (path: string) => {
    const target = resolve(dir, path);
    return !!statOf(target)?.isFile() && isInsideReal(own, target);
  };
  for (const step of steps) {
    if (step.kind === 'script' && !fileInside(step.path)) return false;
    if (step.kind === 'text' && !step.files.every(fileInside)) return false;
    if (step.kind === 'search' && !step.paths.every((p) => isInsideReal(own, resolve(dir, p)))) return false;
    if (step.kind === 'open') back.push(dir);
    if (step.kind === 'close') dir = back.pop() ?? base;
    if (step.kind !== 'cd') continue;
    const target = resolve(dir, step.dir);
    if (!statOf(target)?.isDirectory() || !isInsideReal(own, target)) return false;
    dir = target;
  }
  return true;
}

/** 只读的请求：只读工具（带读路径），或每一句都只读的命令（AU-16 个人空间用）。 */
function readsOnly(request: RuntimeApprovalRequest): boolean {
  // 读工具的请求：只带要读的路径，没有命令、要改的文件、写入范围（收紧：混着写的不算只读）
  const writesNothing = !request.command && !request.paths?.length && !request.writes?.length && !request.fileSystem?.write.length && !request.fileSystem?.unresolvedWrite.length;
  if (request.readPaths?.length && writesNothing) return true;
  return request.kind === 'command' && readOnlyCheck(request.command ?? '', request.shell).kind === 'readonly';
}

/**
 * 这一轮结束时还活着的进程里，哪些是执行器启动、将随它被结束的（AU-14）。排除：根进程；MCP 桥和它的子进程；
 * 桥的祖先（就是执行器自己的进程链，例如 cmd → node → codex.exe）；Windows 的控制台宿主 conhost.exe。
 * 只有进程名可看：用户自己配的其他 MCP 服务器也会被算进来（findings 记了）；没有桥时执行器链也分不出来。
 */
export function leftoverOf(members: RunExitTree['members'], root: number, bridges: ReadonlySet<number>): LeftoverProcess[] {
  const parent = new Map(members.map((m) => [m.pid, m.ppid]));
  const chain = (pid: number): number[] => {
    const up: number[] = [];
    for (let cur: number | undefined = pid; cur !== undefined && up.length < 64; cur = parent.get(cur)) up.push(cur);
    return up;
  };
  const executor = new Set([root, ...[...bridges].flatMap((b) => chain(b).slice(1))]);
  return members
    .filter((m) => !executor.has(m.pid) && !/^conhost\.exe$/i.test(m.name) && !chain(m.pid).some((p) => bridges.has(p)))
    .map(({ pid, name, startedAt }) => ({ pid, name, startedAt }));
}

export type Limits = typeof P1_DEFAULTS;

export interface SupervisorDeps {
  store: StorePort;
  /**
   * 各执行器的适配器，按名字（codex、claude）索引。子任务按角色在项目里的执行器选用（项目覆盖优先），
   * 启动前做能力检查；只有一个适配器时（测试、离线模拟）所有角色都用它，不做检查。
   */
  runtimes: Readonly<Record<string, RuntimeAdapter>>;
  /** MCP 桥：每次 Run 签发一次性令牌并把桥作为这次会话的 MCP 服务器注入；缺省时不注入（测试）。 */
  mcp?: { gateway: McpGateway; server(token: string): McpServerSpec };
  /** 角色会话轮换阈值（测试里调小）；缺省按 P3_DEFAULTS。 */
  roleSessionLimits?: { roleSessionMaxTurns: number; roleSessionMaxTokens: number };
  dataRoot: string;
  publish(events: PersistentEvent[]): void;
  publishEphemeral(event: EphemeralEvent): void;
  log(message: string): void;
  limits?: Partial<Limits>;
  /** 提交 / 推送 / 合并卡片（暂存区保护在 Run 结束时提出「保留 / 恢复」卡片）；缺省时只暂停、不出卡片（测试）。 */
  gitOps?: () => GitOpsService | undefined;
  /** 非敏感的项目外只读交给协调助手判断（2026-11-26 已定）；缺省时都交给你。 */
  coordinatorApprovals?: boolean;
  /**
   * 专业助手要问你（AskUserQuestion，2026-11-27 实测）：转到提出这个任务的对话，当作待答问题（不是审批）。
   * 返回 false 表示没有可以问你的对话，执行器按最稳妥的理解继续。缺省时一律答不了。
   */
  askUser?: (input: { runId: string; nativeRequestId: string; text: string }) => boolean;
  /** 列进程、结束单个进程（P4-21 补强，测试替换成构造的进程表）；缺省用 platform 的实现。 */
  processes?: ProcessOps;
  /** 执行器回报插话走到哪一步（AU-09）：交给投递服务记到 mentions 上。 */
  onSteerStatus?: (runId: string, mentionId: string, status: 'read' | 'handled' | 'unknown') => void;
  /**
   * 开工时要带上的话（AU-09 3b：排着的 @ 在这一轮的开头交给它）：Run 建好、起执行器之前问一次，返回的文字接在这一轮的说明后面。
   * 投递服务在这里把那几条记成「发送中」并指向这次 Run。
   */
  startNotes?: (run: RunRecord) => string | undefined;
  /** 项目记忆（P5-12）：成员那一轮的「项目背景」按任务目标查；缺省时背景照旧「无」。 */
  memory?: () => Pick<MemoryService, 'background'> | undefined;
  /** 等项目背景最多等多久（缺省 MEMORY_WAIT_MS；测试里调小）。 */
  memoryWaitMs?: number;
  /** 答复轮正常结束：最后的回复交给投递服务，记进任务群（AU-09 3b）。 */
  onReplyFinished?: (runId: string, finalMessage: string | null) => void;
  /** 这一步的 Run 让出来了（收尾做完、不在跑了）：投递服务把这一步排着的 @ 再走一次。 */
  onRunReleased?: (subtaskId: string) => void;
  /** 这一步从头开工的整份提示词（调度器的 promptFor）：打断时还没有原生会话、续不上换了新会话时用；缺省时只有纠偏说明（测试）。 */
  fullPrompt?: (subtask: SubtaskRecord) => string;
  /** 没退干净的执行器锁着的目录和步骤（P6-03）：排队等；叫停后核实不了的也锁上。缺省时没有锁（测试）。 */
  oldRuns?: Pick<OldRuns, 'lockOn' | 'lockOfStep' | 'hold' | 'settle' | 'goOnNote'>;
  /** PalDock 的版本，记在每次 Run 的快照上（P6-14）；缺省时不记（测试）。 */
  appVersion?: string;
}

/** 这一步正在跑的 Run（AU-09 投递时选插话方式）。 */
export interface LiveRunInfo {
  runId: string;
  memberId: string | null;
  runtime: string;
  purpose: RunRecord['purpose'];
  /** 执行器开好了、没在停。 */
  ready: boolean;
}

/** 一次 Run 的提示词与原生会话：续做或退回重做时沿用 thread，重新开始时不带。 */
export interface RunPlan {
  prompt: string;
  /** 角色说明：只在新建原生会话时发（见 RunStartRequest.instructions）。 */
  instructions?: string;
  threadId?: string;
  /** 提示词只写了接着做什么，这一步的目标在 threadId 那个会话里：实际用的不是那个会话时，宿主在前面补上整份节点提示词。 */
  continues?: boolean;
  resumesRunId?: string;
  /**
   * 审阅 Run：在给定的审阅会话里以审阅角色运行，不改子任务状态（子任务停在 review），不收集证据；
   * 结论由审阅助手经 MCP 交，闸门在 Run 结束后处理。
   */
  review?: { sessionId: string; role: AgentRole };
  /**
   * 开工会那一轮（AU-13，和 review 一起给，role 是成员的角色）：宿主按只读起、执行器来的审批一律拒绝、不问你，
   * 不改节点状态、不记派工、不占尝试次数，工作目录是节点已有的工作目录（还没有就用项目目录，不提前建 worktree）。
   */
  kickoff?: true;
  /**
   * 答复轮（AU-09 3b，和 review 一起给，role 是成员的角色）：成员这一步没有在跑、也不会自己开工时，续用它的角色会话起一轮只读的答复。
   * 只读由宿主定（命令按只读角色的规则，改文件一律拒绝），不改节点状态、不记派工、不占尝试次数；工作目录同开工会。
   */
  reply?: true;
  /** 宿主强制只读（「交给助手看看」那一轮，审 2b9b2f7 K6）：不管角色的隔离方式，和选「只读」时一样，也不占项目目录。 */
  readOnly?: true;
  /**
   * 对话里的这一轮不是用户本人说话开的（openedByOther 给的那一句）：卡片写明来源，席位只判宿主认得的查看和跑测试，别的直接问用户。
   * 单人助手能改文件的，从只读起步：看和跑测试照常，要改文件、会写的命令一律问用户；项目目录照常占用（用户批了就真的会写）。
   */
  openedBy?: string;
  /** 谁派的（P4-19 派工记录）；缺省按场景推断：审阅和计划节点的返工是闸门，计划节点是协调助手，其余是你。 */
  origin?: DispatchOrigin;
  /** 协调助手的进度唤醒（P4-19）：这一轮的回复不写进主对话，要告诉你时它调 notify_user。 */
  quiet?: boolean;
  /** 协调助手 / 代批席位的这一轮为什么被唤醒（触发方式和摘要），记进运行快照（AU-03）。 */
  wake?: string;
  /** 不经派工的回合挂哪个任务群成员（AU-04：代批席位的回合挂那个任务的协调助手）。 */
  memberId?: string;
  /** 这次派工的记录（监管器入队时填）：Run 起来后补上 Run ID。 */
  dispatchId?: string;
}

/** 正在执行的 Run：内存里只放控制所需的东西，事实都在库里。 */
interface LiveRun {
  run: RunRecord;
  subtask: SubtaskRecord;
  /** 启动时读一次；检查命令等在 Run 期间不变。 */
  task: TaskRecord;
  /** 这次 Run 的角色：工作 Run 是子任务的角色，审阅 Run 是审阅助手。 */
  role: string;
  /**
   * work：子任务的工作 Run；review：审阅 Run（子任务停在 review）；conversation：协调助手主会话的 Run
   * （对话任务的子任务一直是草稿，工作目录是项目根目录，不收集证据）。后两种都不改子任务和任务的状态。
   */
  mode: 'work' | 'review' | 'conversation';
  /** 开工会那一轮（mode 是 review，见 RunPlan.kickoff）。 */
  kickoff: boolean;
  /** 答复轮（mode 是 review，见 RunPlan.reply）。 */
  reply: boolean;
  /** 这次 Run 有过流式输出（没有时把最终回复记成一条消息）。 */
  spoke: boolean;
  /** 最近一条宿主事件（AU-15 回执卡片写「最近在：…」用，只在内存里）。 */
  activity?: { atMs: number; kind: ReceiptActivity };
  /** 正在跑的一条命令（执行器报了开始、还没报结束）：开始时间、最近一次有输出的时间（4.7 第 2 条，只在内存里）。 */
  command?: { sinceMs: number; outputMs: number | null } | undefined;
  /** 给模型服务的请求没成、执行器在自己重试（P6-14，只在内存里）；又有回应了就清掉。 */
  retry?: NonNullable<WorkProgress['retry']> | undefined;
  /** 执行器在问你（AskUserQuestion 已转到对话里、还没答）：从什么时候起（4.7 第 2 条）。 */
  askingSinceMs?: number | undefined;
  /** 这一轮用过 PalDock 工具以外的工具（读文件、跑命令、联网……）或请过批，怎么算见 outside-words.ts：只在内存里，P5 待办「只认你本人」那条判用。 */
  usedOtherTools?: true;
  /** 执行器开了这一轮（离开 starting）的时间：回执的「已用多久」从这里算，不含启动（AU-15）。 */
  runningAtMs?: number;
  worktree: string | undefined;
  /** 同一个目录，写成短文件名（C:\Users\RUNNER~1）的换成了真名：审批里的路径都按这一种写法比。 */
  ownDir?: string;
  handle: RuntimeRun | undefined;
  /** 拿到 handle 之前就要回复的审批（事件可能先于 start() 的返回值送达），拿到后补发。 */
  pendingReplies: [string, RuntimeApprovalDecision, string?][];
  /** Claude 的 Shell 现在大概停在哪（按放行过的 cd 记）；只用来找文件，不当成确定的目录。 */
  shellDir: string | undefined;
  /** 有过认不出的 cd，shellDir 不能当真（见 nextShellDir）。 */
  shellLost: boolean;
  /** 来问过、还没答复的 Shell 命令（请求号 → 命令）：放行后据此记目录。 */
  shellAsks: Map<string, string>;
  /** 这一轮因为会读到凭据挡回去的次数（按命令或文件记），第二次就问你，不来回挡。 */
  credentialHints: Map<string, number>;
  /** 这一轮里已经让它拆过一次太长、带换行的请求（见 askToSplit）。 */
  splitAsked: boolean;
  /** 这一轮里已经告诉过它只读的角色不装依赖。 */
  installNoted: boolean;
  /** 这一轮不是用户本人说话开的：写在审批卡上的那一句。 */
  openedBy?: string;
  /** 设置里本来能改文件、这一轮从只读起步的：改文件不直接拒绝，问用户。 */
  writesByCard?: boolean;
  /** approvalId → 执行器请求 ID；回复时原样带回。 */
  approvals: Map<string, string>;
  output: string;
  flushTimer: NodeJS.Timeout | undefined;
  cancelRequested: boolean;
  /** 叫停时记下的结束原因；没给就是叫停。 */
  stopCode?: RunEndCode;
  /** 打断并纠偏（AU-09 第 6 条）：和叫停一样停这一轮、核实退出，但不取消这一步；核实退出后续用原会话开新一轮。 */
  correcting?: true;
  /** 执行器根进程的创建时间（启动后马上采集，身份 = PID + 创建时间）。 */
  rootIdentity?: Promise<string | null>;
  /** 叫停时、发中断前拍的第一份进程快照（P4-21 补强）。 */
  exitSnapshot?: Promise<RunExitTree>;
  /** 拍那份快照时，开始列进程的时刻（ISO）。 */
  exitSeenAt?: string;
  check: AbortController;
  /** 待审批的写文件请求带的内容（批准后记成写入证据）。 */
  writeRequests: Map<string, RuntimeWrite[]>;
  /** 观察到的、写到工作目录以外的路径（P4-20）：交付里写明「实际写到了哪里」。 */
  outsideWrites?: string[];
  /** 改文件审批要写的路径（AU-06）：执行器报告的写入把这些都写到了，这条审批才记成功。 */
  fileApprovals?: Map<string, { keys: string[]; paths: readonly string[] }>;
  /** 执行器请求 ID → 审批 ID：执行器回报命令 / 工具结果时对回审批（AU-06）。 */
  askedBy?: Map<string, string>;
  /** 这一轮执行器报告写过的路径（改文件审批对结果用，按 pathKey 归一）。 */
  written?: Set<string>;
  /** 计划节点和审阅的 Run 占用的角色会话（P1 / P2 单子任务和协调助手没有）。 */
  lease: RoleSessionLease | undefined;
  /** 项目设置算出的隔离方式和审批严格度（2026-11-26 已定，项目级助手设置）。 */
  policy: RunPolicy;
  /** 这次 Run 在项目目录里干活（同一项目同一时刻只有一个）。 */
  inProject: boolean;
  /** 在项目目录里干活时，开始时的工作区快照（tree）和分支、HEAD；结束快照记下后清掉 startTree 以外的部分。 */
  snapshot: { startTree: string; branch: string | null; head: string; ended: boolean; index: string } | undefined;
  /** 只读角色这一轮开始时工作区的快照（决定 83 的兜底对比，评估开关后面；没有 snapshot 的工作树方式才拍，见 watchReadonly）。 */
  readonlyBaseline?: string | undefined;
  /** 分支保护：开始时 HEAD 的内容（`ref: refs/heads/x`）、git 目录、停止监视的函数；检测到切换后为真。 */
  guard: { headRef: string; gitDir: string; stop: () => void; tripped: boolean } | undefined;
  /** 审批合并展示：这次 Run 当前这一组的编号和开始时间。 */
  approvalGroup: { id: string; at: number } | undefined;
  /** 代批席位那一轮（2026-12-31 Willem 补充三）：固定只读、不占项目目录、自己不能再申请任何批准。 */
  seat: boolean;
  /** 交给代批席位的审批 → 交出去那一刻的样子；席位的决定生效前要一样（见 staleDelegation）。 */
  delegated: Map<string, { request: RuntimeApprovalRequest; state: string }>;
  /** 这次 Run 的任务授权范围（P4-14 记录、P4-15 按它放行）；对话 Run 和审阅 Run 没有。 */
  grant?: TaskGrantScope;
  /** 进度唤醒的协调回合（P4-19）：输出不写进主对话。 */
  quiet?: boolean;
}

/** 宿主传给执行器的环境变量的值（和 childEnv 用同一份来源）；写法只差大小写的也算。 */
const envValue = (name: string): string | undefined => process.env[name] ?? process.env[name.toUpperCase()] ?? process.env[name.toLowerCase()];

/** 比较路径用的键：按 cwd 解析成绝对路径；Windows 不分大小写。 */
const pathKey = (cwd: string, path: string): string => {
  const full = longPath(resolve(cwd, path));
  return process.platform === 'win32' ? full.toLowerCase() : full;
};

/** Run 结束时批准过、但没收到结果的审批写什么。 */
const UNREPORTED: Record<ApprovalKind, string> = {
  command: '执行器没有报告这条命令的退出码',
  file_change: '执行器没有报告写了哪些文件',
  permissions: '权限按请求给了这一轮，执行器没有报告用它做了什么',
  other: '执行器没有报告结果',
};

/** 审批带上的授权信息（P4-15）。 */
interface GrantAsk {
  op: GrantOp;
  /** 同范围指纹；没有的（决定 83 交协调助手判的只读角色命令）只能批这一次，不能记成本任务的例外。 */
  fingerprint: string | null;
  purpose: string;
  /** 没给的按请求类型写（requestContent）。 */
  content?: ReturnType<typeof grantContent>;
  toCoordinator: boolean;
}

/** 决定 83 交协调助手判的只读角色命令：审批第一屏的「为了什么」（转给你时你也看得到）。 */
const READONLY_COMMAND_PURPOSE = (who: string) => `${who}只读，这条命令不在 PalDock 认得的只读命令和测试命令里，交协调助手判断它会不会写文件、联网或碰项目外的路径`;

/** 给席位看脚本现在写的是什么；太长的截断并写明。 */
const SCRIPT_TEXT_MAX = 800;
const scriptText = (scripts: ScriptLook | null): string => {
  if (!scripts?.bodies.length) return '';
  const text = scripts.bodies.map((b) => `${b.name}：${visibleLine(b.body)}`).join('；');
  return `。脚本现在写的是：${text.slice(0, SCRIPT_TEXT_MAX)}${text.length > SCRIPT_TEXT_MAX ? `……（共 ${text.length} 字，后面没有显示，看不全就 unsure）` : ''}`;
};

/** 提醒里最多列几个文件名。 */
const READONLY_CHANGED_SHOWN = 20;

/** 算产物哈希时最多读这么大（更大的按没有哈希处理，指纹只看路径）。 */
const MAX_HASH_BYTES = 256 * 1024 * 1024;

/** 角色会话池的键和池大小（角色的 maxConcurrency）。 */
interface PoolSlot {
  key: { workspaceId: string; role: string; executor: string };
  max: number;
}

const TERMINAL_EVENTS = new Set<RuntimeEvent['type']>(['completed', 'failed', 'interrupted', 'disconnected']);
/** 退出时结束了执行器以后，最多等它带起来的进程多久。 */
const QUIT_CHECK_MS = 1_000;
const CANCELLED = '用户取消';
/** 打断并纠偏（AU-09 第 6 条）的几句原因。 */
const CORRECTING = '你打断了这一轮，要按你的纠偏接着做';
const CORRECTED = '打断后接着做：续用原会话，按你的纠偏说明';
const correctionUnverified = (note: string | null) => `打断后没能核实上一轮的执行器已经退出${note ? `（${note}）` : ''}，没有开新一轮，免得两轮同时改同一个目录。确认它停了再点「继续」或「重新开始」`;

/** 两段话说的是不是同一件事：去掉空白、标点和 Markdown 记号后，一段包含另一段，或字符二元组重合 80% 以上。 */
export function nearlySame(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/[\s*`#>_~\-—，。、；：？！,.;:?!「」『』（）()【】\[\]"'“”‘’]/g, '');
  const x = norm(a);
  const y = norm(b);
  if (x.length === 0 || y.length === 0) return false;
  if (x.includes(y) || y.includes(x)) return true;
  const grams = (s: string) => new Set(Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2)));
  const [small, large] = x.length <= y.length ? [grams(x), grams(y)] : [grams(y), grams(x)];
  if (small.size === 0) return false;
  let shared = 0;
  for (const g of small) if (large.has(g)) shared++;
  return shared / small.size >= 0.8;
}

/** 专业助手的提问写成一条给你的问题：问题原文、选项（带编号和说明），可以回编号或直接写答复。 */
function askText(who: string, questions: readonly RuntimeQuestion[]): string {
  const blocks = questions.map((q, i) => {
    const head = `${questions.length > 1 ? `${i + 1}）` : ''}${q.header ? `【${q.header}】` : ''}${q.question}${q.multiSelect ? '（可多选）' : ''}`;
    const options = q.options.map((o, n) => `  ${n + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`);
    return [head, ...options].join('\n');
  });
  return `${who}问你：\n${blocks.join('\n')}\n回复选项编号、选项文字，或直接写你的答复。`;
}
/** 叫停的时候执行器还没起：这一轮按取消收尾。 */
class StoppedBeforeStart extends Error {}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const errorText = (error: unknown) => sharedErrorText(error, 500);

/** 这一轮发出去的各段（运行快照用，AU-03）：任务说明、工作方式、交接内容；resumed = 续用原生会话（角色说明不重新下发）。 */
interface SentParts {
  task: string;
  /** 项目背景（项目记忆查出来的那一段）；没有为 undefined。 */
  background: MemoryBackground | undefined;
  brief: string | undefined;
  handoff: string | null;
  resumed: boolean;
  /** 协调助手 / 代批席位这一轮为什么被唤醒（RunPlan.wake）。 */
  wake: string | undefined;
}

type MemoryBackground = NonNullable<Awaited<ReturnType<MemoryService['background']>>>;

/** 快照里的项目背景：项目记忆查出来的原样记下（来源写查询，审计只有编号，V14）；读不到写原因；没有记忆照旧「无」。 */
function backgroundSegment(background: MemoryBackground | undefined): { kind: 'background'; body: string | null; note?: string; source: string } {
  if (background && 'text' in background) return { kind: 'background', body: background.text, source: `项目记忆（查询：${background.query}）` };
  if (background) return { kind: 'background', body: null, note: `无（${background.unavailable}）`, source: '项目记忆' };
  return { kind: 'background', body: null, note: '无', source: '项目规则 / 上次确认单' };
}

/**
 * 快照里「这次为什么被唤醒」只记第一行（触发方式和那件事）：唤醒摘要里可能带卡片原文、整段用户消息，原文在「实际发出的全文」里。
 */
function wakeSegment(wake: string | undefined): { kind: 'wake'; body: string | null; note?: string } {
  if (!wake) return { kind: 'wake', body: null, note: '派工或你直接发起' };
  const [head = '', ...rest] = wake.trim().split('\n');
  return rest.length === 0 ? { kind: 'wake', body: head } : { kind: 'wake', body: head, note: '只记第一行，完整的唤醒内容在「实际发出的全文」里' };
}

/**
 * 执行器监管：启动 Run、把执行器事件写成状态与事件、处理审批与取消、断线后按 turn 核对、
 * Run 结束后收集证据。确定性规则都在这里，模型说「完成」只会让子任务进入待命中（等用户继续或结束）。
 */
export class RunSupervisor {
  /** 按 subtaskId 索引：同一子任务同时最多一次 Run。 */
  private readonly live = new Map<string, LiveRun>();
  private readonly queue: { subtaskId: string; taskId: string; plan: RunPlan }[] = [];
  private readonly limits: Limits;
  /** 交给协调助手判断的审批的时限（停止时清掉）。 */
  private readonly routeTimers = new Set<ReturnType<typeof setTimeout>>();
  private expiryTimer: NodeJS.Timeout | undefined;
  private stopping = false;
  /** 进行中的异步收尾（启动、证据收集、断线核对）；退出时等它们结束，避免在数据库关闭后写入。 */
  private readonly inflight = new Set<Promise<void>>();

  /** 角色会话池（2026-11-26 已定）：计划节点和审阅按（项目，角色，执行器）复用原生会话。 */
  readonly pool: RoleSessionPool;

  constructor(private readonly deps: SupervisorDeps) {
    this.limits = { ...P1_DEFAULTS, ...deps.limits };
    this.pool = new RoleSessionPool({
      store: deps.store,
      log: deps.log,
      archive: (executor, threadId) => this.adapter(executor)?.archiveThread?.(threadId),
      ...(deps.roleSessionLimits ? { limits: deps.roleSessionLimits } : {}),
    });
  }

  start(): void {
    this.pool.start();
    this.expiryTimer = setInterval(() => this.expireApprovals(), this.limits.expiryScanMs);
    this.expiryTimer.unref();
  }

  /** 只停定时器（包括每一轮自己的），不碰执行器，也不写库。 */
  stopTimers(): void {
    this.stopping = true;
    clearInterval(this.expiryTimer);
    for (const timer of this.routeTimers) clearTimeout(timer);
    this.routeTimers.clear();
    for (const live of this.live.values()) {
      live.guard?.stop();
      clearTimeout(live.flushTimer);
      live.flushTimer = undefined;
    }
  }

  /**
   * 正常退出：结束所有执行器进程树和检查命令；状态由存储层的恢复程序统一置为 interrupted。
   * 返回核实过整棵进程树都退了的 Run；没在里面的，下次启动再核实（P6-03）。
   */
  async stop(): Promise<string[]> {
    this.stopTimers();
    this.queue.length = 0;
    // 已经结束、正在记这一轮留下的进程的：不等了，直接结束它们的进程树（不然进程还占着工作目录）；叫停过的先等第一份快照拍完（限时）
    const leaving = [...this.leaving.values()];
    for (const l of leaving) l.abort();
    await Promise.all(leaving.map((l) => l.end()));
    const exited = await Promise.all(
      [...this.live.values()].map(async (live) => {
        live.guard?.stop();
        this.flushOutput(live);
        live.check.abort();
        return (await this.quitRun(live)) ? [live.run.id] : [];
      }),
    );
    // 等后台步骤做完再让调用方关库；等的时候由事件新起的（例如叫停后的退出核实）也一并等，最多几轮
    for (let round = 0; round < 5 && this.inflight.size > 0; round++) await Promise.allSettled([...this.inflight]);
    this.live.clear();
    return exited.flat();
  }

  /**
   * 退出时结束一个执行器，返回是不是核实了整棵进程树都退了：先拍一份快照，它自己退了还不算，它跑的命令可能留着。
   * 只核实，不补杀；拍不到、到点还没看清的都算没核实。
   */
  private async quitRun(live: LiveRun): Promise<boolean> {
    const { handle } = live;
    if (!handle) return false;
    // 没有独立进程的（只在测试的模拟执行器里）按 dispose 返回算
    if (handle.pid === undefined) return handle.dispose().then(() => true);
    const tree = await (live.exitSnapshot ?? this.snapshot(live));
    await handle.dispose();
    const { exitSnapshotMs: ms, exitPollMs: pollMs } = this.limits;
    const checked = verifyAndKill(this.processes, tree, { deadline: Date.now() + QUIT_CHECK_MS, pollMs, rounds: 0, roundWaitMs: 0 });
    const done = await waitAtMost(checked, ms).catch((error) => this.deps.log(`quit check ${live.run.id} failed: ${errorText(error)}`));
    return !!done && !done.late && done.value.verdict.state === 'exited';
  }

  /** 正常退出后重开、收拾上次留下的这一会儿：这些任务里不是他点的都先不起（要花额度），由 RecoveryService 收走。 */
  private parked?: { tasks: Set<string>; plans: Map<string, RunPlan> } | undefined;

  holdTasks(taskIds: readonly string[]): void {
    this.parked = { tasks: new Set(taskIds), plans: new Map() };
  }

  /** 他动了这个任务：接着的照常起。 */
  freeTask(taskId: string): void {
    this.parked?.tasks.delete(taskId);
  }

  /** 收拾完了：以后照常起，返回这一会儿没起的那些。 */
  takeParked(): Map<string, RunPlan> {
    const plans = this.parked?.plans ?? new Map<string, RunPlan>();
    this.parked = undefined;
    return plans;
  }

  /** 正在干活的都是谁（退出前问他用）：步骤的名字、审阅、协调助手在回他的话。收尾取证的也算。 */
  working(): string[] {
    return [...this.live.values()].map((live) => {
      if (live.mode === 'conversation') return '协调助手正在回你的话';
      const title = nodeTitle(this.deps.store, live.subtask);
      return live.kickoff ? `「${title}」的开工会` : live.reply ? `「${title}」正在答复你` : live.mode === 'review' ? `「${title}」的审阅` : `「${title}」`;
    });
  }

  /**
   * 调用方已把子任务置为 queued；全局或所在任务的并发已满时排队。
   * 同一子任务（也就是同一助手会话）同时只有一次 Run：已在执行或排队的再次入队会被忽略。
   */
  enqueue(subtaskId: string, plan: RunPlan): void {
    const subtask = this.deps.store.tasks.getSubtask(subtaskId);
    if (!subtask) return this.deps.log(`subtask ${subtaskId} 不存在`);
    if (this.stopRequested(subtask.taskId)) return this.refuseStopped(subtaskId);
    if (plan.origin !== 'you' && this.parked?.tasks.has(subtask.taskId)) return void this.parked.plans.set(subtaskId, plan);
    // 答复轮给正式的 Run 让路（AU-09 3b）：排着还没起的答复轮换掉（排着的 @ 由正式的 Run 开工时带上），
    // 正在跑的答复轮跑完再起正式的；其余情况同一子任务已在执行或排队的再次入队忽略
    const queued = this.queue.findIndex((q) => q.subtaskId === subtaskId);
    if (queued >= 0 && (plan.reply || !this.queue[queued]!.plan.reply)) return;
    if (queued >= 0) this.queue.splice(queued, 1);
    const live = this.live.get(subtaskId);
    if (live && (plan.reply || !live.reply)) return;
    // 开工会、答复轮不是派工（派工记录只给干活和审阅）
    const dispatch = plan.kickoff || plan.reply ? undefined : this.recordDispatch(subtask, plan);
    // Run 建出来就挂派工的成员（AU-04）
    const dispatched = dispatch ? { ...plan, dispatchId: dispatch.id, ...(dispatch.memberId ? { memberId: dispatch.memberId } : {}) } : plan;
    if (!live && this.hasRoom(subtask.taskId, subtaskId, dispatched)) this.background(this.launch(subtaskId, dispatched));
    else this.queue.push({ subtaskId, taskId: subtask.taskId, plan: dispatched });
  }

  /** 全局、所在任务的并发，以及（用角色会话的 Run）这个角色的会话池都还有名额。 */
  private hasRoom(taskId: string, subtaskId: string, plan: RunPlan): boolean {
    // 同一子任务同时只有一次 Run（排在答复轮后面的正式 Run 等它跑完）
    if (this.live.size >= this.limits.maxConcurrentRuns || this.live.has(subtaskId)) return false;
    let ofTask = 0;
    for (const live of this.live.values()) if (live.subtask.taskId === taskId) ofTask++;
    if (ofTask >= this.limits.maxRunsPerTask) return false;
    const slot = this.poolSlot(subtaskId, plan);
    if (slot && !this.pool.hasRoom(slot.key, slot.max)) return false;
    // 在项目目录里干活的 Run（当前工作区方式的计划节点与审阅、直接写入者、单人主会话）：同一个项目同一时刻只跑一个，其余排队；
    // 切了分支暂停写入时也不开始
    if (this.lockedFor(subtaskId, plan)) return false;
    const project = this.projectOf(subtaskId, plan);
    if (project) {
      if (this.deps.store.tasks.getWorkspace(project)?.pausedReason) return false;
      for (const live of this.live.values()) if (live.task.workspaceId === project && live.inProject) return false;
    }
    return true;
  }

  /**
   * 被没退干净的执行器挡着（P6-03）：这一步自己上次的还没退，什么都不开；要写的目录被别的步骤的锁着，写的不开。
   * 只读的不看目录：开工会、答复轮、只读的协调助手、「交给助手看看」。
   */
  private lockedFor(subtaskId: string, plan: RunPlan): OldRunLock | undefined {
    const { store, oldRuns } = this.deps;
    const subtask = oldRuns && store.tasks.getSubtask(subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    if (!oldRuns || !subtask || !task) return undefined;
    const own = oldRuns.lockOfStep(subtaskId);
    if (own || plan.kickoff || plan.reply || plan.readOnly) return own;
    const mode = this.modeOf(task, plan);
    const role = plan.review?.role ?? subtask.role;
    if (mode === 'conversation' && this.policyOf(task, subtask, role, mode).isolation === 'readonly') return undefined;
    // 和 ensureWorktree 选的是同一个目录；还没建过工作树的会新建一个，谁也没锁着
    const settings = store.projectSettings.get(task.workspaceId);
    const soloWorktree = task.kind === 'conversation' && settings.mode === 'solo' && settings.soloIsolation === 'worktree';
    const dir = !soloWorktree && this.occupiesProject(task, subtask, role, mode) ? store.tasks.getWorkspace(task.workspaceId)?.rootPath : subtask.worktreePath;
    return dir ? oldRuns.lockOn(dir) : undefined;
  }

  /** 排着等这一把锁解开的：哪个任务、任务或步骤的名字（「待我处理」上列出来）。 */
  waitingFor(lock: OldRunLock): { taskId: string; name: string }[] {
    const { store } = this.deps;
    return this.queue.flatMap(({ subtaskId, plan }) => {
      const by = this.lockedFor(subtaskId, plan);
      // 同一个目录锁了两把的，两把都要解开才轮得到
      if (!by || (by !== lock && !(by.writes && lock.writes && by.dir === lock.dir))) return [];
      const subtask = store.tasks.getSubtask(subtaskId)!;
      const name = subtask.planId ? (nodeOf(store, subtask)?.title ?? subtask.goal.slice(0, 40)) : store.tasks.getTask(subtask.taskId)!.title;
      return [{ taskId: subtask.taskId, name: `「${name}」` }];
    });
  }

  /** 这次 Run 要不要占用项目目录（是的话返回项目 ID）。 */
  private projectOf(subtaskId: string, plan: RunPlan): string | undefined {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    // 开工会、答复轮、「交给助手看看」那一轮只读，不占项目目录：不等别的写入，项目暂停写入时也照样开
    if (!subtask || !task || plan.kickoff || plan.reply || plan.readOnly) return undefined;
    return this.occupiesProject(task, subtask, plan.review?.role ?? subtask.role, this.modeOf(task, plan)) ? task.workspaceId : undefined;
  }

  /**
   * 在项目目录里干活：当前工作区方式（或角色设成直接改）下计划节点的工作与审阅、单人模式直接改的主会话、单人模式改完后的审阅。
   * 团队模式的协调助手只读、不占用（不然它要等开发跑完才能回你话）；旧入口的单子任务始终在自己的 worktree 里。
   */
  private occupiesProject(task: TaskRecord, subtask: SubtaskRecord, role: string, mode: LiveRun['mode']): boolean {
    if (task.kind === 'conversation') return mode === 'review' || this.policyOf(task, subtask, role, mode).isolation === 'direct';
    if (!subtask.planId) return false;
    return worksInProject(this.deps.store, task, role) || this.policyOf(task, subtask, role, mode).isolation === 'direct';
  }

  /** 计划节点上指定的执行器：干活、开工会、答复轮按它（用的都是干活的那个会话），审阅不按。 */
  private nodeExecutor(subtask: SubtaskRecord, plan: RunPlan): Executor | null | undefined {
    return plan.review && !plan.kickoff && !plan.reply ? null : nodeOf(this.deps.store, subtask)?.executor;
  }

  /**
   * 答复轮能续用的原生会话（AU-09 3b）：这一步最近一次工作 Run 的会话，并且答复轮会用的执行器和它是同一个；
   * 续不上（没有、执行器换了）返回 undefined，答复轮按角色会话池新开，带上之前的交接。
   */
  replyThread(subtaskId: string): string | undefined {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    const work = subtask && store.runs.latestRun(subtask.id);
    if (!subtask || !task || !work?.nativeThreadId) return undefined;
    const plan: RunPlan = { prompt: '', review: { sessionId: '', role: subtask.role as AgentRole }, reply: true };
    return this.executorOf(subtask.role, task, 'review', this.nodeExecutor(subtask, plan)).name === work.runtime ? work.nativeThreadId : undefined;
  }

  private modeOf(task: TaskRecord, plan: RunPlan): LiveRun['mode'] {
    return plan.review ? 'review' : task.kind === 'conversation' ? 'conversation' : 'work';
  }

  /**
   * 这次 Run 的隔离与审批（项目设置）。「直接在项目目录里改」只用于计划节点和单人主会话：
   * 旧入口的单子任务（新建任务、/new）始终在自己的 worktree 里，它们的继续 / 结束都靠那个 worktree。
   */
  private policyOf(task: TaskRecord, subtask: SubtaskRecord | null, role: string, mode: LiveRun['mode']): RunPolicy {
    const policy = runPolicy(this.deps.store, task, role, mode);
    const single = mode === 'work' && task.kind !== 'conversation' && !(subtask?.planId ?? null);
    return single && policy.isolation === 'direct' ? { ...policy, isolation: 'worktree' } : policy;
  }

  /**
   * 这次 Run 用不用角色会话：计划节点的工作 Run 和审阅 Run 用；P1 / P2 的单子任务（续做沿用自己的会话）
   * 和协调助手（有自己的主会话）不用。
   */
  private poolSlot(subtaskId: string, plan: RunPlan): PoolSlot | undefined {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    // 审阅（含单人模式改完后的审阅）都用审阅助手的角色会话；工作 Run 和答复轮（续用干活的会话）只有计划节点用
    if (!subtask || !task || ((!plan.review || plan.reply) && (task.kind === 'conversation' || !subtask.planId))) return undefined;
    const role = plan.review?.role ?? subtask.role;
    const executor = this.executorOf(role, task, this.modeOf(task, plan), this.nodeExecutor(subtask, plan));
    const parsed = AgentRole.safeParse(role);
    const max = (parsed.success && store.agents.getProfile(parsed.data)?.maxConcurrency) || 1;
    return { key: { workspaceId: task.workspaceId, role, executor: executor.name }, max };
  }

  /**
   * 重启恢复：被中断的工作 Run 按原生会话查实这一轮其实已经完成，补记结果：
   * 子任务回到执行中（阻塞 → 排队 → 执行中），然后照常收集证据、进待验收（闸门接手）。
   */
  adoptCompleted(runId: string, finalMessage: string | null): void {
    const { store } = this.deps;
    const run = store.runs.getRun(runId);
    if (!run || run.status !== 'interrupted' || this.live.has(run.subtaskId)) return;
    const live = store.transaction(() => {
      const queued = moveSubtask(store, run.subtaskId, 'queued');
      const running = moveSubtask(store, run.subtaskId, 'running');
      const taskEvents = settleTask(store, running.record.taskId);
      this.publish([...queued.events, ...running.events, ...taskEvents]);
      const task = store.tasks.getTask(running.record.taskId)!;
      return this.track(run, running.record, task, running.record.role);
    });
    this.background(this.finishSucceeded(live, finalMessage));
  }

  /** 项目恢复写入后，把排着队的再推一次。 */
  kick(): void {
    queueMicrotask(() => this.dequeue());
  }

  /** 子任务有 Run 在执行或排队。 */
  isActive(subtaskId: string): boolean {
    return this.live.has(subtaskId) || this.queue.some((q) => q.subtaskId === subtaskId);
  }

  /** 叫停了、执行器还没退出。 */
  isStopping(subtaskId: string): boolean {
    return this.live.get(subtaskId)?.cancelRequested ?? false;
  }

  /**
   * 子任务现在走到哪一步（AU-15 回执）：排在并发上限后面（queued），执行器在启动（starting），在跑（running，带最近一条宿主事件）；
   * 不在这里为 undefined。
   */
  progress(subtaskId: string): { state: 'queued'; locked: false | 'locked' | 'locked_talk' } | { state: 'starting' } | ({ state: 'running' } & WorkProgress) | undefined {
    const live = this.live.get(subtaskId);
    if (!live) {
      const queued = this.queue.find((q) => q.subtaskId === subtaskId);
      const lock = queued && this.lockedFor(subtaskId, queued.plan);
      return queued && { state: 'queued', locked: lock ? (!lock.writes && lock.state === 'unclear' ? 'locked_talk' : 'locked') : false };
    }
    if (live.runningAtMs === undefined) return { state: 'starting' };
    // 在等审批时最近在做的就是等审批；在等人（批准、回答问题）的写在等什么，不算卡住（4.7 第 2 条）
    const approving = live.run.status === 'waiting_approval';
    const last = approving ? { atMs: live.activity?.atMs ?? live.runningAtMs, kind: 'approval' as const } : (live.activity ?? null);
    const waitingFor = approving ? this.approvalWait(live) : live.askingSinceMs !== undefined ? { kind: 'question' as const, label: null, sinceMs: live.askingSinceMs } : null;
    return { state: 'running', startedMs: live.runningAtMs, last, command: live.command ?? null, retry: live.retry ?? null, waitingFor };
  }

  /** 这次 Run 最早一条还在等的审批：从什么时候等起（只说在等批准，不贴命令原文）。 */
  private approvalWait(live: LiveRun): ReceiptWaitingFor | null {
    const pending = [...live.approvals.keys()].flatMap((id) => this.deps.store.runs.getApproval(id) ?? []).filter((a) => a.status === 'pending');
    const since = pending.reduce((min, a) => Math.min(min, Date.parse(a.requestedAt)), Infinity);
    return Number.isFinite(since) ? { kind: 'approval', label: null, sinceMs: since } : null;
  }

  /** 记一条不经执行器事件的动静（协调助手调用 PalDock 工具，AU-15）。 */
  noteActivity(subtaskId: string, kind: ReceiptActivity): void {
    const live = this.live.get(subtaskId);
    if (live) live.activity = { atMs: Date.now(), kind };
  }

  /** 执行器在自己重试、或又有回应了（P6-14）：只记在内存里，告诉开着的页面重查。 */
  private noteRetry(live: LiveRun, retry: LiveRun['retry']): void {
    live.retry = retry;
    this.deps.publishEphemeral({ type: 'run.retrying', runId: live.run.id, retrying: retry !== undefined });
  }

  /** 命令开始、有输出、结束：记下正在跑的那条命令，回执和成员状态据此说「一条命令已经跑了 N 分钟，没有输出」（4.7 第 2 条）。 */
  private noteTool(live: LiveRun, phase: 'start' | 'output' | 'end', kind: ToolActivityKind): void {
    if (kind !== 'command') return;
    const now = Date.now();
    if (phase === 'start') live.command = { sinceMs: now, outputMs: null };
    else if (phase === 'output' && live.command) live.command.outputMs = now;
    else if (phase === 'end') live.command = undefined;
  }

  /**
   * 这次 Run 到现在只用过 PalDock 工具（和查工具定义）吗（P5 待办：等你确认的改完成只认你本人直接说的那一轮）。
   * 不在跑、或用过别的工具都返回 false：判不了就当用过。
   */
  onlyPaldockTools(runId: string): boolean {
    const live = [...this.live.values()].find((l) => l.run.id === runId);
    return !!live && !live.usedOtherTools;
  }

  /** 子任务正在跑的那次 Run（排队中的还没有 Run）。 */
  liveRunId(subtaskId: string): string | undefined {
    return this.live.get(subtaskId)?.run.id;
  }

  /** 这一步正在跑的 Run：哪个成员的、哪个执行器、执行器开好了没有（AU-09 投递时选插话方式）。 */
  liveRunOf(subtaskId: string): LiveRunInfo | undefined {
    const live = this.live.get(subtaskId);
    return live && { runId: live.run.id, memberId: live.run.memberId, runtime: live.run.runtime, purpose: live.run.purpose, ready: live.handle !== undefined && !live.cancelRequested };
  }

  /** 这一步排在并发上限后面的那次 Run 是干什么的（AU-09 投递时写「排着」还是「在审阅」）；没排着为 undefined。 */
  queuedPurpose(subtaskId: string): RunRecord['purpose'] | undefined {
    const plan = this.queue.find((q) => q.subtaskId === subtaskId)?.plan;
    return plan && (plan.kickoff ? 'kickoff' : plan.reply ? 'reply' : plan.review ? 'review' : 'work');
  }

  /** 往这一步正在跑的 Run 里插一句（AU-09）；Run 已经不是 runId 了、还没拿到句柄、执行器不支持时什么都不发。 */
  steer(subtaskId: string, runId: string, mentionId: string, text: string): Promise<SteerAck> {
    const live = this.live.get(subtaskId);
    if (live?.run.id !== runId || !live.handle?.steer || live.cancelRequested) return Promise.resolve('not_sent');
    return live.handle.steer(mentionId, text);
  }

  /** 取消正在执行或排队的 Run；不在这里的返回 false，由调用方直接改状态。as 是记下的结束原因。 */
  cancel(subtaskId: string, as: 'stopped' | 'timed_out' = 'stopped'): boolean {
    const queued = this.queue.findIndex((q) => q.subtaskId === subtaskId);
    if (queued >= 0) {
      this.queue.splice(queued, 1);
      return false;
    }
    const live = this.live.get(subtaskId);
    if (!live) return false;
    // 停止优先（P4-12）：先拦住之后到达的审批（onApprovalRequest 直接回 cancel），撤销待批，再中断执行器
    if (!live.cancelRequested) live.stopCode = as;
    live.cancelRequested = true;
    // 叫停时还活着的 Run 记为「等核实退出」（P4-21）：只有核实到进程树退出才算停完，重启后也据此核实
    this.deps.store.runs.markExitPending(live.run.id);
    // 记下叫停的时点（启动中 / 执行中），团队动态据此显示「正在停止」，直到 Run 真正结束
    this.deps.store.audit.append(`run:${live.run.id}`, 'run.stop', live.run.id, live.handle ? 'stop:requested:running' : 'stop:requested:starting');
    this.publish(this.closeApprovals(live, true));
    live.check.abort();
    // 停止意图已经落下（不再派工、不再接审批）：先限时拍进程快照，再发中断（P4-21 补强，Willem 2026-11-30）
    void this.interrupt(live);
    // 看门狗（P4-21）：执行器迟迟不结束这一轮（中断没响应、卡在请求里），到点直接按取消收尾；收尾后照常结束进程树并核实退出。
    // 执行器还没起来（没有 handle）的交给 launch 起来后处理；这一轮已经完成、在收集证据的由 finishSucceeded 收尾
    const watchdog = setTimeout(() => {
      if (this.live.get(live.subtask.id) !== live || !live.handle || runMachine.isTerminal(live.run.status)) return;
      this.deps.log(`run ${live.run.id} 叫停后 ${this.limits.stopWatchdogMs} ms 仍未结束，直接收尾`);
      this.finishCancelled(live);
    }, this.limits.stopWatchdogMs);
    watchdog.unref();
    return true;
  }

  /**
   * 打断并纠偏（AU-09 第 6 条）：停这一轮，和叫停同一套（拦审批、中断、看门狗、核实整棵进程树退出），但这一步不取消。
   * 核实退出后这一步回到待做，续用原会话开新一轮（排着的纠偏那句由投递服务带在开头）；核实不了不开新一轮，这一步转阻塞。
   * 只停干活的那一轮；runId 不是现在在跑的那次、已经在停的、这一轮已经做完在取证的返回 false（按普通的 @ 投，
   * 不然 cancel 会让取证收尾把这一步记成取消）。
   */
  correct(subtaskId: string, runId: string): boolean {
    const live = this.live.get(subtaskId);
    if (live?.run.id !== runId || live.mode !== 'work' || live.cancelRequested || runMachine.isTerminal(live.run.status) || this.stopRequested(live.task.id)) return false;
    live.correcting = true;
    return this.cancel(subtaskId);
  }

  /** 打断的那一轮核实完退出：退出了就回到待做、续用原会话开新一轮；核实不了转阻塞，不开新一轮。叫停了的不管。 */
  private afterCorrection(live: LiveRun): void {
    const { store } = this.deps;
    const run = store.runs.getRun(live.run.id);
    const subtask = store.tasks.getSubtask(live.subtask.id);
    if (!run || subtask?.status !== 'running' || this.stopRequested(subtask.taskId) || this.live.has(subtask.id)) return;
    if (run.exitState !== 'exited') {
      this.publish(store.transaction(() => [...moveSubtask(store, subtask.id, 'blocked', correctionUnverified(run.exitNote)).events, ...settleTask(store, subtask.taskId)]));
      return;
    }
    this.publish(store.transaction(() => [...store.tasks.requeueSubtask(subtask.id, subtask.version, CORRECTED).events, ...settleTask(store, subtask.taskId)]));
    // 没有原生会话（执行器还在启动时就被打断）：新会话不知道这一步要做什么，用整份节点提示词（和重启时没有会话一样），纠偏那句照旧由投递带在开头
    const resume = run.nativeThreadId ? { prompt: CORRECTION_PROMPT, threadId: run.nativeThreadId, continues: true } : { prompt: this.deps.fullPrompt?.(subtask) ?? CORRECTION_PROMPT };
    this.enqueue(subtask.id, { ...resume, resumesRunId: run.id, origin: 'you' });
  }

  /**
   * 派工记录（P4-19）：每次把节点交给助手记一条（谁派、派给哪个角色、做什么），Run 起来后补 Run ID。
   * 团队动态的派工行只从这里来。协调助手自己的对话 Run 和代批席位不算派工。
   */
  private recordDispatch(subtask: SubtaskRecord, plan: RunPlan): DispatchRecord | undefined {
    const { store } = this.deps;
    const task = store.tasks.getTask(subtask.taskId);
    if (!task || task.kind === 'conversation') return undefined;
    const kind: DispatchKind = plan.review ? 'review' : plan.resumesRunId ? 'resume' : subtask.reworkCount > 0 ? 'rework' : 'work';
    const origin: DispatchOrigin = plan.origin ?? (kind === 'review' || (kind === 'rework' && subtask.planId) ? 'gate' : subtask.planId ? 'coordinator' : 'you');
    const role = plan.review?.role ?? subtask.role;
    // 派给哪个成员（AU-04）：按步骤归属；协调助手派的活，协调助手也在群里
    const memberId = memberOfDispatch(store, task.id, subtask, !!plan.review);
    if (origin === 'coordinator') coordinatorMember(store, task.id);
    return store.dispatches.record({ taskId: task.id, subtaskId: subtask.id, kind, origin, role, brief: plan.prompt, memberId });
  }

  /** 叫停过的任务（P4-21）：不再派工、不再放行；协调助手主会话的对话任务不算（单人模式叫停的是那一轮）。 */
  private stopRequested(taskId: string): boolean {
    const task = this.deps.store.tasks.getTask(taskId);
    return !!task?.stopRequestedAt && task.kind !== 'conversation';
  }

  /** 叫停的任务又来派工（调度、退回重做、合并后续、恢复、排队中）：不起执行器，没结束的子任务直接记为取消。 */
  private refuseStopped(subtaskId: string): void {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(subtaskId);
    if (!subtask) return;
    this.deps.log(`task ${subtask.taskId} 已叫停，不再派工：${subtaskId}`);
    store.audit.append(`subtask:${subtaskId}`, 'dispatch.refused', subtaskId, 'stop_requested');
    if (subtaskMachine.isTerminal(subtask.status)) return;
    this.publish(store.transaction(() => [...moveSubtask(store, subtaskId, 'cancelled', CANCELLED).events, ...settleTask(store, subtask.taskId, CANCELLED)]));
  }

  /** 专业助手要问你（不是审批，不进审批计数）：问题和选项原文转到原对话；叫停了或没有可以问的对话就交回「问不到」。 */
  private onUserQuestion(live: LiveRun, nativeRequestId: string, questions: readonly RuntimeQuestion[]): void {
    const profile = AgentRole.safeParse(live.role);
    const name = (profile.success && this.deps.store.agents.getProfile(profile.data)?.displayName) || live.role;
    const who = `${name}${live.subtask.planId ? `（节点「${nodeOf(this.deps.store, live.subtask)?.title ?? live.subtask.goal.slice(0, 40)}」）` : ''}`;
    const text = askText(who, questions);
    // 开工会那一轮的问题走 kickoff_questions，由协调助手合起来问你，不单独问
    const asked = !live.kickoff && !live.cancelRequested && !this.stopRequested(live.task.id) && (this.deps.askUser?.({ runId: live.run.id, nativeRequestId, text }) ?? false);
    this.deps.store.audit.append(`run:${live.run.id}`, 'question.ask', questions[0]?.question.slice(0, 200) ?? '', asked ? 'asked' : 'not_asked');
    if (asked) live.askingSinceMs ??= Date.now();
    else live.handle?.answerQuestion?.(nativeRequestId, null);
  }

  /** 交回你的答复（答了执行器的提问）。这次执行已经结束的不再转告。 */
  answerQuestion(runId: string, nativeRequestId: string, answer: string): boolean {
    const live = this.liveRun(runId);
    if (!live?.handle?.answerQuestion) return false;
    // 执行器已经结束（结果还在收尾、内存里还挂着）：交过去也没人取，按没送达处理（2026-12-01 P4-08）
    const stored = this.deps.store.runs.getRun(runId);
    if (!stored || runMachine.isTerminal(stored.status) || runMachine.isTerminal(live.run.status)) return false;
    live.handle.answerQuestion(nativeRequestId, answer);
    live.askingSinceMs = undefined;
    live.activity = { atMs: Date.now(), kind: 'reply' };
    return true;
  }

  /** 用户（或过期）已在库里决定审批，这里转告执行器。 */
  forwardDecision(approval: ApprovalRecord, decision: ApprovalDecision): void {
    const live = this.liveRun(approval.runId);
    const nativeId = live?.approvals.get(approval.id);
    // 已叫停的 Run：晚到的批准不再转告执行器
    if (!live || nativeId === undefined || (live.cancelRequested && decision === 'allow_once')) return;
    this.releaseApproval(live, approval.id);
    this.reply(live, nativeId, decision);
  }

  private reply(live: LiveRun, nativeId: string, decision: RuntimeApprovalDecision, note?: string): void {
    // 批准的写文件请求：内容记成写入证据
    const writes = live.writeRequests.get(nativeId);
    live.writeRequests.delete(nativeId);
    const command = live.shellAsks.get(nativeId);
    live.shellAsks.delete(nativeId);
    if (command && decision === 'allow_once' && live.ownDir) ({ dir: live.shellDir, lost: live.shellLost } = nextShellDir(command, { dir: live.shellDir ?? live.ownDir, lost: live.shellLost }, live.ownDir));
    if (writes && decision === 'allow_once') this.recordWrites(live, writes);
    // 没批的命令不会跑：Claude 先报工具调用开始、再来要权限，拒绝后不一定报结束，不能一直算「有命令在跑」（4.7 第 2 条）
    if (decision !== 'allow_once') live.command = undefined;
    if (live.handle) live.handle.respondApproval(nativeId, decision, ...(note ? [note] : []));
    else live.pendingReplies.push(note ? [nativeId, decision, note] : [nativeId, decision]);
  }

  /** 助手的写入证据（路径统一成相对项目目录、`/` 分隔；项目目录外的不记）。 */
  private recordWrites(live: LiveRun, writes: readonly RuntimeWrite[]): void {
    if (!live.worktree) return;
    for (const write of writes) {
      // 两边按真实路径算（macOS 的 /var 与 /private/var、软链的项目）
      const path = relativeReal(live.worktree, write.path);
      if (!path) {
        // 写到了工作目录以外（批准过的文件工具写入、执行器报告的写入）：不算交付的改动，但要在交付里写明实际位置
        live.outsideWrites ??= [];
        if (!live.outsideWrites.includes(write.path)) live.outsideWrites.push(write.path);
        continue;
      }
      // 整文件写入：记下写之前文件的样子，重放时据此确认助手是在它看到的内容上写的（期间有人改过就不算证据）
      const full = join(live.worktree, path);
      const beforeHash = write.kind === 'content' && write.beforeHash === undefined ? (existsSync(full) ? contentDigest(toLf(readFileSync(full, 'utf8'))) : 'absent') : (write.beforeHash ?? null);
      this.deps.store.git.addWrite({ runId: live.run.id, path: path.split(sep).join('/'), kind: write.kind, detail: write.detail, beforeHash });
    }
  }


  private liveRun(runId: string): LiveRun | undefined {
    for (const live of this.live.values()) if (live.run.id === runId) return live;
    return undefined;
  }

  /** 释放本地记录；没有挂起的审批后 Run 回到 running。 */
  private releaseApproval(live: LiveRun, approvalId: string): void {
    live.approvals.delete(approvalId);
    live.delegated.delete(approvalId);
    if (live.approvals.size === 0 && live.run.status === 'waiting_approval') this.publish(this.runTo(live, 'running'));
  }

  private background(work: Promise<void>): void {
    this.inflight.add(work);
    void work
      .catch((error) => this.deps.log(`background work failed: ${errorText(error)}`))
      .finally(() => this.inflight.delete(work));
  }

  private publish(events: PersistentEvent[]): void {
    if (events.length > 0) this.deps.publish(events);
  }

  private runTo(live: LiveRun, to: RunStatus, reason?: string, code?: RunEndCode): PersistentEvent[] {
    if (live.run.status === to) return [];
    if (live.run.status === 'starting') live.runningAtMs = Date.now();
    const change = this.deps.store.runs.transitionRun(live.run.id, live.run.version, to, reason, code);
    live.run = change.record;
    return change.events;
  }

  /** 按名字取适配器；记录里的执行器已不在（例如改了配置）时返回 undefined。 */
  adapter(name: string): RuntimeAdapter | undefined {
    const adapters = Object.values(this.deps.runtimes);
    return adapters.length === 1 ? adapters[0] : this.deps.runtimes[name];
  }

  /**
   * 子任务用哪个执行器：角色在项目里的执行器（项目覆盖优先）。只有一个适配器时直接用它。
   * 角色不在设置里（旧数据）时退回开发助手的设置。
   */
  private executorOf(
    roleName: string,
    task: TaskRecord,
    mode: LiveRun['mode'],
    override?: Executor | null,
  ): { name: string; model: string | null; access?: WorkspaceAccess; label: string } {
    const parsed = AgentRole.safeParse(roleName);
    const role = parsed.success ? parsed.data : 'developer';
    // 模型属于执行器（P4-11）：只有实际用的执行器就是角色设置的那个时才带上设置的模型，否则用执行器默认
    const resolved = this.deps.store.agents.resolveAgent(task.workspaceId, role);
    const modelFor = (name: string) => (resolved?.executor === name ? resolved.model : null);
    const adapters = Object.values(this.deps.runtimes);
    if (adapters.length === 1) return { name: adapters[0]!.name, model: modelFor(adapters[0]!.name), label: roleName };
    const profile = this.deps.store.agents.getProfile(role)!;
    // 计划节点上指定的执行器（确认前可改）优先，其次单人模式的执行器、项目覆盖，最后角色默认
    // 只有主会话本身用单人设置；单人模式改完后的审阅（挂在对话任务上）照审阅角色的设置走
    const settings = mode === 'conversation' ? this.deps.store.projectSettings.get(task.workspaceId) : undefined;
    const solo = settings?.mode === 'solo';
    const name = override ?? (solo ? settings!.soloExecutor : null) ?? resolved?.executor ?? profile.executor;
    // 能力检查按这次 Run 实际的隔离方式（只读按只读检查，其余按可写）
    const access = accessOf(this.policyOf(task, null, role, mode).isolation);
    return { name, model: modelFor(name), access, label: solo ? '单人助手' : profile.displayName };
  }

  /** 给这次 Run 签发 MCP 令牌（有效期为角色的单次时长上限再加 10 分钟），返回要注入的服务器。 */
  private mcpServerFor(run: RunRecord, roleName: string): McpServerSpec | undefined {
    const parsed = AgentRole.safeParse(roleName);
    if (!this.deps.mcp || !parsed.success) return undefined;
    const minutes = (this.deps.store.agents.getProfile(parsed.data)?.maxRunMinutes ?? 60) + 10;
    return this.deps.mcp.server(this.deps.mcp.gateway.issue(run.id, parsed.data, minutes * 60_000));
  }

  /** 启动前的能力检查（只在多执行器时做）；不满足时抛出原因，按启动失败处理。 */
  private async readyRuntime(executor: { name: string; access?: WorkspaceAccess; label: string }): Promise<RuntimeAdapter> {
    const runtime = this.adapter(executor.name);
    if (!runtime) throw new ReasonError(REASON.unknownRuntime(executor.name));
    if (!executor.access) return runtime;
    let check = checkCapability(executor.access, executor.name as Executor, await runtime.discover());
    // 检测结果有缓存（AU-01②）：缓存里说不行时先重新检测一次再决定，刚装好、刚登录的不被旧结果挡住
    if (!check.ok && runtime.refresh) {
      runtime.refresh();
      check = checkCapability(executor.access, executor.name as Executor, await runtime.discover());
    }
    if (!check.ok) throw new ReasonError(`${executor.label}不能用 ${runtimeLabel(executor.name)}：${check.problems.join('；')}`);
    return runtime;
  }

  private async launch(subtaskId: string, plan: RunPlan): Promise<void> {
    const { store } = this.deps;
    const queued = store.tasks.getSubtask(subtaskId);
    if (queued && this.stopRequested(queued.taskId)) return this.refuseStopped(subtaskId);
    const sessionId = plan.review?.sessionId ?? store.tasks.getSessionOfSubtask(subtaskId)?.id;
    if (!sessionId) return this.deps.log(`subtask ${subtaskId} 没有会话`);
    let executor!: ReturnType<RunSupervisor['executorOf']>;
    const live = store.transaction(() => {
      // 审阅 Run 和主会话 Run 不改子任务和任务的状态（子任务停在 review / 对话任务的子任务一直是草稿）
      const current = store.tasks.getSubtask(subtaskId)!;
      const detached = plan.review !== undefined || store.tasks.getTask(current.taskId)?.kind === 'conversation';
      const moved = detached ? { record: current, events: [] } : moveSubtask(store, subtaskId, 'running');
      const taskEvents = detached ? [] : settleTask(store, moved.record.taskId);
      const task = store.tasks.getTask(moved.record.taskId)!;
      const role = plan.review?.role ?? moved.record.role;
      executor = this.executorOf(role, task, this.modeOf(task, plan), this.nodeExecutor(moved.record, plan));
      const run = store.runs.createRun({
        subtaskId,
        sessionId,
        runtime: executor.name,
        model: executor.model,
        ...(plan.threadId ? { nativeThreadId: plan.threadId } : {}),
        ...(plan.resumesRunId ? { resumesRunId: plan.resumesRunId } : {}),
        ...(plan.review ? { purpose: plan.kickoff ? ('kickoff' as const) : plan.reply ? ('reply' as const) : ('review' as const) } : {}),
        ...(plan.memberId ? { memberId: plan.memberId } : {}),
      });
      if (plan.dispatchId) store.dispatches.attachRun(plan.dispatchId, run.record.id);
      this.publish([...moved.events, ...taskEvents, ...run.events]);
      const tracked = this.track(run.record, moved.record, task, role);
      if (plan.quiet) tracked.quiet = true;
      if (plan.readOnly) {
        tracked.policy = { ...tracked.policy, isolation: 'readonly' };
        tracked.inProject = false;
      }
      if (plan.openedBy) {
        tracked.openedBy = plan.openedBy;
        tracked.writesByCard = !plan.readOnly && tracked.policy.isolation !== 'readonly';
        tracked.policy = { ...tracked.policy, isolation: 'readonly' };
      }
      // 计划节点和审阅：占用一个角色会话（优先上次用过的原生会话），Run 沿用它的原生会话
      const slot = this.poolSlot(subtaskId, plan);
      if (slot) {
        tracked.lease = this.pool.acquire(slot.key, plan.threadId);
        tracked.run = store.runs.setRoleSession(tracked.run.id, tracked.lease.session.id, tracked.lease.session.nativeThreadId);
      }
      return tracked;
    });

    // 排着的 @ 在这一轮的开头交给它（AU-09 3b）
    const notes = this.deps.startNotes?.(live.run);
    if (notes) plan = { ...plan, prompt: `${plan.prompt}\n\n${notes}` };
    // 上几轮批准过、没收到结果的对外操作：没有时提示词一个字不变
    const unclear = live.mode === 'work' ? unclearChangesNote(store, live.subtask) : undefined;
    if (unclear) plan = { ...plan, prompt: `${plan.prompt}\n\n${unclear}` };
    try {
      const runtime = await this.readyRuntime(executor);
      live.worktree = await this.ensureWorktree(live);
      live.ownDir = longPath(live.worktree);
      await this.watchReadonly(live);
      // 启动中叫停（P4-12 三个停止时点之一）：执行器还没起就不起了，免得起来再杀
      if (live.cancelRequested) return this.finishCancelled(live);
      // 启动中切了分支：项目已经暂停，执行器不起了
      if (this.branchMoved(live)) return this.finishInterrupted(live, REASON.interrupted, 'branch_changed');
      live.handle = await this.startRuntime(runtime, live, plan);
      if (live.handle.pid) {
        store.runs.setPid(live.run.id, live.handle.pid);
        live.rootIdentity = this.recordRoot(live, live.handle.pid);
      }
    } catch (error) {
      if (this.stopping) return;
      if (error instanceof StoppedBeforeStart) return this.finishCancelled(live);
      const resumed = live.lease ? !!live.lease.session.nativeThreadId : !!plan.threadId;
      // PalDock 自己的检查没过：原样显示；续做时仍标成续做失败（协调助手据此换新会话重试，和以前一样）
      const reason =
        error instanceof ReasonError
          ? resumed
            ? REASON.resumeBlocked(live.run.runtime, error.message)
            : error.message
          : (resumed ? REASON.resumeFailed : REASON.startFailed)(live.run.runtime, errorKindOf(error), errorText(error), quotaSaid(errorKindOf(error), errorText(error)));
      if (resumed) this.publish([store.runs.addNotice(live.run.id, 'resume_failed', reason)]);
      return this.finishFailed(live, reason, error instanceof ReasonError ? 'not_ready' : `${resumed ? 'resume' : 'start'}_${errorKindOf(error)}`);
    }
    for (const reply of live.pendingReplies.splice(0)) live.handle.respondApproval(...reply);
    if (this.stopping) return live.handle.dispose();
    // 启动期间这次 Run 已经收尾（例如叫停后启动失败之外的收尾路径）：起来的执行器直接结束，不留孤儿进程
    if (this.live.get(live.subtask.id) !== live) return live.handle.dispose();
    if (live.cancelRequested) await this.interrupt(live);
    // 执行器起来的途中切了分支：那时还没有句柄可以中断，现在补上，不能项目暂停了这一轮还在跑
    else if (live.guard?.tripped) this.halt(live);
  }

  /**
   * 启动执行器。用角色会话时：会话已有原生会话就续用（cwd 切到这一轮的 worktree，只发任务包），
   * 新会话首轮带角色说明和前一个会话留下的摘要；续用失败时换下这个会话，开新会话重试一次。
   */
  private async startRuntime(runtime: RuntimeAdapter, live: LiveRun, plan: RunPlan): Promise<RuntimeRun> {
    const { store } = this.deps;
    const mcpServer = this.mcpServerFor(live.run, live.role);
    // 发出去之前存一份运行快照（AU-03）：发了什么就记什么
    const start = async (request: { prompt: string; resumeThreadId?: string; instructions?: string }, parts: SentParts) => {
      await this.recordLaunch(live, runtime, request, parts);
      // 备开工说明的这一会儿里叫停了：执行器还没起，就不起了（和 launch 里建好工作目录后的那次检查是同一条）
      if (live.cancelRequested) throw new StoppedBeforeStart();
      return runtime.start(
        {
          runId: live.run.id,
          cwd: live.worktree!,
          prompt: request.prompt,
          ...(request.resumeThreadId ? { resumeThreadId: request.resumeThreadId, sessionUsage: store.runs.sessionUsage(request.resumeThreadId) } : {}),
          ...(mcpServer ? { mcpServer } : {}),
          ...(live.run.model ? { model: live.run.model } : {}),
          ...(request.instructions ? { instructions: request.instructions } : {}),
          // 项目设成只读：可写角色也按只读沙箱起（Codex 沙箱里的改动不来问宿主，只能在这里挡）
          ...(live.policy.isolation === 'readonly' || this.projectReadOnly(live) ? { readOnly: true } : {}),
          // 评估开关开着时协调助手那一轮不给 PowerShell：宿主的只读判断只认得 Bash 那种写法（监督线程 2026-12-09 定）；
          // Codex 不起自己的子代理（multi_agent）：子代理不走 PalDock 的派工，审批和沙箱都没验证过（重跑 B 第二段之后定）
          ...(this.coordinatorReadOnlyRound(live) ? { disallowedTools: ['PowerShell'], disabledFeatures: ['multi_agent'] } : {}),
          // 执行器自己结束进程树之前，也要等叫停时的第一份快照拍完（限时，见 checkExit）
          beforeExit: () => Promise.all([this.recordLeftover(live), live.exitSnapshot]).then(() => undefined),
        },
        (event) => this.onEvent(live, event),
      );
    };
    const brief = await this.grantBrief(live);
    const background = await this.memoryBackground(live);
    // 项目背景在任务包前面（成员那一轮；没有记忆时提示词和原来逐字节一样）
    const packetFor = (task: string) => (background && 'text' in background ? `${background.text}\n\n${task}` : task);
    const lease = live.lease;
    if (!lease) {
      const packet = packetFor(plan.prompt);
      return start(
        { prompt: brief ? `${brief}\n\n${packet}` : packet, ...(plan.threadId ? { resumeThreadId: plan.threadId } : {}), ...(plan.instructions ? { instructions: plan.instructions } : {}) },
        { task: plan.prompt, background, brief, handoff: null, resumed: !!plan.threadId, wake: plan.wake },
      );
    }
    const turn = (fresh: boolean): [Parameters<typeof start>[0], SentParts] => {
      const handoff = fresh ? this.pool.inheritedSummary(live.lease!.session) : null;
      const task = this.taskFor(live, plan, fresh ? null : live.lease!.session.nativeThreadId);
      return [
        {
          prompt: roleTurnPrompt({ worktree: live.worktree!, packet: packetFor(task), inheritedSummary: handoff, writeSummary: live.lease!.summaryTurn, ...(brief ? { brief } : {}) }),
          ...(fresh ? { instructions: instructionsFor(store, live.task.workspaceId, live.role) } : { resumeThreadId: live.lease!.session.nativeThreadId! }),
        },
        { task, background, brief, handoff, resumed: !fresh, wake: plan.wake },
      ];
    };
    if (!lease.session.nativeThreadId) return start(...turn(true));
    try {
      return await start(...turn(false));
    } catch (error) {
      // 服务在退出：不是会话续不上，不能换掉这个会话
      if (this.stopping || error instanceof StoppedBeforeStart) throw error;
      // 原生会话续不上（被删、执行器换了）：换下它，开新会话重试一次
      this.deps.log(`role session ${lease.session.id} resume failed, starting a new one: ${errorText(error)}`);
      this.publish([store.runs.addNotice(live.run.id, 'resume_failed', REASON.sessionReset(errorText(error)))]);
      this.pool.abandon(lease);
      const slot = { workspaceId: lease.session.workspaceId, role: lease.session.role, executor: lease.session.executor };
      live.lease = this.pool.createFresh(slot);
      live.run = store.runs.setRoleSession(live.run.id, live.lease.session.id, null);
      return start(...turn(true));
    }
  }

  /**
   * 这一轮发的任务：提示词只写了「接着做」、而实际用的不是写它时的那个会话（续不上换了新会话，或者那个会话被别的步骤占着、
   * 借到了另一个）时，前面补上整份节点提示词，不然助手不知道这一步要做什么。
   */
  private taskFor(live: LiveRun, plan: RunPlan, threadId: string | null): string {
    const full = plan.continues && (!threadId || threadId !== plan.threadId) ? this.deps.fullPrompt?.(live.subtask) : undefined;
    return full ? continuedPrompt(full, plan.prompt) : plan.prompt;
  }

  /**
   * 运行快照（AU-03）：按实际发给执行器的内容分段存。续用原生会话的那一轮角色说明没有重新下发，如实写「沿用」，不当成又发了一遍；
   * 项目背景这轮还没有内容（P5 接记忆后在这里），写「无」。存不下来只记日志，不挡开工。
   */
  private async recordLaunch(live: LiveRun, runtime: RuntimeAdapter, request: { prompt: string; resumeThreadId?: string; instructions?: string }, parts: SentParts): Promise<void> {
    const { store } = this.deps;
    // 在项目目录里干活的 Run 开工快照已经读过分支和 HEAD，不再多起一次 git
    const at = live.snapshot
      ? { branch: live.snapshot.branch, head: live.snapshot.head }
      : live.worktree
        ? await branchAndHead(live.worktree).catch(() => ({ branch: null, head: null }))
        : { branch: null, head: null };
    // 有缓存：中途刚升级过执行器的，几分钟里可能还是上一个版本
    const runtimeVersion = await runtime.discover().then((d) => d.version ?? null, () => null);
    // 读分支期间服务在退出：不写库也不起执行器（外层 catch 见 stopping 直接返回）
    if (this.stopping) throw new Error('服务正在退出');
    try {
      // 续用会话：指向这个会话最近一次真正下发角色说明的那次 Run（之前没记过的写明）
      const origin = !request.instructions && request.resumeThreadId ? store.launches.roleOrigin(request.resumeThreadId) : undefined;
      const role = request.instructions
        ? { body: request.instructions }
        : parts.resumed
          ? { body: null, note: origin ? '沿用会话开始时的角色说明，这一轮没有重新下发' : '沿用会话开始时的角色说明，这一轮没有重新下发；那一次在改版前，当时未记录', ...(origin ? { ref: origin } : {}) }
          : { body: null, note: '这一轮没有单独的角色说明' };
      store.launches.record({
        runId: live.run.id,
        // 角色说明固定在第一段（roleOrigin 按位置取）
        segments: [
          { kind: 'role', ...role },
          wakeSegment(parts.wake),
          backgroundSegment(parts.background),
          { kind: 'task', body: parts.task },
          { kind: 'brief', body: parts.brief ?? null, ...(parts.brief ? {} : { note: '这一轮没有工作方式说明' }) },
          live.grant
            ? { kind: 'grant', body: null, note: '见这次 Run 的授权快照', ref: { runId: live.run.id } }
            : { kind: 'grant', body: null, note: live.mode === 'work' ? '这一轮没有记授权快照' : '这一轮没有授权快照（协调助手、审阅和只读对话不按项目授权派工）' },
          { kind: 'handoff', body: parts.handoff, ...(parts.handoff ? {} : { note: '没有交接内容' }) },
          { kind: 'sent', body: request.prompt },
        ],
        requirementVersion: store.requirements.current(live.task.id, live.subtask.id)?.version ?? null,
        runtime: live.run.runtime,
        modelConfigured: live.run.model,
        cwd: live.worktree ?? null,
        ...at,
        runtimeVersion,
        appVersion: this.deps.appVersion ?? null,
      });
    } catch (error) {
      this.deps.log(`run ${live.run.id} launch snapshot failed: ${errorText(error)}`);
    }
  }

  /** 成员（不是协调助手、不是对话任务）那一轮的项目背景：按任务目标查项目记忆（监督审 V12）。 */
  private async memoryBackground(live: LiveRun): Promise<MemoryBackground | undefined> {
    if (live.role === 'coordinator' || live.mode === 'conversation') return undefined;
    const memory = this.deps.memory?.();
    if (!memory) return undefined;
    try {
      // 最多等 MEMORY_WAIT_MS（R3）：到点不带项目背景先开工，快照里写原因
      const got = await waitAtMost(memory.background(live.task.workspaceId, live.subtask.goal || live.task.goal), this.deps.memoryWaitMs ?? MEMORY_WAIT_MS);
      if (!got.late) return got.value;
      this.deps.log(`run ${live.run.id} memory background late, starting without it`);
      return { unavailable: MEMORY_LATE };
    } catch (error) {
      this.deps.log(`run ${live.run.id} memory background failed: ${errorText(error)}`);
      return undefined;
    }
  }

  /**
   * 任务授权记录（P4-14）：工作 Run 开始时按项目授权、角色和真实的工作区方式算一份范围，存成这次 Run 的快照，
   * 返回发给助手的「工作方式」。协调助手的对话 Run 和审阅 Run 不在这里（审阅的说明在审阅提示词里）。
   */
  private async grantBrief(live: LiveRun): Promise<string | undefined> {
    if (live.mode !== 'work' || !live.worktree) return undefined;
    const { store } = this.deps;
    const workspace = store.tasks.getWorkspace(live.task.workspaceId)!;
    const shared = live.worktree === workspace.rootPath || isInsideReal(live.worktree, workspace.rootPath) && isInsideReal(workspace.rootPath, live.worktree);
    const hasUpstream = (nodeOf(store, live.subtask)?.dependsOn.length ?? 0) > 0;
    const subtask = store.tasks.getSubtask(live.subtask.id) ?? live.subtask;
    const verify = !hasUpstream ? null : shared ? ({ kind: 'uncommitted' } as const) : subtask.baseCommit ? ({ kind: 'commit', sha: subtask.baseCommit } as const) : null;
    const scope = deriveScope(store.grants.project(workspace.id), {
      role: live.role,
      workspaceMode: shared ? 'current' : 'worktree',
      cwd: live.worktree,
      projectRoot: workspace.rootPath,
      verify,
    });
    if (live.policy.isolation === 'readonly') scope.writeDirs = [];
    // 本仓库已登记的工作树可以只读盘点（P4-15）：读范围里带上它们
    const trees = await registeredWorktrees(workspace.rootPath).catch(() => []);
    scope.readDirs = [...new Set([...scope.readDirs, live.worktree, ...trees])];
    live.grant = scope;
    store.grants.recordRun({
      runId: live.run.id,
      subtaskId: live.subtask.id,
      role: live.role,
      executor: live.run.runtime,
      platform: process.platform,
      workspaceMode: scope.workspaceMode,
      scope,
      enforcement: Object.fromEntries(Object.keys(scope.tiers).map((op) => [op, grantEnforcementOf(live.run.runtime, process.platform, op as keyof typeof scope.tiers)])),
    });
    return `${workBrief(scope, scopeBrief(scope), shared ? null : subtask.branch)}\n${HOSTED_HINT}`;
  }

  private track(run: RunRecord, subtask: SubtaskRecord, task: TaskRecord, role: string): LiveRun {
    const live: LiveRun = {
      run,
      subtask,
      task,
      role,
      mode: run.purpose === 'review' || run.purpose === 'kickoff' || run.purpose === 'reply' ? 'review' : task.kind === 'conversation' ? 'conversation' : 'work',
      kickoff: run.purpose === 'kickoff',
      reply: run.purpose === 'reply',
      spoke: false,
      worktree: subtask.worktreePath ?? undefined,
      ...(subtask.worktreePath ? { ownDir: longPath(subtask.worktreePath) } : {}),
      handle: undefined,
      pendingReplies: [],
      credentialHints: new Map(),
      splitAsked: false,
      installNoted: false,
      shellDir: undefined,
      shellLost: false,
      shellAsks: new Map(),
      approvals: new Map(),
      delegated: new Map(),
      seat: !!run.sessionId && this.deps.store.coordinator.getMainSession(run.sessionId)?.lane === 'delegate',
      output: '',
      flushTimer: undefined,
      cancelRequested: false,
      check: new AbortController(),
      lease: undefined,
      policy: { isolation: 'worktree', approval: 'worktree_auto' },
      inProject: false,
      snapshot: undefined,
      guard: undefined,
      approvalGroup: undefined,
      writeRequests: new Map(),
    };
    // 开工会、答复轮、代批席位：只读由宿主定（执行器按只读起），不按角色的隔离方式，也不占项目目录
    const side = live.kickoff || live.reply || live.seat;
    live.policy = side ? { ...this.policyOf(task, subtask, role, live.mode), isolation: 'readonly' } : this.policyOf(task, subtask, role, live.mode);
    live.inProject = !side && this.occupiesProject(task, subtask, role, live.mode);
    this.live.set(subtask.id, live);
    return live;
  }

  /**
   * 写入型子任务的 worktree 只建一次（数据根下，分支名小写），之后各次 Run 共用。
   * 任务编号取 12 位十六进制（48 位）；计划节点再加上节点键，同一任务的各节点互不干扰。
   */
  private async ensureWorktree(live: LiveRun): Promise<string> {
    const workspace = this.deps.store.tasks.getWorkspace(live.task.workspaceId)!;
    // 开工会那一轮、答复轮只读：用节点已有的工作目录；还没有、或者已经被清理掉了就看项目目录，
    // 不提前建也不重建 worktree（有上游的节点要等上游合进来才从集成分支建；清理掉的等改要求后续做时再重建）
    if (live.kickoff || live.reply) return live.subtask.worktreePath && existsSync(live.subtask.worktreePath) ? live.subtask.worktreePath : workspace.rootPath;
    // 个人空间（AU-16）：不是 git 仓库，工作目录就是它的文件夹，不建 worktree、不拍快照
    if (workspace.kind === 'personal') return workspace.rootPath;
    // 代批席位只看项目目录：单人模式设成独立工作目录时也不建、不用单人的那个工作树
    if (live.seat) return workspace.rootPath;
    // 在项目目录里干活（当前工作区方式的计划节点与审阅、直接写入者、单人主会话）：工作目录就是项目根目录，不建 worktree，
    // 也不把它记成 worktree（记成 worktree 会被当成 PalDock 的目录清理）；记下开始前已有的改动，交付时不算进去
    const soloWorktree = live.task.kind === 'conversation' && this.deps.store.projectSettings.get(live.task.workspaceId).soloIsolation === 'worktree';
    if (live.inProject && !soloWorktree) {
      await this.startSnapshot(live, workspace.rootPath);
      return workspace.rootPath;
    }
    // 主会话（和单人模式改完后的审阅）：单人模式独立 worktree 时用那个长期的 worktree，其余在项目根目录里
    if (live.task.kind === 'conversation') {
      const settings = this.deps.store.projectSettings.get(live.task.workspaceId);
      const soloWorktree = settings.mode === 'solo' && settings.soloIsolation === 'worktree';
      if (live.mode === 'review') return soloWorktree && live.subtask.worktreePath ? live.subtask.worktreePath : workspace.rootPath;
      return soloWorktree ? this.soloWorktree(live, workspace.rootPath) : workspace.rootPath;
    }
    if (live.subtask.worktreePath) {
      if (!existsSync(live.subtask.worktreePath)) await this.rebuildWorktree(live, workspace.rootPath);
      return live.subtask.worktreePath;
    }
    const key = taskKey(live.task.id).slice(0, 12);
    // 运行中改计划时被替换的节点会建同名的新子任务：第 2 版起建的子任务带上版本号，不落进旧子任务的 worktree 和分支
    const revision = live.subtask.planId ? (this.deps.store.plans.getPlan(live.subtask.planId)?.revision ?? 1) : 1;
    const node = live.subtask.nodeKey ? `-${live.subtask.nodeKey}${revision > 1 ? `-r${revision}` : ''}` : '';
    const slug = `${key}${node}`;
    const path = join(this.deps.dataRoot, 'worktrees', slug);
    const branch = `${this.limits.branchPrefix}${slug}`;
    const base = await this.worktreeBase(live.task, workspace.rootPath);
    mkdirSync(join(this.deps.dataRoot, 'worktrees'), { recursive: true });
    const start = await addWorktree(workspace.rootPath, path, branch, base);
    const updated = this.deps.store.tasks.setWorktree(live.subtask.id, path, branch, start);
    if (updated) live.subtask = updated;
    return path;
  }

  /**
   * 记下的工作目录被清理了（做完的步骤被改要求重开时常见，AU-10）：在原位置重建。分支还在就检出它，之前的提交都在；
   * 分支也删了就从现在的起点（集成分支，已含这一步合并过的改动）新建，起点跟着改，交付时只算这次的改动。
   */
  private async rebuildWorktree(live: LiveRun, repo: string): Promise<void> {
    const { worktreePath, branch } = live.subtask;
    if (!worktreePath || !branch) return;
    const kept = await branchCommit(repo, branch).then(() => true, () => false);
    const base = await this.worktreeBase(live.task, repo);
    mkdirSync(join(this.deps.dataRoot, 'worktrees'), { recursive: true });
    await addWorktree(repo, worktreePath, branch, base);
    if (kept) return;
    const updated = this.deps.store.tasks.setWorktreeBase(live.subtask.id, base);
    if (updated) live.subtask = updated;
  }

  /**
   * 在项目目录里干活的 Run 开始时给工作区拍快照（2026-11-26 已定）：之后按两次快照的差算这次的改动，不动用户的暂存区。
   * 同时记下分支和 HEAD，供分支保护核对。
   */
  private async startSnapshot(live: LiveRun, repo: string): Promise<void> {
    const { branch, head } = await branchAndHead(repo);
    // 每轮开始前核对：同一任务上一轮在别的分支上，说明你中途切了分支，暂停，不在新分支上接着写
    const previous = this.deps.store.git.lastSnapshotOfTask(live.task.id);
    const resumedAt = this.deps.store.tasks.getWorkspace(live.task.workspaceId)?.resumedAt;
    if (previous && previous.branch !== branch && !(resumedAt && previous.createdAt <= resumedAt)) {
      const reason = REASON.branchChanged(previous.branch, branch);
      this.publish(this.deps.store.tasks.setPaused(live.task.workspaceId, reason).events);
      this.notifyBranch(live, reason, []);
      throw new ReasonError(reason);
    }
    if (!branch) throw new ReasonError(REASON.detachedHead);
    // 暂存区保护（0.3.7）：记下开始时的暂存区；读不出来（比如有未解决的合并冲突）就不开始，不能当成「没变」
    const index = await indexTree(repo, join(this.deps.dataRoot, 'tmp')).catch((error: unknown) => {
      throw new ReasonError(REASON.indexUnreadable(errorText(error)));
    });
    const startTree = await snapshotTree(repo, join(this.deps.dataRoot, 'tmp'));
    live.snapshot = { startTree, branch, head, ended: false, index };
    this.deps.store.git.startSnapshot({ runId: live.run.id, workspaceId: live.task.workspaceId, branch, head, startTree });
    this.watchBranch(live, repo);
  }

  /**
   * 分支保护（运行中）：监视 git 目录里的 HEAD（fs.watch 加每秒一次的轮询兜底，Windows 上 watch 可能漏事件）。
   * 切了分支：暂停这个项目的写入，中止检查命令、中断这一轮并结束执行器的进程树（含正在跑的测试），列出这段时间变动的文件告诉你。
   * 检测到之前已经启动的进程可能已经写了文件，无法撤销，只能报告。
   */
  private watchBranch(live: LiveRun, repo: string): void {
    const gitDir = gitDirOf(repo);
    const headRef = readHeadRef(gitDir);
    const check = () => {
      if (this.stopping || !live.guard || live.guard.tripped) return;
      if (readHeadRef(gitDir) !== live.guard.headRef) this.branchChanged(live, repo);
    };
    let watcher: FSWatcher | undefined;
    try {
      watcher = watch(gitDir, (_event, file) => {
        if (!file || String(file) === 'HEAD') check();
      });
      watcher.on('error', () => {});
    } catch {
      // 监视不了就只靠轮询
    }
    const timer = setInterval(check, this.limits.branchPollMs ?? 1000);
    timer.unref();
    live.guard = { headRef, gitDir, tripped: false, stop: () => (clearInterval(timer), watcher?.close()) };
  }

  /** 核对点（审批放行前、取证时）：分支变了就按切换处理。返回真表示已经变了。 */
  private branchMoved(live: LiveRun): boolean {
    if (!live.guard || !live.worktree) return false;
    if (!live.guard.tripped && readHeadRef(live.guard.gitDir) !== live.guard.headRef) this.branchChanged(live, live.worktree);
    return live.guard.tripped;
  }

  private branchChanged(live: LiveRun, repo: string): void {
    const guard = live.guard!;
    guard.tripped = true;
    const now = readHeadRef(guard.gitDir);
    const name = (ref: string) => ref.replace(/^ref: refs\/heads\//, '') || '（读不到）';
    const reason = REASON.branchChanged(name(guard.headRef), name(now));
    const detectedAt = Date.now();
    this.publish(this.deps.store.tasks.setPaused(live.task.workspaceId, reason).events);
    this.publish([this.deps.store.runs.addNotice(live.run.id, 'branch_changed', reason)]);
    live.check.abort();
    this.halt(live);
    // 这段时间变动的文件（含切换后已经写进去的，无法撤销）
    const start = live.snapshot?.startTree;
    // 记进进行中的收尾：退出时等它做完，免得在数据库关闭后写入
    this.background(
      (async () => {
        const changed = start ? await treeChangedFiles(repo, start, await snapshotTree(repo, join(this.deps.dataRoot, 'tmp'))).catch(() => []) : [];
        if (this.stopping) return;
        this.deps.log(`branch changed for run ${live.run.id} after ${Date.now() - detectedAt}ms; changed files: ${changed.join(', ')}`);
        this.notifyBranch(live, reason, changed);
      })(),
    );
  }

  /** 中断这一轮；中断不一定能让执行器马上停，稍后结束整棵进程树。执行器还没起来时什么都不做，由 launch 补上。 */
  private halt(live: LiveRun): void {
    void live.handle?.cancel().catch(() => {});
    setTimeout(() => void live.handle?.dispose().catch(() => {}), 2000).unref();
  }

  /** 在这个项目的主会话里留一条通知（桌面「待我处理」和对话里都看得到，没人看时按规则发到手机）。 */
  private notifyBranch(live: LiveRun, reason: string, changed: readonly string[]): void {
    // 通知放进项目最近活跃的会话；一个都没有就新建（以前是最早建的那个，默认会话现在可以删）
    const session = landingSession(this.deps.store, live.task.workspaceId, (events) => this.publish(events));
    const files = changed.length > 0 ? `\n这段时间工作区里变动的文件（切换前后都有可能，已经写入的无法撤销）：\n${changed.slice(0, 50).map((f) => `- ${f}`).join('\n')}` : '';
    const body = `${reason}。正在跑的执行已中断（含测试）。请在「项目」页选择「在新分支上继续」或「取消」。${files}`;
    this.publish(this.deps.store.coordinator.addNotice({ sessionId: session.sessionId, runId: live.run.id, kind: 'info', body }).events);
  }

  /** 结束快照（取证时、或 Run 结束时）；返回这段时间改动的文件。 */
  private async endSnapshot(live: LiveRun, repo: string): Promise<string[]> {
    return (await this.endSnapshotDiff(live, repo))?.files ?? [];
  }

  /** 结束快照并给出这一轮的改动：文件和统计都以开工时的快照为基线（不含开工前就有的未提交改动）。没有快照时返回 undefined。 */
  private async endSnapshotDiff(live: LiveRun, repo: string): Promise<{ files: string[]; stat: string } | undefined> {
    if (!live.snapshot || live.snapshot.ended) return undefined;
    live.snapshot.ended = true;
    const endTree = await snapshotTree(repo, join(this.deps.dataRoot, 'tmp'));
    this.deps.store.git.endSnapshot(live.run.id, endTree);
    await this.checkIndex(live, repo);
    const [files, stat] = await Promise.all([treeChangedFiles(repo, live.snapshot.startTree, endTree), treeDiffStat(repo, live.snapshot.startTree, endTree)]);
    this.noteReadonlyChanged(live, files);
    return { files, stat };
  }

  /** 只读角色的这一轮要不要做前后对比（决定 83，评估开关后面）：开工会那一轮什么都不让跑，不算。 */
  private readonlyWatched(live: LiveRun): boolean {
    return coordinatorEvalOn() && live.policy.isolation === 'readonly' && !live.kickoff;
  }

  /**
   * 决定 83 的兜底（评估开关后面）：只读角色这一轮开始时记下工作区。在项目目录里干活的已经有开工快照（结束时 endSnapshotDiff 对比）；
   * 在自己或别人的工作树里（工作树方式的审阅、调研）另拍一份，release 时对比。拍不了（不是 git 仓库之类）就不对比。
   */
  private async watchReadonly(live: LiveRun): Promise<void> {
    if (!this.readonlyWatched(live) || live.snapshot || !live.worktree) return;
    live.readonlyBaseline = await snapshotTree(live.worktree, join(this.deps.dataRoot, 'tmp')).catch(() => undefined);
  }

  /** 工作树方式的那份对比（release 时在后台做）。 */
  private async readonlyDiff(live: LiveRun, worktree: string, baseline: string): Promise<void> {
    const files = await treeChangedFiles(worktree, baseline, await snapshotTree(worktree, join(this.deps.dataRoot, 'tmp')));
    if (!this.stopping) this.noteReadonlyChanged(live, files);
  }

  /**
   * 只读角色这一轮前后工作区有文件变了：记一条审计（团队动态里显示），只提醒、不判失败、不拦任何东西。
   * 同一个工作区里可能有别的步骤同时在跑，变了不一定是它改的，提醒里写明。文件名最多列 READONLY_CHANGED_SHOWN 个。
   */
  private noteReadonlyChanged(live: LiveRun, files: readonly string[]): void {
    if (files.length === 0 || !this.readonlyWatched(live)) return;
    const shown = files.slice(0, READONLY_CHANGED_SHOWN).join('、');
    const target = files.length > READONLY_CHANGED_SHOWN ? `${shown} 等 ${files.length} 个` : shown;
    this.deps.store.audit.append(`run:${live.run.id}`, 'readonly.changed', target.slice(0, 600), `${READONLY_CHANGED}:${files.length}`);
  }

  /**
   * 暂存区保护（0.3.7）：这一轮结束时暂存区和开始时不一样（助手 git add 了、执行器沙箱里绕过了拦截，或你同时暂存了），
   * 暂停这个项目，提出「保留 / 恢复」卡片，默认不自动恢复。读不出暂存区时也暂停并照实说明，不当成「没变」。
   */
  private async checkIndex(live: LiveRun, repo: string): Promise<void> {
    const before = live.snapshot!.index;
    let after: string;
    try {
      after = await indexTree(repo, join(this.deps.dataRoot, 'tmp'));
    } catch (error) {
      const reason = REASON.indexUncheckable(errorText(error));
      this.publish(this.deps.store.tasks.setPaused(live.task.workspaceId, reason).events);
      this.publish([this.deps.store.runs.addNotice(live.run.id, 'index_changed', reason)]);
      return;
    }
    if (after === before) return;
    const paths = (await git(repo, ['-c', 'core.quotepath=false', 'diff-tree', '-r', '--name-only', '-z', before, after])).split('\0').filter((f) => f !== '');
    this.deps.log(`index changed during run ${live.run.id}: ${paths.join(', ')}`);
    const gitOps = this.deps.gitOps?.();
    if (gitOps) gitOps.proposeIndexChange(live.task.workspaceId, live.run.id, before, after, paths);
    else this.publish(this.deps.store.tasks.setPaused(live.task.workspaceId, `${REASON.indexChanged(paths)}，请在「项目」页确认`).events);
    this.publish([this.deps.store.runs.addNotice(live.run.id, 'index_changed', REASON.indexChanged(paths.slice(0, 20)))]);
  }

  /** 宿主自己改了暂存区（提交卡片、恢复卡片）：这个项目里正在跑的 Run 以现在的暂存区为准，免得结束时误报。 */
  async rebaseIndex(workspaceId: string): Promise<void> {
    for (const live of this.live.values()) {
      if (live.task.workspaceId !== workspaceId || !live.snapshot || live.snapshot.ended || !live.worktree) continue;
      live.snapshot.index = await indexTree(live.worktree, join(this.deps.dataRoot, 'tmp')).catch(() => live.snapshot!.index);
    }
  }

  /** 单人模式的独立 worktree：每个项目一个（`paldock/solo-<项目>`），第一次用时从项目 HEAD 建，之后一直用；改动留在那里由你合。 */
  private async soloWorktree(live: LiveRun, repo: string): Promise<string> {
    if (live.subtask.worktreePath) return live.subtask.worktreePath;
    const slug = `solo-${taskKey(live.task.workspaceId).slice(0, 12)}`;
    const path = join(this.deps.dataRoot, 'worktrees', slug);
    mkdirSync(join(this.deps.dataRoot, 'worktrees'), { recursive: true });
    const start = await addWorktree(repo, path, `${this.limits.branchPrefix}${slug}`, 'HEAD');
    const updated = this.deps.store.tasks.setWorktree(live.subtask.id, path, `${this.limits.branchPrefix}${slug}`, start);
    if (updated) live.subtask = updated;
    return path;
  }

  /**
   * 新任务从项目 HEAD 出发；接续的任务从来源任务的分支出发（包含它提交的改动）；
   * 按计划拆分的任务从集成分支当时的最新提交出发（上游合进去的改动下游都看得到）。
   */
  private async worktreeBase(task: TaskRecord, repo: string): Promise<string> {
    const integration = task.integrationBranch;
    if (integration) {
      return branchCommit(repo, integration).catch(() => {
        throw new ReasonError(REASON.taskBranchMissing(integration));
      });
    }
    const source = task.continuedFromTaskId ? this.deps.store.tasks.getSubtaskOfTask(task.continuedFromTaskId) : undefined;
    if (!source?.branch) {
      return headCommit(repo).catch(() => {
        throw new ReasonError(REASON.noCommits);
      });
    }
    const branch = source.branch;
    return branchCommit(repo, branch).catch(() => {
      throw new ReasonError(REASON.continuedBranchMissing(branch));
    });
  }

  private onEvent(live: LiveRun, event: RuntimeEvent): void {
    if (this.stopping) return;
    try {
      this.handle(live, event);
    } catch (error) {
      // 状态写入失败（例如版本冲突）不能让执行器事件循环崩溃；记录后按失败收尾
      this.deps.log(`run ${live.run.id} event ${event.type} failed: ${errorText(error)}`);
      if (TERMINAL_EVENTS.has(event.type) && this.live.get(live.subtask.id) === live) this.finish(live, 'failed', 'blocked', REASON.internalError(errorText(error)), 'internal');
    }
  }

  private handle(live: LiveRun, event: RuntimeEvent): void {
    const { store } = this.deps;
    const kind = activityOf(event, live.activity?.kind);
    if (kind) live.activity = { atMs: Date.now(), kind };
    if (live.retry && modelAnswered(event)) this.noteRetry(live, undefined);
    if (bringsOutsideWords(event)) live.usedOtherTools = true;
    switch (event.type) {
      case 'reasoning':
        return;
      case 'retrying':
        return this.noteRetry(live, { sinceMs: live.retry?.sinceMs ?? Date.now(), nextMs: Date.now() + event.delayMs, kind: event.kind });
      case 'tool_activity':
        return this.noteTool(live, event.phase, event.kind);
      case 'thread':
        if (store.runs.recordThread(live.run, event.threadId)) live.run = { ...live.run, nativeThreadId: event.threadId };
        else this.deps.log(`run ${live.run.id} 的 thread 与记录不符`);
        if (live.lease) this.pool.recordThread(live.lease, event.threadId);
        return;
      case 'model':
        return store.launches.setModelReported(live.run.id, event.model);
      case 'turn':
        if (store.runs.recordTurn(live.run.id, event.turnId)) live.run = { ...live.run, nativeTurnId: event.turnId };
        // 早到的审批可能已让 Run 进入 waiting_approval，此时不回退
        return this.publish(live.run.status === 'starting' ? this.runTo(live, 'running') : []);
      case 'output_delta':
        live.spoke = true;
        live.output += event.text;
        this.deps.publishEphemeral({ type: 'run.output_delta', runId: live.run.id, text: event.text });
        // 协调助手的对话回复整轮存成一条（2026-11-27 实测：中途停顿超过检查点间隔会被拆成两条消息、两张卡片）；
        // 桌面上的流式显示走临时事件，不受影响。专业助手的长输出照旧按检查点分段存
        if (live.mode !== 'conversation') live.flushTimer ??= setTimeout(() => this.flushOutput(live), this.limits.outputCheckpointMs);
        return;
      case 'approval_request':
        if (event.request.writes?.length) live.writeRequests.set(event.request.nativeRequestId, event.request.writes);
        try {
          return this.onApprovalRequest(live, event.request);
        } catch (e) {
          // 判断出错也要给答复，不然执行器一直等、你也看不到卡片：拒绝并说明，不放行。审批已经建了才出错的，那张卡片作废
          this.deps.log(`run ${live.run.id} approval failed: ${e instanceof Error ? e.message : String(e)}`);
          this.onApprovalWithdrawn(live, event.request.nativeRequestId);
          return this.refuseWithNote(live, redactRequest(event.request), 'deny:judge_failed', '宿主判断这条请求时出错，没有执行。换一种更简单的写法再试。');
        }
      case 'file_written':
        return this.publish(this.deps.store.transaction(() => {
          this.recordWrites(live, event.writes);
          return this.settleWritten(live, event.writes.map((w) => w.path));
        }));
      case 'approval_result':
        // 命令走到项目外，Claude Code 自己把 Shell 退回了项目目录。这句话取自命令的输出，命令自己也打得出来：只在宿主记着 Shell 在项目外时才认
        if (event.shellReset && live.ownDir && live.shellDir && !live.shellLost && !this.projectDirs(live).some((root) => isInsideReal(root, live.shellDir!)) && isInsideReal(live.ownDir, event.shellReset) && isInsideReal(event.shellReset, live.ownDir)) live.shellDir = live.ownDir;
        return this.publish(this.settleResult(live, event.nativeRequestId, event.ok, event.detail));
      case 'user_question':
        return this.onUserQuestion(live, event.nativeRequestId, event.questions);
      case 'steer_status':
        return this.deps.onSteerStatus?.(live.run.id, event.id, event.status);
      case 'approval_withdrawn':
        return this.onApprovalWithdrawn(live, event.nativeRequestId);
      case 'notice':
        return this.publish([store.runs.addNotice(live.run.id, event.code, event.detail)]);
      case 'session_usage': {
        const thread = store.runs.getRun(live.run.id)?.nativeThreadId;
        if (thread) store.runs.noteSessionUsage(thread, event.total);
        return;
      }
      case 'completed':
        if (event.usage) store.runs.recordUsage(live.run.id, { ...event.usage, costUsd: event.usage.costUsd ?? null });
        return this.background(this.finishSucceeded(live, event.finalMessage));
      case 'failed':
        if (event.usage) store.runs.recordUsage(live.run.id, { ...event.usage, costUsd: event.usage.costUsd ?? null });
        return this.finishRunFailed(live, event);
      case 'interrupted':
        if (event.usage) store.runs.recordUsage(live.run.id, { ...event.usage, costUsd: event.usage.costUsd ?? null });
        return this.finishInterrupted(live, REASON.interrupted, 'interrupted');
      case 'disconnected':
        return this.background(this.reconcile(live, event.message));
    }
  }

  private onApprovalRequest(live: LiveRun, original: RuntimeApprovalRequest): void {
    // 审批说明、命令原文、执行器自述先脱敏再用（2026-11-30：远端地址里可能带令牌，不进审批卡片和审计）；
    // 脱敏只换掉凭据本身，路径和命令结构不变，不影响下面的分类
    let request: Judged = redactRequest(original);
    // Codex 报的是整个进程（/bin/zsh -lc '…'）：按里面那一段判，给人和席位看的仍是原文
    const inner = live.run.runtime === 'codex' && request.kind === 'command' && request.command ? unwrapShell(request.command) : null;
    if (inner) request = { ...judgedAs(request, inner.command), shell: request.shell ?? inner.shell, script: inner.command };
    // -EncodedCommand 解出来再判；解不出来的只能他批
    const encoded = request.kind === 'command' && request.command ? plainEncoded(request.command) : null;
    if (encoded?.scripts.length) request = { ...judgedAs(request, encoded.command), script: encoded.command, decoded: encoded.scripts.join('\n') };
    const written = plainEncoded((inner && original.command && unwrapShell(original.command)?.command) || (original.command ?? '')).command;
    if (request.kind === 'command' && [written, withoutBackticks(written) ?? written].some((c) => printedCredentials(environmentCalls(c), envValue).length > 0)) request = { ...request, printsCredentials: true };
    // 连网络路径、读剪贴板、提权只能他批。网络路径要在碰文件系统之前认出来：去看一眼它在不在，本身就连过去了
    const network = [request.cwd, ...(request.readPaths ?? [])].find((p) => p !== undefined && isNetworkPath(p) && (process.platform === 'win32' || p.startsWith('\\\\')));
    // 项目自己就在网络路径上：只有这一类不问，剪贴板和提权照旧
    const onNetwork = !!live.ownDir && isNetworkPath(live.ownDir);
    const windows = process.platform === 'win32';
    const raw = request.command ?? '';
    if (request.kind === 'command' && request.command && request.shell === 'powershell') request = judgedAs(request, plainPowershell(request.command, { drive: windows ? /^([A-Za-z]):/.exec(request.cwd ?? live.shellDir ?? live.ownDir ?? '')?.[1] : undefined }));
    if (request.kind === 'command' && request.command) request = judgedAs(request, plainPatterns(request.command, request.shell));
    const his = network !== undefined && !onNetwork ? networkNote(network) : request.kind === 'command' ? (userOnly(plainPatterns(raw, request.shell), request.shell, windows, !onNetwork) ?? userOnly(request.command ?? '', request.shell, windows, !onNetwork) ?? ([raw, request.command ?? ''].some(elevatesBehind) ? { kind: 'elevated' as const, note: '要换成管理员身份运行。' } : null) ?? ([raw, request.command ?? ''].some((c) => changesSettings(c)) ? { kind: 'settings' as const, note: SETTINGS_NOTE } : null) ?? (encoded?.unread ? { kind: 'encoded' as const, note: '命令是编码过的，解不出里面写的是什么。' } : null)) : null;
    if (his) request = { ...request, userOnly: his };
    const plain = (asked: Judged): Judged => {
      let request = asked;
      // Windows 上一个文件有好几种写法（短文件名、/c/x）：都换成真名再判
      if (windows && his?.kind !== 'network_path' && live.ownDir) {
        const long = (p: string) => (isNetworkPath(p) ? p : longPath(plainNames(p), request.cwd ?? live.ownDir));
        request = { ...request, ...(request.cwd ? { cwd: long(request.cwd) } : {}), ...(request.readPaths ? { readPaths: request.readPaths.map(long) } : {}), ...(request.paths ? { paths: request.paths.map(long) } : {}) };
        if (request.kind === 'command' && request.command) request = judgedAs(request, windowsWords(request.command, request.shell, dirsFrom(request.command, [request.cwd ?? live.shellDir ?? live.ownDir, live.ownDir])));
      }
      if (request.kind === 'command' && request.command && request.shell !== 'posix') request = judgedAs(request, environmentCalls(request.command));
      // echo $HOME 这类只打印几个无害变量的，按打印普通文字判
      if (request.kind === 'command' && request.command) request = judgedAs(request, withoutHarmlessVars(request.command, envValue));
      return request;
    };
    // curl -o /dev/null 这类丢掉输出的，没有写项目外的文件
    if (request.kind === 'command' && request.command) request = judgedAs(request, withoutNullOutput(request.command, request.shell));
    // 路径开头多写几个斜杠的，和写一个的是同一个地方；和短选项连着写的（-C/srv/repo），和分开写的一样：按平常的写法判，原来的读法留着，放行的那几条两种读法都要过（bothReadings）。
    // 网络路径上面已经认过；项目自己就在网络路径上的，那里的路径原样留着；Windows 上写给程序的开关（//S）也留着
    const single = request.kind === 'command' && request.command ? singleSlashed(request.command, request.shell, (word) => (onNetwork && isNetworkPath(word)) || (windows && isGitBashSwitch(word))) : request.command;
    const slashed = single === request.command ? undefined : plain(request).command;
    request = plain(single === undefined ? request : judgedAs(request, single));
    if (live.run.runtime === 'claude' && request.kind === 'command' && request.command && request.cwd === undefined) live.shellAsks.set(request.nativeRequestId, request.command);
    const inDirs = (command: string) => (live.ownDir ? inPackageDirs(command, live.ownDir, request.cwd ?? live.shellDir ?? live.ownDir, request.cwd === undefined && !!live.shellLost) : command);
    if (request.kind === 'command' && request.command) request = { ...judgedAs(request, inDirs(request.command)), ...(slashed !== undefined ? { slashed: inDirs(slashed) } : {}) };
    // 宿主直接放行（2026-11-25 / 11-26 已定：Windows 上可写角色「不隔离」，不逐条审批）：worktree 内的文件改动，
    // 以及 Claude 在 worktree 内跑的普通命令。Codex 的 workspace-write 沙箱本来就不会为这些来要审批，它来审批的命令
    // 都是要越过沙箱的，照旧审批；不认识的执行器同样按越过沙箱对待。规则见 domain 的 classifyCommand / isAutoApproved。
    // 协调助手的对话 Run 不自动放行。每次记一条审计。
    // 项目设置（2026-11-26 已定）：只读时写文件一律拒绝；审批严格度决定哪些由宿主直接放行。直接在项目目录里改时，工作目录就是项目目录。
    // 审批放行前核对分支：变了就不放行
    // 已叫停：不再记审批（停止后新增审批为 0），直接回 cancel
    if (live.cancelRequested || this.stopRequested(live.task.id)) {
      this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), 'deny:cancelled');
      return this.reply(live, request.nativeRequestId, 'cancel');
    }
    // Shell 命令都来问宿主以后（claude-adapter 的 --settings），以前 Claude 自己就放行的只读查看也会到这里：只看项目里不敏感的，任何一轮都放行
    if (live.kickoff && this.justLooks(live, request)) return this.allowLook(live, request);
    // 开工会那一轮只读、只交问题：执行器要的别的权限一律拒绝，不转给你
    if (live.kickoff) {
      this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), 'deny:kickoff');
      return this.reply(live, request.nativeRequestId, 'deny');
    }
    // 代批席位自己不能再申请批准（不递归、不自批）：项目里不敏感的只读查看放行，别的一律拒绝，不转给任何人
    if (live.seat) {
      const reads = this.justLooks(live, request);
      this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), reads ? 'allow:delegate_readonly' : 'deny:delegate_seat');
      return this.reply(live, request.nativeRequestId, reads ? 'allow_once' : 'deny');
    }
    // 个人空间（AU-16）只读由宿主保证：改文件、不是纯只读的命令、扩展权限一律拒绝，不转给你；读文件照现有规则往下走
    if (isPersonalSpace(this.deps.store, live.task.workspaceId) && !readsOnly(request) && !this.justLooks(live, request)) {
      this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), 'deny:personal_readonly');
      return this.reply(live, request.nativeRequestId, 'deny');
    }
    if (this.branchMoved(live)) return this.reply(live, request.nativeRequestId, 'deny');
    if (request.userOnly?.kind === 'network_path') return this.askApproval(live, request, undefined);
    if (live.ownDir) {
      let operation = operationOf(request, live.ownDir);
      const actor = `run:${live.run.id}`;
      // 宿主禁止写路径（P4-17，2026-12-01 Willem 定）：同仓库其他工作树、git 管理目录不许直接写，命中的直接拒绝、不转给你
      const own = live.ownDir;
      const same = (a: string, b: string) => isInsideReal(a, b) && isInsideReal(b, a);
      const hit = protectedWriteHit(request, {
        cwd: request.cwd ?? own,
        protectedPaths: protectedPathsOf(own, same),
        isInside: isInsideReal,
        resolve: (base, path) => resolve(base, path),
        shell: request.shell,
      });
      if (hit) {
        // 审计里带上原因（含完整的目标路径）：执行器把命令包成 powershell.exe -Command 时摘要被截断，事后要能对上是哪一步
        this.deps.store.audit.append(actor, 'approval.auto', `${request.summary.slice(0, 200)} ⟶ ${hit}`.slice(0, 600), 'deny:protected_path');
        this.publish([this.deps.store.runs.addNotice(live.run.id, 'protected_path_denied', `拒绝了：${hit}。同仓库其他工作树和 git 管理数据只能经你确认后由 PalDock 处理`)]);
        return this.reply(live, request.nativeRequestId, 'deny');
      }
      // 当前工作区方式：提交、推送、合并由你在对话里指挥（卡片确认），助手自己运行改仓库状态的 git 命令一律拒绝
      const current = modeOf(this.deps.store, live.task) === 'current';
      if (current && request.kind === 'command' && isGitWrite(request.command ?? '')) {
        this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), 'deny:git_write');
        this.publish([this.deps.store.runs.addNotice(live.run.id, 'git_write_denied', `拒绝了助手自己运行的 git 命令：${(request.command ?? '').slice(0, 200)}`)]);
        return this.reply(live, request.nativeRequestId, 'deny');
      }
      if (live.writesByCard && request.kind === 'file_change') return this.askApproval(live, request, undefined);
      if (live.policy.isolation === 'readonly' && request.kind === 'file_change') {
        this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), 'deny:readonly');
        return this.reply(live, request.nativeRequestId, 'deny');
      }
      const sensitive = (p: string) => this.sensitive(p);
      // 改文件工具直接改已有的凭据文件，和用命令改写它一样
      if (request.kind === 'file_change' && request.paths?.some((p) => existingCredential(resolve(request.cwd ?? own, p), sensitive))) return this.asksCredentialLoss(live, request);
      if (this.asksRemoteChange(live, request)) return;
      if (request.userOnly) return this.askApproval(live, request, undefined);
      // 除了这条命令还要别的：看命令判断不了，不放行、不交代批
      if (request.beyondCommand) return this.askApproval(live, request, undefined);
      // 读 git 凭据（.git/config、.git-credentials，2026-11-30 Willem 定）：远端地址可能带令牌，一律问你，不当成盘点或项目内命令放行
      // 点名看远端地址的（git remote -v）宿主先跑一遍：没有凭据的按只列名字往下判，有凭据的把去掉凭据的结果给它（2026-12-31）
      if (request.kind === 'command' && SENSITIVE_GIT.test(request.command ?? '')) {
        const look = remoteLook(request.command!, own, request.cwd, live.shellDir);
        if (!look || ('command' in look && SENSITIVE_GIT.test(look.command))) return this.askApproval(live, request, 'sensitive');
        if ('redacted' in look) return this.refuseWithNote(live, request, 'deny:git_remote_redacted', remoteNote(look, own));
        request = judgedAs(request, look.command);
      }
      // 叫醒看长任务结果的那一轮：只读这个子任务长任务的日志文件（在数据目录里，整个数据目录算敏感），只放行这几个文件本身（AU-14）
      if (this.readsOnlyJobLogs(live, request)) {
        this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), 'allow:read_job_log');
        return this.reply(live, request.nativeRequestId, 'allow_once');
      }
      const from = request.cwd ? [request.cwd] : [...new Set([live.shellDir ?? own, ...(live.shellLost ? [own] : [])])];
      if (request.kind === 'command' && [deletesCredentials, overwritesCredentials].some((loses) => loses(request.command ?? '', request.cwd ? from : [...from, own], sensitive))) return this.asksCredentialLoss(live, request);
      if (this.guardsCredentials(live, request)) return;
      // 搜索里排除掉的名字（--exclude=.env）不是要读的东西，后面的规则按去掉它们判；审批里给人看的仍是原文
      if (request.kind === 'command' && request.command) request = judgedAs(request, withoutExcludes(request.command));
      if (this.asksGit(live, request)) return;
      if (request.kind === 'command' && deletesRoot(request.command ?? '', own, from)) return this.asksRootDelete(live, request);
      // 按词看像碰了项目外（grep "/api/users" src、awk 的 /正则/），但每一段都认得、位置都核对过在自己目录里：不算
      if (operation === 'write_outside_worktree' && this.looks(live, request)?.sure) operation = 'run_command_in_worktree';
      // npm test、npm run build 这类：按 package.json 里现在写的正文判，不只看命令名
      const scripts = request.kind === 'command' ? lookAtScripts(request.command ?? '', own, request.cwd, request.shell, live.shellDir, live.shellLost, sensitive) : null;
      if (scripts && this.asksScripts(live, request, scripts)) return;
      if (scripts?.losesCredentials) return this.asksCredentialLoss(live, request);
      if (scripts?.deletesRoot) return this.asksRootDelete(live, request);
      if (scripts && operation === 'run_command_in_worktree') operation = scripts.verdict.operation;
      // 写着项目里的路径，其实是指到项目外的链接，或者通配符会把文件名变成选项：按碰了项目外算（按词看的规则只看字面）
      if (operation === 'run_command_in_worktree' && request.kind === 'command' && [...new Set(request.cwd ? [request.cwd] : [live.shellDir ?? own, own])].some((dir) => strayOperand(request.command ?? '', dir, own, this.projectDirs(live)))) operation = 'write_outside_worktree';
      if (operation === 'run_command_in_worktree' && request.kind === 'command' && !this.staysInProject(live, request)) operation = 'write_outside_worktree';
      if (operation === 'write_outside_worktree' && this.looksOutside(live, request)) request = { ...request, readsOutside: true };
      const plainRun = operation === 'run_command_in_worktree';
      // 只读工具要读允许范围之外的路径：按分层处理（2026-11-26 已定），不走下面的通用放行规则
      if (request.readPaths?.length) {
        // 读本仓库已登记的工作树（任务授权的读范围）：和只读盘点一样由宿主放行（P4-18 实测：清理旧工作树前要先看里面的文件）
        const scope = live.grant;
        if (scope && request.readPaths.every((p) => scope.readDirs.some((root) => isInsideReal(root, p))) && !request.readPaths.some((p) => this.sensitive(p))) {
          this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), 'allow:grant:inventory_worktrees');
          return this.reply(live, request.nativeRequestId, 'allow_once');
        }
        const route = this.readRoute(live, request, request.readPaths);
        if (route === 'inside' || route === 'own_output') {
          this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), route === 'inside' ? 'allow:read' : 'allow:read_own_output');
          return this.reply(live, request.nativeRequestId, 'allow_once');
        }
        return this.askApproval(live, request, route);
      }
      // 每一句都只读、但有变量展开不出来：判断不了读的是哪里，不当成项目内命令直接放行，按授权交协调助手（2026-11-30 Willem 定）
      const check = request.kind === 'command' ? readOnlyCheck(request.command ?? '', request.shell).kind : null;
      const uncertain = check === 'uncertain';
      // 答复轮的只读由宿主定（监督线程 11:02Z、11:07Z），不看角色的审批严格度、不走授权、不交协调助手：
      // 只读命令按协调助手那条判断放行（只碰这一轮的工作目录和项目目录里不敏感的路径），跑测试的放行；
      // 别的命令、读别处的、说不准的和其他种类的权限请求一律问你（改文件上面已拒）
      if (live.reply) {
        if (request.kind === 'command' && bothReadings(request, (r) => this.staysInProject(live, r) && (this.replyReadsOnly(live, r.command ?? '', r.cwd ?? own, r.shell) || this.justLooks(live, r) || (plainRun && runsTestsIn(r.command ?? '', own, r.cwd ?? own))))) {
          this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), 'allow:reply_readonly');
          return this.reply(live, request.nativeRequestId, 'allow_once');
        }
        return this.askApproval(live, request, undefined);
      }
      // 只读角色（调研、审阅）的 Claude 命令：宿主判定只读的、跑测试的才直接放行；别的命令可能写文件，
      // 按改文件走授权（能代批的交协调助手，否则问你；审阅没有任务授权，一律问你）（Willem 2026-12-04 09:46Z 选定）
      // 项目设成只读时，所有角色和运行方式都一样（2026-12-31 Willem：项目授权是上限，自动放行不能绕过）
      const locked = this.projectReadOnly(live);
      const readonly = locked || live.policy.isolation === 'readonly';
      const readonlyWrites = readonly && live.run.runtime === 'claude' && request.kind === 'command' && !bothReadings(request, (r) => readOnlyCheck(r.command ?? '', r.shell).kind === 'readonly' || this.runsTests(live, r) || !!this.looks(live, r)?.sure);
      // 只读的轮次跑测试：脚本展开不全、或和任务开始时不一样的，交代批看一眼
      if (readonly && plainRun && scripts && !readonlyWrites && live.run.runtime === 'claude') {
        const why = scripts.unclear ?? (scriptsChanged(own, request.cwd ?? live.shellDir, live.subtask.baseCommit) ? 'package.json 里的脚本和任务开始时不一样' : undefined);
        if (why && manyLines(request) && this.askToSplit(live, request)) return;
        if (why) return this.askApproval(live, request, undefined, { op: 'run_commands', fingerprint: null, purpose: `${READONLY_COMMAND_PURPOSE(this.whoOf(live))}（${why}）${scriptText(scripts)}`, toCoordinator: !locked && this.coordinatorAvailable(live, request) && this.deps.store.grants.project(live.task.workspaceId).approver !== 'me' && readableWhole(request) });
      }
      const writerTests = live.run.runtime === 'codex' && !readonly && plainRun && operation === 'run_command_in_worktree' && !scripts?.unclear && bothReadings(request, (r) => this.runsTests(live, r));
      const auto =
        !uncertain &&
        !readonlyWrites &&
        (live.policy.approval === 'worktree_auto' || (writerTests && !!live.grant)) &&
        (writerTests || isAutoApproved(operation, { commandsAreSandboxEscapes: live.run.runtime !== 'claude' }));
      if (auto && !(readonly && operation === 'write_in_worktree')) {
        this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), `allow:${operation}`);
        return this.reply(live, request.nativeRequestId, 'allow_once');
      }
      if (this.justLooks(live, request) && !this.readsOnlyRound(live)) return this.allowLook(live, request);
      if (readonlyWrites && READONLY_ROLE_OTHER_COMMANDS === 'ask_user') return this.askApproval(live, request, undefined);
      // 决定 83（评估开关后面）：这类命令里宿主排除不了的，交协调助手判；调研（有授权）和审阅（没有授权）一样走这里
      // 决定 84：awk 的 ~ 和 /正则/ 让整条命令按词看像碰项目外（write_outside_worktree），这种也进来，由 readonlyCommandAsk 的第二层去掉认出的字面量再判项目外
      // 正文里删一批东西、又碰到项目外的：和只删项目里的一样问用户
      const delegable = operation === 'run_command_in_worktree' || (operation === 'write_outside_worktree' && !scripts?.verdict.deletes);
      const scope = this.scopeOf(live);
      // 对话里只读的助手（团队的协调助手、只读的单人助手）：确定只读、只碰项目里不敏感的，宿主放行
      if (this.coordinatorRunsTests(live, request)) {
        return this.refuseWithNote(live, request, 'deny:coordinator_test', '协调助手不自己跑测试，没有执行。交给测试助手跑，或写进计划。');
      }
      // 测试会读到改了一半的文件，还可能把产物写进成员正在改的目录
      if (this.readsOnlyRound(live) && live.run.runtime === 'claude' && this.runsChecks(live, request) && this.othersEditing(live)) {
        return this.refuseWithNote(live, request, 'deny:tests_while_editing', '有助手正在项目目录里改文件，现在跑测试会读到改了一半的内容，没有执行。等它交付以后再跑，或交给测试助手。');
      }
      if (this.coordinatorReadsProject(live, request)) {
        this.deps.store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), 'allow:coordinator_readonly');
        return this.reply(live, request.nativeRequestId, 'allow_once');
      }
      const delegated = !locked && scope && readonlyWrites && delegable && check === 'no' && bothReadings(request, (r) => this.readonlyCommandAsk(live, r, scripts) !== null) ? this.readonlyCommandAsk(live, request, scripts) : null;
      if (delegated) return this.askApproval(live, request, undefined, delegated);
      if (readonlyWrites && delegable && manyLines(request) && this.askToSplit(live, request)) return;
      const effective = readonlyWrites && operation === 'run_command_in_worktree' ? 'write_in_worktree' : operation;
      // 不换读法就认不出是只读的，原来按改文件问用户：不因为换了读法改成交代批
      if (readonlyWrites && request.slashed !== undefined) {
        request = { ...request, asWrite: true };
        delete request.readsOutside;
      }
      if (scope) return this.routeByGrant(live, request, effective, scope, scripts);
    }
    if (this.asksRemoteChange(live, request)) return;
    this.askApproval(live, request, request.readPaths?.length ? 'user' : undefined);
  }

  /**
   * 决定 85（2026-12-14 Willem 定，出厂规则、不在评估开关后面）：发布、部署、远程登录和执行、远程传文件、云平台命令行、改登录凭据、
   * 带上传或非 GET 的网络请求、改 GitHub / GitLab 上的东西（远程变更，domain 的 remoteChangeOf）一律问你：
   * 不看联网设置、审批人、完全访问和角色，不交协调助手，不按「本任务内同范围」记住。拒绝类的规则（叫停、开工会、个人空间、
   * 禁止写路径、当前方式下的 git 写、只读改文件）在它前面，照旧拒绝。认不出来的写法（npm run deploy、./deploy.sh 之类）照旧走原来的规则。
   */
  private asksRemoteChange(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    const remote = request.kind === 'command' ? remoteChangeOf(request.command ?? '') : null;
    if (!remote) return false;
    this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), `ask:remote_change:${remote.kind}`);
    this.askApproval(live, request, undefined);
    return true;
  }

  /** 脚本正文里有远程变更、认不得的 git、直接打出凭据的：和直接跑那条命令一样问你。 */
  private asksScripts(live: LiveRun, request: RuntimeApprovalRequest, scripts: ScriptLook): boolean {
    const { remote, git } = scripts.verdict;
    const reads = scripts.prints.some((p) => credentialRead(p.text, { cwd: p.dir, root: live.ownDir!, sensitive: (path) => this.sensitive(path) })?.kind === 'read');
    if (!remote && !git && !reads) return false;
    this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), remote ? `ask:remote_change:${remote.kind}` : git ? `ask:git:${git.kind}` : 'ask:script_credentials');
    this.askApproval(live, request, reads && !remote && !git ? 'sensitive' : undefined, undefined, scripts);
    return true;
  }

  /**
   * git 命令认不得、或命令名写在变量里的一律问你（独立审查第 4 条，2026-12-23 监督线程定，评估开关外面）：不认得的子命令、git config 写入、
   * 强改或删引用、带进来的配置不在无害名单里、命令名是变量或替换。和远程变更一样，不看角色和授权，不交协调助手，不按「本任务内同范围」记住。
   */
  private asksGit(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    const git = request.kind === 'command' ? gitAskOf(request.command ?? '') : null;
    if (!git) return false;
    this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), `ask:git:${git.kind}`);
    this.askApproval(live, request, undefined);
    return true;
  }

  /** 删的是整个项目：不管哪一轮都问你，不交协调助手。 */
  private asksRootDelete(live: LiveRun, request: Judged): void {
    this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), 'ask:delete_root');
    this.askApproval(live, { ...request, userOnly: { kind: 'delete_root', note: '会删掉整个项目目录，或者目录下的全部文件。' } }, undefined);
  }

  /** 删掉或改写真实的凭据文件：不管哪一轮都问你，不交协调助手。 */
  private asksCredentialLoss(live: LiveRun, request: Judged): void {
    this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), 'ask:delete_credential');
    this.askApproval(live, { ...request, userOnly: { kind: 'delete_credential', note: '会删掉或改写真实的凭据文件（.env、密钥这类），一般不在 git 里，原来的内容找不回来。' } }, undefined);
  }

  /** 拒绝，并告诉执行器为什么、可以怎么换。 */
  private refuseWithNote(live: LiveRun, request: RuntimeApprovalRequest, result: string, note: string): void {
    this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), result);
    this.reply(live, request.nativeRequestId, 'deny', note);
  }

  /**
   * 太长、带换行，席位看不全的：先拒一次并告诉它怎么换（2026-12-31 Willem：不能因为命令写法复杂就直接转给用户），这一轮里再来才问用户。
   * 只有 Claude 收得到说明（Codex 的答复里没有放说明的地方），本来就该问用户的（我来批、没有席位）不走这里。
   */
  private askToSplit(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    if (live.splitAsked || live.run.runtime !== 'claude' || request.kind !== 'command' || !this.coordinatorAvailable(live, request)) return false;
    if (this.deps.store.grants.project(live.task.workspaceId).approver === 'me') return false;
    live.splitAsked = true;
    this.refuseWithNote(live, request, 'deny:split_request', '这条请求太长或带换行，代批的人看不全，没有执行。拆成几条一行的命令分开运行；还是要原样运行就再发一次，会转给用户批准。');
    return true;
  }

  /**
   * 会把真实凭据读进模型上下文的（2026-12-31 Willem 决定 3，不看角色、运行方式和授权，不交代批）：
   * - 读 .env：第一次先把变量名给它（不带值），这一轮里还要读的问你；别的凭据文件直接问你；
   * - 递归搜索会扫到的：第一次告诉它怎么排除，原样再来的问你。
   */
  private guardsCredentials(live: LiveRun, request: Judged): boolean {
    const root = live.ownDir!;
    // 打印名字像凭据的变量：给不出「只有名字」的版本，直接问
    if (request.printsCredentials) {
      this.askApproval(live, request, 'sensitive');
      return true;
    }
    const ctx = { cwd: request.cwd, hint: live.shellDir, root, shell: request.shell, sensitive: (p: string) => this.sensitive(p) };
    const plain = request.kind === 'command' && request.shell !== 'posix' ? withoutBackticks(request.command ?? '') : null;
    const found = request.kind === 'command' ? (credentialRead(request.command ?? '', ctx) ?? (plain !== null ? credentialRead(plain, ctx) : null)) : request.readPaths?.length ? toolRead(request, ctx) : null;
    if (!found) return false;
    const key = found.kind === 'sweep' ? `sweep:${request.command ?? request.detail}` : [...new Set(found.files.map(fileKey))].sort().join('\n');
    const times = (live.credentialHints.get(key) ?? 0) + 1;
    live.credentialHints.set(key, times);
    const name = (file: string) => (isInsideReal(root, file) ? relative(root, file).replace(/\\/g, '/') : basename(file));
    if (times === 1 && found.kind === 'sweep') {
      this.refuseWithNote(live, request, 'deny:credential_sweep', `这次搜索会扫到凭据文件${found.files.length > 0 ? `（${found.files.slice(0, 5).map(name).join('、')}）` : ''}，没有执行。${found.hint}，再搜一次。`);
      return true;
    }
    if (times === 1 && found.kind === 'read' && found.files.every((f) => isEnvFile(f) && isInsideReal(root, f))) {
      const names = found.files.map((f) => `${name(f)} 里的变量名：${envNames(f).join('、') || '没有认出来'}`).join('\n');
      this.refuseWithNote(live, request, 'deny:env_names', `真实的 .env 不直接读，没有执行。\n${names}\n只需要变量名就按这个继续；确实需要值，把读取单独再发一次，会转给用户批准。`);
      return true;
    }
    this.askApproval(live, request, 'sensitive');
    return true;
  }

  /**
   * 只看这一轮工作目录里不敏感的东西（读文件、搜索、看状态），不写、不跑测试、不联网、不读凭据。每一段都要认得、位置都核对过。
   * 代批席位、开工会这些什么都不能批的轮次也放行它。
   */
  private justLooks(live: LiveRun, request: Judged): boolean {
    if (request.slashed !== undefined) return bothReadings(request, (r) => this.justLooks(live, r));
    const root = live.ownDir;
    if (!root || request.beyondCommand || request.userOnly) return false;
    const sensitive = (p: string) => this.sensitive(p);
    const ctx = { cwd: request.cwd, hint: live.shellDir, root, shell: request.shell, sensitive };
    if (request.kind !== 'command') return !!request.readPaths?.length && readsOnly(request) && request.readPaths.every((p) => isInsideReal(root, p) && !sensitive(p)) && !toolRead(request, ctx);
    if (!request.command || SENSITIVE_GIT.test(request.command) || remoteChangeOf(request.command) || gitAskOf(request.command) || request.printsCredentials || credentialRead(request.command, ctx) || !this.staysInProject(live, request)) return false;
    const command = withoutExcludes(request.command);
    const looks = this.looks(live, { ...request, command });
    return (!!looks && !looks.tests && looks.sure) || coordinatorReadOnly(command, { cwd: request.cwd ?? root, roots: [root], shell: request.shell, sensitive });
  }

  private allowLook(live: LiveRun, request: RuntimeApprovalRequest): void {
    this.deps.store.audit.append(`run:${live.run.id}`, 'approval.auto', request.summary.slice(0, 200), 'allow:look');
    this.reply(live, request.nativeRequestId, 'allow_once');
  }


  /**
   * 席位的决定要靠这些没变：项目授权、任务目标、要运行的文件的内容。哪样变了，按旧情况作的决定就不算数。
   */
  private delegationState(live: LiveRun, request: RuntimeApprovalRequest): string {
    const { store } = this.deps;
    const own = live.ownDir ?? '';
    return JSON.stringify([
      store.grants.project(live.task.workspaceId).version,
      store.tasks.getTask(live.task.id)?.title ?? null,
      store.tasks.getSubtask(live.subtask.id)?.goal ?? null,
      request.kind === 'command' ? usedFiles(request.command ?? '', own, request.cwd ?? live.shellDir) : (request.paths ?? []).map((p) => fileState(resolve(request.cwd ?? own, p))),
    ]);
  }

  /** 席位要允许这一条时再核对一遍；不能照它的决定做的，说明原因（交回用户）。 */
  staleDelegation(approval: ApprovalRecord): string | undefined {
    const live = this.liveRun(approval.runId);
    const asked = live?.delegated.get(approval.id);
    if (!live || !asked || !live.approvals.has(approval.id)) return '发起请求的那一轮已经不在等了';
    if (live.cancelRequested || this.stopRequested(live.task.id)) return '任务已经叫停';
    return this.delegationState(live, asked.request) === asked.state ? undefined : '等待期间项目授权、任务目标或要运行的文件变了';
  }

  /** 答复轮的命令只读、只碰这一轮的工作目录和项目目录里不敏感的路径（别的已登记工作树不算）。 */
  private replyReadsOnly(live: LiveRun, command: string, cwd: string, shell: RuntimeApprovalRequest['shell']): boolean {
    return coordinatorReadOnly(command, { cwd, roots: this.projectDirs(live), shell, sensitive: (p) => this.sensitive(p) });
  }

  /** 评估开关开着、协调助手的对话 Run（没有任务授权、不是个人空间）：只读命令可由宿主直接放行，Claude 不给 PowerShell。 */
  private coordinatorReadOnlyRound(live: LiveRun): boolean {
    return coordinatorEvalOn() && live.mode === 'conversation' && !live.grant && !isPersonalSpace(this.deps.store, live.task.workspaceId);
  }

  /**
   * 决定 83（2026-12-14 Willem「协调助手来判吧」，评估开关后面）：只读角色（审阅、调研）的 Claude 要跑的命令不在只读白名单里、也不是跑测试时，
   * 只交认得的形状（第一层 delegableShape：只读的段加 node / python 跑内联脚本或自己目录里的脚本文件，cd 和脚本文件按真实路径核对在自己目录里），
   * 再排除 readonlyDelegateBlock 的那几类（第二层：项目外、删除、联网、装依赖、git、写、系统、间接执行、往外发消息、太长、有换行或看不见的字符）
   * 和碰到敏感路径的，剩下的交协调助手在代批席位里判；协调助手不在、项目设成「我来批」的返回 null（照旧问你）。
   * 审批记成 grantOp run_commands：项目授权里跑命令本来就是 allowed，别的路径从来不会拿它来问，按它认出这一类；
   * 不带指纹，协调助手只能批这一次，不能放行本任务内同范围的。审批内容不是整条命令的（不是 Claude 适配器给的）不交。decideApproval 不用改（交给它的、不敏感、带 grantOp 的才能判）。
   */
  private readonlyCommandAsk(live: LiveRun, request: Judged, scripts: ScriptLook | null): GrantAsk | null {
    if (!this.coordinatorAvailable(live, request)) return null;
    // 审批内容就是整条命令（Claude 适配器这样给）才交：协调助手看到的和要执行的是同一段文字，不会只看到截断的摘要
    if (!request.command || request.detail !== originalOf(request) || originalOf(request).includes(REASON_MARK.trim())) return null;
    if (this.deps.store.grants.project(live.task.workspaceId).approver === 'me') return null;
    const ask: GrantAsk = { op: 'run_commands', fingerprint: null, purpose: `${READONLY_COMMAND_PURPOSE(this.whoOf(live))}${scriptText(scripts)}`, toCoordinator: true };
    // 每一段都认得，只是说不准执行器现在在哪个目录；或者是构建、代码检查，正文已经看过没有别的事，只是会写产物
    if (this.looksOrChecks(live, request) && readableWhole(request) && !this.touchesSensitive(live, request)) return ask;
    if (this.readsRepository(live, request) && readableWhole(request) && !this.touchesSensitive(live, request)) return ask;
    // 第一层：只交认得的形状（只读的段加 node / python 跑内联脚本或自己目录里的脚本文件），cd 和脚本文件按真实路径核对在自己目录里
    // 认不全的再换成能逐段核对的样子看一遍（delegableForm）；席位看到的始终是原文
    const steps = delegableShape(request.command);
    const form = steps ? { steps, text: request.command } : request.command.length <= READONLY_DELEGATE_MAX ? delegableForm(request.command) : null;
    const from = request.cwd ? [request.cwd] : [live.shellDir ?? live.ownDir!, live.ownDir!];
    if (!form || !from.some((dir) => shapeInOwnDir(form.steps, live.ownDir!, dir))) return null;
    // 第二层：整条命令再过 readonlyDelegateBlock 和敏感路径
    const block = readonlyDelegateBlock(form.text, { worktree: live.ownDir!, cwd: request.cwd, isInside: isInsideReal, shell: request.shell }, form.steps);
    if (block || this.touchesSensitive(live, request)) return null;
    return ask;
  }

  /** 每一段都是认得的查看，或者只读、只是没有逐个认选项的 git；碰到的路径都在项目里。 */
  private readsRepository(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    const command = request.command ?? '';
    const parts = segments(command)?.map((p) => ({ ...p, text: withoutTail(p.text) }));
    const from = request.cwd ?? live.shellDir ?? live.ownDir!;
    const looks = (text: string, piped: boolean) => {
      const step = lookStepOf(text, piped);
      return !!step && step.kind !== 'cd' && step.kind !== 'test' && (step.kind !== 'text' || step.files.every((f) => existsSync(resolve(from, f))));
    };
    if (!parts?.some(({ text }) => readsWithGit(text)) || !parts.every(({ text, piped }) => readsWithGit(text) || looks(text, piped)) || !this.staysInProject(live, request)) return false;
    return commandWords(command, from, homedir(), resolve).every((p) => p === '/dev/null' || isInsideReal(live.ownDir!, p));
  }

  /** 每一段都认得：看东西、跑测试，或者构建、代码检查。 */
  private looksOrChecks(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    const checks = checksAsTests(request.command ?? '', scriptFinder(live.ownDir!));
    return !!(this.looks(live, request) || (checks && this.looks(live, { ...request, command: checks })));
  }

  /** 协调助手那一轮要跑测试（testCommandOf 认的，带不带 cd、cd 到哪都算；路径写反斜杠的也算），接了管道、和别的命令写在一起的也算。 */
  private coordinatorRunsTests(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    return request.kind === 'command' && !!request.command && this.coordinatorReadOnlyRound(live) && (testCommandOf(request.command.replace(/\\/g, '/')) !== null || testShape(request.command) !== null);
  }

  /** 命令里有跑测试、构建、代码检查的段。 */
  private runsChecks(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    const command = request.command ?? '';
    return request.kind === 'command' && (this.runsTests(live, request) || testShape(command) !== null || checksAsTests(command, scriptFinder(live.ownDir!)) !== null);
  }

  /** 项目目录里现在有别的一轮占着在改（直接在项目目录里改的成员、单人助手）。 */
  private othersEditing(live: LiveRun): boolean {
    return [...this.live.values()].some((l) => l !== live && l.task.workspaceId === live.task.workspaceId && l.inProject && l.policy.isolation !== 'readonly');
  }

  /** 评估开关开着、协调助手的对话 Run（没有任务授权、不是个人空间）要跑的命令，按 coordinatorReadOnly 判断能不能直接放行。 */
  private coordinatorReadsProject(live: LiveRun, request: Judged): boolean {
    if (request.slashed !== undefined) return bothReadings(request, (r) => this.coordinatorReadsProject(live, r));
    if (request.kind !== 'command' || !request.command || !this.readsOnlyRound(live)) return false;
    const root = longPath(this.deps.store.tasks.getWorkspace(live.task.workspaceId)?.rootPath ?? '');
    if (!root || !this.staysInProject(live, request)) return false;
    const cwd = request.cwd ?? root;
    const command = !request.cwd && live.shellDir && live.shellDir !== root && globsHit(request.command, live.shellDir) ? null : expandGlobs(request.command, cwd, { dots: request.shell !== 'posix' });
    const looks = this.looks(live, request);
    return (!!looks && !looks.tests && looks.sure) || (command !== null && coordinatorReadOnly(command, { cwd, roots: [root], shell: request.shell, sensitive: (p) => this.sensitive(p) }));
  }

  /**
   * 按任务授权处理（P4-15，2026-11-27 已定）：在范围内、或和本任务里批过的例外同范围 → 宿主直接放行并记审计；
   * 可以代批 → 交协调助手在代批席位里判断（独立协调回合，发起请求的 Run 不能自批）；其余问你，第一屏写清为了什么、和上次有何不同。
   */
  private routeByGrant(live: LiveRun, request: Judged, operation: OperationKind, base: TaskGrantScope, scripts: ScriptLook | null = null): void {
    const { store } = this.deps;
    // 开工以后项目授权收紧了，这一轮跟着收紧（放宽的等下一轮）
    const project = store.grants.project(live.task.workspaceId);
    const scope = tightenScope(base, project);
    const judging = { shell: request.shell, sandboxEscape: live.run.runtime !== 'claude', worktrees: scope.readDirs, isInside: isInsideReal };
    let op = grantOpFor(operation, request, judging);
    if (op === 'write_outside' && request.readsOutside) op = 'read_outside';
    // 目录写着在项目里、真实位置在外面：不是盘点自己的工作树
    if (op === 'inventory_worktrees' && !this.staysInProject(live, request)) op = 'read_outside';
    if (op === 'inventory_worktrees' && request.slashed !== undefined && grantOpFor(operation, { ...request, command: request.slashed }, judging) !== op) op = 'read_outside';
    const outsideRead = op === 'read_outside' ? (readOnlyPaths(request.command ?? '', request.shell) ?? []).filter((p) => !scope.readDirs.some((root) => isInsideReal(root, p))) : [];
    if (outsideRead.some((p) => this.sensitive(p))) op = 'read_sensitive';
    if (op === 'read_outside' && request.asWrite) op = 'write_outside';
    // 盘点也一样：碰到敏感路径（例如别的工作树的 .git/config）只能你批；相对路径、git 的 HEAD:.env、-- .env 也算（2026-12-04）
    if (op === 'inventory_worktrees' && this.touchesSensitive(live, request)) op = 'read_sensitive';
    // 给人看的、记指纹的都用原文，不用去掉排除项、换过写法的那一份
    const command = originalOf(request) || request.summary;
    const target = op === 'launch_outside_sandbox' ? launchScope(request.script ?? command, live.ownDir!, request.cwd ?? live.shellDir ?? live.ownDir!) : request.kind === 'file_change' ? (request.paths ?? []).join('\n') : command;
    const upload = request.kind === 'command' && hasUpload(command);
    // 对话没有「任务结束」：不按「本任务内同范围」记住，每次都重新判
    const fingerprint = live.task.kind === 'conversation' ? null : scopeFingerprint({ target, artifactSha256: [this.artifactHash(request.cwd ?? live.ownDir!, target), request.kind === 'command' ? usedScripts(request.script ?? command, live.ownDir!, request.cwd ?? live.shellDir) : null].filter(Boolean).join(':') || null, dirs: scope.writeDirs, network: scope.network, upload, ...(request.kind === 'command' && target === (request.script ?? command) ? { exact: target } : {}), grantVersion: project.version, configSha256: scripts?.sha256 ?? configSha256(request.cwd ?? live.ownDir!, live.ownDir!) });
    const exceptions = store.grants.exceptions(live.task.id).filter((e) => e.op === op);
    const reused = scope.tiers[op] !== 'allowed';
    // 升级前把某个角色设成「每条都审批」的项目，按 2026-11-27 的决定已经升级成「我来批」（项目授权）：可以代批的问你，
    // 范围内的照常由宿主放行，不再逐条问（实测：工作树里的 mkdir -p 也被转成审批）
    const route = routeByGrant(scope, exceptions, op, fingerprint);
    const actor = `run:${live.run.id}`;
    // 对话里只读的助手：能确定只读的上面已经放行，走到这里的（跑测试、带通配符的查看）交席位判，不按「跑命令」直接放行
    if (route === 'allow' && op === 'run_commands' && this.readsOnlyRound(live)) {
      if (manyLines(request) && this.askToSplit(live, request)) return;
      return this.askApproval(live, request, undefined, { op, fingerprint: null, purpose: READONLY_COMMAND_PURPOSE(this.whoOf(live)), toCoordinator: this.coordinatorAvailable(live, request) && scope.tiers.read_outside === 'delegable' && readableWhole(request) });
    }
    if (route === 'allow') {
      store.audit.append(actor, 'approval.auto', request.summary.slice(0, 200), `allow:grant:${op}${reused ? ':exception' : ''}`);
      if (reused) {
        const label = exceptions.find((e) => e.fingerprint === fingerprint)!.label;
        this.publish([store.runs.addNotice(live.run.id, 'grant_reused', `${this.whoOf(live)}申请${label}；产物和范围与上次批准一致，由 PalDock 放行。`)]);
      }
      return this.reply(live, request.nativeRequestId, 'allow_once');
    }
    const ask = { op, tier: scope.tiers[op], role: scope.role, goal: live.task.title, who: this.whoOf(live), target, upload, previous: exceptions };
    // 只读的角色装依赖：先告诉它不归它装，这一轮里还要装才问用户
    if (op === 'install_dependencies' && route === 'user' && live.policy.isolation === 'readonly' && live.run.runtime === 'claude' && !live.installNoted && project.approver !== 'me') {
      live.installNoted = true;
      return this.refuseWithNote(live, request, 'deny:readonly_install', '这一轮只读，不装依赖，没有执行。不装就能做的先做，缺什么在结论里写明；确实要装就再发一次，会转给用户批准。');
    }
    if (op === 'launch_outside_sandbox' && route === 'user' && this.codexAsksSeat(live, request, project)) {
      const purpose = `${grantPurpose({ ...ask, tier: 'delegable' })}\n${ask.who}用的执行器要在沙箱外运行这条命令，PalDock 认不全它会做什么：只碰这个项目、不联网、不读凭据${live.policy.isolation === 'readonly' ? '、不写文件' : ''}才能允许，看不出来就转给用户${scriptText(scripts)}`;
      return this.askApproval(live, request, undefined, { op, fingerprint, purpose, content: grantContent(ask), toCoordinator: true });
    }
    const fits = (request.detail ?? command).length <= DELEGATE_SHOWN_MAX && command.length <= DELEGATE_SHOWN_MAX;
    if (route === 'coordinator' && !fits && this.askToSplit(live, request)) return;
    this.askApproval(live, request, undefined, { op, fingerprint, purpose: grantPurpose(ask), content: grantContent(ask), toCoordinator: route === 'coordinator' && this.coordinatorAvailable(live, request) && fits && !command.includes(REASON_MARK.trim()) });
  }

  /**
   * Codex 要在沙箱外跑的命令里宿主认不全的（内联脚本、脚本文件、只读的轮次跑测试）：先交代批，不因为写法复杂就问用户。
   * 看得出要读凭据、往外发、藏了看不见的字符的，只读的轮次里还有看得出要写、删、装、联网、动 git 的，照旧问用户。
   */
  private codexAsksSeat(live: LiveRun, request: Judged, project: ProjectGrant): boolean {
    const command = request.command ?? '';
    const whole = originalOf(request);
    if (live.run.runtime !== 'codex' || startsProgram(request.script ?? command) || project.approver === 'me' || project.access === 'readonly' || !this.coordinatorAvailable(live, request)) return false;
    if (request.detail !== whole || whole.length > DELEGATE_SHOWN_MAX || whole.includes(REASON_MARK.trim())) return false;
    if (this.looksOrChecks(live, request)) return true;
    // 引号外的换行分开的是几句命令，按分号接起来一起看；接到空设备的不算碰项目外（operation 已经按同样的规则判过）
    const line = command.replace(/("(?:[^"\\]|\\.)*"|'[^']*')|(&&|\|\||[;&|])?[ \t]*\r?\n/gs, (_, quoted?: string, op?: string) => quoted ?? (op && op !== '&' ? `${op} ` : ' ; ')).replace(request.shell === 'powershell' ? /$^/ : NULL_REDIRECT, '$1');
    // 夹在里面、单看就认得的查看先去掉（git status 夹在内联脚本后面很自然）；换过目录的不去，位置说不准
    const parts = CD_WORD.test(line) ? null : segments(line);
    const rest = parts ? parts.filter(({ text }) => { const look = this.looks(live, { ...request, command: text }); return !look?.sure || look.tests; }).map(({ text }) => text).join(' ; ') : line;
    const steps = delegableShape(rest);
    const form = steps ? { steps, text: rest } : rest.length <= READONLY_DELEGATE_MAX ? delegableForm(rest) : null;
    if ((live.policy.isolation === 'readonly' || this.readsOnlyRound(live)) && WRITES_COPY.test(rest)) return false;
    const block = readonlyDelegateBlock(form?.text ?? rest, { worktree: live.ownDir!, cwd: request.cwd, isInside: isInsideReal, shell: request.shell }, form?.steps);
    if (block === null || block === 'indirect') return true;
    if (live.policy.isolation === 'readonly') return false;
    return !['hidden', 'remote', 'env', 'message', 'outside'].includes(block) && (project.network !== 'off' || (block !== 'network' && block !== 'install'));
  }

  /** 这个项目自己的目录：这一轮的工作目录和项目目录（独立工作目录里共用的 node_modules 指到那里）。 */
  private projectDirs(live: LiveRun): string[] {
    const root = this.deps.store.tasks.getWorkspace(live.task.workspaceId)?.rootPath;
    return [live.ownDir!, ...(root ? [longPath(root)] : [])];
  }

  /** 项目授权现在是不是「只读」。每次都读最新的：干活途中改成只读，下一个请求就按只读判。 */
  private projectReadOnly(live: LiveRun): boolean {
    return this.deps.store.grants.project(live.task.workspaceId).access === 'readonly';
  }

  /** 运行目标是一个现有文件时的内容哈希（同一个 EXE 才算同范围）；读不到或太大时为 null。 */
  private artifactHash(cwd: string, target: string): string | null {
    try {
      const path = resolve(cwd, target);
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > MAX_HASH_BYTES) return null;
      return createHash('sha256').update(readFileSync(path)).digest('hex');
    } catch {
      return null;
    }
  }

  /** 团队动态和审批说明里的「谁」：角色的显示名。 */
  private whoOf(live: LiveRun): string {
    const profile = AgentRole.safeParse(live.role);
    return (profile.success && this.deps.store.agents.getProfile(profile.data)?.displayName) || live.role;
  }

  /**
   * 有没有代批席位可以判（2026-12-31 Willem：单人、审阅、协调助手自己的请求也走席位）。席位是独立的一轮，不会回到发起的那个对话。
   * 席位自己、个人空间、群里的对话不交。不是用户本人说话开的那一轮（openedBy），只交每一段宿主都认得的查看和跑测试：
   * 席位是替用户给他自己交办的事点头，外面的人起的头，内联脚本、联网、读项目外、装依赖都直接问用户。
   */
  private coordinatorAvailable(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    const { store } = this.deps;
    const { workspaceId } = live.task;
    if (!this.deps.coordinatorApprovals || live.seat || request.beyondCommand || isPersonalSpace(store, workspaceId)) return false;
    if (live.openedBy && !(request.kind === 'command' && this.looks(live, request))) return false;
    const chat = live.task.kind === 'conversation' && live.run.sessionId;
    if (chat && store.channels.conversationOfMainSession(chat)?.kind === 'group') return false;
    return store.coordinator.mainSessions(workspaceId).length > 0;
  }

  /** 对话里只读的那种（团队的协调助手、设成只读的单人助手）。 */
  private readsOnlyRound(live: LiveRun): boolean {
    return live.mode === 'conversation' && live.policy.isolation === 'readonly' && !live.seat && !isPersonalSpace(this.deps.store, live.task.workspaceId);
  }

  /**
   * 这一轮的授权范围：成员干活的用开工时记下的那份；单人、审阅、协调助手按同一份项目授权现算（2026-12-31 Willem：项目授权是所有角色和
   * 运行方式的上限，角色只能收紧）。库里留着「每条都审批」的单人、审阅不算范围，照旧每条都问。
   */
  private scopeOf(live: LiveRun): TaskGrantScope | undefined {
    if (live.grant) return live.grant;
    const { store } = this.deps;
    const { workspaceId } = live.task;
    const workspace = store.tasks.getWorkspace(workspaceId);
    if (!workspace || !live.worktree || live.mode === 'work' || isPersonalSpace(store, workspaceId)) return undefined;
    if (live.policy.approval === 'all' && !(live.mode === 'conversation' && !isSolo(store, workspaceId))) return undefined;
    return deriveScope(store.grants.project(workspaceId), {
      role: live.role,
      readonly: live.policy.isolation === 'readonly',
      workspaceMode: live.worktree === workspace.rootPath ? 'current' : 'worktree',
      cwd: live.worktree,
      projectRoot: workspace.rootPath,
      verify: null,
    });
  }

  /**
   * 从这个项目自己的目录里跑，也不跟着链接走出去（2026-12-31 审查第 20、21 条）：运行目录（报上来的、记着的，或者一上来就 cd 去的绝对路径）按真实位置核对，
   * 写着在项目里、其实是指到项目外的链接也算出去了；不成立的不自动放行。
   */
  private staysInProject(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    const command = request.command ?? '';
    const to = cdTarget(segments(command)?.[0]?.text ?? '');
    const from = to !== null && isAbsolute(to) && statOf(to)?.isDirectory() ? to : (request.cwd ?? live.shellDir ?? live.ownDir!);
    return !followsLinks(command) && this.projectDirs(live).some((root) => isInsideReal(root, from));
  }

  /** 写着项目里、真实位置在项目外的有哪些（操作数、要读的文件、运行目录），给席位和用户看的一句话。 */
  private realPlaces(live: LiveRun, request: RuntimeApprovalRequest): string | undefined {
    const own = live.ownDir;
    if (!own) return undefined;
    const roots = this.projectDirs(live);
    const inside = (p: string) => roots.some((root) => isInsideReal(root, p));
    const dir = request.cwd ?? live.shellDir ?? own;
    const places =
      request.kind === 'command'
        ? strayTargets(request.command ?? '', dir, own, roots).flatMap((t) => (t.real ? [`${t.written} 其实是 ${t.real}`] : []))
        : (request.readPaths ?? []).filter((p) => !/^\.\.(?:[\\/]|$)|^[A-Za-z]:/.test(relative(own, p)) && !inside(p)).slice(0, 5).map((p) => `${p} 其实是 ${realOrNearest(p)}`);
    if (request.kind === 'command' && !inside(dir)) places.unshift(`运行目录 ${dir} 其实是 ${realOrNearest(dir)}`);
    return places.length > 0 ? visibleLine(redact(`真实位置在项目外：${places.join('；')}。`)) : undefined;
  }

  private looks(live: LiveRun, request: RuntimeApprovalRequest): SafeSteps | null {
    if (!this.staysInProject(live, request)) return null;
    const from = (hint?: string) => safeSteps(request.command ?? '', live.ownDir!, request.cwd, request.shell, (p) => this.sensitive(p), hint);
    // 记的目录可能不准（子助手有自己的 Shell）：从那里说不准就再按项目根目录看一遍。带通配符、在那里匹配得到东西的不再看：根目录下没事不等于那里没事
    const here = from(live.shellDir);
    return here?.sure || !live.shellDir || live.shellDir === live.ownDir || globsHit(request.command ?? '', live.shellDir) ? here : ((root) => (root?.sure ? root : (here ?? root)))(from());
  }

  /** 每一段都认得是查看，只是有的看到项目外去了：看的东西都在、都不敏感，搜的目录里没有凭据。 */
  private looksOutside(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    if (request.kind !== 'command') return false;
    const command = request.command ?? '';
    const anywhere = [...new Set([live.ownDir!, homedir(), tmpdir()].map((p) => parse(resolve(p)).root))];
    const sensitive = (p: string) => this.sensitive(p) || (SEARCHES_TEXT.test(command) && !!statOf(p)?.isDirectory() && !isInsideReal(live.ownDir!, p) && holdsCredentials(p, (f) => this.sensitive(f)));
    if (sensitive(request.cwd ?? live.shellDir ?? live.ownDir!)) return false;
    const looks = safeSteps(command, live.ownDir!, request.cwd, request.shell, sensitive, live.shellDir, anywhere);
    return !!looks && !looks.tests;
  }

  private runsTests(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    const command = request.command ?? '';
    const own = live.ownDir!;
    if (!this.staysInProject(live, request)) return false;
    return runsTestsIn(command, own, request.cwd ?? own) || ((looks) => !!looks?.tests && looks.sure)(this.looks(live, request));
  }

  /**
   * 记一条待审批。同一次 Run 在 approvalGroupMs 之内的审批归为一组（桌面一张卡、外部渠道一条消息），各项仍独立审计、独立过期。
   * 项目外只读：敏感路径高风险、只能你批；交给协调助手的先标上 routed_to，协调助手 coordinatorApprovalMs 内没答复就回到你这里。
   */
  private askApproval(live: LiveRun, request: Judged, read: ReadRoute | undefined, grant?: GrantAsk, scripts?: ScriptLook): void {
    const now = Date.now();
    if (!live.approvalGroup || now - live.approvalGroup.at > this.limits.approvalGroupMs) live.approvalGroup = { id: `grp_${randomUUID()}`, at: now };
    // 远程变更（决定 85）：不管从哪条路走到这里，都只能你批：高风险、不交协调助手、不带授权（不能记成本任务的例外）
    const remote = scripts?.verdict.remote ?? (request.kind === 'command' ? remoteChangeOf(request.command ?? '') : null);
    // git 认不得的也一样（独立审查第 4 条）；读敏感路径的照旧按敏感问
    const git = request.kind === 'command' && !remote && !read ? (scripts?.verdict.git ?? gitAskOf(request.command ?? '')) : null;
    if (remote || git) grant = undefined;
    const riskLevel = remote || git || request.userOnly ? 'high' : read ? (read === 'sensitive' ? 'high' : 'medium') : riskOf(request, live.ownDir ?? '');
    // 外部渠道据此不露路径：读敏感路径（含按授权判成的），改文件、命令碰到敏感路径的也算；敏感的只能你批，不交协调助手
    const sensitive = !!request.userOnly || read === 'sensitive' || grant?.op === 'read_sensitive' || this.touchesSensitive(live, request);
    const toCoordinator = !remote && !sensitive && (read === 'coordinator' || !!grant?.toCoordinator);
    // 审批内容（AU-06）：按授权问的用授权的说明；其余宿主按请求类型写，背景取任务目标 + 执行器原话
    const content = remote
      ? remoteChangeContent(remote, request.summary, live.task.title, this.whoOf(live), request.reason)
      : git
        ? gitAskContent(git, request.summary, live.task.title, this.whoOf(live), request.reason)
        : (grant?.content ??
          requestContent({
            kind: request.kind,
            summary: request.summary,
            paths: request.readPaths ?? request.paths,
            goal: live.task.title,
            who: this.whoOf(live),
            reason: request.reason,
            read: read === 'sensitive' ? 'sensitive' : read ? 'outside' : undefined,
            risk: riskLevel,
          }));
    // 同一条远程变更之前批准过、做成了或结果不明：先说清楚再让你决定
    // 写着项目里、其实在外面的：看的人要知道真实位置
    const where = request.userOnly ? visibleLine(redact(request.userOnly.note)) : this.realPlaces(live, request);
    const repeated = remote ? repeatedChange(this.deps.store, live.task.id, request.summary) : undefined;
    const decoded = request.decoded === undefined ? undefined : `命令是编码过的，解出来是：${visibleLine(redact(request.decoded))}`;
    const notes = [live.openedBy, repeated, where, decoded].filter((x) => x !== undefined);
    if (live.openedBy && !remote && !git && !sensitive) content.askWhy = '不是你本人说话开的这一轮，改东西、联网、读项目外的都由你决定。';
    const change = this.deps.store.runs.requestApproval({
      runId: live.run.id,
      kind: request.kind,
      riskLevel,
      summary: request.summary,
      detail: request.reason ? `${request.detail ?? ''}${REASON_MARK}${request.reason}`.trim() : (request.detail ?? null),
      cwd: request.cwd ?? null,
      nativeRequestId: request.nativeRequestId,
      ttlMs: this.limits.approvalTtlMs,
      access: read ? 'read' : null,
      sensitive,
      groupId: live.approvalGroup.id,
      routedTo: toCoordinator ? 'coordinator' : null,
      ...(grant ? { grantOp: grant.op, purpose: where ? `${grant.purpose}\n${where}` : grant.purpose, ...(grant.fingerprint ? { fingerprint: grant.fingerprint } : {}) } : {}),
      ...(where && !grant ? { purpose: where } : {}),
      ...(remote ? { purpose: `${REMOTE_CHANGE_PURPOSE}${REMOTE_CHANGE_TEXT[remote.kind]}（${remote.what}）` } : {}),
      ...(request.reason ? { reason: request.reason } : {}),
      content: notes.length > 0 ? { ...content, background: [...notes, content.background].filter(Boolean).join('\n') } : content,
    });
    live.approvals.set(change.record.id, request.nativeRequestId);
    (live.askedBy ??= new Map()).set(request.nativeRequestId, change.record.id);
    if (request.kind === 'file_change' && request.paths?.length) {
      const cwd = request.cwd ?? live.ownDir ?? '';
      (live.fileApprovals ??= new Map()).set(change.record.id, { keys: request.paths.map((p) => pathKey(cwd, p)), paths: request.paths });
    }
    if (toCoordinator) {
      live.delegated.set(change.record.id, { request, state: this.delegationState(live, request) });
      this.coordinatorDeadline(change.record.id);
    }
    // 审批请求可能先于 turn 事件到达（Run 仍是 starting），先进入 running
    const started = live.run.status === 'starting' ? this.runTo(live, 'running') : [];
    this.publish([...change.events, ...started, ...this.runTo(live, 'waiting_approval')]);
  }

  /**
   * 改文件的路径、权限扩展要的读写范围、命令里提到的词有没有敏感的（AU-06）。
   * 命令按词判（commandWords：带不带斜杠都算，~ 和 $HOME 换成主目录）。
   */
  private touchesSensitive(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    const cwd = request.cwd ?? live.ownDir ?? '';
    const paths =
      request.kind === 'command'
        ? commandWords(request.command ?? '', cwd, homedir(), resolve)
        : (request.kind === 'file_change' ? (request.paths ?? []) : [...(request.fileSystem?.read ?? []), ...(request.fileSystem?.write ?? [])]).map((p) => resolve(cwd, p));
    return paths.some((p) => this.sensitive(p));
  }

  /** 这次读的只有本子任务长任务的日志文件（逐个文件比对，同一文件的不同写法都认；目录、别的日志都不算）。 */
  private readsOnlyJobLogs(live: LiveRun, request: RuntimeApprovalRequest): boolean {
    const paths = request.readPaths?.length ? request.readPaths : request.kind === 'command' ? readOnlyPaths(request.command ?? '', request.shell) : null;
    if (!paths?.length) return false;
    const logs = this.deps.store.processes.ofSubtask(live.subtask.id).flatMap((p) => (p.kind === 'job' && p.logPath ? [p.logPath] : []));
    const cwd = request.cwd ?? live.ownDir ?? '';
    return paths.every((p) => logs.some((log) => isInsideReal(log, resolve(cwd, p))));
  }

  /** 敏感路径（家目录下的凭据、PalDock 数据目录等），见 isSensitiveFor。 */
  private sensitive(path: string): boolean {
    return isSensitiveFor(this.deps.dataRoot, path);
  }

  /**
   * 项目外只读的分层：都在项目里、或都是这一轮生成的文件（创建时间不早于 Run 开始）→ 直接放行；
   * 有敏感路径 → 只能你批；发起读取的不是协调助手自己、项目有主会话 → 交协调助手判断；其余你批。路径按真实路径（跟随链接）判断。
   */
  private readRoute(live: LiveRun, request: RuntimeApprovalRequest, paths: readonly string[]): ReadRoute {
    const real = (p: string) => {
      try {
        return realpathSync.native(p);
      } catch {
        return p;
      }
    };
    const startMs = Date.parse(live.run.startedAt);
    return routeRead({
      paths,
      inside: (p) => isInsideReal(live.ownDir!, p),
      sensitive: (p) => this.sensitive(p),
      createdThisRun: (p) => {
        try {
          return statSync(real(p)).birthtimeMs >= startMs;
        } catch {
          return false;
        }
      },
      coordinatorAvailable: this.coordinatorAvailable(live, request),
    });
  }

  /** 协调助手没在时限内答复：回到你这里（桌面和外部渠道照常提醒）。 */
  private coordinatorDeadline(approvalId: string): void {
    const timer = setTimeout(() => {
      this.routeTimers.delete(timer);
      if (this.stopping) return;
      const change = this.deps.store.runs.routeApproval(approvalId, null, `协调助手 ${Math.round(this.limits.coordinatorApprovalMs / 1000)} 秒内没有答复`);
      if (change) this.publish(change.events);
    }, this.limits.coordinatorApprovalMs);
    timer.unref();
    this.routeTimers.add(timer);
  }

  /** 执行器自己收回了请求：审批置为 cancelled，不再回复执行器。 */
  private onApprovalWithdrawn(live: LiveRun, nativeRequestId: string): void {
    for (const [approvalId, nativeId] of live.approvals) {
      if (nativeId !== nativeRequestId) continue;
      const approval = this.deps.store.runs.getApproval(approvalId);
      if (approval?.status === 'pending') {
        this.publish(this.deps.store.runs.decideApproval(approval.id, approval.version, 'cancelled', 'policy').events);
      }
      return this.releaseApproval(live, approvalId);
    }
  }

  /** 流式输出只走临时事件；到检查点或 Run 结束时合并成一条持久消息。 */
  private flushOutput(live: LiveRun): void {
    clearTimeout(live.flushTimer);
    live.flushTimer = undefined;
    // 进度唤醒（P4-19）：协调助手这一轮的话不进主对话
    if (live.quiet) live.output = '';
    if (live.output === '' || !live.run.sessionId) return;
    // 协调助手这一轮已经用 suggest_decision 问过同一件事：回复几乎是同样的话就不再存一遍（2026-11-27 实测连发两条）
    if (live.mode === 'conversation' && this.deps.store.messages.ofRun(live.run.id).some((m) => nearlySame(m.body, live.output))) {
      live.output = '';
      return;
    }
    // 回复几乎就是这一轮用 notify_user 发的通知（2026-12-02 飞书复测：发了 Q43 又把同样的话说一遍）：不再存一遍
    if (live.mode === 'conversation' && this.repeatsNotice(live.run.sessionId, live.run.id, live.output)) {
      live.output = '';
      return;
    }
    const text = live.output;
    live.output = '';
    this.appendReply(live, live.run.sessionId, text);
  }

  /**
   * 存一段回复。协调助手在任务事件之后说「完成 / 成功」而记录对不上（AU-00）：先存宿主按记录说的一句，
   * 原话标成「与记录不符」存在后面（桌面折叠显示，渠道不转发）。
   */
  private appendReply(live: LiveRun, sessionId: string, text: string): void {
    const { store } = this.deps;
    const conversation = live.mode === 'conversation';
    const host = conversation ? claimMismatch(store, live.run.id, text) : undefined;
    const goOn = conversation ? this.deps.oldRuns?.goOnNote(sessionId) : undefined;
    // 这一轮处理的话都说同一个任务时，回复也记到那个任务上（任务群里看得到回答，AU-02 b 段）
    const taskId = conversation ? store.messages.replyTaskOf(live.run.id) : null;
    if (goOn) this.publish(store.messages.append(sessionId, 'system', goOn, live.run.id, null, HOST_SOURCE, 'paldock', taskId).events);
    if (!host) return this.publish(store.messages.append(sessionId, 'assistant', text, live.run.id, null, null, live.role, taskId).events);
    this.publish([
      ...store.messages.append(sessionId, 'system', host, live.run.id, null, HOST_SOURCE, 'paldock', taskId).events,
      ...store.messages.append(sessionId, 'assistant', text, live.run.id, null, MISMATCH_SOURCE, live.role, taskId).events,
    ]);
  }

  /** 这次 Run 在会话里发过和 text 几乎一样的通知（编号问题或普通通知）。 */
  private repeatsNotice(sessionId: string, runId: string, text: string): boolean {
    const mine = this.deps.store.coordinator.notices(sessionId, 20).filter((n) => n.runId === runId);
    return mine.some((n) => nearlySame(n.body, text));
  }

  /**
   * 取消这次 Run 仍挂起的审批（一条 UPDATE）并让 Run 回到 running；respond 为真时同时回复执行器 cancel。
   * Run 不会在审批挂起时直接进入终态。
   */
  private closeApprovals(live: LiveRun, respond: boolean): PersistentEvent[] {
    if (live.approvals.size === 0 && live.run.status !== 'waiting_approval') return [];
    if (respond) for (const nativeId of live.approvals.values()) this.reply(live, nativeId, 'cancel');
    live.approvals.clear();
    return [...this.deps.store.runs.cancelPendingApprovals(live.run.id).events, ...this.runTo(live, 'running')];
  }

  /**
   * 批准后的实际结果（AU-06：决定和结果分两层）。执行器报告了写入：改文件审批要写的路径都写到了才记成功，写明是哪些。
   * 没有在等的改文件审批时不查库（file_written 很频繁）。
   */
  private settleWritten(live: LiveRun, written: readonly string[]): PersistentEvent[] {
    const asked = live.fileApprovals;
    if (!asked?.size) return [];
    const seen = (live.written ??= new Set());
    for (const p of written) seen.add(pathKey(live.ownDir ?? '', p));
    const { runs } = this.deps.store;
    return runs.awaitingOutcome(live.run.id).flatMap((a) => {
      const want = asked.get(a.id);
      if (!want?.keys.every((k) => seen.has(k))) return [];
      asked.delete(a.id);
      return runs.settleApproval(a.id, 'succeeded', `改了 ${listOf(want.paths)}`)?.events ?? [];
    });
  }

  /** 执行器回报了批准过的命令 / 工具的结果（Codex 退出码、Claude is_error）：0 / 没报错记成功，其余记失败并写退出码。 */
  private settleResult(live: LiveRun, nativeRequestId: string, ok: boolean, detail: string): PersistentEvent[] {
    const approvalId = live.askedBy?.get(nativeRequestId);
    if (!approvalId) return [];
    live.askedBy!.delete(nativeRequestId);
    return this.deps.store.runs.settleApproval(approvalId, ok ? 'succeeded' : 'failed', detail)?.events ?? [];
  }

  /** Run 结束时还没结果的，如实记「执行器没有回报」：宿主看不到命令的退出码和输出，不把「已批准」写成「已完成」。 */
  private settleUnreported(live: LiveRun): PersistentEvent[] {
    const { runs } = this.deps.store;
    return runs.awaitingOutcome(live.run.id).flatMap((a) => runs.settleApproval(a.id, 'unreported', UNREPORTED[a.kind])?.events ?? []);
  }

  /** 让出并发名额（Run 与证据收集都结束后调用一次）。 */
  private release(live: LiveRun): void {
    this.deps.mcp?.gateway.revoke(live.run.id);
    // 这次执行问你、还没答的问题一并关掉（答复已经交不回去了）
    this.publish(this.deps.store.coordinator.closeAsksOfRun(live.run.id));
    live.guard?.stop();
    // 打断并纠偏：核实退出出错（抛出）也要收尾，核实不了按没退出转阻塞，不让这一步停在执行中
    if (live.cancelRequested) this.background(this.confirmExit(live));
    // 没取证的 Run（单人主会话、审阅、失败的）也记下结束快照，提交时据此找「这次的改动」
    if (live.snapshot && !live.snapshot.ended && live.worktree) {
      this.background(this.endSnapshot(live, live.worktree).then(() => undefined).catch((error) => this.deps.log(`end snapshot ${live.run.id} failed: ${errorText(error)}`)));
    }
    if (live.readonlyBaseline && live.worktree) {
      this.background(this.readonlyDiff(live, live.worktree, live.readonlyBaseline).catch((error) => this.deps.log(`readonly diff ${live.run.id} failed: ${errorText(error)}`)));
      live.readonlyBaseline = undefined;
    }
    if (live.lease) {
      const usage = this.deps.store.runs.getUsage(live.run.id);
      const tokens = usage ? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) : 0;
      this.pool.release(live.lease, tokens);
      live.lease = undefined;
    }
    if (this.live.get(live.subtask.id) === live) this.live.delete(live.subtask.id);
    this.deps.onRunReleased?.(live.subtask.id);
    queueMicrotask(() => this.dequeue());
  }

  /** 这一轮已结束、正在记留下的进程的 Run（AU-14）：服务停止时放手并直接结束执行器进程树。 */
  private readonly leaving = new Map<string, { abort: () => void; end: () => Promise<void> }>();

  private get processes(): ProcessOps {
    return this.deps.processes ?? realProcessOps;
  }

  /** 执行器起来后马上记下根进程的创建时间（P4-21 补强：身份 = PID + 创建时间）。 */
  private recordRoot(live: LiveRun, pid: number): Promise<string | null> {
    return rootStartedAt(this.processes, pid)
      .then((startedAt) => {
        if (startedAt) this.deps.store.runs.setRootStartedAt(live.run.id, startedAt);
        return startedAt;
      })
      .catch((error) => (this.deps.log(`root identity ${live.run.id} failed: ${errorText(error)}`), null));
  }

  /**
   * 这一轮正常结束、执行器结束自己的进程树之前（AU-14 第 5 个提交）：记下根进程下还活着、将随之被结束的进程，
   * 排除执行器自己（见 leftoverOf）。有的话记一条运行提示；单人模式另由宿主在对话里说怎么才能一直运行。
   * 限时（同叫停快照），列不出、超时都不记，不挡执行器收尾。
   */
  private async recordLeftover(live: LiveRun): Promise<void> {
    const bridges = new Set(this.deps.mcp?.gateway.takeBridges(live.run.id) ?? []);
    const pid = live.handle?.pid ?? null;
    const handle = live.handle;
    if (pid === null || !handle || this.stopping) return;
    const ms = this.limits.exitSnapshotMs;
    const work = (async () => {
      const startedAt = await (live.rootIdentity ?? Promise.resolve(null));
      return firstSnapshot(this.processes, { pid, startedAt }, ms);
    })();
    let timer: NodeJS.Timeout | undefined;
    // 服务要停时不等列进程：放手让执行器马上结束进程树（stop() 里也直接结束它）
    const cut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
      this.leaving.set(live.run.id, { abort: () => resolve(null), end: () => Promise.resolve(live.exitSnapshot).catch(() => undefined).then(() => handle.dispose()) });
    });
    const tree = await Promise.race([work, cut])
      .catch((error) => (this.deps.log(`leftover ${live.run.id} failed: ${errorText(error)}`), null))
      .finally(() => (clearTimeout(timer), this.leaving.delete(live.run.id)));
    if (!tree || this.stopping) return;
    const left = leftoverOf(tree.members, pid, bridges);
    if (left.length === 0) return;
    const { store } = this.deps;
    store.runs.setLeftover(live.run.id, left);
    this.publish([store.runs.addNotice(live.run.id, 'leftover_killed', `这一轮结束时还在运行、随这一轮一起结束的进程：${describe(left)}`)]);
    const sessionId = live.run.sessionId;
    if (sessionId && live.mode === 'conversation' && store.projectSettings.get(live.task.workspaceId).mode === 'solo') {
      this.publish(store.messages.append(sessionId, 'system', SOLO_LEFTOVER_HINT, live.run.id, null, HOST_SOURCE, 'paldock').events);
    }
  }

  /** 叫停时的第一份进程快照：限时；超时也返回（记「采集不完整」），并存库，重启后据此核实。 */
  private snapshot(live: LiveRun): Promise<RunExitTree> {
    const ms = this.limits.exitSnapshotMs;
    live.exitSeenAt = new Date().toISOString();
    const timedOut: RunExitTree = { members: [], gaps: [{ kind: 'timeout', detail: REASON.snapshotMissing(`叫停时 ${Math.round(ms / 1000)} 秒内没拍到进程快照`) }] };
    const work = (async () => {
      const startedAt = await (live.rootIdentity ?? Promise.resolve(null));
      return firstSnapshot(this.processes, { pid: live.handle?.pid ?? null, startedAt }, ms);
    })().catch((error): RunExitTree => ({ members: [], gaps: [{ kind: 'list_failed', detail: REASON.snapshotMissing(`拍进程快照出错：${errorText(error)}`) }] }));
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([work, new Promise<RunExitTree>((resolve) => (timer = setTimeout(() => resolve(timedOut), ms)))])
      .finally(() => clearTimeout(timer))
      .then((tree) => {
        this.deps.store.runs.setExitTree(live.run.id, tree);
        return tree;
      });
  }

  /** 发中断：先拍第一份快照（限时），再调执行器的 cancel；快照出错或超时也照样中断。 */
  private async interrupt(live: LiveRun): Promise<void> {
    const handle = live.handle;
    if (!handle) return;
    // 执行器没有独立进程（只在测试的模拟执行器里）：没有可拍的快照，当场中断
    if (handle.pid === undefined) return handle.cancel().catch((error) => this.deps.log(`cancel failed: ${errorText(error)}`));
    live.exitSnapshot ??= this.snapshot(live);
    await live.exitSnapshot.catch(() => undefined);
    await handle.cancel().catch((error) => this.deps.log(`cancel failed: ${errorText(error)}`));
  }

  /** 叫停的 Run：核实退出的这段时间它写的目录先锁着，核实不了就接着锁（P6-03）；然后才接着做纠偏的下一轮。 */
  private async confirmExit(live: LiveRun): Promise<void> {
    const { oldRuns } = this.deps;
    // 没起来的、没有独立进程的（只在测试的模拟执行器里）没有要等的
    if (live.handle?.pid !== undefined) oldRuns?.hold(live.run.id);
    let left: StillThere | null = { seenAt: null, members: [], mainExited: false };
    try {
      left = await this.checkExit(live);
    } finally {
      oldRuns?.settle(live.run.id, left);
      if (live.correcting) this.afterCorrection(live);
    }
  }

  /**
   * 叫停的 Run 收尾后核实退出（P4-21，2026-11-30 补强为整棵进程树）：先等执行器主进程退出（dispose），
   * 再从第一份快照里仍能核实身份的存活成员补采后代、在期限内等它们退出，到期还在的按身份逐个从叶子到根补杀。
   * 采集完整且已记录的进程全部退出才记 exited；执行器根本没起来的记 exited。只有 exited 才能对你说「已停止」。
   * 返回还可能在的（都退了为 null）。
   */
  private async checkExit(live: LiveRun): Promise<StillThere | null> {
    const { store } = this.deps;
    const handle = live.handle;
    if (!handle) {
      this.publish(store.runs.setExitState(live.run.id, 'exited', '执行器还没起来就叫停了', 0));
      return null;
    }
    // 先等第一份快照拍完再结束进程树（和 quitRun 一样的顺序）：叫停撤销审批后执行器可能马上自己做完，先结束它快照就找不到根进程了
    // 拍快照出错（存不进库）也照样结束执行器，错误等下面用到快照时再抛
    const shot = handle.pid === undefined ? null : (live.exitSnapshot ?? this.snapshot(live));
    await shot?.catch(() => undefined);
    const deadline = Date.now() + this.limits.exitWaitMs;
    let timer: NodeJS.Timeout | undefined;
    const mainExited = await Promise.race([
      handle.dispose().then(() => true, (error) => (this.deps.log(`dispose ${live.run.id} failed: ${errorText(error)}`), false)),
      new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), this.limits.exitWaitMs))),
    ]).finally(() => clearTimeout(timer));
    // 执行器没有独立进程（只在测试的模拟执行器里）：没有可追踪的进程，按 dispose 是否返回判断
    if (!shot) {
      const reason = mainExited ? undefined : REASON.exitUnconfirmed(live.run.runtime, Math.round(this.limits.exitWaitMs / 1000));
      this.publish(store.runs.setExitState(live.run.id, mainExited ? 'exited' : 'unverified', reason, 0));
      return null;
    }
    const { tree, verdict } = await verifyAndKill(this.processes, await shot, {
      deadline,
      pollMs: this.limits.exitPollMs,
      rounds: this.limits.exitKillRounds,
      roundWaitMs: this.limits.exitKillWaitMs,
    });
    store.runs.setExitTree(live.run.id, tree);
    this.publish(store.runs.setExitState(live.run.id, verdict.state, verdict.note, verdict.tracked));
    return verdict.state === 'exited' ? null : { seenAt: live.exitSeenAt ?? null, members: tree.members, mainExited };
  }

  /** 按入队顺序启动还有名额的；所在任务已满的留在队里，不挡后面其他任务的。 */
  private dequeue(): void {
    for (let i = 0; !this.stopping && i < this.queue.length && this.live.size < this.limits.maxConcurrentRuns; ) {
      const next = this.queue[i]!;
      if (!this.hasRoom(next.taskId, next.subtaskId, next.plan)) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      this.background(this.launch(next.subtaskId, next.plan));
    }
  }

  /** Run 结束的公共收尾：合并输出、取消挂起审批，Run、子任务、任务同一事务进入各自的状态。 */
  private finish(live: LiveRun, runStatus: RunStatus, subtaskStatus: SubtaskStatus, reason: string, code: RunEndCode): void {
    // 每次 Run 只收尾一次（启动失败与断线核对可能先后到达）
    if (this.live.get(live.subtask.id) !== live) return;
    const { store } = this.deps;
    this.flushOutput(live);
    // 审阅 Run 失败或被中断时子任务仍停在 review，由闸门交给人，只有取消任务才连带取消子任务；主会话的 Run 从不改子任务。
    // 开工会那一轮超时被停掉不动节点，只有叫停任务才连带取消
    // 答复轮同开工会：被停掉不动节点
    // 打断并纠偏：这一轮记取消，这一步不动（停在执行中），核实退出后再回到待做续做
    const correcting = live.correcting && subtaskStatus === 'cancelled' && !this.stopRequested(live.task.id);
    if (correcting) [reason, code] = [CORRECTING, 'corrected'];
    const touchSubtask = !correcting && (live.mode === 'work' || (live.mode === 'review' && subtaskStatus === 'cancelled' && ((!live.kickoff && !live.reply) || this.stopRequested(live.task.id))));
    this.publish(
      store.transaction(() => [
        ...this.closeApprovals(live, true),
        ...this.settleUnreported(live),
        ...this.runTo(live, runStatus, reason, code),
        ...(touchSubtask ? [...moveSubtask(store, live.subtask.id, subtaskStatus, reason).events, ...settleTask(store, live.subtask.taskId, reason)] : []),
      ]),
    );
    this.deps.log(`run ${live.run.id} finished: ${runStatus}（${reason}）`);
    this.release(live);
  }

  /** 中断：用户要求的算取消，否则阻塞等用户选择恢复、重新开始或放弃。 */
  private finishInterrupted(live: LiveRun, reason: string, code: RunEndCode): void {
    if (live.cancelRequested) this.finishCancelled(live);
    else if (live.guard?.tripped) this.finish(live, 'interrupted', 'blocked', '分支变了，已暂停', 'branch_changed');
    else this.finish(live, 'interrupted', 'blocked', reason, code);
  }

  private finishCancelled(live: LiveRun): void {
    this.finish(live, 'cancelled', 'cancelled', CANCELLED, live.stopCode ?? 'stopped');
  }

  /** 执行器报的失败。 */
  private finishRunFailed(live: LiveRun, { message, kind = runtimeErrorKind(message), resetsAt }: { message: string; kind?: RuntimeErrorKind; resetsAt?: string }): void {
    this.finishFailed(live, REASON.runFailed(live.run.runtime, kind, message, quotaSaid(kind, message, { resetsAt })), `run_${kind}`);
  }

  /** 失败：用户已要求取消的仍记为取消，否则阻塞。 */
  private finishFailed(live: LiveRun, reason: string, code: RunEndCode): void {
    if (live.cancelRequested) this.finishCancelled(live);
    else this.finish(live, 'failed', 'blocked', reason, code);
  }

  /** turn 完成：Run 成功，收集证据后子任务进入待命中（不直接成功）。证据收集期间仍占用名额、仍可取消。 */
  private async finishSucceeded(live: LiveRun, finalMessage: string | null): Promise<void> {
    if (this.live.get(live.subtask.id) !== live || live.run.status === 'succeeded') return;
    const { store } = this.deps;
    this.flushOutput(live);
    // 执行器在 turn 事件之前就报了完成（没收到 turn 时 Run 还在 starting）：先补进 running 再成功
    this.publish(
      store.transaction(() => [...this.closeApprovals(live, false), ...this.settleUnreported(live), ...(live.run.status === 'starting' ? this.runTo(live, 'running') : []), ...this.runTo(live, 'succeeded', undefined, 'done')]),
    );
    // 审阅 Run 没有自己的证据：结论已经由审阅助手经 MCP 交了，闸门按 Run 结束的事件处理
    if (live.mode === 'review') {
      // 单人模式改完后的审阅：结论作为一条消息出现在对话里（不卡流程）
      if (live.task.kind === 'conversation' && finalMessage && live.run.sessionId) {
        this.publish(store.messages.append(live.run.sessionId, 'assistant', `审阅助手：${finalMessage}`, live.run.id, null, null, 'reviewer').events);
      }
      // 答复轮：最后的回复交给投递服务记进任务群
      if (live.reply) this.deps.onReplyFinished?.(live.run.id, finalMessage);
      return this.release(live);
    }
    // 主会话：回复就是消息（流式输出已在上面合并；执行器只给了最终回复时补记一条），唤醒循环按 Run 结束的事件收尾
    if (live.mode === 'conversation') {
      if (!live.spoke && !live.quiet && finalMessage && live.run.sessionId && !this.repeatsNotice(live.run.sessionId, live.run.id, finalMessage)) this.appendReply(live, live.run.sessionId, finalMessage);
      return this.release(live);
    }
    // 打断并纠偏时这一轮刚好做完了：不取证、不进待命中，核实退出后照样按纠偏续做（改动都在工作目录里）
    if (live.correcting && !this.stopRequested(live.task.id)) return this.release(live);
    const result = await this.collectEvidence(live, finalMessage).catch((error) => ({
      ...this.resultBase(live, finalMessage, REASON.evidenceFailed(errorText(error))),
      checkStatus: 'error' as const,
    }));
    // 退出时检查命令已被中止（记为 cancelled），仍照常保存证据并进入待命中，不让子任务停在「执行中」
    // 叫停过的任务（停止意图已落库）不论是否在退出，迟到的交付都记为取消，不进入待命中、不推进调度（P4-21）
    const cancelled = (live.cancelRequested && !this.stopping) || this.stopRequested(live.task.id);
    this.publish(
      store.transaction(() => [
        ...store.runs.saveResult(result).events,
        ...moveSubtask(store, live.subtask.id, cancelled ? 'cancelled' : 'review', cancelled ? CANCELLED : undefined).events,
        ...settleTask(store, live.subtask.taskId, cancelled ? CANCELLED : undefined),
      ]),
    );
    this.release(live);
  }

  private resultBase(live: LiveRun, finalMessage: string | null, diffStat: string | null) {
    const outside = live.outsideWrites?.length ? { outsideWrites: [...live.outsideWrites] } : {};
    return { runId: live.run.id, finalMessage, diffStat, checkExitCode: null, checkDurationMs: null, checkOutputRef: null, ...outside };
  }

  /**
   * 证据：改动统计和检查命令的结果。计划节点还要把改动提交到节点分支（检查与审阅都针对这个 SHA），
   * 并对照交付范围（角色的交付范围 ∪ 节点路径）列出越界的文件；检查命令用节点的（随计划确认）。
   */
  private async collectEvidence(live: LiveRun, finalMessage: string | null): Promise<NewRunResult> {
    const worktree = live.worktree!;
    const baseCommit = live.subtask.baseCommit ?? 'HEAD';
    const node = nodeOf(this.deps.store, live.subtask);
    // 工作目录就是项目根目录（直接在项目目录里改）：那是用户自己的工作区，不暂存、不提交，按内容变化核对这次的改动
    const rootPath = this.deps.store.tasks.getWorkspace(live.task.workspaceId)!.rootPath;
    const inProject = resolve(worktree).toLowerCase() === resolve(rootPath).toLowerCase();
    // diff 基线（P4-16）：共享工作区按开工时的快照算（你开工前的未提交改动不算这一轮的交付）；独立 worktree 按节点的基线提交
    const shared = inProject ? await this.endSnapshotDiff(live, worktree) : undefined;
    const diffStat = inProject ? (shared ? shared.stat : await workingDiffStat(worktree)) : await stageAndDiffStat(worktree, baseCommit);
    const base: Omit<NewRunResult, 'checkStatus'> = this.resultBase(live, finalMessage, diffStat || null);
    let check: { command: TaskRecord['checkCommand']; confirmed: boolean } = { command: live.task.checkCommand, confirmed: live.task.checkConfirmedAt !== null };
    if (inProject) {
      // 取证时核对分支（变了照样记下改动，但项目已暂停）
      this.branchMoved(live);
      base.commitSha = null;
      if (node) {
        const parsed = AgentRole.safeParse(live.subtask.role);
        const roleScope = parsed.success ? (this.deps.store.agents.getProfile(parsed.data)?.deliveryScope ?? []) : [];
        base.outOfScope = outOfScope(shared?.files ?? [], [...roleScope, ...node.paths]);
        check = { command: node.checkCommand, confirmed: true };
      }
    } else if (node) {
      await commitStaged(worktree, `paldock: ${node.title}`);
      const sha = await headCommit(worktree);
      const parsed = AgentRole.safeParse(live.subtask.role);
      const roleScope = parsed.success ? (this.deps.store.agents.getProfile(parsed.data)?.deliveryScope ?? []) : [];
      base.commitSha = sha;
      base.outOfScope = outOfScope(await changedFiles(worktree, baseCommit, sha), [...roleScope, ...node.paths]);
      check = { command: node.checkCommand, confirmed: true };
    }
    const checkCommand = check.command;
    if (!checkCommand) return { ...base, checkStatus: 'not_configured' };
    // 用户在建任务时没有确认的命令不会运行
    if (!check.confirmed) return { ...base, checkStatus: 'not_confirmed' };

    // 计划节点的 worktree 第一次跑检查前先跑项目的准备命令（例如安装依赖），之后各次 Run 共用
    const prepare = node && !live.subtask.preparedAt ? this.deps.store.tasks.getWorkspace(live.task.workspaceId)?.prepareCommand : null;
    if (prepare) {
      const prepared = await this.runLogged(live, prepare, worktree, `checks/${live.run.id}.prepare.log`);
      if (prepared.status !== 'passed') {
        return { ...base, prepareStatus: prepared.status, checkStatus: 'error', checkExitCode: prepared.exitCode, checkDurationMs: prepared.durationMs, checkOutputRef: prepared.ref };
      }
      this.deps.store.tasks.markPrepared(live.subtask.id);
      base.prepareStatus = 'passed';
    }
    const outcome = await this.runLogged(live, checkCommand, worktree, `checks/${live.run.id}.log`);
    return { ...base, checkStatus: outcome.status, checkExitCode: outcome.exitCode, checkDurationMs: outcome.durationMs, checkOutputRef: outcome.ref };
  }

  /** 跑一条命令（检查或准备），脱敏后的输出写到 artifacts/ 下。 */
  private async runLogged(live: LiveRun, command: CheckCommand, cwd: string, ref: string) {
    const outcome = await runCheck(command, { cwd, timeoutMs: this.limits.checkTimeoutMs, maxOutputBytes: this.limits.checkOutputMaxBytes, signal: live.check.signal });
    mkdirSync(join(this.deps.dataRoot, 'artifacts', 'checks'), { recursive: true });
    const note = outcome.truncated ? `\n\n[输出超过 ${this.limits.checkOutputMaxBytes} 字节，已截断]` : '';
    writeFileSync(join(this.deps.dataRoot, 'artifacts', ref), redact(outcome.output) + note, 'utf8');
    if (outcome.truncated) this.publish([this.deps.store.runs.addNotice(live.run.id, 'output_truncated', '命令输出已截断')]);
    return { ...outcome, ref };
  }

  /**
   * 执行器断线：Run 进入「执行状态待确认」，挂起审批取消；然后只按这次 Run 记录的 turn 核对，
   * 有明确终态才更新；多次仍无法确认则转为 interrupted 交给用户，不猜测结果。
   */
  private async reconcile(live: LiveRun, message: string): Promise<void> {
    this.publish(this.deps.store.transaction(() => [...this.closeApprovals(live, false), ...this.runTo(live, 'unconfirmed', message)]));
    const check = await this.pollTurn(live.run);
    if (this.stopping) return;
    switch (check.status) {
      case 'completed':
        return this.finishSucceeded(live, check.finalMessage);
      case 'failed':
        return this.finishRunFailed(live, check);
      case 'interrupted':
        return this.finishInterrupted(live, REASON.interrupted, 'interrupted');
      default:
        return this.finishInterrupted(live, REASON.disconnected(live.run.runtime, !!live.run.nativeTurnId, message), 'disconnected');
    }
  }

  /** 按 thread + turn 核对，in_progress / not_found 时按间隔重试；没有 turn ID 直接视为无法确认。 */
  private async pollTurn(run: RunRecord): Promise<TurnCheck> {
    const { nativeThreadId: threadId, nativeTurnId: turnId } = run;
    let check: TurnCheck = { status: 'not_found' };
    for (let attempt = 0; threadId && turnId && attempt < this.limits.confirmAttempts && !this.stopping; attempt++) {
      if (attempt > 0) await sleep(this.limits.confirmIntervalMs);
      const adapter = this.adapter(run.runtime);
      check = adapter ? await adapter.checkTurn(threadId, turnId).catch((): TurnCheck => ({ status: 'not_found' })) : check;
      if (check.status !== 'in_progress' && check.status !== 'not_found') break;
    }
    return check;
  }

  private expireApprovals(): void {
    for (const approval of this.deps.store.runs.expiredApprovals()) {
      try {
        this.publish(this.deps.store.runs.decideApproval(approval.id, approval.version, 'expired', 'policy').events);
        this.forwardDecision(approval, 'deny');
      } catch (error) {
        this.deps.log(`expire ${approval.id} failed: ${errorText(error)}`);
      }
    }
  }
}

/** 工具调用的类别 → 回执写的「最近在做什么」。 */
const TOOL_ACTIVITY: Record<ToolActivityKind, ReceiptActivity> = { command: 'command', edit: 'file', read: 'read', paldock: 'tool', tool_discovery: 'other', other: 'other' };

/** 模型服务又有回应了：说话、推理、要用工具、来审批或提问。工具自己的输出和结束不算，那时请求可能还没成。 */
const modelAnswered = (event: RuntimeEvent): boolean =>
  event.type === 'output_delta' || event.type === 'reasoning' || event.type === 'approval_request' || event.type === 'user_question' || (event.type === 'tool_activity' && event.phase === 'start');

/**
 * 执行器事件算不算进展、算哪一类（AU-15；4.7 第 2 条加了推理、工具调用、批准过的操作的结果）。
 * 不算的：会话号、回合号、模型上报、用量、未识别请求、撤回审批。批准过的操作有了结果沿用上一类。
 */
function activityOf(event: RuntimeEvent, previous: ReceiptActivity | undefined): ReceiptActivity | undefined {
  switch (event.type) {
    case 'output_delta':
      return 'reply';
    case 'reasoning':
      return 'reasoning';
    case 'tool_activity':
      return TOOL_ACTIVITY[event.kind];
    case 'file_written':
      return 'file';
    case 'approval_request':
      return event.request.kind === 'command' ? 'command' : event.request.kind === 'file_change' ? 'file' : 'approval';
    case 'approval_result':
      return previous ?? 'command';
    case 'user_question':
      return 'approval';
    default:
      return undefined;
  }
}
