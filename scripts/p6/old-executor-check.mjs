/**
 * 一条命令跑到一半时强杀本地服务，看旧的执行器和命令还在不在、再打开以后 PalDock 怎么办（P6-03）。先要 pnpm build。
 *   node scripts/p6/old-executor-check.mjs                  假执行器，五种情形，约 1 分钟（Windows 上一种一种跑，两三分钟），不花额度；没达到预期退出码为 1
 *   node scripts/p6/old-executor-check.mjs --real codex     真执行器跑一轮（花额度：一轮一个很短的任务），只量不判；claude 同
 * Windows 上先量一件事：Node 不带 detached 起的子进程，父进程一没就被系统一起结束（libuv 把它们放进一个关了就全结束的作业对象）。
 * 所以 PalDock 起的执行器在 Windows 上留不下来，「执行器自己不退」按都退了核对；它起的命令要带 detached 才摆得出「留下来」。
 *   加 --cli <路径> 指定命令行；加 --out <文件> 把结果另存一份
 * 都在新建的临时目录里做，跑完删掉；只结束这个脚本自己带起来的进程。重新打开的那一次一律用不干活的假执行器，不会再花额度。
 */
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const load = (path) => import(new URL(`../../${path}/dist/index.js`, import.meta.url).href);
const windows = process.platform === 'win32';
const option = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);

/** 每 200 毫秒往当前目录写一行：谁起的、自己的进程号、时刻。 */
const beatScript = (seconds) => `const fs = require('node:fs'); const end = Date.now() + ${seconds} * 1000;
const t = setInterval(() => { if (Date.now() > end) return clearInterval(t); fs.appendFileSync('beats.log', process.pid + ' ' + Date.now() + '\\n'); }, 200);`;

if (process.env.FAKE_CLI === '1') fakeCli(process.argv.slice(2));
else if (process.argv[2] === '--service') await serve();
else await main();

/** 子进程：一个真的本地服务，和驱动用标准输入输出说话（一行一个命令）。 */
async function serve() {
  const { DATA, KIND, CLI, STARTS } = process.env;
  const { LocalService } = await load('apps/local-service');
  const { createIpcPath, createToken, IpcClient } = await load('packages/platform');
  const inner = await (async () => {
    if (KIND === 'idle') return undefined;
    if (KIND === 'codex') return new (await load('packages/runtime-codex')).CodexAdapter(CLI ? { configuredPath: CLI } : {});
    return new (await load('packages/runtime-claude')).ClaudeAdapter({ ...(CLI ? { configuredPath: CLI } : {}), ...(process.env.MODE ? { extraEnv: { MODE: process.env.MODE, FAKE_CLI: '1' } } : {}) });
  })();
  const idle = { cancel: async () => {}, respondApproval() {}, dispose: async () => {} };
  let used = false;
  /** 只有干活的那一步、而且只有第一次才真起执行器；协调助手和别的都不起。 */
  const runtime = {
    name: KIND === 'codex' ? 'codex' : 'claude',
    discover: async () => ({ ...(inner ? await inner.discover() : {}), runtime: runtime.name, available: true, capabilities: { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false } }),
    checkTurn: async () => ({ status: 'not_found' }),
    async start(request, onEvent) {
      if (request.readOnly) return idle;
      appendFileSync(STARTS, `${JSON.stringify({ at: Date.now(), kind: KIND, cwd: request.cwd, resumed: !!request.resumeThreadId })}\n`);
      if (!inner || used) return idle;
      used = true;
      return inner.start(request, onEvent);
    },
  };
  const token = createToken();
  const ipcPath = createIpcPath(DATA);
  const service = await LocalService.start({ dataRoot: DATA, ipcPath, token, runtime, log: (m) => console.log(`LOG ${m}`) });
  const client = new IpcClient(() => {});
  await client.connect(ipcPath, token);
  console.log('READY');
  let text = '';
  process.stdin.on('data', (chunk) => {
    text += chunk;
    for (let i; (i = text.indexOf('\n')) >= 0; ) {
      const [name, args] = JSON.parse(text.slice(0, i));
      text = text.slice(i + 1);
      if (name === 'stop') void client.close().then(() => service.stop()).then(() => process.exit(0));
      else void client.request(name, args).then((result) => console.log(`RESULT ${JSON.stringify({ result: result ?? null })}`), (error) => console.log(`RESULT ${JSON.stringify({ error: error.message })}`));
    }
  });
}

