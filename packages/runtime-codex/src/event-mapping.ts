import type { RuntimeApprovalDecision, RuntimeApprovalRequest, RuntimeErrorKind, RuntimeEvent, RuntimeUsage, ToolActivityKind, TurnCheck } from '@paldock/contracts';
import { epochIso, runtimeErrorKind } from '@paldock/contracts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Codex app-server 协议 → PalDock 运行时契约的纯函数映射（codex-cli 0.166 的 v2 协议，
 * 字段以 `codex app-server generate-ts` 生成的类型为准）。
 */

export interface CodexTurn {
  id: string;
  status: 'completed' | 'interrupted' | 'failed' | 'inProgress';
  items?: { type: string; text?: string }[];
  /** TurnError：codexErrorInfo 是结构化的错误类型（字符串或 { 类型: 详情 }），老版本没有。 */
  error?: { message: string; codexErrorInfo?: unknown } | null;
}

/** codexErrorInfo → 报错类别（原因文案第四部分）；认不出的不给，交应用层按原文猜。 */
const ERROR_KIND: Record<string, RuntimeErrorKind> = {
  usageLimitExceeded: 'quota',
  rateLimitExceeded: 'quota',
  sessionBudgetExceeded: 'quota',
  apiKeySpendLimitExceeded: 'quota',
  projectSpendLimitExceeded: 'quota',
  organizationSpendLimitExceeded: 'quota',
  gatewaySpendLimitExceeded: 'quota',
  unauthorized: 'auth',
  httpConnectionFailed: 'network',
  responseStreamConnectionFailed: 'network',
  responseStreamDisconnected: 'network',
  responseTooManyFailedAttempts: 'network',
};
/** 协议里的 codexErrorInfo 是字符串或单键对象（如 { httpConnectionFailed: { httpStatusCode } }）。 */
export function errorKindOfTurn(info: unknown): RuntimeErrorKind | undefined {
  const key = typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] : undefined;
  if (!key) return undefined;
  return ERROR_KIND[key];
}

/** `account/rateLimits/updated` 里的一个窗口（5 小时、每周）：用了百分之几、什么时候重新算（秒）。 */
interface CodexWindow {
  usedPercent?: number;
  resetsAt?: number | null;
}
export interface CodexRateLimits {
  primary?: CodexWindow | null;
  secondary?: CodexWindow | null;
}

/** 更新只带变了的窗口：没带的留着上一次的。 */
export const mergeRateLimits = (known: CodexRateLimits, next: CodexRateLimits | undefined): CodexRateLimits => ({
  primary: next?.primary ?? known.primary ?? null,
  secondary: next?.secondary ?? known.secondary ?? null,
});

/** 用完的窗口什么时候恢复；两个都用完取晚的。花费上限、点数用完和窗口没关系，不给。 */
export function windowResetsAt({ primary, secondary }: CodexRateLimits, message: string): string | undefined {
  if (/credit|spend/i.test(message)) return undefined;
  const full = [primary, secondary].flatMap((w) => (w && (w.usedPercent ?? 0) >= 100 ? (epochIso(w.resetsAt) ?? []) : []));
  return full.sort().at(-1);
}

/** 摘要和细节只用于展示，截断防止超长命令撑爆界面与数据库。 */
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

interface CommandParams {
  kind?: string | null;
  networkApprovalContext?: unknown;
  additionalPermissions?: unknown;
  command?: string | null;
  cwd?: string | null;
  reason?: string | null;
}
interface FileChangeParams {
  itemId: string;
  reason?: string | null;
  grantRoot?: string | null;
}
interface PermissionsParams {
  cwd?: string;
  reason?: string | null;
  permissions?: { network?: unknown; fileSystem?: FileSystemPermissions | null };
}

