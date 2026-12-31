import { isAbsolute, resolve } from 'node:path';
import type { RuntimeWrite, RuntimeApprovalDecision, RuntimeApprovalRequest, RuntimeErrorKind, RuntimeEvent, RuntimeUsage, ToolActivityKind, TurnCheck } from '@paldock/contracts';
import { epochIso, runtimeErrorKind } from '@paldock/contracts';

/**
 * Claude Code CLI stream-json → PalDock 运行时契约的纯函数映射（Claude Code 2.1.325）。
 * 审批是按工具名的 `can_use_tool`，这里按工具归到与 Codex 相同的三类请求，风险分级沿用 risk.ts。
 */

export type ClaudeMessage = Record<string, unknown> & { type: string; subtype?: string };

/** 摘要和细节只用于展示，截断防止超长命令撑爆界面与数据库。 */
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const str = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : undefined);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
/** 只读的工具 → 参数里的路径字段（它们来审批说明要读允许范围之外的路径）。 */
const READ_TOOLS: Readonly<Record<string, string>> = { Read: 'file_path', Glob: 'path', Grep: 'path', LS: 'path', NotebookRead: 'notebook_path' };
/** 写文件的工具 → 参数里的路径字段。 */
const FILE_TOOLS: Readonly<Record<string, string>> = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };

/**
 * `can_use_tool` → 审批请求。Shell 工具按命令，写文件工具按路径（相对路径以 Run 的工作目录解析），
 * 其他工具（联网、MCP 等）一律按「扩展权限」处理，由策略引擎归为高风险。
 * 命令不带 cwd：Claude 的 Shell 会在多次调用之间保留 cd 后的目录，宿主并不知道当前目录。
 */
export function toApprovalRequest(toolName: string, input: Record<string, unknown>, nativeRequestId: string, cwd: string): RuntimeApprovalRequest {
  if (SHELL_TOOLS.has(toolName)) {
    const command = str(input.command) ?? '（未提供命令）';
    const reason = str(input.description);
    return { nativeRequestId, kind: 'command', summary: clip(command, 200), detail: clip(command, 4000), command, shell: toolName === 'PowerShell' ? 'powershell' : 'posix', ...(reason ? { reason } : {}) };
  }
  const pathKey = FILE_TOOLS[toolName];
  if (pathKey) {
    const raw = str(input[pathKey]);
    const paths = raw ? [isAbsolute(raw) ? raw : resolve(cwd, raw)] : [];
    const writes = paths.length > 0 ? writesOf(toolName, input, paths[0]!) : [];
    return {
      nativeRequestId,
      kind: 'file_change',
      summary: paths.length > 0 ? `${toolName}：${clip(paths[0]!, 180)}` : `${toolName}：路径未知`,
      detail: clip(paths.join('\n'), 4000),
      paths,
      ...(writes.length > 0 ? { writes } : {}),
    };
  }
  const readKey = READ_TOOLS[toolName];
  // Grep 不写 path 就是搜整个工作目录
  const readRaw = readKey ? (str(input[readKey]) ?? (toolName === 'Grep' ? cwd : undefined)) : undefined;
  if (readKey && readRaw) {
    const path = isAbsolute(readRaw) ? readRaw : resolve(cwd, readRaw);
    return {
      nativeRequestId,
      kind: 'permissions',
      summary: clip(`读取（${toolName}）：${path}`, 200),
      detail: clip(JSON.stringify(input), 4000),
      readPaths: [path],
    };
  }
  return { nativeRequestId, kind: 'permissions', summary: clip(`使用工具 ${toolName}`, 200), detail: clip(JSON.stringify(input), 4000) };
}

/** 写文件请求的具体内容：Edit / MultiEdit 是替换前后的文本，Write 是全文（批准后作为写入证据）。换成空的（删掉一段）、写空文件也是内容。 */
function writesOf(toolName: string, input: Record<string, unknown>, path: string): RuntimeWrite[] {
  if (toolName === 'Write') {
    const { content } = input;
    return typeof content !== 'string' ? [] : [{ path, kind: 'content', detail: content }];
  }
  const replace = ({ old_string: old, new_string: next }: Record<string, unknown>): RuntimeWrite[] =>
    str(old) === undefined || typeof next !== 'string' ? [] : [{ path, kind: 'replace', detail: JSON.stringify({ old, new: next }) }];
  if (toolName === 'Edit') return replace(input);
  if (toolName === 'MultiEdit' && Array.isArray(input.edits)) return (input.edits as Record<string, unknown>[]).flatMap(replace);
  return [];
}

