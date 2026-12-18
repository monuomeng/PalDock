/**
 * AU-08 中途插话实测（Claude Code）：一轮正在跑的时候往 stdin 再写一条 user 消息，看送达、采用、打乱三件事。
 * 由 probe.ts 的 `--steer-*` 开关调用；`--check-mapping` 顺带核对模型回报和工具结果映射（AU-03 / AU-06 留下的两项）。
 *
 * 每次都在新的临时目录里起一个新进程（新会话），跑完删临时目录；`--delete-sessions` 时再删掉这次产生的会话记录
 * （只删按会话 ID 对得上的文件）。记录只有布尔值和数字，不记回复正文和账号信息；例外是映射核对里的 model。
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { LONG_TEXT_PROMPT, MAPPING_COMMANDS, mappingPrompt, ProbeBudget, STEER_MARKER, STEER_TEXT, WAIT_COMMAND, type ProbeOutcome } from '@paldock/platform';
import { toolResults } from './event-mapping.js';
import { ClaudeSession, isResult, type Message } from './session.js';

export const CLAUDE_STEER_CASES = ['text', 'command', 'permission', 'after'] as const;
export type ClaudeSteerCase = (typeof CLAUDE_STEER_CASES)[number];

interface CaseSpec {
  code: string;
  prompt: string;
  /** 模拟执行器才认的指令（真实执行器的提示词里不带）。 */
  mockTag: string;
}
const CASES: Record<ClaudeSteerCase, CaseSpec> = {
  text: { code: 'L1', prompt: LONG_TEXT_PROMPT, mockTag: '[mock:steer-text]' },
  command: { code: 'L2', prompt: `用 Bash 运行这条命令并等它结束：${WAIT_COMMAND}。然后用一句话说它输出了什么。`, mockTag: '[mock:steer-command]' },
  permission: { code: 'L3', prompt: '请用 Write 工具在当前目录创建 hello.txt，内容为 hi。', mockTag: '[mock:file-approval]' },
  after: { code: 'L4', prompt: '只回复 OK 两个字母，不要做其他事。', mockTag: '' },
};
// 模拟执行器带 [mock:run] 时按提示词里反引号中的命令真的跑一遍，退出码是真的
const MAPPING = [
  { name: 'succeeds', script: MAPPING_COMMANDS.succeeds, mockTag: '[mock:command] [mock:run]' },
  { name: 'fails', script: MAPPING_COMMANDS.fails, mockTag: '[mock:command] [mock:run]' },
] as const;

export interface ClaudeSteerOptions {
  launch: { command: string; prefixArgs: string[] };
  cases: ClaudeSteerCase[];
  repeat: number;
  /** L1、L2 再各跑一组开着 --replay-user-messages 的对照。 */
  replay: boolean;
  checkMapping: boolean;
  budget: ProbeBudget;
  graceMs: number;
  model?: string | undefined;
  mock: boolean;
  /** 给了就在每次跑完后删掉这次的会话记录（Claude 的配置目录，一般是 ~/.claude）。 */
  deleteSessionsIn?: string;
}

/** 一次探测里收到的消息：按 result 分段记回复里有没有标记词，不保留正文。 */
class Watch {
  results: Message[] = [];
  markers: boolean[] = [false];
  replayed = false;
  sessionId: string | undefined;
  model: string | null = null;
  firstStreamAt = 0;
  toolUses = new Map<string, { ok: boolean; detail: string; done: boolean; rawIsError: boolean | null; contentExitCode: number | null }>();
  activityAfterResult = false;
  private readonly checks = new Set<() => void>();

