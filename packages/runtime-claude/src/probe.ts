/**
 * P0-02 能力探测：`node packages/runtime-claude/dist/probe.js [--turn] [--interrupt] [--permission] [--resume]`
 *
 * 通过 Claude Code CLI 的 stream-json 双向流接入（`-p --input-format stream-json --output-format stream-json`）。
 * 默认只读 `--version` 与 `auth status`（零成本）；其余开关会发起真实对话、消耗用户的 Claude 额度。
 * 输出不含邮箱、令牌和回复正文。
 *
 * AU-08 中途插话实测（见 steer-probe.ts）：`--steer-all` 或分开的 `--steer-text`（L1）`--steer-command`（L2）
 * `--steer-permission`（L3）`--steer-after`（L4），`--steer-replay` 给 L1、L2 加开着 --replay-user-messages 的对照，
 * `--repeat N` 每种跑几次（缺省 1）；`--check-mapping` 顺带核对模型回报和工具结果映射（2 次）；`--model`（缺省 haiku）；
 * `--delete-sessions` 跑完删掉这次产生的会话记录（只删会话 ID 对得上的）。
 * 预算：`--max-runs`（缺省为计划次数）、`--max-minutes`（缺省 75）或 `--deadline-at`、`--run-timeout-s`（缺省 180），
 * 超了就停、照实报告，失败的那次不重试。插话模式只跑这些，不做上面的几步。
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ProbeBudget, probeArgs, probeLimits } from '@paldock/platform';
import { resolveClaudeCommand } from './discover.js';
import { ClaudeSession, cleanEnv, isResult, resolveClaude } from './session.js';
import { CLAUDE_STEER_CASES, defaultClaudeConfigDir, plannedClaudeRuns, runClaudeSteerProbe } from './steer-probe.js';

const args = probeArgs(process.argv.slice(2));
const { flags } = args;
const report: Record<string, unknown> = { probedAt: new Date().toISOString(), platform: `${process.platform}-${process.arch}` };

const deltaCount = (s: ClaudeSession) => s.seen.get('stream_event') ?? 0;

async function turn(session: ClaudeSession, text: string) {
  const before = deltaCount(session);
  const startedAt = Date.now();
  const result = session.waitFor(isResult, 180_000);
  session.send(text);
  const done = await result;
  return {
    subtype: done.subtype,
    isError: done.is_error,
    ms: Date.now() - startedAt,
    streamEvents: deltaCount(session) - before,
    sessionId: typeof done.session_id === 'string',
  };
}

async function main(): Promise<void> {
  if ([...flags].some((f) => f.startsWith('--steer-')) || flags.has('--check-mapping')) return steerMode();
  const exe = resolveClaude();
  if (!exe) {
    report.available = false;
    return;
  }
  const run = promisify(execFile);
  const opts = { env: cleanEnv, windowsHide: true, timeout: 30_000 } as const;
  report.version = (await run(exe, ['--version'], opts)).stdout.trim();
  // 未登录时 auth status 以非零码退出，但 stdout 仍是 JSON
  const authOut = await run(exe, ['auth', 'status'], opts).then(
    (r) => r.stdout,
    (e: { stdout?: string }) => e.stdout ?? '{}',
  );
  const auth = JSON.parse(authOut) as { loggedIn?: boolean; authMethod?: string };
  report.auth = { loggedIn: auth.loggedIn, authMethod: auth.authMethod };
  if (!auth.loggedIn || ![...flags].length) return;

  const cwd = mkdtempSync(join(tmpdir(), 'paldock-claude-probe-'));
  let session = new ClaudeSession(exe, cwd);
  let sessionId: string | undefined;
  try {
    const init = session.waitFor((m) => m.type === 'system' && m.subtype === 'init', 60_000);
    const first = await turn(session, '只回复 OK 两个字母，不要做其他事。');
    const initMessage = await init;
    sessionId = initMessage.session_id as string;
    report.init = { model: initMessage.model, permissionMode: initMessage.permissionMode, tools: (initMessage.tools as unknown[]).length };
    report.turn = first;

    if (flags.has('--interrupt')) {
      const firstDelta = session.waitFor((m) => m.type === 'stream_event', 120_000);
      const result = session.waitFor(isResult, 120_000);
      session.send('从 1 数到 500，每行一个数字。');
      await firstDelta;
      const requestedAt = Date.now();
      session.interrupt();
      const done = await result;
      report.interrupt = { subtype: done.subtype, msToStop: Date.now() - requestedAt };
    }

    if (flags.has('--permission')) {
      report.permission = {
        ...(await turn(session, '请用 Write 工具在当前目录创建 hello.txt，内容为 hi。')),
        requestedTools: [...session.permissionRequests],
        fileWritten: existsSync(join(cwd, 'hello.txt')),
      };
    }

    if (flags.has('--resume') && sessionId) {
      await session.dispose();
      session = new ClaudeSession(exe, cwd, ['--resume', sessionId]);
      const answer = session.waitFor(isResult, 180_000);
      const resumed = await turn(session, '我们第一轮让你回复的是哪两个字母？只回答这两个字母。');
      // 只记录是否答对，不记录回复正文
      report.resume = { ...resumed, rememberedContext: /OK/i.test(String((await answer).result ?? '')) };
    }
  } finally {
    report.messageTypes = Object.fromEntries(session.seen);
    await session.dispose();
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** AU-08：版本和登录状态照旧零成本先看，没登录就不跑。 */
async function steerMode(): Promise<void> {
  const launch = resolveClaudeCommand(process.env.PALDOCK_CLAUDE_PATH);
  if (!launch) {
    report.available = false;
    return;
  }
  const run = (more: string[]) => promisify(execFile)(launch.command, [...launch.prefixArgs, ...more], { env: cleanEnv, windowsHide: true, timeout: 30_000 });
  report.version = (await run(['--version'])).stdout.trim();
  const authOut = await run(['auth', 'status']).then(
    (r) => r.stdout,
    (e: { stdout?: string }) => e.stdout ?? '{}',
  );
  const auth = JSON.parse(authOut) as { loggedIn?: boolean; authMethod?: string };
  report.auth = { loggedIn: auth.loggedIn, authMethod: auth.authMethod };
  if (!auth.loggedIn) return;
  const cases = CLAUDE_STEER_CASES.filter((c) => flags.has('--steer-all') || flags.has(`--steer-${c}`));
  const repeat = args.num('--repeat', 1);
  const replay = flags.has('--steer-replay');
  const checkMapping = flags.has('--check-mapping');
  report.au08 = await runClaudeSteerProbe({
    launch,
    cases,
    repeat,
    replay,
    checkMapping,
    budget: new ProbeBudget(probeLimits(args, plannedClaudeRuns(cases, repeat, replay, checkMapping))),
    graceMs: args.num('--grace-ms', 5000),
    model: args.str('--model') ?? 'haiku',
    mock: /-mock\b/.test(String(report.version)),
    ...(flags.has('--delete-sessions') ? { deleteSessionsIn: defaultClaudeConfigDir() } : {}),
  });
}

main()
  .catch((error: Error) => {
    report.error = error.message;
  })
  .finally(() => console.log(JSON.stringify(report, null, 2)));