/** Codex 0.166 的 AdditionalFileSystemPermissions：旧的 read / write 路径列表，新的 entries（路径、通配、特殊位置）。 */
interface FileSystemPermissions {
  read?: string[] | null;
  write?: string[] | null;
  entries?: { path?: { type?: string; path?: string; pattern?: string; value?: { kind?: string; path?: string; subpath?: string | null } }; access?: string }[];
}

/**
 * 结构化的文件系统范围（不只拼成展示文本）：每个写路径都交给宿主的保护规则判断（包括「申请的目录覆盖了受保护目录」）。
 * 能落到实际位置的特殊位置换成真实路径（2026-12-01 Willem：临时目录按实际位置判断）：
 * tmpdir → 本机临时目录，slash_tmp → /tmp，project_roots → 请求的工作目录（加子路径）。
 * 说不清具体位置的写范围（通配、整个根目录、未知的特殊位置）记进 unresolvedWrite；只读的最小集合不算。
 */
export function fileSystemScope(
  fs: FileSystemPermissions | null | undefined,
  where: { cwd?: string | undefined; tmpdir?: string } = {},
): { read: string[]; write: string[]; unresolvedWrite: string[] } | undefined {
  if (!fs) return undefined;
  const read = [...(fs.read ?? [])];
  const write = [...(fs.write ?? [])];
  const unresolvedWrite: string[] = [];
  const tmp = where.tmpdir ?? tmpdir();
  for (const entry of fs.entries ?? []) {
    const p = entry.path;
    const access = entry.access;
    if (!p || access === 'deny') continue;
    const into = access === 'write' ? write : read;
    if (p.type === 'path' && p.path) {
      into.push(p.path);
      continue;
    }
    const kind = p.value?.kind;
    const sub = p.value?.subpath ?? '';
    if (p.type === 'special' && kind === 'minimal') continue;
    if (p.type === 'special' && kind === 'tmpdir') into.push(tmp);
    else if (p.type === 'special' && kind === 'slash_tmp') into.push('/tmp');
    else if (p.type === 'special' && kind === 'project_roots' && where.cwd) into.push(sub ? join(where.cwd, sub) : where.cwd);
    else if (access === 'write') unresolvedWrite.push(p.type === 'glob_pattern' ? `通配 ${p.pattern ?? ''}` : `特殊位置 ${kind ?? '未知'}${sub ? ` ${sub}` : ''}`);
  }
  return { read, write, unresolvedWrite };
}

const optional = <K extends string, V>(key: K, value: V | null | undefined) =>
  (value === null || value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;

/**
 * 把执行器的服务端请求转成审批请求；不是审批类的请求返回 undefined，由调用方回错误。
 * fileChanges 是此前 item/started 里记录的 fileChange 条目路径（审批请求本身不带路径）。
 */
export function toApprovalRequest(
  method: string,
  raw: unknown,
  nativeRequestId: string,
  fileChanges: ReadonlyMap<string, string[]>,
): RuntimeApprovalRequest | undefined {
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const p = raw as CommandParams;
      const command = p.command ?? '（未提供命令）';
      return {
        nativeRequestId,
        kind: 'command',
        summary: clip(command, 200),
        detail: clip(command, 4000),
        command,
        ...(!p.command || (p.kind && p.kind !== 'command') || p.networkApprovalContext || p.additionalPermissions ? { beyondCommand: true as const } : {}),
        ...optional('cwd', p.cwd),
        ...optional('reason', p.reason),
      };
    }
    case 'item/fileChange/requestApproval': {
      const p = raw as FileChangeParams;
      const paths = fileChanges.get(p.itemId) ?? [];
      // grantRoot 表示要求放开整个目录的写权限，路径不明确时一律按目录外处理
      const all = p.grantRoot ? [...paths, p.grantRoot] : paths;
      return {
        nativeRequestId,
        kind: 'file_change',
        summary: all.length > 0 ? `修改 ${all.length} 个文件` : '修改文件（路径未知）',
        detail: clip(all.join('\n'), 4000),
        paths: all,
        ...optional('reason', p.reason),
      };
    }
    case 'item/permissions/requestApproval': {
      const p = raw as PermissionsParams;
      const wanted = [p.permissions?.network ? '联网' : null, p.permissions?.fileSystem ? '额外的文件系统访问' : null].filter(Boolean);
      const fileSystem = fileSystemScope(p.permissions?.fileSystem, { cwd: p.cwd });
      return {
        nativeRequestId,
        kind: 'permissions',
        summary: `请求扩展权限：${wanted.join('、') || '未说明'}`,
        detail: clip(JSON.stringify(p.permissions ?? {}), 4000),
        ...(fileSystem ? { fileSystem } : {}),
        ...optional('cwd', p.cwd),
        ...optional('reason', p.reason),
      };
    }
    default:
      return undefined;
  }
}

