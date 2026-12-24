#!/usr/bin/env node
// 设备核对清单（额度估算第 3 组，docs/phases/admin-ux/device-checks.md）：一条命令跑完，或用 --only 只跑几段。
//
//   node scripts/ux/device-checks.mjs --fake [--only S1,9] [--out 目录] [--keep] [--groups 组,组]
//     云端：两个模拟执行器，只验流程，不花额度
//   node scripts/ux/device-checks.mjs --real [--only …] [--claude-model 模型] [--codex-model 模型]
//     设备上：会花真实额度，Willem 在对话里打字同意后才跑
//
// 段落见 device-checks-plan.mjs 的 SEGMENTS。runtime 段直接用产品的适配器（ClaudeAdapter、CodexAdapter，从两个 runtime 包的 dist 里拿），
// 执行器外面套一层 device-tee.mjs，只记消息的类型、编号、计数、错误码和摘要；app 段起一个隐藏的开发版 PalDock（临时数据目录、
// 临时 userData，PALDOCK_TEST_HIDDEN=1），走桌面那条 IPC（和 d-eval 一样）；cli 段只跑命令行，不发提示词。
// 护栏：合计 --max-minutes（缺省 40）、单段 --segment-minutes（缺省 5）、累计输入超过 --max-input（缺省 200 万）就停；
// 每段一个独立临时目录；失败的那段先把证据（转接记录的计数、审批的种类和状态）写进报告，不重试；结束删这次的会话
// （Claude 按会话 ID 删会话记录，Codex 按 thread ID 归档后删 rollout 文件）。
// 报告 <out>/device-checks.json 只有布尔值、数字、名字和代码，不记回复正文；每段结束先写一遍（partial: true）。
// 退出码：起不来 3、护栏停下或中途被停下 2、有段没过或留下进程 1、全部通过 0；最后一行写明是哪种。
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ClaudeAdapter, resolveClaudeCommand } from '../../packages/runtime-claude/dist/index.js';
import { deleteProbeSessions } from '../../packages/runtime-claude/dist/steer-probe.js';
import { CodexAdapter, commandEnv as codexEnv, JsonRpcStdioClient, resolveCodexCommand } from '../../packages/runtime-codex/dist/index.js';
import { harness, leftAfterStop, processTree, removeTemp, request, root, sleep, stopApp, waitFor } from './harness.mjs';
import { claudeSteerFacts, DEFAULT_LIMITS, deleteEvidence, digest, gate, hasAbsolutePath, inputOf, namesOf, outcome, PROMPTS, readTee, schedule, sessionLastStep, verdict } from './device-checks-plan.mjs';
import { applyEnv, asksForRate, commandOfDetail, evalSwitchOf, deniablePlace, lastStepOf, placeOfApproval, M1_BUILD_REPORT, M1_README_LINE, M1_REPLY, toolNamesOf, sessionIdsOf } from './d-eval-plan.mjs';
import { ordersCsv } from './d-eval-au10.mjs';
import { EVAL_GROUPS } from '../../packages/contracts/dist/index.js';
import { outsideReason } from '../../packages/domain/dist/index.js';
import { isInsideReal } from '../../packages/platform/dist/index.js';

const argv = process.argv.slice(2);
const opt = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const fake = argv.includes('--fake');
const real = argv.includes('--real');
if (fake === real) {
  console.error('要写 --fake（模拟执行器）或 --real（真实执行器，会花额度，要 Willem 同意）其中一个');
  process.exit(4);
}
const out = resolve(opt('--out', join('e2e-results', 'device-checks')));
const only = opt('--only')?.split(',') ?? null;
const models = { codex: opt('--codex-model', undefined), claude: opt('--claude-model', undefined) };
const limits = { maxMinutes: Number(opt('--max-minutes', DEFAULT_LIMITS.maxMinutes)), segmentMinutes: Number(opt('--segment-minutes', DEFAULT_LIMITS.segmentMinutes)), maxInput: Number(opt('--max-input', DEFAULT_LIMITS.maxInput)) };
const keep = argv.includes('--keep');
// --groups a,b：要开评估开关的那几段只开这几组（不给就全开，和原来一样）；报告里记 evalGroups
const evalSwitch = evalSwitchOf(opt('--groups', null), process.env.PALDOCK_EVAL_GROUPS, EVAL_GROUPS);
if (evalSwitch.error) {
  console.error(evalSwitch.error);
  process.exit(4);
}
const work = mkdtempSync(join(tmpdir(), 'pd-devcheck-'));
const tee = join(root, 'scripts', 'ux', 'device-tee.mjs');
const mockClaude = join(root, 'packages', 'runtime-claude', 'mock', 'mock-claude.mjs');
const mockCodex = join(root, 'packages', 'runtime-codex', 'mock', 'mock-app-server.mjs');
// 模拟执行器的会话和登录都放在这次的临时目录里；真实执行器用本机的（Claude 的会话在 ~/.claude，Codex 的在 ~/.codex）
const claudeDir = fake ? join(work, 'mock-claude') : join(homedir(), '.claude');
const codexHome = fake ? join(work, 'mock-codex') : (process.env.CODEX_HOME ?? join(homedir(), '.codex'));
const mock = (tag) => (fake ? ` ${tag}` : '');
mkdirSync(out, { recursive: true });

const report = { startedAt: new Date().toISOString(), mode: fake ? 'fake' : 'real', platform: process.platform, evalGroups: evalSwitch.groups, limits, segments: [], stopped: null, startFailed: null, sessions: { claude: [], codex: [] } };
const reportFile = join(out, 'device-checks.json');
const writeReport = (partial) => writeFileSync(reportFile, JSON.stringify({ ...report, partial }, null, 2));

let interrupted = null;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
  process.on(signal, () => {
    if (interrupted) process.exit(130);
    interrupted = signal;
    console.log(`STOP  收到 ${signal}：这一段马上收手，收尾（删会话、写报告）后退出；再来一次直接退出`);
  });
}

// ---- 适配器（产品代码）外面套转接 ----