/** 假的 Claude Code：只认 PalDock 用的 stream-json。MODE 决定管道断了以后留下什么。 */
function fakeCli(args) {
  if (args.includes('--version')) return void console.log('2.1.325 (Claude Code)');
  if (args[0] === 'auth') return void console.log(JSON.stringify({ loggedIn: true, authMethod: 'mock' }));
  const mode = process.env.MODE;
  process.stdout.on('error', () => {});
  let begun = false;
  process.stdin.on('data', () => {
    if (begun) return;
    begun = true;
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: crypto.randomUUID(), model: 'mock', tools: [], mcp_servers: [] }));
    const beat = ['-e', beatScript(120)];
    const quiet = { stdio: 'ignore', windowsHide: true };
    if (mode === 'eof') spawn(process.execPath, beat, quiet).unref();
    // 命令是它直接起的，它退了命令还在（Windows 上不带 detached 会跟着它没）
    else if (mode === 'command') spawn(process.execPath, beat, { ...quiet, detached: windows }).unref();
    // 中间隔了一层，那一层起完命令就退了：再也查不到是谁起的
    else if (mode === 'orphan') spawn(process.execPath, ['-e', `require('node:child_process').spawn(process.execPath, ${JSON.stringify(beat)}, { stdio: 'ignore', windowsHide: true, detached: true }).unref()`], quiet);
    else if (mode === 'stubborn') spawn(process.execPath, beat, quiet);
  });
  process.stdin.on('end', () => {
    if (mode === 'stubborn') return;
    // 好的情形：退之前把自己起的命令也结束掉
    if (mode === 'eof') for (const pid of beating(process.cwd())) try { process.kill(pid, 'SIGKILL'); } catch {}
    process.exit(0);
  });
}

function beating(dir) {
  if (!existsSync(join(dir, 'beats.log'))) return [];
  return [...new Set(readFileSync(join(dir, 'beats.log'), 'utf8').split('\n').filter(Boolean).map((l) => Number(l.split(' ')[0])))];
}

async function main() {
  const out = option('--out');
  const say = (value) => {
    const line = typeof value === 'string' ? value : JSON.stringify(value);
    console.log(line);
    if (out) appendFileSync(out, `${line}\n`);
  };
  const real = option('--real');
  if (process.argv.includes('--real') && !['codex', 'claude'].includes(real)) throw new Error('--real 后面写 codex 或 claude');
  if (real && process.env.CI) throw new Error('真执行器不在 CI 上跑');
  say({ platform: process.platform, node: process.versions.node, real: real ?? null, at: new Date().toISOString() });
  const cases = real
    ? [{ name: `真的 ${real}`, kind: real, cli: option('--cli') }]
    : [
        { name: '管道一断就都退', kind: 'claude', mode: 'eof', expect: 'gone' },
        { name: '它直接起的命令还在，点「结束它们」', kind: 'claude', mode: 'command', expect: 'alive' },
        windows
          ? { name: '执行器自己不退', kind: 'claude', mode: 'stubborn', expect: 'gone', note: 'Windows 上服务一没，它起的执行器跟着没，按都退了核对' }
          : { name: '执行器自己不退，点「结束它们」', kind: 'claude', mode: 'stubborn', expect: 'alive' },
        { name: '隔了一层的命令还在，点「我看过了」', kind: 'claude', mode: 'orphan', expect: 'unclear' },
        { name: '正常退出 PalDock', kind: 'claude', mode: 'stubborn', graceful: true, expect: 'none' },
      ];
  let failed = 0;
  const report = ({ name, seen, problems, expect, note }) => {
    say({ case: name, expect, note, ...seen, problems });
    if (problems.length > 0) failed++;
  };
  if (!real) report(await orphanFact());
  // 各在各的目录里，一起跑。Windows 上父进程不在了的会算「说不清」，一起跑会互相看到对方留下的，一种一种来
  const each = async (c) => ({ ...c, ...(await one(c)) });
  if (windows) for (const c of cases) report(await each(c));
  else for (const result of await Promise.all(cases.map(each))) report(result);
  say(real ? '量完了' : failed ? `${failed} 种没达到预期` : '都达到预期');
  process.exitCode = failed && !real ? 1 : 0;
}