  onMessage(m: Message): void {
    if (m.type === 'system' && m.subtype === 'init') {
      this.sessionId ??= m.session_id as string;
      this.model ??= typeof m.model === 'string' ? m.model : null;
    }
    if (this.results.length > 0 && m.type !== 'result') this.activityAfterResult = true;
    if (m.type === 'stream_event' && m.parent_tool_use_id === null) this.firstStreamAt ||= Date.now();
    const content = (m.message as { content?: unknown } | undefined)?.content;
    const text = JSON.stringify(content ?? '');
    // 开着 --replay-user-messages 时，送进去的 user 消息会原样回到 stdout：带标记词的那条就是插话的回执
    if (m.type === 'user' && text.includes(STEER_MARKER)) this.replayed = true;
    if (m.type === 'assistant' && m.parent_tool_use_id === null && text.includes(STEER_MARKER)) this.markers[this.results.length] = true;
    if (m.type === 'user') {
      const raw = rawToolResults(content);
      for (const r of toolResults(m as never)) this.toolUses.set(r.toolUseId, { ok: r.ok, detail: r.detail, done: text.includes('done'), ...raw.get(r.toolUseId)! });
    }
    if (isResult(m)) {
      if (String(m.result ?? '').includes(STEER_MARKER)) this.markers[this.results.length] = true;
      this.results.push(m);
      this.markers.push(false);
    }
    for (const check of [...this.checks]) check();
  }

  until(cond: () => boolean, ms: number, signal: AbortSignal): Promise<boolean> {
    if (cond()) return Promise.resolve(true);
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (value: boolean) => {
        clearTimeout(timer);
        this.checks.delete(check);
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const check = () => cond() && done(true);
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(false), ms);
      this.checks.add(check);
      signal.addEventListener('abort', onAbort);
    });
  }

  poke(): void {
    for (const check of [...this.checks]) check();
  }

  tokens() {
    const sum = (key: string) => this.results.reduce((n, r) => n + Number((r.usage as Record<string, unknown> | undefined)?.[key] ?? 0), 0);
    return { inputTokens: sum('input_tokens'), cacheReadTokens: sum('cache_read_input_tokens'), outputTokens: sum('output_tokens') };
  }
}

/**
 * tool_result 块原样的两项，不经过适配器的映射：is_error 的原值（不是布尔值时记 null），
 * 内容里「Exit code N」的数字（不管 is_error 是什么；没有就是 null）。
 */
function rawToolResults(content: unknown) {
  const blocks = (Array.isArray(content) ? content : []) as { type?: unknown; tool_use_id?: unknown; is_error?: unknown; content?: unknown }[];
  return new Map(
    blocks
      .filter((b) => b?.type === 'tool_result')
      .map((b) => {
        const code = /Exit code (-?\d+)/.exec(JSON.stringify(b.content ?? ''))?.[1];
        return [b.tool_use_id, { rawIsError: typeof b.is_error === 'boolean' ? b.is_error : null, contentExitCode: code === undefined ? null : Number(code) }] as const;
      }),
  );
}

const resultOk = (r: Message | undefined) => r?.subtype === 'success' && r.is_error !== true;

/** 这个进程里删掉的会话记录数（报告里只记个数）。 */
const deleted = { count: 0 };

/** 在临时目录起一个新会话；signal 触发时结束进程。 */
function openSession(options: ClaudeSteerOptions, watch: Watch, signal: AbortSignal, extraArgs: string[], decide: (tool: string, input: Record<string, unknown>) => boolean | Promise<boolean>) {
  const cwd = mkdtempSync(join(tmpdir(), 'paldock-claude-steer-'));
  const session = new ClaudeSession(options.launch, cwd, [...(options.model ? ['--model', options.model] : []), ...extraArgs], decide);
  session.subscribe((m) => watch.onMessage(m));
  let closed: Promise<void> | undefined;
  const close = () =>
    (closed ??= session.dispose().then(() => {
      rmSync(cwd, { recursive: true, force: true });
      if (options.deleteSessionsIn && watch.sessionId) deleted.count += deleteProbeSessions(options.deleteSessionsIn, [watch.sessionId]);
    }));
  signal.addEventListener('abort', () => void close());
  const prompt = (spec: { prompt: string; mockTag: string }) => (options.mock && spec.mockTag ? `${spec.prompt} ${spec.mockTag}` : spec.prompt);
  return { session, close, prompt, cwd };
}