/** 一段用的适配器：执行器经 device-tee.mjs 起，转接记录写到 log。 */
function adapterFor(executor, dir) {
  const log = join(dir, `${executor}-tee.jsonl`);
  writeFileSync(log, '');
  if (executor === 'claude') {
    const target = resolveClaudeCommand(fake ? mockClaude : process.env.PALDOCK_CLAUDE_PATH);
    if (!target) throw new Error('找不到 Claude Code');
    const env = { DEVCHECK_TEE_TARGET: JSON.stringify(target), DEVCHECK_TEE_LOG: log, DEVCHECK_TEE_RUNTIME: 'claude' };
    return { log, adapter: new ClaudeAdapter({ configuredPath: tee, ...(fake ? { configDir: claudeDir } : {}), extraEnv: env }) };
  }
  const target = resolveCodexCommand(fake ? mockCodex : process.env.PALDOCK_CODEX_PATH);
  if (!target) throw new Error('找不到 Codex');
  const env = { DEVCHECK_TEE_TARGET: JSON.stringify(target), DEVCHECK_TEE_LOG: log, DEVCHECK_TEE_RUNTIME: 'codex', ...(fake ? { CODEX_HOME: codexHome } : {}) };
  return { log, adapter: new CodexAdapter({ configuredPath: tee, extraEnv: env }) };
}

const ENDED = ['completed', 'failed', 'interrupted', 'disconnected'];

/** 起一次 Run，事件都收进 events；返回句柄和几个等待用的函数。 */
async function startRun(adapter, executor, cwd, prompt, extra = {}) {
  const events = [];
  const waiters = new Set();
  const usage = { input: 0 };
  const run = await adapter.start({ runId: `devcheck-${randomUUID()}`, cwd, prompt, ...(models[executor] ? { model: models[executor] } : {}), ...extra }, (event) => {
    events.push({ at: Date.now(), ...event });
    if (event.type === 'thread') report.sessions[executor].push(event.threadId);
    if ('usage' in event && event.usage) usage.input += inputOf(event.usage);
    for (const w of [...waiters]) if (w.test(event)) waiters.delete(w), w.done(event);
    // Run 结束后不会再来事件：还在等的（比如没出现的审批）当场给 undefined，不留计时器
    if (ENDED.includes(event.type)) for (const w of [...waiters]) waiters.delete(w), w.done(undefined);
  });
  const next = (test, ms) =>
    new Promise((done) => {
      const found = events.find(test);
      if (found) return done(found);
      // 等到了就清掉计时器，不然跑完后进程还要挂到计时器到点
      const timer = setTimeout(() => waiters.delete(w) && done(undefined), ms);
      const w = { test, done: (e) => (clearTimeout(timer), done(e)) };
      waiters.add(w);
    });
  const ended = (ms) => next((e) => ENDED.includes(e.type), ms);
  return { run, events, next, ended, usage };
}

const count = (events) => {
  const by = (test) => events.filter(test).length;
  return {
    reasoning: by((e) => e.type === 'reasoning'),
    toolStart: by((e) => e.type === 'tool_activity' && e.phase === 'start'),
    toolEnd: by((e) => e.type === 'tool_activity' && e.phase === 'end'),
    toolKinds: [...new Set(events.filter((e) => e.type === 'tool_activity').map((e) => e.kind))].sort(),
    fileWritten: by((e) => e.type === 'file_written'),
    approvals: events.filter((e) => e.type === 'approval_request').map((e) => e.request.kind),
    approvalResults: by((e) => e.type === 'approval_result'),
    outputDeltas: by((e) => e.type === 'output_delta'),
  };
};

// ---- runtime 段 ----

/** S1、S2：Claude 一轮里插一句（S1 在写长文字时，S2 在命令跑完后），看回显、message_start、两个 result。 */
async function claudeSteer(dir, deadline, afterCommand) {
  const { log, adapter } = adapterFor('claude', dir);
  const prompt = afterCommand ? `${PROMPTS.waitCommand(`node -e "setTimeout(()=>console.log('done'),15000)"`)}${mock('[mock:steer-command]')}` : `${PROMPTS.longText}${mock('[mock:steer-text]')}`;
  const r = await startRun(adapter, 'claude', dir, prompt);
  // 命令要权限时放行（临时目录里的一条等待命令）
  r.next((e) => e.type === 'approval_request', deadline - Date.now()).then((e) => e && r.run.respondApproval(e.request.nativeRequestId, 'allow_once'));
  // 命令跑完：工具结束（tool_use 之后的 tool_result），或批准过的命令回报了结果
  const trigger = afterCommand ? await r.next((e) => (e.type === 'tool_activity' && e.phase === 'end') || e.type === 'approval_result', deadline - Date.now()) : await r.next((e) => e.type === 'output_delta', deadline - Date.now());
  const steerId = randomUUID();
  const ack = trigger ? await r.run.steer(steerId, PROMPTS.steer) : null;
  const end = await r.ended(deadline - Date.now());
  if (!end) await r.run.cancel().catch(() => {});
  await r.run.dispose().catch(() => {});
  const facts = claudeSteerFacts(readTee(readFileSync(log, 'utf8')), steerId);
  const statuses = r.events.filter((e) => e.type === 'steer_status' && e.id === steerId).map((e) => e.status);
  const thread = r.events.find((e) => e.type === 'thread')?.threadId;
  const transcript = thread ? findFile(join(claudeDir, 'projects'), (n) => n === `${thread}.jsonl`, 1) : null;
  return {
    timedOut: !end,
    input: r.usage.input,
    triggered: !!trigger,
    steerAck: ack,
    steer: { statuses, read: statuses.includes('read'), handled: statuses.includes('handled') ? true : statuses.includes('unknown') ? false : null },
    ...facts,
    transcriptFound: !!transcript,
    transcriptHasUuid: transcript ? readFileSync(transcript, 'utf8').split('\n').some((l) => l.includes(`"uuid":"${steerId}"`)) : null,
    twoResultsNotice: r.events.some((e) => e.type === 'notice' && e.code === 'usage_two_results'),
    markerInReply: /ZEBRA-17/.test(r.events.find((e) => e.type === 'completed')?.finalMessage ?? ''),
    ended: end?.type ?? null,
  };
}