/** 审批决定 → `can_use_tool` 的响应体。批准时原样带回参数，不让执行器换成别的输入。 */
export function permissionResponse(decision: RuntimeApprovalDecision, input: Record<string, unknown>, note?: string): unknown {
  if (decision === 'allow_once') return { behavior: 'allow', updatedInput: input };
  return { behavior: 'deny', message: decision === 'cancel' ? 'PalDock 已取消这次操作' : note ? `PalDock 拒绝了这次操作：${note}` : 'PalDock 拒绝了这次操作' };
}

interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

/** 这条 result 带没带用量。 */
export const hasUsage = (result: ClaudeMessage): boolean => result.usage != null || Object.keys((result.modelUsage as object | undefined) ?? {}).length > 0;

/** 主会话的一份 usage（一轮的合计，或者一次回复的）：不含子代理。 */
export const turnUsage = (usage: Record<string, unknown>): RuntimeUsage => ({
  inputTokens: num(usage.input_tokens),
  outputTokens: num(usage.output_tokens),
  cacheReadTokens: num(usage.cache_read_input_tokens),
  cacheWriteTokens: num(usage.cache_creation_input_tokens),
});

/** `result` 里按模型合计的 `modelUsage`（含子代理）和 `total_cost_usd`：都是累计值，换算成每一段见 usage-meter.ts。没有 modelUsage 时为空。 */
export function sessionTotals(result: ClaudeMessage): RuntimeUsage | undefined {
  const models = Object.values((result.modelUsage as Record<string, ModelUsage> | undefined) ?? {});
  if (models.length === 0) return undefined;
  const sum = (field: keyof ModelUsage) => models.reduce((n, m) => n + num(m[field]), 0);
  const totals = { inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), cacheReadTokens: sum('cacheReadInputTokens'), cacheWriteTokens: sum('cacheCreationInputTokens') };
  return typeof result.total_cost_usd === 'number' ? { ...totals, costUsd: result.total_cost_usd } : totals;
}

/**
 * 这一轮里执行器说过的额度情况（A2）。Claude Code 分三处说，各版本不一定都有，有哪个认哪个：
 * - `rate_limit_event`：rate_limit_info 带 status（allowed / allowed_warning / rejected）和 resetsAt，只有 rejected 才是用完了；
 * - 最后一条 assistant 消息的 error（rate_limit、billing_error）：这条不是模型写的，是 CLI 报错；
 * - `result` 的 api_error_status（429）。
 */
export interface QuotaNews {
  /** 最近一次 rate_limit_event 说用完了；resetsAt 是它给的恢复时间。 */
  rejected?: { resetsAt?: string };
  /** 最后一条主会话 assistant 消息带的报错类别。 */
  lastError?: string;
}

const QUOTA_ERRORS = new Set(['rate_limit', 'billing_error']);

export function noteQuota(news: QuotaNews, message: ClaudeMessage): void {
  if (message.type === 'assistant' && message.parent_tool_use_id == null) {
    const error = str(message.error);
    if (error) news.lastError = error;
    else delete news.lastError;
    return;
  }
  if (message.type !== 'rate_limit_event') return;
  const info = (message.rate_limit_info ?? {}) as { status?: unknown; resetsAt?: unknown; isUsingOverage?: unknown };
  const resetsAt = epochIso(info.resetsAt);
  // 套餐用完、接着用额外点数的照常在跑，不算停
  if (info.status === 'rejected' && info.isUsingOverage !== true) news.rejected = resetsAt ? { resetsAt } : {};
  else delete news.rejected;
}

/** 失败的这一轮是不是额度的事：结构化的说法优先，原文说得出别的原因的不改。 */
function quotaOf(result: ClaudeMessage, message: string, news: QuotaNews): { kind?: RuntimeErrorKind; resetsAt?: string } {
  const said = runtimeErrorKind(message);
  const told = QUOTA_ERRORS.has(news.lastError ?? '') || result.api_error_status === 429 || (news.rejected !== undefined && said === 'other');
  if (!told && said !== 'quota') return {};
  return { kind: 'quota', ...news.rejected };
}

