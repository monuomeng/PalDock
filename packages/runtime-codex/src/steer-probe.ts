/**
 * AU-08 中途插话实测（Codex）：一轮正在跑的时候追加一条用户消息，看送达、采用、打乱三件事。
 * 由 probe.ts 的 `--steer-*` 开关调用；`--check-mapping` 顺带核对模型回报和命令结果映射（AU-03 / AU-06 留下的两项）。
 *
 * 每次都在新的临时目录里起一个新的 app-server 和 ephemeral thread，跑完就删，不进 Codex 历史。
 * 记录只有布尔值和数字（事件计数、状态、耗时、token 数、错误码），不记回复正文和账号信息；
 * 例外是映射核对里的 model（执行器回报的模型名，就是要核对的值）。
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LONG_TEXT_PROMPT, MAPPING_COMMANDS, mappingPrompt, ProbeBudget, STEER_MARKER, STEER_TEXT, WAIT_COMMAND, type ProbeOutcome } from '@paldock/platform';
import type { CodexCommand } from './discover.js';
import { commandResult } from './event-mapping.js';
import { JsonRpcStdioClient, RpcError } from './json-rpc.js';

export const CODEX_STEER_CASES = ['text', 'command', 'approval', 'after', 'start'] as const;
export type CodexSteerCase = (typeof CODEX_STEER_CASES)[number];

interface CaseSpec {
  code: string;
  prompt: string;
  approvalPolicy: 'never' | 'on-request';
  /** 模拟执行器才认的指令（真实执行器的提示词里不带）。 */
  mockTag: string;
}
const CASES: Record<CodexSteerCase, CaseSpec> = {
  text: { code: 'C1', prompt: LONG_TEXT_PROMPT, approvalPolicy: 'never', mockTag: '[mock:steer-text]' },
  command: { code: 'C2', prompt: `运行这条命令并等它结束：${WAIT_COMMAND}。然后用一句话说它输出了什么。`, approvalPolicy: 'never', mockTag: '[mock:steer-command]' },
  approval: { code: 'C3', prompt: '请在当前目录创建文件 hello.txt，内容为 hi。必须实际执行写入。', approvalPolicy: 'on-request', mockTag: '[mock:file-approval]' },
  after: { code: 'C4', prompt: '只回复 OK 两个字母，不要做其他事。', approvalPolicy: 'never', mockTag: '' },
  start: { code: 'C5', prompt: LONG_TEXT_PROMPT, approvalPolicy: 'never', mockTag: '[mock:steer-text]' },
};

// 模拟执行器带 [mock:run] 时按提示词里反引号中的命令真的跑一遍，退出码是真的
const MAPPING = [
  { name: 'succeeds', script: MAPPING_COMMANDS.succeeds, mockTag: '[mock:command] [mock:run]' },
  { name: 'fails', script: MAPPING_COMMANDS.fails, mockTag: '[mock:command] [mock:run]' },
] as const;

export interface CodexSteerOptions {
  cmd: CodexCommand;
  cases: CodexSteerCase[];
  repeat: number;
  checkMapping: boolean;
  budget: ProbeBudget;
  /** 这一轮结束后再等多久看有没有自动开下一轮。 */
  graceMs: number;
  model?: string | undefined;
  effort?: string | undefined;
  /** 版本号带 -mock 时给提示词加上模拟执行器的指令。 */
  mock: boolean;
}

interface TurnState {
  status?: string | undefined;
  text: string;
}

/** 一次探测里收到的事件，只在本进程里用来判断，不进报告的只有正文。 */
class Watch {
  readonly turns = new Map<string, TurnState>();
  readonly order: string[] = [];
  readonly approvals: { method: string; itemId: string | undefined; answer: (decision: string) => void }[] = [];
  readonly commands = new Map<string, { started: boolean; command?: string; status?: string; exitCode?: number | null; output: string }>();
  firstDeltaAt = 0;
  tokens = { input: 0, cachedInput: 0, output: 0 };
  private readonly checks = new Set<() => void>();

  turn(id: string): TurnState {
    let state = this.turns.get(id);
    if (!state) {
      state = { text: '' };
      this.turns.set(id, state);
      this.order.push(id);
    }
    return state;
  }