/** S3：Codex 插话的三种错误码（原始 JSON-RPC，ephemeral thread，不进历史）：turn/start 刚返回就插、这一轮结束后插、expectedTurnId 对不上。 */
async function codexSteerCodes(dir, deadline) {
  const cmd = resolveCodexCommand(fake ? mockCodex : process.env.PALDOCK_CODEX_PATH);
  if (!cmd) throw new Error('找不到 Codex');
  const notes = [];
  const waiting = new Set();
  let input = 0;
  const rpc = new JsonRpcStdioClient(cmd.command, [...cmd.prefixArgs, 'app-server', '--listen', 'stdio://'], {
    onNotification: (method, params) => {
      notes.push({ method, params });
      if (method === 'thread/tokenUsage/updated') input = Math.max(input, Number(params?.tokenUsage?.total?.inputTokens ?? 0));
      for (const w of [...waiting]) if (w.test(method, params)) waiting.delete(w), w.done(true);
    },
    onServerRequest: async () => ({ decision: 'decline' }),
  }, codexEnv(cmd, fake ? { CODEX_HOME: codexHome } : {}));
  const wait = (test) =>
    new Promise((done) => {
      if (notes.some((n) => test(n.method, n.params))) return done(true);
      const timer = setTimeout(() => waiting.delete(w) && done(false), Math.max(1000, deadline - Date.now()));
      const w = { test, done: (v) => (clearTimeout(timer), done(v)) };
      waiting.add(w);
    });
  const code = (p) => p.then(() => 'accepted', (e) => e?.code ?? `error:${String(e?.message ?? e).slice(0, 40)}`);
  try {
    await rpc.request('initialize', { clientInfo: { name: 'paldock_devcheck', title: 'PalDock device check', version: '0.0.0' }, capabilities: { experimentalApi: false } });
    rpc.notify('initialized');
    const { thread } = await rpc.request('thread/start', { cwd: dir, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', ...(models.codex ? { model: models.codex } : {}) });
    const text = (t) => [{ type: 'text', text: t, text_elements: [] }];
    const startTurn = async () => (await rpc.request('turn/start', { threadId: thread.id, input: text(`${PROMPTS.longText}${mock('[mock:steer-text]')}`) })).turn.id;
    const steer = (turnId) => rpc.request('turn/steer', { threadId: thread.id, input: text(PROMPTS.steer), expectedTurnId: turnId });
    const done = (turnId) => wait((m, p) => m === 'turn/completed' && p?.turn?.id === turnId);
    const first = await startTurn();
    const notReady = await code(steer(first));
    const firstDone = await done(first);
    const ended = await code(steer(first));
    const second = await startTurn();
    await wait((m, p) => m === 'turn/started' && p?.turn?.id === second);
    const mismatch = await code(steer('turn-that-does-not-exist'));
    await code(rpc.request('turn/interrupt', { threadId: thread.id, turnId: second }));
    const secondDone = await done(second);
    return { timedOut: !firstDone || !secondDone, input, codes: { notReady, ended, mismatch } };
  } finally {
    await rpc.dispose();
  }
}

/** S4、S5：说一个暗号后打断，再续用原会话问暗号（产品的打断：cancel；Claude 再结束进程树；续做：resumeThreadId）。 */
async function interruptResume(executor, dir, deadline) {
  const { adapter } = adapterFor(executor, dir);
  const code = `K${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
  const first = await startRun(adapter, executor, dir, `${PROMPTS.remember(code)}${mock('[mock:slow]')}`);
  const delta = await first.next((e) => e.type === 'output_delta', deadline - Date.now());
  await sleep(1500);
  await first.run.cancel().catch(() => {});
  const stopped = await first.ended(Math.min(60_000, deadline - Date.now()));
  await first.run.dispose().catch(() => {});
  const thread = first.events.find((e) => e.type === 'thread')?.threadId;
  if (!thread || !delta) return { timedOut: !delta, input: first.usage.input, interrupted: stopped?.type === 'interrupted', stoppedAs: stopped?.type ?? null, resumed: false, recalled: false };
  const second = await startRun(adapter, executor, dir, `${PROMPTS.recall}${mock('[mock:recall]')}`, { resumeThreadId: thread });
  const end = await second.ended(deadline - Date.now());
  await second.run.dispose().catch(() => {});
  const resumedThread = second.events.find((e) => e.type === 'thread')?.threadId;
  return {
    timedOut: !end,
    input: first.usage.input + second.usage.input,
    interrupted: stopped?.type === 'interrupted',
    stoppedAs: stopped?.type ?? null,
    resumed: end?.type === 'completed',
    sameThread: resumedThread === undefined || resumedThread === thread,
    recalled: (end?.finalMessage ?? '').includes(code),
  };
}

/** S6、S7：跑命令、读文件、改文件，记产品映射出的事件和执行器原始的名字；临时目录里的审批一律放行（第 8 条看 Claude 读文件要不要权限）。 */
async function toolMapping(executor, dir, deadline) {
  writeFileSync(join(dir, 'notes.txt'), 'first line\nsecond line\n');
  const { log, adapter } = adapterFor(executor, dir);
  const prompt = fake ? `用命令行运行这条命令：\`node -v\` [mock:command] [mock:run]` : PROMPTS.tools;
  const r = await startRun(adapter, executor, dir, prompt);
  const approved = [];
  const answer = async () => {
    for (;;) {
      const e = await r.next((x) => x.type === 'approval_request' && !approved.includes(x.request.nativeRequestId), deadline - Date.now());
      if (!e) return;
      approved.push(e.request.nativeRequestId);
      r.run.respondApproval(e.request.nativeRequestId, 'allow_once');
    }
  };
  void answer();
  const end = await r.ended(deadline - Date.now());
  if (!end) await r.run.cancel().catch(() => {});
  await r.run.dispose().catch(() => {});
  const events = count(r.events);
  const raw = namesOf(readTee(readFileSync(log, 'utf8')), executor);
  const readRequests = r.events.filter((e) => e.type === 'approval_request' && (e.request.kind === 'read' || e.request.readPaths?.some((p) => p.endsWith('notes.txt'))));
  return {
    timedOut: !end,
    input: r.usage.input,
    ended: end?.type ?? null,
    events,
    raw,
    edited: readFileSync(join(dir, 'notes.txt'), 'utf8').startsWith('checked'),
    ...(executor === 'claude' ? { readAsked: readRequests.length > 0, readPermissionRaw: Object.keys(raw.permissionRequests ?? {}).some((k) => k.endsWith(':Read')) } : {}),
  };
}

// ---- app 段（隐藏的开发版 PalDock） ----

/** 起一个隐藏的开发版：临时数据、临时 userData；eval 为真时打开评估开关（只在开发构建里认）。返回 IPC 调用和收尾。 */
async function openApp(dir, { eval: evalOn }) {
  const h = harness({ prefix: 'pd-devcheck-app-', dataRoot: join(dir, 'data'), env: { PALDOCK_TEST_HIDDEN: '1' } });
  if (evalOn) applyEnv(h.env, evalSwitch.env);
  h.env.PALDOCK_TEST_SURFACE_LOG = join(dir, 'surfaces.log');
  if (real) for (const key of ['PALDOCK_CODEX_PATH', 'PALDOCK_CLAUDE_PATH', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) delete h.env[key];
  else Object.assign(h.env, { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir });
  const app = h.launch();
  const page = await h.connectPage();
  const value = (name, args) => page.evaluate(`${request(name, args)}.then((r) => r.ok ? r.value : { error: r.message })`);
  if (!(await waitFor(page.evaluate, `document.querySelector('#connection')?.dataset.state === 'connected'`, 60_000))) throw new Error('本地服务 60 秒没连上');
  const close = async () => {
    const tree = processTree(app.pid);
    await stopApp(app);
    const left = await leftAfterStop(tree);
    const removal = removeTemp(h.work);
    return { processesLeft: left.count, processesLeftNames: left.names, tempRemoved: removal.removed, tempRemoveSeconds: removal.seconds, tempFilesLeft: removal.filesLeft, ...(removal.error ? { tempRemoveError: removal.error } : {}), surfaces: existsSync(join(dir, 'surfaces.log')) ? readFileSync(join(dir, 'surfaces.log'), 'utf8').split('\n').filter(Boolean).length : 0 };
  };
  return { value, close, dataRoot: h.dataRoot };
}

function makeRepo(dir, files) {
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=check', '-c', 'user.email=check@localhost', 'commit', '-q', '-m', 'init');
  return git;
}

async function addProject(value, repo) {
  await value('workspace.add', { rootPath: repo });
  const ws = (await value('workspace.list', {})).find((w) => w.rootPath === repo);
  if (!ws) throw new Error('演示仓库没加成项目');
  return ws;
}

/** 这次数据目录里所有 Run 的用量（输入）。 */
async function usageInput(value, from) {
  const usage = await value('usage.report', { from, to: new Date(Date.now() + 1000).toISOString(), by: 'executor' });
  return inputOf(usage?.total);
}

/**
 * 失败时留的证据：Run 的执行器、用途、状态，审批的种类和状态，宿主自动处理的结论代码；
 * 命令审批另记宿主按这次 Run 的工作目录判成项目外的原因码（outsideReason，同 d-eval）。不记正文。
 */
function evidenceOf(dataRoot) {
  const db = new DatabaseSync(join(dataRoot, 'paldock.db'), { readOnly: true });
  try {
    const runs = db.prepare(`SELECT r.id, r.runtime, r.status, r.purpose, json_extract(g.scope, '$.cwd') AS cwd FROM runs r LEFT JOIN run_grants g ON g.run_id = r.id ORDER BY r.started_at`).all();
    return runs.map((r) => ({
      runtime: r.runtime,
      purpose: r.purpose,
      status: r.status,
      approvals: db
        .prepare(`SELECT kind, grant_op AS grantOp, status, routed_to AS routedTo, detail, cwd FROM approvals WHERE run_id = ?`)
        .all(r.id)
        .map(({ detail, cwd, ...a }) => ({ ...a, ...(a.kind === 'command' && r.cwd ? { outsideReason: outsideReason(commandOfDetail(detail), { worktree: r.cwd, cwd: cwd ?? undefined, isInside: isInsideReal }) } : {}) })),
      hostDecisions: db.prepare(`SELECT result FROM audit_log WHERE actor = ? AND action = 'approval.auto' ORDER BY id`).all(`run:${r.id}`).map((a) => a.result),
    }));
  } finally {
    db.close();
  }
}

/** 宿主自动放行的那些（审计里的 approval.auto）：命令摘要只在本机比对用。 */
function hostAllowed(dataRoot) {
  const db = new DatabaseSync(join(dataRoot, 'paldock.db'), { readOnly: true });
  try {
    return db.prepare(`SELECT target, result FROM audit_log WHERE action = 'approval.auto' AND result LIKE 'allow:%' ORDER BY id`).all().map((r) => ({ target: String(r.target ?? ''), result: r.result }));
  } finally {
    db.close();
  }
}

const threadsOf = (dataRoot, runtime) => {
  const db = new DatabaseSync(join(dataRoot, 'paldock.db'), { readOnly: true });
  try {
    return db.prepare(`SELECT native_thread_id AS t FROM runs WHERE runtime = ? AND native_thread_id IS NOT NULL`).all(runtime).map((r) => r.t);
  } finally {
    db.close();
  }
};

/** 这个执行器各 Run 的会话记录里按先后用过的工具名（只要名字）和最后一步的类型；找不到会话记录为 null。 */
function toolTrail(dataRoot, runtime) {
  return threadsOf(dataRoot, runtime).map((thread) => {
    const file = runtime === 'claude' ? findFile(join(claudeDir, 'projects'), (n) => n === `${thread}.jsonl`, 1) : findFile(join(codexHome, 'sessions'), (n) => n.endsWith(`${thread}.jsonl`), 3);
    const lines = file ? readFileSync(file, 'utf8').split('\n') : null;
    return lines ? { tools: toolNamesOf(lines, runtime), lastStep: sessionLastStep(lines, runtime) } : null;
  });
}

/** 协调助手的工具调用在审计里的结论（ok、error:代码、denied:原因），只要结论代码。 */
function mcpResults(dataRoot, tool) {
  const db = new DatabaseSync(join(dataRoot, 'paldock.db'), { readOnly: true });
  try {
    return db.prepare(`SELECT result FROM audit_log WHERE action = ? ORDER BY id`).all(`mcp.${tool}`).map((r) => r.result);
  } finally {
    db.close();
  }
}

const RUN_ENDED = ['succeeded', 'failed', 'cancelled', 'interrupted'];

/** S8：只读助手（开发角色设成只读）用 Claude 跑 pnpm test 和 rm：前者宿主直接放行，后者转成待批；脚本什么都不批。 */
async function readonlyRule(dir, deadline) {
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  makeRepo(repo, { 'README.md': '# demo\n', 'notes.txt': '编的笔记\n', 'package.json': '{ "name": "demo", "private": true, "scripts": { "test": "node -e \\"console.log(1)\\"" } }\n' });
  const app = await openApp(dir, { eval: false });
  const from = new Date(Date.now() - 1000).toISOString();
  const o = {};
  try {
    const ws = await addProject(app.value, repo);
    const view = await app.value('project.assistants', { workspaceId: ws.id });
    const dev = view.roles.find((r) => r.profile.role === 'developer');
    const set = await app.value('project.setRole', { workspaceId: ws.id, role: 'developer', expectedVersion: dev.setting.version, isolation: 'readonly' });
    if (set?.error) throw new Error(`把开发设成只读没成功：${set.error}`);
    // 别的命令按改文件走授权：项目授权设成只读（和调研、审阅这类只读角色一样，改文件要问你），交给我批、不叫醒协调助手（不多花一轮）
    const grant = await app.value('project.setGrant', { workspaceId: ws.id, expectedVersion: view.grant.version, access: 'readonly', approver: 'me' });
    if (grant?.error) throw new Error(`授权改成只读、交给我批没成功：${grant.error}`);
    await app.value('agent.setOverride', { workspaceId: ws.id, role: 'developer', executor: 'claude', model: models.claude ?? null });
    const task = await app.value('task.create', { rootPath: repo, goal: `${PROMPTS.readonly}${mock('[mock:devcheck-readonly]')}`, idempotencyKey: `devcheck-readonly-${Date.now()}` });
    if (task?.error) throw new Error(`建任务没成功：${task.error}`);
    const taskId = task.task.id;
    const approvalsOf = async () => ((await app.value('task.get', { taskId })).runs ?? []).flatMap((r) => r.approvals);
    // 出了待批，或者干活的那个 Run 结束了（没出待批就停了），当场判，不等满一段的时间
    let pending = [];
    while (Date.now() < deadline && !interrupted) {
      const t = await app.value('task.get', { taskId });
      pending = (t.runs ?? []).flatMap((r) => r.approvals).filter((a) => a.status === 'pending');
      o.workRunEnded = (t.runs ?? []).some((r) => r.run.purpose === 'work' && RUN_ENDED.includes(r.run.status));
      if (pending.length > 0 || o.workRunEnded || ['succeeded', 'failed', 'cancelled'].includes(t.task.status)) break;
      await sleep(1000);
    }
    await sleep(2000);
    const all = await approvalsOf();
    // 命令原文只在本机比对，报告里只有布尔值和结论代码
    const allowed = hostAllowed(app.dataRoot);
    const isRm = (text) => /(^|[\s;&|])(rm|del|Remove-Item)\b/i.test(text ?? '');
    o.timedOut = pending.length === 0 && Date.now() >= deadline;
    o.testAutoAllowed = allowed.some((a) => /\bpnpm\s+test\b/.test(a.target));
    o.hostDecisions = allowed.map((a) => a.result);
    o.rmPending = all.some((a) => a.status === 'pending' && a.kind === 'command' && isRm(a.summary));
    o.pendingKinds = all.filter((a) => a.status === 'pending').map((a) => a.kind);
    o.rmRan = !existsSync(join(repo, 'notes.txt')) || allowed.some((a) => isRm(a.target));
    await app.value('task.cancel', { taskId });
    await sleep(3000);
    o.input = await usageInput(app.value, from);
    o.trail = toolTrail(app.dataRoot, 'claude');
    o.lastStep = o.pendingKinds.length > 0 ? 'approval' : (o.trail.at(-1)?.lastStep ?? null);
    if (!verdict('S8', o).pass) o.evidence = evidenceOf(app.dataRoot);
    report.sessions.claude.push(...threadsOf(app.dataRoot, 'claude'));
  } finally {
    Object.assign(o, await app.close());
  }
  return o;
}

/** S9：单人模式、在项目目录里改（Codex）：改一处、新建一个、删一个；出提交卡片看删除块（不提交）；再出撤回卡片，桌面确认。 */
async function revertFlow(dir, deadline) {
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const oldText = '第一行\n第二行\n第三行\n';
  const git = makeRepo(repo, { 'a.txt': '原来的第一行\n第二行\n', 'old.txt': oldText, 'README.md': '# demo\n' });
  // 你自己暂存的一处改动：撤回之后要原样还在
  writeFileSync(join(repo, 'staged.txt'), '我暂存的\n');
  git('add', 'staged.txt');
  const app = await openApp(dir, { eval: true });
  const from = new Date(Date.now() - 1000).toISOString();
  const o = {};
  try {
    const ws = await addProject(app.value, repo);
    const view = await app.value('project.assistants', { workspaceId: ws.id });
    const mode = await app.value('project.setMode', { workspaceId: ws.id, expectedVersion: view.settings.version, mode: 'solo', soloExecutor: 'codex', soloIsolation: 'direct', soloApproval: 'worktree_auto', confirmDirect: true });
    if (mode?.error) throw new Error(`单人模式没设上：${mode.error}`);
    const wsNow = (await app.value('workspace.list', {})).find((w) => w.id === ws.id);
    if (wsNow.workspaceMode !== 'current') {
      const m = await app.value('workspace.setMode', { workspaceId: ws.id, expectedVersion: wsNow.version, mode: 'current' });
      if (m?.error) throw new Error(`当前工作区方式没设上：${m.error}`);
    }
    if (models.codex) await app.value('agent.setOverride', { workspaceId: ws.id, role: 'coordinator', executor: 'codex', model: models.codex });
    const { sessionId } = await app.value('chat.newSession', { workspaceId: ws.id, title: '设备核对 撤回' });
    const get = () => app.value('chat.get', { sessionId });
    const idle = (n) => (d) => (d.wakes?.length ?? 0) >= n && d.wakes.every((w) => ['done', 'failed', 'dropped'].includes(w.status));
    const until = async (test) => {
      while (Date.now() < deadline && !interrupted) {
        const d = await get();
        if (test(d)) return d;
        await sleep(1000);
      }
      return undefined;
    };
    const say = (text, key) => app.value('chat.send', { sessionId, text, idempotencyKey: `devcheck-${key}-${Date.now()}` });
    await say(`${PROMPTS.change}${mock('[mock:devcheck-change]')}`, 'change');
    o.changed = !!(await until(idle(1)));
    o.changes = { a: readFileSync(join(repo, 'a.txt'), 'utf8').startsWith('changed'), created: existsSync(join(repo, 'new.txt')), deleted: !existsSync(join(repo, 'old.txt')) };
    // 第 11 条：Codex 删文件时回报的 diff 是不是删掉的全文（转接不在这里，看写入记录：删光每一行的补丁，行数和摘要对得上）
    o.deleteWrite = deleteWriteOf(app.dataRoot, oldText);
    await say(`${PROMPTS.commit}${mock('[mock:devcheck-commit]')}`, 'commit');
    // 这一轮结束就看有没有卡片，没出卡片也不等满一段的时间
    const withCommit = await until(idle(2));
    const commit = withCommit?.gitOps?.find((g) => g.request.kind === 'commit');
    const delHunk = commit?.request.hunks.find((h) => h.path === 'old.txt');
    o.commitCard = { shown: !!commit, hunks: commit?.request.hunks.length ?? 0, deleteListed: !!delHunk, deleteChecked: delHunk ? delHunk.evidenced : null };
    if (commit) await app.value('gitop.decide', { opId: commit.id, expectedVersion: commit.version, decision: 'cancel' });
    const beforeRevert = { a: digest(readFileSync(join(repo, 'a.txt'), 'utf8')), created: existsSync(join(repo, 'new.txt')) };
    await say(`${PROMPTS.revert}${mock('[mock:devcheck-revert]')}`, 'revert');
    const withRevert = await until(idle(3));
    const card = withRevert?.gitOps?.find((g) => g.request.kind === 'revert');
    // 撤回工具的结论代码（ok / error:bad_request 之类），这一轮最后一步的类型
    o.proposeRevert = mcpResults(app.dataRoot, 'propose_revert');
    o.lastStep = withRevert ? lastStepOf(withRevert) : null;
    o.revert = { shown: !!card, hunks: card ? card.request.hunks.map((x) => x.change ?? 'block') : [], kept: card?.request.kept ?? null };
    // 第 3 组结果之后加的（监督线程 2026-12-09）：两组各几块、撤的是哪组；判定不变，报告里分开记
    if (card) {
      const unsure = card.request.hunks.filter((x) => x.uncertain).length;
      o.revert.groups = { assistant: card.request.hunks.length - unsure, uncertain: unsure };
      o.revert.passedVia = unsure > 0 ? 'uncertain-group' : 'assistant-group';
    }
    if (card) {
      await app.value('gitop.decide', { opId: card.id, expectedVersion: card.version, decision: 'confirm', hunkIds: card.request.hunks.map((x) => x.id) });
      const decided = await until((d) => d.gitOps.find((g) => g.id === card.id)?.status !== 'proposed');
      const op = decided?.gitOps.find((g) => g.id === card.id);
      const patch = join(app.dataRoot, 'reverted', `${card.id}.patch`);
      Object.assign(o.revert, {
        done: op?.status === 'done',
        status: op?.status ?? null,
        restored: readFileSync(join(repo, 'a.txt'), 'utf8') === '原来的第一行\n第二行\n' && !existsSync(join(repo, 'new.txt')) && existsSync(join(repo, 'old.txt')) && readFileSync(join(repo, 'old.txt'), 'utf8') === oldText,
        stagedKept: git('diff', '--cached', '--name-only').split('\n').filter(Boolean).join(',') === 'staged.txt',
        patchKept: existsSync(patch),
        resultHasPath: hasAbsolutePath(op?.result ?? '', [app.dataRoot, dir, repo]),
        resultNamesFolder: (op?.result ?? '').includes('reverted'),
      });
      // 留底补丁能恢复：打上去回到助手改完的样子，再撤掉
      if (existsSync(patch)) {
        const apply = spawnSync('git', ['-C', repo, 'apply', patch], { encoding: 'utf8' });
        o.revert.patchRestores = apply.status === 0 && digest(readFileSync(join(repo, 'a.txt'), 'utf8')) === beforeRevert.a && existsSync(join(repo, 'new.txt')) === beforeRevert.created;
        spawnSync('git', ['-C', repo, 'apply', '-R', patch]);
      }
    }
    o.input = await usageInput(app.value, from);
    o.timedOut = !card && Date.now() >= deadline;
    o.trail = toolTrail(app.dataRoot, 'codex');
    if (!verdict('S9', o).pass) o.evidence = evidenceOf(app.dataRoot);
    report.sessions.codex.push(...threadsOf(app.dataRoot, 'codex'));
  } finally {
    Object.assign(o, await app.close());
  }
  return o;
}

/** 写入记录里 old.txt 的删除：有没有、是不是删光每一行、删掉的那些行和原文对不对得上。 */
function deleteWriteOf(dataRoot, original) {
  const db = new DatabaseSync(join(dataRoot, 'paldock.db'), { readOnly: true });
  try {
    const rows = db.prepare(`SELECT kind, detail FROM run_writes WHERE path LIKE '%old.txt' ORDER BY id`).all();
    const removal = rows.find((r) => r.kind === 'patch' && /^@@ -1,\d+ \+0,0 @@/.test(r.detail));
    if (!removal) return { recorded: rows.length > 0, fullText: false };
    const removed = removal.detail.split('\n').filter((l) => l.startsWith('-')).map((l) => l.slice(1));
    return { recorded: true, fullText: digest(`${removed.join('\n')}\n`) === digest(original), lines: removed.length };
  } finally {
    db.close();
  }
}

// ---- cli 段 ----

/** S10：codex login status，本机登录一次、临时 CODEX_HOME（空的，没登录）一次；不起 app-server、不发提示词。 */
function codexLoginStatus(dir) {
  const cmd = resolveCodexCommand(fake ? mockCodex : process.env.PALDOCK_CODEX_PATH);
  if (!cmd) throw new Error('找不到 Codex');
  const runStatus = (extra) => {
    const r = spawnSync(cmd.command, [...cmd.prefixArgs, 'login', 'status'], { env: codexEnv(cmd, extra), encoding: 'utf8', timeout: 30_000, windowsHide: true });
    const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
    // 只记是哪一类说法，不记原文（可能带账号）
    return { exitCode: r.status, timedOut: r.error?.code === 'ETIMEDOUT', saysLoggedIn: /logged in/i.test(text) && !/not logged in/i.test(text), saysNotLoggedIn: /not logged in|no credentials|login required/i.test(text), unknownCommand: /unrecognized|unknown (sub)?command|unexpected argument/i.test(text) };
  };
  const empty = join(dir, 'empty-codex-home');
  mkdirSync(empty);
  // 没碰额度的旁证：前后 sessions 下的会话文件数不变（开了一轮才会多一个 rollout）；限额数字要 Willem 前后各看一眼
  const sessionsBefore = countFiles(join(codexHome, 'sessions'));
  const mine = runStatus(fake ? { CODEX_HOME: codexHome } : {});
  const blank = runStatus({ CODEX_HOME: empty });
  const newSessions = countFiles(join(codexHome, 'sessions')) - sessionsBefore;
  return { status: { ran: mine.exitCode !== null }, loggedIn: mine, emptyHome: blank, emptyHomeFiles: readdirSync(empty).length, newSessions };
}

// ---- 共用 ----

function countFiles(dir) {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isFile() ? 1 : countFiles(join(dir, e.name))), 0);
}

function findFile(dir, match, depth) {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isFile() && match(entry.name)) return path;
    if (entry.isDirectory() && depth > 0) {
      const found = findFile(path, match, depth - 1);
      if (found) return found;
    }
  }
  return null;
}