/**
 * `result` → 终态事件。中断后 CLI 以 `error_during_execution` 结束（P0-02 实测），只有宿主确实发过中断时才算「已中断」；
 * `is_error` 为真时即使 subtype 是 success（例如 API 报错）也按失败处理。
 */
export function resultEvent(result: ClaudeMessage, interruptRequested: boolean, news: QuotaNews = {}, usage?: RuntimeUsage): RuntimeEvent {
  const withUsage = usage ? { usage } : {};
  // 停在额度报错上的，有的版本不标 is_error：那句报错不能当成助手的回复交上去
  if (result.subtype === 'success' && result.is_error !== true && !QUOTA_ERRORS.has(news.lastError ?? '')) {
    return { type: 'completed', finalMessage: str(result.result) ?? null, ...withUsage };
  }
  if (interruptRequested && result.subtype === 'error_during_execution') return { type: 'interrupted', ...withUsage };
  const errors = Array.isArray(result.errors) ? result.errors.filter((e): e is string => typeof e === 'string') : [];
  const message = str(result.result) ?? (errors.length > 0 ? errors.join('；') : `Claude Code 以 ${result.subtype ?? '未知状态'} 结束`);
  return { type: 'failed', message: clip(message, 2000), ...quotaOf(result, message, news), ...withUsage };
}

/** 中断后 CLI 写进会话记录的那条用户消息。 */
const INTERRUPT_MARKER = '[Request interrupted';

interface TranscriptEntry {
  type?: string;
  uuid?: string;
  isMeta?: boolean;
  message?: { content?: unknown; stop_reason?: unknown };
}

type Block = { type?: string; text?: unknown };
const blocks = (entry: TranscriptEntry): Block[] => {
  const content = entry.message?.content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? (content as Block[]) : [];
};
const textOf = (entry: TranscriptEntry) =>
  blocks(entry)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('');
/** stream-json 里一条 user 消息的文字（插话回显按原文对时用）。 */
export const textOfUser = (message: ClaudeMessage) => textOf(message as TranscriptEntry);
const isInterrupt = (entry: TranscriptEntry) => entry.type === 'user' && textOf(entry).startsWith(INTERRUPT_MARKER);
/** 用户新发的一句话（不是工具结果、不是中断标记），标志着上一个 turn 已经过去。 */
const isPrompt = (entry: TranscriptEntry) =>
  entry.type === 'user' && !entry.isMeta && !isInterrupt(entry) && blocks(entry).every((b) => b.type !== 'tool_result');

/**
 * 从会话记录（`<配置目录>/projects/<目录>/<session_id>.jsonl`）核对某个 turn：turn ID 是宿主发出的那条用户消息的 uuid。
 * 只看这条消息之后、下一句用户消息之前的记录；最后一条是没有工具调用的助手回复才算完成，
 * 其余情况（还在调工具、只写到一半）返回 in_progress，交给应用层多次核对后再定。
 * 会话记录里没有 result，所以「失败」核对不出来，只能落到 in_progress。
 */
export function turnCheckFromTranscript(lines: readonly string[], turnId: string): TurnCheck {
  const entries = lines.flatMap((line): TranscriptEntry[] => {
    try {
      const entry = JSON.parse(line) as unknown;
      return typeof entry === 'object' && entry !== null ? [entry as TranscriptEntry] : [];
    } catch {
      return [];
    }
  });
  const start = entries.findIndex((e) => e.uuid === turnId);
  if (start < 0) return { status: 'not_found' };
  const rest = entries.slice(start + 1).filter((e) => e.type === 'user' || e.type === 'assistant');
  const end = rest.findIndex(isPrompt);
  const turn = end < 0 ? rest : rest.slice(0, end);
  if (turn.some(isInterrupt)) return { status: 'interrupted' };
  const last = turn.at(-1);
  if (last?.type === 'assistant' && last.message?.stop_reason !== 'tool_use' && blocks(last).every((b) => b.type !== 'tool_use')) {
    return { status: 'completed', finalMessage: textOf(last) || null };
  }
  return { status: 'in_progress' };
}

/**
 * stream-json 里一条 user 消息带的工具结果（AU-06 结果层）：tool_result 块的 tool_use_id 和 is_error。
 * Bash 失败时内容里写「Exit code N」，取出退出码；内容本身可能带路径，不往外带。reset 是末尾写明的「Shell 退回了哪个目录」（2.1.358 实测）。
 */
