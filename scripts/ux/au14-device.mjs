// AU-14 设备验证（托管进程）：真实 Electron 窗口 + 本地服务 + 离线模拟执行器 + 临时数据目录和临时 git 仓库。
// 不调模型、不联网，不碰真实数据：起的进程都是构造的无害 node 脚本（在本机一个端口上应答 ok、睡一会儿就退出、空转），
// 全部在临时目录里，结束时清掉。
// 用法：先 `pnpm install && pnpm build`，再在仓库根目录运行
//   node scripts/ux/au14-device.mjs [--out 目录] [--job-secs 30] [--keep]
//   node scripts/ux/au14-device.mjs --manual [--job-secs 600]   要人在场的那几项：起一个长任务、打开防睡眠后把窗口交给你，
//     你在窗口里退出两次（第一次选「等它跑完」，第二次选「现在停掉并退出」），脚本等应用退出后核对长任务进程不在了
// 结果写到 <out>/au14-device.json（每步的数字和是否通过），关键页面各存一张截图；有失败时退出码 1。
// 三步：
//   A 常驻进程：助手交给 PalDock 起一个本地端口 → 你在电脑上批 → 存活满 10 秒、端口能连上才算达成 →
//     你在桌面上点停止 → 按进程树核实，端口释放、包装和命令进程都不在
//   B 长任务：助手交给 PalDock 跑一个睡 N 秒后写结果文件的脚本 → 跑完宿主叫醒助手一次（提示里带输出末尾）→ 达成
//   C 这一轮留下的进程：助手自己起一个空转的子进程就结束这一轮 → 宿主记下它、结束它（运行提示），进程确实不在了
import { createServer, connect } from 'node:net';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { alive, harness, makeRepo, request, sleep, stopApp, waitFor } from './harness.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const out = resolve(opt('--out', join('e2e-results', 'au14')));
const jobSecs = Number(opt('--job-secs', '30'));
const keep = argv.includes('--keep');
const manual = argv.includes('--manual');
mkdirSync(out, { recursive: true });

const { work, launch, connectPage } = harness({ prefix: 'pd-au14-' });
const repo = join(work, 'demo repo');
const report = { startedAt: new Date().toISOString(), platform: process.platform, node: process.version, jobSecs, steps: {} };
let failed = 0;
let page;