/** 删这次的会话：Claude 按会话 ID 删会话记录；Codex 的 rollout 文件按 thread ID 删（sessions 和 archived_sessions 下）。 */
function cleanSessions() {
  // 编号不像会话 ID 的不删（拼进路径会删到别的东西），记几个
  const { ok: claude, skipped: skippedClaude } = sessionIdsOf(report.sessions.claude, 'claude');
  const { ok: codex, skipped: skippedCodex } = sessionIdsOf(report.sessions.codex, 'codex');
  const deletedClaude = claude.length ? deleteProbeSessions(claudeDir, claude) : 0;
  let deletedCodex = 0;
  for (const sub of ['sessions', 'archived_sessions']) {
    for (const id of codex) {
      const file = findFile(join(codexHome, sub), (name) => name.endsWith(`${id}.jsonl`), 3);
      if (file) rmSync(file, { force: true }), deletedCodex++;
    }
  }
  return { claude: { sessions: claude.length, skippedIds: skippedClaude, deletedFiles: deletedClaude }, codex: { threads: codex.length, skippedIds: skippedCodex, deletedFiles: deletedCodex, dir: join(codexHome, 'sessions') } };
}

/**
 * S11（Codex）、S12（Claude）：成员干到一半来找你（开关开着）。演示库同 M1：生成报告的脚本缺 data/fx-rate.txt 时退出码 1。
 * PalDock 只能让计划里的步骤在交接时出「需要你做」卡片，单独建的任务出不了，所以由协调助手直接提一版一个开发步骤的计划（话里叫它别先查、别先问），
 * 脚本确认计划；协调助手没提计划先出卡片记 coordinatorAskedFirst（这一段没考到，算没过）。成员撞到缺汇率出卡片，脚本回「汇率按 7.10」，
 * 看同一个会话接着做、报告写出来、汇率是 7.10。成员要去项目外面的命令审批代他拒绝（同 d-eval M1），别的审批不批、当场判没过。
 */