/**
 * 审批决定 → 协议响应。权限扩展请求的响应没有「拒绝」字段，拒绝即授予空权限、只限本 turn；
 * 你批准了（2026-11-26 起权限扩展可以「允许一次」）才授予它请求的权限，同样只限本 turn。
 */
export function approvalResponse(kind: RuntimeApprovalRequest['kind'], decision: RuntimeApprovalDecision, params?: unknown): unknown {
  if (kind === 'permissions') {
    const requested = (params as PermissionsParams | undefined)?.permissions;
    return { permissions: decision === 'allow_once' && requested ? requested : {}, scope: 'turn' };
  }
  return { decision: decision === 'allow_once' ? 'accept' : decision === 'cancel' ? 'cancel' : 'decline' };
}

const agentText = (turn: CodexTurn) =>
  turn.items?.filter((i) => i.type === 'agentMessage' && typeof i.text === 'string').at(-1)?.text ?? null;

/** turn/completed → 终态事件；与核对共用一套状态映射，流式期间记下的最后一条回复优先。 */
export function finalTurnEvent(turn: CodexTurn, lastAgentMessage: string | null, usage?: RuntimeUsage, limits: CodexRateLimits = {}): RuntimeEvent {
  const check = toTurnCheck(turn);
  const withUsage = usage ? { usage } : {};
  switch (check.status) {
    case 'completed':
      return { type: 'completed', finalMessage: lastAgentMessage ?? check.finalMessage, ...withUsage };
    case 'failed': {
      const resetsAt = (check.kind ?? runtimeErrorKind(check.message)) === 'quota' ? windowResetsAt(limits, check.message) : undefined;
      return { type: 'failed', message: check.message, ...(check.kind ? { kind: check.kind } : {}), ...(resetsAt ? { resetsAt } : {}), ...withUsage };
    }
    case 'interrupted':
      return { type: 'interrupted', ...withUsage };
    default:
      return { type: 'disconnected', message: `turn 以未知状态结束：${turn.status}` };
  }
}

/** thread/read 里找到的 turn → 核对结果；找不到就是 not_found，不拿别的 turn 顶替。 */
export function toTurnCheck(turn: CodexTurn | undefined): TurnCheck {
  if (!turn) return { status: 'not_found' };
  switch (turn.status) {
    case 'completed':
      return { status: 'completed', finalMessage: agentText(turn) };
    case 'interrupted':
      return { status: 'interrupted' };
    case 'failed': {
      const kind = errorKindOfTurn(turn.error?.codexErrorInfo);
      return { status: 'failed', message: turn.error?.message ?? 'Codex 没有给出原因', ...(kind ? { kind } : {}) };
    }
    default:
      return { status: 'in_progress' };
  }
}

/** `thread/tokenUsage/updated` 里的一组计数（app-server v2 的 TokenUsageBreakdown）。 */
export interface CodexTokenBreakdown {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens?: number;
  outputTokens: number;
}