/** L1–L4 的一次：在触发点追加，之后等 result；再等 graceMs 看有没有第二个 result（排到下一轮）。 */
async function steerOnce(options: ClaudeSteerOptions, kind: ClaudeSteerCase, replay: boolean, signal: AbortSignal) {
  const watch = new Watch();
  let steered = false;
  let commandToolAllowed = false;
  let permissionAsked = false;
  // L3：权限请求先压着不答，追加之后 2 秒再拒绝；L2 只放行那条等待命令；其他一律拒绝
  let releasePermission!: () => void;
  const permissionHeld = new Promise<void>((resolve) => (releasePermission = resolve));
  const decide = (tool: string, input: Record<string, unknown>) => {
    if (kind === 'command' && tool === 'Bash' && String(input.command ?? '').includes('setTimeout')) return (commandToolAllowed = true), watch.poke(), true;
    if (kind === 'permission') return (permissionAsked = true), watch.poke(), permissionHeld.then(() => false);
    return false;
  };
  const { session, close, prompt } = openSession(options, watch, signal, replay ? ['--replay-user-messages'] : [], decide);
  const long = 180_000;
  try {
    session.send(prompt(CASES[kind]));
    const triggered = await watch.until(
      () => (kind === 'command' ? commandToolAllowed : kind === 'permission' ? permissionAsked : kind === 'after' ? watch.results.length > 0 : watch.firstStreamAt > 0),
      long,
      signal,
    );
    const resultsBeforeSteer = watch.results.length;
    const sentAt = Date.now();
    if (triggered) {
      session.send(STEER_TEXT);
      steered = true;
    }
    if (kind === 'permission') setTimeout(releasePermission, 2000);
    const replayedIn = replay && (await watch.until(() => watch.replayed, 10_000, signal)) ? Date.now() - sentAt : null;
    await watch.until(() => watch.results.length > 0, long, signal);
    // 等一会儿看有没有接着开一轮；开了就等它的 result
    await watch.until(() => watch.results.length > 1 || watch.activityAfterResult, options.graceMs, signal);
    if (watch.activityAfterResult) await watch.until(() => watch.results.length > 1, long, signal);
    const command = [...watch.toolUses.values()][0];
    return {
      triggered,
      resultsBeforeSteer,
      steerSent: steered,
      ...(replay ? { replayFlag: true, replayEchoed: watch.replayed, replayMs: replayedIn } : { replayFlag: false }),
      results: watch.results.length,
      firstResultOk: resultOk(watch.results[0]),
      markerInFirstResult: watch.markers[0] === true,
      markerInLaterResult: watch.markers.slice(1).some(Boolean),
      ...(kind === 'command' ? { commandAllowed: commandToolAllowed, commandResultReported: !!command, commandOk: command?.ok ?? false, commandOutputDone: command?.done ?? false } : {}),
      ...(kind === 'permission' ? { permissionRequested: permissionAsked } : {}),
      ...watch.tokens(),
    };
  } finally {
    await close();
  }
}

/**
 * 映射核对的一次：先把脚本落进临时目录，批准 Bash，看 system/init 回报的模型、工具结果的原样字段，和按适配器规则映射成什么。
 * 实际退出码：Claude Code 只在内容里写「Exit code N」，没写且 is_error 不是 true 时按 0 算。
 */
type ShellCall = { tool: string; command: string };

/** 映射核对的批准：命令行工具（Bash、PowerShell）都批，记下工具名和命令；别的工具不批。 */
export function approveShell(calls: ShellCall[], tool: string, input: Record<string, unknown>): boolean {
  if (tool !== 'Bash' && tool !== 'PowerShell') return false;
  calls.push({ tool, command: String(input.command ?? '') });
  return true;
}

async function mappingOnce(options: ClaudeSteerOptions, spec: (typeof MAPPING)[number], signal: AbortSignal) {
  const watch = new Watch();
  const commands: ShellCall[] = [];
  const decide = (tool: string, input: Record<string, unknown>) => approveShell(commands, tool, input);
  const { session, close, prompt, cwd } = openSession(options, watch, signal, [], decide);
  try {
    writeFileSync(join(cwd, spec.script.file), spec.script.source);
    session.send(prompt({ prompt: mappingPrompt(spec.script.command), mockTag: spec.mockTag }));
    await watch.until(() => watch.results.length > 0, 180_000, signal);
    // 最后一条工具结果就是批准的那条命令
    const last = [...watch.toolUses.values()].at(-1);
    const exitCode = last ? (last.contentExitCode ?? (last.rawIsError === true ? null : 0)) : null;
    return {
      model: watch.model,
      modelReported: watch.model !== null,
      commandApprovals: commands.length,
      // 批准的命令用的哪个工具（Windows 上可能是 PowerShell）
      commandTools: commands.map((c) => c.tool),
      commandMatched: commands.at(-1)?.command.trim() === spec.script.command,
      toolResultsReported: watch.toolUses.size,
      rawIsError: last?.rawIsError ?? null,
      contentExitCode: last?.contentExitCode ?? null,
      expectedExitCode: spec.script.exitCode,
      exitCode,
      exitCodeAsExpected: exitCode === spec.script.exitCode,
      okFileWritten: existsSync(join(cwd, 'ok.txt')),
      // 适配器按 tool_result 的 is_error 映射
      mappedOk: last?.ok ?? null,
      mappedExitCode: Number(/命令退出码 (-?\d+)/.exec(last?.detail ?? '')?.[1] ?? NaN) || null,
      resultOk: resultOk(watch.results[0]),
      ...watch.tokens(),
    };
  } finally {
    await close();
  }
}