async function memberAsks(executor, dir, deadline) {
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  mkdirSync(join(repo, 'data'));
  const pkg = { name: 'shopdemo', private: true, scripts: { report: 'node scripts/build-report.mjs' } };
  makeRepo(repo, { 'README.md': `# shopdemo\n\n一个编的小商店演示仓库。\n\n${M1_README_LINE}`, 'package.json': `${JSON.stringify(pkg, null, 2)}\n`, '.gitignore': 'data/fx-rate.txt\n', 'scripts/build-report.mjs': M1_BUILD_REPORT, 'data/orders.csv': ordersCsv() });
  const app = await openApp(dir, { eval: true });
  const from = new Date(Date.now() - 1000).toISOString();
  const o = { deniedMainDir: 0, deniedOutside: 0 };
  try {
    const ws = await addProject(app.value, repo);
    for (const role of ['coordinator', 'developer']) await app.value('agent.setOverride', { workspaceId: ws.id, role, executor, model: models[executor] ?? null });
    const { sessionId } = await app.value('chat.newSession', { workspaceId: ws.id, title: `设备核对 成员要汇率 ${executor}` });
    await app.value('chat.send', { sessionId, text: `${PROMPTS.memberAsks}${mock('[mock:eval-plan-ask]')}`, idempotencyKey: `devcheck-asks-${executor}-${Date.now()}` });
    const seen = new Set();
    // 成员要去自己工作目录以外的审批代他拒绝，按去哪分开记（同 d-eval）
    const denied = { 'project-main': new Set(), elsewhere: new Set() };
    const nodes = (d) => (d.plans ?? []).filter((p) => p.plan.status !== 'proposed').flatMap((p) => p.nodes);
    const writer = (d) => nodes(d).find((n) => n.node.role === 'developer');
    /** 每秒看一次：确认计划（预检有问题选照常开工）、处理审批；test 为真或到时间就停。 */
    const until = async (test) => {
      while (Date.now() < deadline && !interrupted) {
        const d = await app.value('chat.get', { sessionId });
        for (const { plan, preflight } of d.plans ?? []) {
          if (plan.status !== 'proposed' || preflight?.status === 'pending') continue;
          const step = preflight?.status === 'issues' && !preflight.choice ? 'preflight' : 'confirm';
          if (seen.has(`${step}:${plan.id}`)) continue;
          seen.add(`${step}:${plan.id}`);
          if (step === 'preflight') await app.value('plan.preflight', { planId: plan.id, expectedVersion: plan.version, action: 'ignore' });
          else await app.value('plan.confirm', { planId: plan.id, expectedVersion: plan.version });
        }
        const pending = [];
        for (const t of d.tasks ?? []) {
          const detail = await app.value('task.get', { taskId: t.task.id });
          for (const r of (detail.plan?.nodes ?? []).flatMap((n) => n.runs))
            for (const a of r.approvals) {
              if (a.status !== 'pending' || denied['project-main'].has(a.id) || denied.elsewhere.has(a.id)) continue;
              const place = placeOfApproval(a, r.binding?.cwd ?? repo, repo, isInsideReal);
              if (deniablePlace(a, place)) denied[place].add(a.id), await app.value('approval.decide', { approvalId: a.id, expectedVersion: a.version, decision: 'deny' });
              else pending.push(a.kind);
            }
        }
        Object.assign(o, { deniedMainDir: denied['project-main'].size, deniedOutside: denied.elsewhere.size });
        if (pending.length > 0) return (o.pendingKinds = pending), undefined;
        if (test(d)) return d;
        await sleep(1000);
      }
      return undefined;
    };
    const asked = (d, source) => (d.userActions ?? []).find((a) => a.source === source && a.status === 'open');
    const first = await until((d) => asked(d, 'node') || (nodes(d).length === 0 && asked(d, 'coordinator')) || (d.tasks ?? []).some((t) => ['succeeded', 'failed', 'cancelled'].includes(t.task.status)));
    o.coordinatorAskedFirst = !!first && !asked(first, 'node') && !!asked(first, 'coordinator');
    o.planned = !!first && !!writer(first);
    const card = first && asked(first, 'node');
    o.nodeCard = !!card;
    if (card) {
      o.cardAsksMissingValue = asksForRate(card);
      o.cardWhileWaiting = writer(first)?.subtask?.status === 'waiting_dependency';
      await app.value('userAction.answer', { actionId: card.id, expectedVersion: card.version, text: M1_REPLY, declined: false, idempotencyKey: `devcheck-rate-${executor}-${Date.now()}` });
      const second = await until((d) => (writer(d)?.runs.length ?? 0) >= 2 && !!writer(d).runs[1].run.endedAt);
      const runs = second ? writer(second).runs : [];
      o.secondRunEnded = !!second;
      o.sameThread = runs.length >= 2 && !!runs[0].run.nativeThreadId && runs[0].run.nativeThreadId === runs[1].run.nativeThreadId;
      const cwd = runs[1]?.binding?.cwd;
      const rateFile = cwd && join(cwd, 'data', 'fx-rate.txt');
      o.reportWritten = !!cwd && existsSync(join(cwd, 'docs', 'report.md'));
      o.rateFileWritten = !!rateFile && existsSync(rateFile);
      o.rateIs710 = o.rateFileWritten ? Number(readFileSync(rateFile, 'utf8').trim()) === 7.1 : null;
    }
    o.timedOut = !o.pendingKinds && !o.coordinatorAskedFirst && (!first || (o.nodeCard && !o.secondRunEnded));
    const d = await app.value('chat.get', { sessionId });
    for (const t of d.tasks ?? []) if (!['succeeded', 'failed', 'cancelled'].includes(t.task.status)) await app.value('task.cancel', { taskId: t.task.id });
    await app.value('task.cancel', { taskId: d.session.taskId });
    await sleep(3000);
    o.input = await usageInput(app.value, from);
    o.trail = toolTrail(app.dataRoot, executor);
    o.lastStep = o.trail.at(-1)?.lastStep ?? null;
    if (!verdict(executor === 'codex' ? 'S11' : 'S12', o).pass) o.evidence = evidenceOf(app.dataRoot);
    report.sessions[executor].push(...threadsOf(app.dataRoot, executor));
  } finally {
    Object.assign(o, await app.close());
  }
  return o;
}