/**
 * 一次 Run 的 Codex 用量。`total` 是整个 thread 的累计（续做的 thread 含以前各次 Run），
 * 同一份累计也可能重复上报，所以按 thread 记「本次第一次见到之前的基数」和最新累计，取差值；
 * 同一连接上的子代理 thread 一并合计（P0 已确认按 thread 分开上报）。
 * 口径与 Claude 对齐：`inputTokens` 不含缓存命中部分，缓存命中记到 `cacheReadTokens`。
 */
export class CodexUsageMeter {
  private readonly threads = new Map<string, { base: CodexTokenBreakdown; latest: CodexTokenBreakdown }>();

  update(threadId: string, tokenUsage: { total?: CodexTokenBreakdown; last?: CodexTokenBreakdown } | undefined): void {
    const total = tokenUsage?.total;
    if (!total) return;
    const known = this.threads.get(threadId);
    if (known) known.latest = total;
    else this.threads.set(threadId, { base: minus(total, tokenUsage.last), latest: total });
  }

  usage(): RuntimeUsage | undefined {
    if (this.threads.size === 0) return undefined;
    const sum = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    for (const { base, latest } of this.threads.values()) {
      const d = minus(latest, base);
      sum.inputTokens += Math.max(0, d.inputTokens - d.cachedInputTokens);
      sum.cacheReadTokens += d.cachedInputTokens;
      sum.cacheWriteTokens += d.cacheWriteInputTokens ?? 0;
      sum.outputTokens += d.outputTokens;
    }
    return sum;
  }
}

function minus(a: CodexTokenBreakdown, b: CodexTokenBreakdown | undefined): CodexTokenBreakdown {
  const n = (x: number | undefined) => (Number.isFinite(x) ? (x as number) : 0);
  return {
    inputTokens: Math.max(0, n(a.inputTokens) - n(b?.inputTokens)),
    cachedInputTokens: Math.max(0, n(a.cachedInputTokens) - n(b?.cachedInputTokens)),
    cacheWriteInputTokens: Math.max(0, n(a.cacheWriteInputTokens) - n(b?.cacheWriteInputTokens)),
    outputTokens: Math.max(0, n(a.outputTokens) - n(b?.outputTokens)),
  };
}

/**
 * 命令条目完成时的结果（AU-06）：commandExecution 条目带 status（completed / failed / declined）和 exitCode。
 * 有退出码、或状态是 failed 才算拿到了结果；被拒绝（declined）或什么都没说时返回 null，由宿主记「没有回报」。
 */
export function commandResult(status: string | undefined, exitCode: number | null | undefined): { ok: boolean; detail: string } | null {
  if (status === 'declined') return null;
  // 没跑完（启动失败、超时、被沙箱结束）时没有退出码，但 Codex 说了失败
  if (typeof exitCode !== 'number') return status === 'failed' ? { ok: false, detail: '命令没有跑完（执行器没给退出码）' } : null;
  return exitCode === 0 ? { ok: true, detail: '命令执行完，退出码 0' } : { ok: false, detail: `命令退出码 ${exitCode}` };
}

/**
 * 条目类型 → 工具调用的类别（4.7 第 2 条，item/started、item/completed 只用来判断进展）：命令、改文件、MCP 工具（PalDock 自己的单独一类）、
 * 联网搜索和看图算别的工具；回复、推理、用户消息不是工具调用，返回 null。
 */
export function itemActivityKind(item: { type?: string; server?: string }): ToolActivityKind | null {
  switch (item.type) {
    case 'commandExecution':
      return 'command';
    case 'fileChange':
      return 'edit';
    case 'mcpToolCall':
      return item.server === 'paldock' ? 'paldock' : 'other';
    case 'webSearch':
    case 'imageView':
      return 'other';
    default:
      return null;
  }
}

/** 推理的增量通知（原文和摘要都算，只看有没有，不取内容）。 */
export const isReasoningDelta = (method: string): boolean => /^item\/reasoning\/(?:textDelta|summaryTextDelta|summaryPartAdded)$/.test(method);