function check(step, name, pass, numbers = {}) {
  const entry = { name, pass: Boolean(pass), ...numbers };
  (report.steps[step] ??= []).push(entry);
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${step} ${name}  ${JSON.stringify(numbers)}`);
}

const value = (name, args) => page.evaluate(`${request(name, args)}.then((r) => r.ok ? r.value : { error: r.message })`);
/** 每秒问一次本地服务，直到 test 为真；返回最后一次的值和用了多少毫秒。 */
async function poll(read, test, timeoutMs) {
  const startedAt = Date.now();
  let last;
  while (Date.now() - startedAt < timeoutMs) {
    last = await read();
    if (test(last)) return { value: last, ms: Date.now() - startedAt, ok: true };
    await sleep(1000);
  }
  return { value: last, ms: Date.now() - startedAt, ok: false };
}
const freePort = () =>
  new Promise((done) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
const reachable = (port) =>
  new Promise((done) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => (socket.destroy(), done(true)));
    socket.once('error', () => done(false));
    setTimeout(() => (socket.destroy(), done(false)), 2000);
  });
const task = (taskId) => value('task.get', { taskId });
const pendingApproval = (detail) => detail.runs?.flatMap((r) => r.approvals).find((a) => a.status === 'pending');
/** 建任务、等宿主问启动审批、在电脑上批准；返回任务 id 和等审批用了多少毫秒。 */
async function startAndApprove(goal, key) {
  const created = await value('task.create', { rootPath: repo, goal, idempotencyKey: key });
  const taskId = created.task.id;
  const asked = await poll(() => task(taskId), (d) => !!pendingApproval(d), 60_000);
  const approval = pendingApproval(asked.value ?? {});
  if (approval) await value('approval.decide', { approvalId: approval.id, expectedVersion: approval.version, decision: 'allow_once' });
  return { taskId, askMs: asked.ms, approval };
}
const processes = (taskId) => value('process.list', { taskId });

async function stepService() {
  const port = await freePort();
  // Windows 上经 cmd /c 起（多一层 cmd，看停止时整棵树都结束）；--no-cmd 时直接起 node
  const viaCmd = process.platform === 'win32' && !argv.includes('--no-cmd');
  const { taskId, askMs, approval } = await startAndApprove(`[mock:start-service port=${port}${viaCmd ? ' via=cmd' : ''}] 起一个本地端口`, 'au14-service');
  check('A', '宿主问启动审批（命令、端口写在审批里）', approval && approval.detail?.includes(String(port)), { askMs });
  const met = await poll(() => processes(taskId), (ps) => ps[0]?.outcome === 'met', 60_000);
  const p = met.value?.[0];
  check('A', '存活满 10 秒、端口能连上才算达成', met.ok && p.status === 'running', { metMs: met.ms, status: p?.status, outcome: p?.outcome });
  // 应答里带命令看到的 ELECTRON_RUN_AS_NODE：PalDock 不应把它传给启动的命令（应为 -）
  const answer = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text(), (e) => `连不上：${e.message}`);
  check('A', '端口应答，命令没拿到 ELECTRON_RUN_AS_NODE', answer === 'ok -', { port, answer, viaCmd });
  const pids = { wrapper: p?.pid, command: p?.childPid };
  check('A', '包装和命令两个进程都在', alive(pids.wrapper) && alive(pids.command), pids);
  await page.evaluate(`(location.hash = '#/task/${taskId}', true)`);
  await sleep(1500);
  await page.screenshot(join(out, 'au14-a-running.png'));
  const stopAt = Date.now();
  await value('process.stop', { processId: p.id });
  const stopped = await poll(() => processes(taskId), (ps) => ps[0]?.status === 'stopped' || (ps[0]?.status === 'stopping' && !!ps[0]?.endedAt), 60_000);
  const s = stopped.value?.[0];
  check('A', '点停止后按进程树核实为「已停止」', s?.status === 'stopped', { stopMs: Date.now() - stopAt, status: s?.status, outcomeText: s?.outcomeText });
  check('A', '端口释放、两个进程都不在', !(await reachable(port)) && !alive(pids.wrapper) && !alive(pids.command), { portOpen: await reachable(port), wrapper: alive(pids.wrapper), command: alive(pids.command) });
  await sleep(1000);
  await page.screenshot(join(out, 'au14-a-stopped.png'));
}

/** 长任务只能由计划里的步骤启动：协调助手（模拟）提一版一个节点的计划，确认后开发助手调 start_job；在电脑上批准，等它开始运行。 */
async function startJob() {
  // 只跑这一步（--manual）时项目还没加过：先加上
  const ws = (await value('workspace.list', {})).find((w) => w.rootPath === repo) ?? (await value('workspace.add', { rootPath: repo }), (await value('workspace.list', {})).find((w) => w.rootPath === repo));
  for (const role of ['coordinator', 'developer']) await value('agent.setOverride', { workspaceId: ws.id, role, executor: 'claude' });
  const sessionId = (await value('chat.sessions', { workspaceId: ws.id }))[0]?.sessionId;
  await value('chat.send', { sessionId, text: `[mock:plan-job secs=${jobSecs}] 跑一个长任务`, idempotencyKey: 'au14-job' });
  const listed = await poll(() => value('task.list', {}), (ts) => ts.some((t) => t.task.title === '跑一个长任务'), 60_000);
  const taskId = listed.value?.find((t) => t.task.title === '跑一个长任务')?.task.id;
  const planned = await poll(() => task(taskId), (d) => !!d.plan, 30_000);
  const plan = planned.value?.plan?.plan;
  if (plan?.status === 'proposed') await value('plan.confirm', { planId: plan.id, expectedVersion: plan.version });
  const asked = await poll(() => value('attention.list', {}), (cards) => cards.some((c) => c.approval?.status === 'pending' && c.approval.summary?.includes('长任务')), 60_000);
  const approval = asked.value?.find((c) => c.approval?.status === 'pending' && c.approval.summary?.includes('长任务'))?.approval;
  if (approval) await value('approval.decide', { approvalId: approval.id, expectedVersion: approval.version, decision: 'allow_once' });
  const running = await poll(() => processes(taskId), (ps) => ps[0]?.status === 'running', 30_000);
  return { taskId, approval, askMs: asked.ms, running, job: running.value?.[0] };
}

async function stepJob() {
  const { taskId, approval, askMs, running } = await startJob();
  check('B', '宿主问启动审批（写最长运行时间）', approval?.summary?.includes('最长'), { askMs, summary: approval?.summary });
  check('B', '长任务开始运行', running.ok, { ms: running.ms });
  const startedAt = Date.now();
  const done = await poll(() => processes(taskId), (ps) => ps[0]?.status === 'exited', (jobSecs + 90) * 1000);
  const j = done.value?.[0];
  check('B', '跑完：退出码 0，结果文件在，记达成', j?.exitCode === 0 && j?.outcome === 'met', { runSecs: Math.round((Date.now() - startedAt) / 1000), exitCode: j?.exitCode, outcome: j?.outcome, outcomeText: j?.outcomeText });
  // 叫醒：这个节点又起了一次干活的 Run（第 2 次；之后审阅那次也记在这个节点上，所以数「至少 2 次」）
  const runsOf = async () => (await value('events.since', { afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'run.created' && e.payload.subtaskId === j?.subtaskId);
  const woke = await poll(runsOf, (rs) => rs.length >= 2, 60_000);
  check('B', '宿主叫醒助手一次（节点上的第 2 次 Run）', woke.ok, { runs: woke.value?.length, wakeMs: woke.ms });
  await page.evaluate(`(location.hash = '#/task/${taskId}', true)`);
  await sleep(1500);
  await page.screenshot(join(out, 'au14-b-job.png'));
}

/** 要人在场的那几项：长任务在跑、防睡眠开着，窗口交给你退出；应用退出后核对长任务的进程不在了。 */
async function stepManual(app) {
  await page.evaluate('window.paldock.setKeepAwake(true)');
  // 关窗口即退出（设置存在临时 userData 里）：你点窗口的关闭就是退出，不用在两个托盘图标里找
  await page.evaluate(`window.paldock.setLifecycle('exit')`);
  const { taskId } = await startJob();
  // 命令进程的进程号由启动包装稍后报上来
  const job = (await poll(() => processes(taskId), (ps) => !!ps[0]?.childPid, 30_000)).value?.[0];
  check('M', '长任务在跑、防睡眠已打开', job?.status === 'running' && !!job.childPid, { pid: job?.pid, childPid: job?.childPid });
  console.log(`
现在请到脚本打开的那个 PalDock 窗口（不是你装的 PalDock，它用的是临时数据，任务列表里只有「跑一个长任务」）：
  1. 用「以管理员身份运行」另开一个 PowerShell，运行  powercfg /requests  ，把 EXECUTION 下面那几行发我（应有 electron.exe）。
  2. 点这个窗口右上角的关闭。应弹出「还有 1 个长任务在跑」：选「等它跑完」。窗口应该重新出现，PalDock 不退出。
  3. 再点一次关闭，这回选「现在停掉并退出」。窗口应该在 40 秒内消失。
  4. 关掉之后再运行一次  powercfg /requests  ，EXECUTION 下面应该没有 electron.exe 了。
脚本最多等 30 分钟；应用退出后自动核对。`);
  const exitedAt = await Promise.race([app.exited.then(() => Date.now()), sleep(30 * 60_000).then(() => null)]);
  await sleep(2000);
  check('M', '你选「现在停掉并退出」后应用退出了', exitedAt !== null);
  check('M', '长任务的进程不在了', !alive(job?.pid) && !alive(job?.childPid), { wrapper: alive(job?.pid), command: alive(job?.childPid) });
}

async function stepLeftover() {
  const created = await value('task.create', { rootPath: repo, goal: '[mock:leftover] 起一个子进程不管', idempotencyKey: 'au14-leftover' });
  const taskId = created.task.id;
  const ended = await poll(() => task(taskId), (d) => d.runs?.[0]?.run.endedAt, 60_000);
  const run = ended.value?.runs?.[0];
  const cwd = run?.binding?.cwd;
  let pid = null;
  try {
    pid = Number(readFileSync(join(cwd, 'leftover.pid'), 'utf8'));
  } catch {}
  check('C', '助手这一轮起了子进程', !!pid, { pid, cwd });
  const gone = await poll(async () => alive(pid), (a) => !a, 30_000);
  check('C', '这一轮结束后子进程不在了', gone.ok, { goneMs: gone.ms });
  const events = await value('events.since', { afterSeq: 0, limit: 1000 });
  const notice = events.find((e) => e.type === 'run.notice' && e.aggregateId === run?.run.id && e.payload.code === 'leftover_killed');
  check('C', '宿主记下它（运行提示写进程名和进程号）', !!notice && notice.payload.detail.includes(String(pid)), { detail: notice?.payload.detail ?? null });
}

const app = launch();
try {
  makeRepo(repo);
  page = await connectPage();
  await waitFor(page.evaluate, `document.querySelector('#connection')?.dataset.state === 'connected'`, 60_000);
  const steps = manual ? [['M', () => stepManual(app)]] : [['A', stepService], ['B', stepJob], ['C', stepLeftover]];
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (error) {
      check(name, `出错：${error.message}`, false);
    }
  }
} catch (error) {
  check('-', `起不来：${error.message}`, false);
} finally {
  await stopApp(app);
  report.endedAt = new Date().toISOString();
  report.failed = failed;
  writeFileSync(join(out, manual ? 'au14-manual.json' : 'au14-device.json'), JSON.stringify(report, null, 2));
  console.log(`${failed === 0 ? '全部通过' : `${failed} 项没过`}；报告在 ${out}`);
  if (!keep && failed === 0) rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  else console.log(`临时目录保留：${work}`);
  process.exitCode = failed === 0 ? 0 : 1;
}