export interface ToolResult {
  toolUseId: string;
  ok: boolean;
  detail: string;
  reset?: string;
}
export function toolResults(message: ClaudeMessage): ToolResult[] {
  if (message.type !== 'user') return [];
  return blocks(message as TranscriptEntry).flatMap((b): ToolResult[] => {
    const block = b as Block & { tool_use_id?: unknown; is_error?: unknown; content?: unknown };
    if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') return [];
    const text = textOf({ message: { content: block.content } });
    const reset = /(?:^|\n)Shell cwd was reset to ([^\n]+?)\s*$/.exec(text)?.[1];
    if (block.is_error !== true) return [{ toolUseId: block.tool_use_id, ok: true, detail: '执行完了，没有报错', ...(reset ? { reset } : {}) }];
    const code = /Exit code (-?\d+)/.exec(text)?.[1];
    return [{ toolUseId: block.tool_use_id, ok: false, detail: code ? `命令退出码 ${code}` : '执行器报告这一步出错了', ...(reset ? { reset } : {}) }];
  });
}

/**
 * 工具名 → 工具调用的类别（4.7 第 2 条）：Shell 是命令，写文件的是改文件，读文件的是看文件，PalDock 自己的 MCP 工具单独一类。
 * ToolSearch 是「工具发现」：Claude Code 把 MCP 工具延后加载，助手要先用它取到定义才能调 PalDock 的工具。算不算读过外部内容由宿主定，这里只报类别。
 */
export function toolActivityKind(name: string): ToolActivityKind {
  if (name === 'ToolSearch') return 'tool_discovery';
  if (SHELL_TOOLS.has(name)) return 'command';
  if (FILE_TOOLS[name]) return 'edit';
  if (READ_TOOLS[name]) return 'read';
  return name.startsWith('mcp__paldock__') ? 'paldock' : 'other';
}

/** 开场消息（system/init）里列的 MCP 服务和工具，除了执行器自带的是不是只有 PalDock 的。缺哪样、认不出都当不是。 */
export function hostToolsOnly(init: ClaudeMessage): boolean {
  const { mcp_servers: servers, tools } = init;
  if (!Array.isArray(servers) || !Array.isArray(tools)) return false;
  return servers.every((s) => (s as { name?: unknown } | null)?.name === 'paldock') && tools.every((t) => typeof t === 'string' && (!t.startsWith('mcp__') || t.startsWith('mcp__paldock__')));
}

/** 一条 assistant 消息里的工具调用（tool_use 块）：ID 和类别，子代理的也算（执行器在动）。 */
export function toolStarts(message: ClaudeMessage): { id: string; kind: ToolActivityKind }[] {
  if (message.type !== 'assistant') return [];
  return blocks(message as TranscriptEntry).flatMap((b) => {
    const block = b as Block & { id?: unknown; name?: unknown };
    return block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string' ? [{ id: block.id, kind: toolActivityKind(block.name) }] : [];
  });
}

const AUTH_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'cloud_credential_error']);

/**
 * `system/api_retry` → 执行器在自己重试（P6-14）。error 是官方文档列的类别，error_status 是 HTTP 状态码，没收到回应为 null。
 * 403 不算登录问题：走代理时常是地区或网关拦截（同 runtime-errors.ts）。
 */
export function retryEvent(message: ClaudeMessage): RuntimeEvent {
  const { error, error_status: status, no_response: noResponse } = message;
  const kind = (): RuntimeErrorKind => {
    if (QUOTA_ERRORS.has(String(error)) || status === 429) return 'quota';
    if (status === 401 || (status !== 403 && typeof error === 'string' && AUTH_ERRORS.has(error))) return 'auth';
    if (noResponse) return 'timeout';
    return status === null ? 'network' : 'other';
  };
  return { type: 'retrying', kind: kind(), delayMs: Math.max(0, num(message.retry_delay_ms)) };
}

/** 流式事件是不是推理：thinking 块开始或它的增量（只看有没有，不取内容）。 */
export function isReasoning(event: { type?: string; delta?: { type?: string }; content_block?: { type?: string } } | undefined): boolean {
  if (event?.type === 'content_block_delta') return event.delta?.type === 'thinking_delta';
  return event?.type === 'content_block_start' && (event.content_block?.type === 'thinking' || event.content_block?.type === 'redacted_thinking');
}