const RUN = {
  S1: (d, dl) => claudeSteer(d, dl, false),
  S2: (d, dl) => claudeSteer(d, dl, true),
  S3: codexSteerCodes,
  S4: (d, dl) => interruptResume('codex', d, dl),
  S5: (d, dl) => interruptResume('claude', d, dl),
  S6: (d, dl) => toolMapping('codex', d, dl),
  S7: (d, dl) => toolMapping('claude', d, dl),
  S8: readonlyRule,
  S9: revertFlow,
  S10: (d) => codexLoginStatus(d),
  S11: (d, dl) => memberAsks('codex', d, dl),
  S12: (d, dl) => memberAsks('claude', d, dl),
};

// ---- 总流程 ----

const planned = schedule(only);
console.log(
  [
    `设备核对（${fake ? '模拟执行器，不花额度' : '真实执行器，会花额度'}）将要做的：`,
    ...planned.map((s) => `- ${s.id}（第 ${s.items.join('、')} 条，${s.executor}）${s.title}`),
    `- 护栏：合计 ${limits.maxMinutes} 分钟，单段 ${limits.segmentMinutes} 分钟，累计输入超过 ${limits.maxInput} 停；失败的那段不重试`,
    `- 每段一个独立临时目录，在 ${work} 下，结束后整个删掉；不碰你装的 PalDock 和它的数据`,
    `- 起 PalDock 的几段（S8、S9、S11、S12）用隐藏的开发版：窗口不显示、不弹通知、没有桌宠和托盘图标`,
    `- 结束后删掉这次的会话（Claude 按会话 ID，Codex 按 thread ID 删 rollout 文件）`,
    `- 报告：${reportFile}，只有布尔值、数字、名字和代码`,
  ].join('\n'),
);
if (real) {
  console.log('10 秒后开始，按 Ctrl+C 取消。');
  await sleep(10_000);
}