/** 父进程被强杀以后，它起的两个子进程（一个带 detached、一个不带）还在不在。摆法靠的就是这一条，变了要先知道。 */
async function orphanFact() {
  const { listProcesses } = await load('packages/platform');
  const parent = spawn(process.execPath, ['-e', `const { spawn } = require('node:child_process');
    const start = (detached) => { const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true, detached }); return new Promise((r) => c.once('spawn', () => r(c.pid))); };
    Promise.all([start(false), start(true)]).then((pids) => console.log(JSON.stringify(pids))); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const [plain, detached] = JSON.parse(await new Promise((r) => parent.stdout.once('data', (d) => r(String(d)))));
  const seen = async () => {
    const list = await listProcesses(20_000);
    if (!list.ok) throw new Error(`列不出进程：${list.detail}`);
    // 退了还没被收走的不算在；进程号给了别人的话父进程号对不上，macOS、Linux 上没了父亲的归 1 号
    return [plain, detached].map((pid) => list.processes.some((p) => p.pid === pid));
  };
  const before = await seen();
  parent.kill('SIGKILL');
  await sleep(3_000);
  const after = await seen();
  for (const [i, pid] of [plain, detached].entries()) if (after[i]) try { process.kill(pid, 'SIGKILL'); } catch {}
  const expect = [!windows, true];
  const ok = before.every(Boolean) && after.every((left, i) => left === expect[i]);
  return { name: '父进程被强杀，子进程留不留', expect: { plainLeft: expect[0], detachedLeft: expect[1] }, seen: { before: before.every(Boolean), plainLeft: after[0], detachedLeft: after[1] }, problems: ok ? [] : ['和摆法靠的那条不一样，下面几种的结果先别信'] };
}

/** 摆一个只有一步的任务，跑到命令开始写以后强杀服务，再打开看。 */
async function one({ name, kind, mode, cli, expect, graceful }) {
  const root = mkdtempSync(join(tmpdir(), 'paldock-old-'));
  const repo = join(root, 'repo');
  const data = join(root, 'data');
  const starts = join(root, 'starts.log');
  mkdirSync(repo);
  mkdirSync(data);
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'beat.cjs'), beatScript(240));
  writeFileSync(join(repo, '.gitignore'), 'beats.log\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');

  const { openStore } = await load('packages/storage-sqlite');
  const { listProcesses } = await load('packages/platform');
  const store = await openStore(data);
  const fresh = store.tasks.ensureWorkspace('repo', repo);
  store.tasks.setWorkspaceMode(fresh.id, fresh.version, 'current');
  const main = store.coordinator.createMainSession(fresh.id, '主对话').record;
  const round = store.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'claude' }).record;
  store.runs.transitionRun(round.id, round.version, 'failed', '摆场');
  const goal = '在当前目录里前台运行这一条命令，等它自己结束，不要放到后台，不要做别的：node beat.cjs（大约 4 分钟，没有输出是正常的）';
  const plan = store.plans.propose({ workspaceId: fresh.id, title: '跑一条命令', goal, proposedByRunId: round.id, nodes: [{ key: 'n', role: 'developer', title: '跑命令', goal, paths: [], dependsOn: [] }] }).record;
  store.plans.confirm(plan.id, store.plans.getPlan(plan.id).version);
  store.db.run(`UPDATE tasks SET status = 'running' WHERE id = ?`, plan.taskId);
  store.close();

  const seen = {};
  const problems = [];
  const check = (ok, text) => void (ok || problems.push(text));
  const services = [];
  const boot = async (env) => {
    const child = spawn(process.execPath, [self, '--service'], { env: { ...process.env, DATA: data, STARTS: starts, ...env }, stdio: 'pipe', windowsHide: true });
    const service = { child, out: '', exited: new Promise((r) => child.once('exit', r)) };
    child.stdout.on('data', (d) => (service.out += d));
    child.stderr.on('data', (d) => (service.out += d));
    service.call = async (command, args) => {
      const before = service.out.split('\nRESULT ').length;
      child.stdin.write(`${JSON.stringify([command, args])}\n`);
      if (!(await until(() => service.out.split('\nRESULT ').length > before && service.out.endsWith('\n'), 60_000))) throw new Error(`没有回：${command}`);
      return JSON.parse(service.out.split('\nRESULT ').at(-1).split('\n')[0]);
    };
    services.push(service);
    if (!(await until(() => service.out.includes('READY') || child.exitCode !== null, 30_000)) || child.exitCode !== null) throw new Error(`服务没起来：${service.out.slice(-1500)}`);
    return service;
  };
  const startsOf = () => (existsSync(starts) ? readFileSync(starts, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const running = async (pids) => {
    const list = await listProcesses(20_000);
    if (!list.ok) throw new Error(`列不出进程：${list.detail}`);
    return list.processes.filter((p) => pids.includes(p.pid));
  };
  const mine = new Set();
  try {
    const first = await boot({ KIND: kind, ...(mode ? { MODE: mode, CLI: self } : cli ? { CLI: cli } : {}) });
    const approved = new Set();
    const ready = await until(async () => {
      if (beating(repo).length > 0 && readFileSync(join(repo, 'beats.log'), 'utf8').split('\n').length > 5) return true;
      // 真执行器跑这条命令要批的话替他批：只批这一条
      if (!mode) await approve(first, approved);
      return false;
    }, mode ? 30_000 : 240_000);
    if (!ready) throw new Error(`命令没跑起来：${first.out.slice(-1500)}`);
    const beats = beating(repo);
    for (const pid of beats) mine.add(pid);
    const reader = await openStore(data);
    const run = reader.runs.latestRun(reader.tasks.listSubtasks(plan.taskId)[0].id);
    reader.close();
    if (run.pid) mine.add(run.pid);
    seen.rootStartKnown = run.rootStartedAt !== null;
    seen.before = (await running([...mine])).map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name, role: p.pid === run.pid ? '执行器' : '命令' }));

    if (graceful) first.child.stdin.write(`${JSON.stringify(['stop', {}])}\n`);
    else first.child.kill('SIGKILL');
    await first.exited;
    await sleep(3_000);
    const left = await running([...mine]);
    seen.executorLeft = left.some((p) => p.pid === run.pid);
    seen.commandLeft = left.some((p) => beats.includes(p.pid));
    seen.commandParentAlive = left.filter((p) => beats.includes(p.pid)).length > 0 ? (await running(left.map((p) => p.ppid))).length > 0 : null;

    const second = await boot({ KIND: 'idle' });
    await until(() => /LOG old run|LOG migration/.test(second.out), 5_000);
    const startedAgain = () => startsOf().length > 1;
    // 强杀时协调助手那一轮也在，同一个目录有两把锁：要看的是干活这一步的，按 Run 编号取，不靠顺序
    const locks = async () => (await second.call('oldRun.list', {})).result;
    const view = async () => (await locks()).find((l) => l.runId === run.id);
    const shown = (all) => all.map((l) => ({ run: l.runId === run.id ? '这一步' : '别的', state: l.state, writes: l.writes, why: l.why, processes: l.processes.map((p) => ({ pid: p.pid, name: p.name, mine: mine.has(p.pid) })) }));
    // Windows 上列一次进程要一两秒，机器忙时更久；列不出来的下一轮会再列
    await until(async () => startedAgain() || (await view())?.why === null, graceful ? 4_000 : 60_000);
    const all = await locks();
    const lock = all.find((l) => l.runId === run.id);
    seen.locks = shown(all);
    seen.startedAgain = startedAgain();
    const stillWriting = seen.executorLeft || seen.commandLeft;
    check(!(stillWriting && seen.startedAgain), '旧的还在，又起了一个');
    if (expect === 'gone') {
      check(!stillWriting, '应该都退了，还有没退的');
      // 机器上正好有别的来路不明的进程时也会先问他：不算错，记下来是哪些
      check(seen.startedAgain || (lock?.state === 'unclear' && lock.processes.every((p) => !mine.has(p.pid))), '都退了却没有续做');
    }
    if (expect === 'none') check(!stillWriting && all.length === 0 && !seen.startedAgain, '正常退出以后应该停下等他选');
    if (expect === 'alive' || expect === 'unclear') {
      check(stillWriting, '应该留下来的没留下');
      check(lock?.state === expect, `应该是 ${expect}`);
      check(lock?.processes.some((p) => mine.has(p.pid)), '没列出留下来的那个');
    }
    if (expect === 'alive' && lock) {
      seen.end = await second.call('oldRun.end', { runId: lock.runId });
      const rest = await running([...mine]);
      check(rest.length === 0, `点了以后还在：${rest.map((p) => p.pid).join('、')}`);
      // 结束完还有来路不明的别的进程时会接着问他
      const after = await locks();
      seen.locksAfterEnd = shown(after);
      const next = after.find((l) => l.runId === run.id);
      check(after.every((l) => l.state === 'unclear'), '点了以后还说认得出的还在');
      if (!next) check(await until(startedAgain, 10_000), '都结束了却没有续做');
    }
    if (expect === 'unclear' && lock) {
      seen.refused = (await second.call('oldRun.end', { runId: lock.runId })).error ?? null;
      check(seen.refused !== null, '认不出的不该替他结束');
      seen.clear = await second.call('oldRun.clear', { runId: lock.runId });
      seen.locksAfterClear = shown(await locks());
      check(await until(startedAgain, 10_000), '点了「我看过了」却没有续做');
      check((await running(beats)).length > 0, '「我看过了」不该结束进程');
    }
    second.child.stdin.write(`${JSON.stringify(['stop', {}])}\n`);
    await Promise.race([second.exited, sleep(15_000)]);
  } catch (error) {
    problems.push(error.stack);
  } finally {
    for (const pid of beating(repo)) mine.add(pid);
    for (const { child } of services) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    for (const p of await running([...mine]).catch(() => [])) try { process.kill(p.pid, 'SIGKILL'); } catch {}
    await sleep(500);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  return { name, seen, problems };
}

/** 等他批的里面，命令就是 node beat.cjs 的才批。 */
async function approve(service, done) {
  const { result } = await service.call('attention.list', {});
  for (const item of result ?? []) {
    const approval = item.approval;
    if (!approval || done.has(approval.id) || !/\bbeat\.cjs\b/.test(`${approval.summary} ${approval.detail}`)) continue;
    done.add(approval.id);
    await service.call('approval.decide', { approvalId: approval.id, expectedVersion: approval.version, decision: 'allow_once' });
  }
}

async function until(ok, ms) {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    if (await ok()) return true;
    if (Date.now() > end) return false;
  }
}