  onNotification(method: string, params: Record<string, unknown>): void {
    const turnId = (params.turnId as string | undefined) ?? (params.turn as { id?: string } | undefined)?.id;
    const item = params.item as { type?: string; id?: string; text?: string; command?: string; status?: string; exitCode?: number | null; aggregatedOutput?: string } | undefined;
    if (method === 'turn/started' && turnId) this.turn(turnId);
    if (method === 'turn/completed' && turnId) this.turn(turnId).status = (params.turn as { status?: string }).status;
    if (method === 'item/agentMessage/delta' && turnId) {
      this.firstDeltaAt ||= Date.now();
      this.turn(turnId).text += String(params.delta ?? '');
    }
    if (method === 'item/completed' && item?.type === 'agentMessage' && turnId) this.turn(turnId).text += `\n${item.text ?? ''}`;
    if ((method === 'item/started' || method === 'item/completed') && item?.type === 'commandExecution' && item.id) {
      const command = this.commands.get(item.id) ?? { started: false, output: '' };
      command.started = true;
      if (method === 'item/completed') Object.assign(command, { command: item.command, status: item.status, exitCode: item.exitCode, output: item.aggregatedOutput ?? '' });
      this.commands.set(item.id, command);
    }
    if (method === 'thread/tokenUsage/updated') {
      // total 是整个 thread 的累计；每次都是新 thread，所以就是这一次的用量
      const total = (params.tokenUsage as { total?: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number } }).total;
      this.tokens = { input: total?.inputTokens ?? 0, cachedInput: total?.cachedInputTokens ?? 0, output: total?.outputTokens ?? 0 };
    }
    this.poke();
  }

  poke(): void {
    for (const check of [...this.checks]) check();
  }

  /** 等 cond 成立；超时或 signal 触发返回 false。 */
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

  finished(id: string | undefined): boolean {
    return !!id && this.turns.get(id)?.status !== undefined;
  }
}

const has = (text: string | undefined) => !!text?.includes(STEER_MARKER);
const errorCode = (error: unknown) => (error instanceof RpcError ? error.code : null);

/** 起一个新的 app-server、在临时目录开 ephemeral thread；signal 触发时结束进程。 */
async function openThread(options: CodexSteerOptions, watch: Watch, signal: AbortSignal, approvalPolicy: string, decide: (method: string) => Promise<string> | string) {
  const cwd = mkdtempSync(join(tmpdir(), 'paldock-codex-steer-'));
  const { cmd } = options;
  const rpc = new JsonRpcStdioClient(cmd.command, [...cmd.prefixArgs, 'app-server', '--listen', 'stdio://'], {
    onNotification: (method, params) => watch.onNotification(method, (params ?? {}) as Record<string, unknown>),
    onServerRequest: (method, params) =>
      new Promise((resolve) => {
        const answer = (decision: string) => resolve({ decision });
        watch.approvals.push({ method, itemId: (params as { itemId?: string }).itemId, answer });
        watch.poke();
        void Promise.resolve(decide(method)).then(answer);
      }),
  });
  const close = async () => {
    await rpc.dispose();
    rmSync(cwd, { recursive: true, force: true });
  };
  signal.addEventListener('abort', () => void close());
  await rpc.request('initialize', { clientInfo: { name: 'paldock_probe', title: 'PalDock AU-08 probe', version: '0.0.0' }, capabilities: { experimentalApi: false } });
  rpc.notify('initialized');
  const started = await rpc.request<{ thread: { id: string }; model?: unknown }>('thread/start', {
    cwd,
    ephemeral: true,
    sandbox: 'read-only',
    approvalPolicy,
    ...(options.model ? { model: options.model } : {}),
  });
  const turnStart = async (text: string) =>
    (
      await rpc.request<{ turn: { id: string } }>('turn/start', {
        threadId: started.thread.id,
        input: [{ type: 'text', text, text_elements: [] }],
        ...(options.effort ? { effort: options.effort } : {}),
      })
    ).turn.id;
  return { rpc, threadId: started.thread.id, model: typeof started.model === 'string' ? started.model : null, turnStart, close, cwd };
}