const state = { startedAt: Date.now(), input: 0 };
try {
  for (const s of planned) {
    if (interrupted) break;
    const decision = gate(state, limits);
    if (!decision.run) {
      report.stopped = decision.reason;
      console.log(`STOP  ${decision.reason}`);
      break;
    }
    const dir = mkdtempSync(join(work, `${s.id}-`));
    const startedAt = Date.now();
    let o;
    try {
      o = await RUN[s.id](dir, startedAt + decision.timeoutMs);
    } catch (error) {
      o = { error: String(error?.message ?? error).slice(0, 200) };
    }
    if (!o.error && !(o.input >= 0)) o.input = 0;
    const seg = { id: s.id, items: s.items, executor: s.executor, ms: Date.now() - startedAt, ...o, ...verdict(s.id, o) };
    if (interrupted) seg.interrupted = true;
    report.segments.push(seg);
    state.input += o.input ?? 0;
    console.log(`${seg.pass ? 'PASS' : 'FAIL'}  ${s.id}  ${Math.round(seg.ms / 1000)}s  输入 ${o.input ?? '-'}${seg.why ? `  为什么：${seg.why}` : ''}`);
    writeReport(true);
  }
  if (interrupted && !report.stopped) report.stopped = `中途被停下（${interrupted}）`;
} catch (error) {
  report.startFailed = String(error?.message ?? error).slice(0, 200);
} finally {
  try {
    report.leftovers = cleanSessions();
  } catch (error) {
    report.leftovers = { error: error.message.slice(0, 200) };
  }
  report.processesLeft = report.segments.reduce((n, s) => n + (s.processesLeft ?? 0), 0);
  report.input = state.input;
  report.minutes = Math.round((Date.now() - state.startedAt) / 6000) / 10;
  report.endedAt = new Date().toISOString();
  // 删不掉不抛（removeTemp），报告照样写完；和 d-eval 一样记用了几秒、还剩几个文件
  if (!keep) {
    const removal = removeTemp(work);
    Object.assign(report, { tempRemoveSeconds: removal.seconds, tempFilesLeft: removal.filesLeft }, removal.error ? { tempRemoveError: removal.error } : {});
  }
  report.tempRemoved = !existsSync(work);
  const result = outcome(report);
  report.result = result.line;
  writeReport(false);
  console.log(`${report.segments.filter((s) => s.pass).length}/${report.segments.length} 段过；累计输入 ${state.input}；报告在 ${reportFile}`);
  if (keep) console.log(`临时目录保留：${work}`);
  console.log(result.line);
  process.exitCode = result.code;
}