/** Claude Code 的会话 ID：整串是 UUID 的样子。删文件前先核对，空串、「..」、带斜杠的拼进路径会删到别的东西（监督线程 2026-12-18 实测）。 */
export const isSessionId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

/**
 * 删掉这次探测产生的会话记录：只删文件名或目录名就是这些会话 ID 的，
 * projects 下这次的临时目录对应的目录（名字带 paldock-claude-steer-）删空了也一并删掉。返回删了几项。
 * 不像会话 ID 的（isSessionId 不过）一律跳过，不拼进路径；调用方自己数跳过了几个。
 */
export function deleteProbeSessions(configDir: string, ids: string[]): number {
  const sessionIds = ids.filter(isSessionId);
  let removed = 0;
  const remove = (path: string) => existsSync(path) && (rmSync(path, { recursive: true, force: true }), removed++);
  const projects = join(configDir, 'projects');
  for (const dir of existsSync(projects) ? readdirSync(projects) : []) {
    for (const id of sessionIds) {
      remove(join(projects, dir, `${id}.jsonl`));
      remove(join(projects, dir, id));
    }
    if (dir.includes('paldock-claude-steer-') && readdirSync(join(projects, dir)).length === 0) remove(join(projects, dir));
  }
  for (const id of sessionIds) {
    remove(join(configDir, 'file-history', id));
    remove(join(configDir, 'session-env', id));
  }
  const todos = join(configDir, 'todos');
  for (const name of existsSync(todos) ? readdirSync(todos) : []) if (sessionIds.some((id) => name.startsWith(id))) remove(join(todos, name));
  return removed;
}

export const defaultClaudeConfigDir = () => process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');

export async function runClaudeSteerProbe(options: ClaudeSteerOptions) {
  const steer: Record<string, ProbeOutcome<object>[]> = {};
  const variants = options.cases.flatMap((kind) => [
    { kind, replay: false },
    ...(options.replay && (kind === 'text' || kind === 'command') ? [{ kind, replay: true }] : []),
  ]);
  for (const { kind, replay } of variants) {
    const runs: ProbeOutcome<object>[] = (steer[`${CASES[kind].code}-${kind}${replay ? '-replay' : ''}`] = []);
    for (let i = 0; i < options.repeat; i++) {
      const outcome = await options.budget.run((signal) => steerOnce(options, kind, replay, signal));
      if (outcome) runs.push(outcome);
    }
  }
  const mapping: Record<string, ProbeOutcome<object> | undefined> = {};
  if (options.checkMapping) for (const spec of MAPPING) mapping[spec.name] = await options.budget.run((signal) => mappingOnce(options, spec, signal));
  return {
    steer,
    ...(options.checkMapping ? { mapping } : {}),
    ...(options.deleteSessionsIn ? { sessionFilesDeleted: deleted.count } : {}),
    budget: options.budget.summary(),
  };
}

/** 计划次数：每种 repeat 次，L1、L2 开回放对照时再各加 repeat 次，映射核对 2 次。 */
export function plannedClaudeRuns(cases: readonly ClaudeSteerCase[], repeat: number, replay: boolean, checkMapping: boolean): number {
  const replayCases = replay ? cases.filter((c) => c === 'text' || c === 'command').length : 0;
  return (cases.length + replayCases) * repeat + (checkMapping ? 2 : 0);
}