/** C1–C5 的一次：在触发点追加，之后等这一轮结束，再等 graceMs 看有没有自动开下一轮。 */
async function steerOnce(options: CodexSteerOptions, kind: CodexSteerCase, signal: AbortSignal) {
  const spec = CASES[kind];
  const watch = new Watch();
  // C3：审批先压着不答，追加之后 2 秒再拒绝；其他情况不批准任何操作
  let releaseApproval!: () => void;
  const approvalHeld = new Promise<void>((resolve) => (releaseApproval = resolve));
  const decide = (method: string) => (kind === 'approval' && method.endsWith('requestApproval') ? approvalHeld.then(() => 'decline') : 'decline');
  const thread = await openThread(options, watch, signal, spec.approvalPolicy, decide);
  const long = 180_000;
  try {
    const firstTurn = await thread.turnStart(options.mock && spec.mockTag ? `${spec.prompt} ${spec.mockTag}` : spec.prompt);
    const triggered = await watch.until(
      () =>
        kind === 'command' ? [...watch.commands.values()].some((c) => c.started)
        : kind === 'approval' ? watch.approvals.length > 0
        : kind === 'after' ? watch.finished(firstTurn)
        : watch.firstDeltaAt > 0,
      long,
      signal,
    );
    const firstDone = watch.finished(firstTurn);
    const sentAt = Date.now();
    let steer = { accepted: false, sameTurn: false, errorCode: null as number | null };
    if (triggered) {
      try {
        const input = [{ type: 'text', text: STEER_TEXT, text_elements: [] }];
        if (kind === 'start') {
          const id = await thread.turnStart(STEER_TEXT);
          steer = { accepted: true, sameTurn: id === firstTurn, errorCode: null };
        } else {
          const { turnId } = await thread.rpc.request<{ turnId: string }>('turn/steer', { threadId: thread.threadId, input, expectedTurnId: firstTurn });
          steer = { accepted: true, sameTurn: turnId === firstTurn, errorCode: null };
        }
      } catch (error) {
        steer.errorCode = errorCode(error);
      }
    }
    const steerMs = Date.now() - sentAt;
    if (kind === 'approval') setTimeout(releaseApproval, 2000);
    await watch.until(() => watch.finished(firstTurn), long, signal);
    // 等一会儿看有没有自动开下一轮（排到下一轮）；开了就等它结束
    await watch.until(() => watch.order.length > 1, options.graceMs, signal);
    await watch.until(() => watch.order.every((id) => watch.finished(id)), long, signal);
    const first = watch.turns.get(firstTurn);
    const later = watch.order.filter((id) => id !== firstTurn).map((id) => watch.turns.get(id)!);
    const command = [...watch.commands.values()][0];
    return {
      triggered,
      firstTurnDoneBeforeSteer: firstDone,
      steerAccepted: steer.accepted,
      steerSameTurn: steer.sameTurn,
      steerErrorCode: steer.errorCode,
      steerMs,
      turnsStarted: watch.order.length,
      firstTurnCompleted: first?.status === 'completed',
      firstTurnInterrupted: first?.status === 'interrupted',
      firstTurnFailed: first?.status === 'failed',
      markerInFirstTurn: has(first?.text),
      markerInLaterTurn: later.some((t) => has(t.text)),
      ...(kind === 'command'
        ? { commandStarted: !!command?.started, commandCompleted: command?.status === 'completed', commandExitCode: command?.exitCode ?? null, commandOutputDone: !!command?.output.includes('done') }
        : {}),
      ...(kind === 'approval' ? { approvalRequested: watch.approvals.length > 0 } : {}),
      inputTokens: watch.tokens.input,
      cachedInputTokens: watch.tokens.cachedInput,
      outputTokens: watch.tokens.output,
    };
  } finally {
    await thread.close();
  }
}

/**
 * 映射核对的一次：先把脚本落进临时目录，批准命令，看执行器回报的模型、命令条目原样的退出码，和按适配器规则映射成什么。
 * commandMatched 看命令条目里有没有要求的那条命令（Codex 会在外面套一层 shell，所以不比全等）。
 */
async function mappingOnce(options: CodexSteerOptions, spec: (typeof MAPPING)[number], signal: AbortSignal) {
  const watch = new Watch();
  const thread = await openThread(options, watch, signal, 'on-request', () => 'accept');
  try {
    writeFileSync(join(thread.cwd, spec.script.file), spec.script.source);
    const prompt = mappingPrompt(spec.script.command, '被沙箱拦住时申请权限后再运行。');
    const turnId = await thread.turnStart(options.mock ? `${prompt} ${spec.mockTag}` : prompt);
    await watch.until(() => watch.finished(turnId), 180_000, signal);
    // 适配器的规则：审批请求的 itemId 就是命令条目的 ID，条目完成时按 status / exitCode 映射
    const approved = watch.approvals.find((a) => a.itemId && watch.commands.has(a.itemId));
    const command = approved?.itemId ? watch.commands.get(approved.itemId) : undefined;
    const mapped = command ? commandResult(command.status, command.exitCode) : null;
    return {
      model: thread.model,
      modelReported: thread.model !== null,
      approvalsRequested: watch.approvals.length,
      approvalMatchedCommand: !!command,
      commandMatched: command?.command?.includes(spec.script.command) ?? false,
      commandExitCode: command?.exitCode ?? null,
      expectedExitCode: spec.script.exitCode,
      exitCodeAsExpected: command?.exitCode === spec.script.exitCode,
      okFileWritten: existsSync(join(thread.cwd, 'ok.txt')),
      mappedReported: mapped !== null,
      mappedOk: mapped?.ok ?? null,
      turnCompleted: watch.turns.get(turnId)?.status === 'completed',
      inputTokens: watch.tokens.input,
      cachedInputTokens: watch.tokens.cachedInput,
      outputTokens: watch.tokens.output,
    };
  } finally {
    await thread.close();
  }
}

/** 按 repeat 依次跑每种情况，同一种的几次照实分开记（不取多数）；预算用完就停。 */
export async function runCodexSteerProbe(options: CodexSteerOptions) {
  const steer: Record<string, ProbeOutcome<object>[]> = {};
  for (const kind of options.cases) {
    const runs: ProbeOutcome<object>[] = (steer[`${CASES[kind].code}-${kind}`] = []);
    for (let i = 0; i < options.repeat; i++) {
      const outcome = await options.budget.run((signal) => steerOnce(options, kind, signal));
      if (outcome) runs.push(outcome);
    }
  }
  const mapping: Record<string, ProbeOutcome<object> | undefined> = {};
  if (options.checkMapping) for (const spec of MAPPING) mapping[spec.name] = await options.budget.run((signal) => mappingOnce(options, spec, signal));
  return { steer, ...(options.checkMapping ? { mapping } : {}), budget: options.budget.summary() };
}
