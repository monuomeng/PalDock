#!/usr/bin/env node
/**
 * 长跑（P6-04）：把本地服务单独起成一个进程，用模拟执行器不停地用，看内存、句柄、子进程涨不涨，命令变不变慢。
 *   node scripts/p6/soak.mjs --out <结果目录> [--data <year-data 造的目录>] [--minutes 1440] [--every 20] [--backup-every 60] [--awake]
 *
 * 不调模型、不连任何渠道和网站；数据、执行器的家目录、git 仓库都在临时目录里，跑完删（--keep 留着）。
 * 给了 --data 就拷一份来跑，原目录不动；没给就从空的开始。--minutes 是量的时长，--every 是隔几秒做一轮，--backup-every 是隔几分钟手动备份一次（0 不备份）。
 * 一轮：把各页要的数据取一遍、记一条待办再勾掉、在对话里说一句；每五轮建一个任务，做完就通过。
 * 每分钟采一次样，写进 <out>/samples.jsonl；结束等手上的事都做完再采最后一次，汇总写进 <out>/summary.json。报错当场写进 <out>/errors.jsonl。
 * 开始量之前先备份一次：头一次用到后台线程时内存会跳一下（Windows 上量到多 32 MB、线程 13 → 18），只有一次，不是备份留下的，算在热身里；
 * 大小和 libuv 的 4 个线程各 8 MB 对得上，线程数对不上，没有核实是不是它。以后每次备份要是还留下东西，照样量得出来。
 * 采样里的 heapUsedMb、externalMb、arrayBuffersMb 是服务自己报的，和 privateMb、threads 对着看就知道涨的是哪一块；汇总里各写热身后和最后的中位数，只看不判。
 * 采样里的 loopMaxMs、loopP99Ms 是这一分钟里事件循环最长停了多久（服务每 5 秒报一次，取最大）。最后让服务正常退出，再从头查一遍数据库。
 * 每次采样也打印一行（在构建机上跑时只看得到日志）：运行分钟、内存、句柄、数据库、-wal、日志各多大。
 * 句柄数和子进程数 Linux 从 /proc 读，Windows 问系统（还多一个只算自己占的内存 privateMb）；别的系统上只看内存和命令用时。
 * 脚本自己每秒看一次钟，隔了一分钟以上才轮到，就是整台电脑停过。停的时间不算进时长，接着跑；收尾时查 Windows 的系统日志：记着这段时间睡过又醒来的，进 sleeps；
 * 日志里没有、查不到、不是 Windows 的，一律进 stalls，「没有卡住过」算没过，是不是睡着由人看。
 * 对服务的每次调用都计时、有时限（一般 30 秒，备份 5 分钟），到了时限记报错接着跑；连着 10 次到时限，就当服务不会回了，停手收尾。
 * --awake 让 Windows 在这期间不自己睡（不改电源设置，脚本一退就作废；合盖、手动睡眠拦不住）。
 * 中途要停：在 <out> 里放一个叫 stop 的文件，一轮之内停手、照常收尾出汇总，「跑满」那一项算没过。直接结束脚本进程的话没有汇总，已经采的样都在，临时目录要自己删。
 * 退出码：各项都过 0，有一项没过 1，起不来 2。要在 PalDock 仓库里、`pnpm build` 之后运行。
 */
import { execFileSync, fork, spawn } from 'node:child_process';
import { appendFileSync, cpSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sizeOf } from './year-data.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 过不过的线：句柄数涨 5 个或 5%（Windows 上平时就有几百个）以内都算平；内存、句柄拿热身之后那一段和最后一段的中位数比；命令用时看第 95 百分位（旧标准：切页 100 毫秒）。 */
export const LIMITS = { memoryGrowth: 0.2, handleGrowth: 5, handleShare: 0.05, p95Ms: 100 };

/** 隔这么久才轮到一次，算整台电脑停过。要比问一次系统内存最久的 30 秒长，那是脚本自己占着。 */
export const PAUSE_MS = 60_000;
/** 一次调用最多等多久；连着这么多次等不到，不再等。 */
const CALL_MS = 30_000;
const BACKUP_MS = 5 * 60_000;
const START_MS = 3 * 60_000;
const HUNG_AFTER = 10;
/** 一轮比该用的多出这么久，也算卡住：每次调用都没到时限，加起来却很久。 */
const SLOW_ROUND_MS = 120_000;

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
export const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];

/**
 * 判断一次长跑：samples 按时间排，最后一个是手上的事都做完之后采的。
 * 前 10% 算热身不看；之后的头尾各取 20% 比中位数，一两次尖峰不影响。采样少于 10 个时说不准，直接算没过。
 */
export function judge(samples, latencies, errors) {
  const steady = samples.slice(Math.ceil(samples.length * 0.1));
  const window = Math.max(1, Math.floor(steady.length * 0.2));
  const growth = (key) => {
    const [from, to] = [steady.slice(0, window), steady.slice(-window)].map((part) => median(part.map((s) => s[key]).filter((v) => typeof v === 'number')));
    return from === undefined || to === undefined ? null : { from, to };
  };
  const parts = Object.fromEntries(['heapUsedMb', 'externalMb', 'arrayBuffersMb', 'threads'].map((key) => [key, growth(key)]).filter(([, v]) => v));
  const checks = [{ name: '采样够不够判断', ok: samples.length >= 10, detail: `${samples.length} 次` }];
  const memory = growth('rssMb');
  if (memory) checks.push({ name: '内存不持续涨', ok: memory.to <= memory.from * (1 + LIMITS.memoryGrowth), detail: `${memory.from} → ${memory.to} MB` });
  const own = growth('privateMb');
  if (own) checks.push({ name: '自己占的内存不持续涨', ok: own.to <= own.from * (1 + LIMITS.memoryGrowth), detail: `${own.from} → ${own.to} MB` });
  const handles = growth('handles');
  if (handles) checks.push({ name: '句柄数不涨', ok: handles.to <= handles.from + Math.max(LIMITS.handleGrowth, handles.from * LIMITS.handleShare), detail: `${handles.from} → ${handles.to}` });
  const last = samples.at(-1);
  if (last && last.children !== null) checks.push({ name: '停下来后没有留下子进程', ok: last.children === 0, detail: `${last.children} 个${last.childNames ? `：${last.childNames}` : ''}` });
  for (const [name, values] of Object.entries(latencies)) {
    const p95 = percentile(values, 0.95);
    checks.push({ name: `${name} 的用时`, ok: p95 <= LIMITS.p95Ms, detail: `第 95 百分位 ${p95} 毫秒，最长 ${Math.max(...values)} 毫秒，${values.length} 次` });
  }
  checks.push({ name: '命令没有报错', ok: errors.length === 0, detail: `${errors.length} 次` });
  return { ok: checks.every((c) => c.ok), checks, parts };
}

/** 数脚本醒着的时间：每次看钟都加上隔了多久；隔了 PAUSE_MS 以上的不加，记成停过一段。 */
export function awakeClock(now = Date.now) {
  let last = now();
  let awake = 0;
  const pauses = [];
  return {
    pauses,
    read() {
      const at = now();
      // 对时会往回拨，不能减
      const passed = Math.max(0, at - last);
      if (passed >= PAUSE_MS) pauses.push({ from: last, until: at });
      else awake += passed;
      last = at;
      return awake;
    },
  };
}

/** 等一次调用，最多等醒着的 limitMs；停着的时间不算它的。返回结果和用时，到了时限就报错。 */
export async function withLimit(clock, limitMs, run, tickMs = 1000) {
  const from = clock.read();
  let timer;
  const late = new Promise((_, fail) => {
    timer = setInterval(() => {
      if (clock.read() - from >= limitMs) fail(Object.assign(new Error(`等了 ${limitMs / 1000} 秒没有回`), { code: 'soak_timeout' }));
    }, tickMs);
  });
  try {
    const value = await Promise.race([run(), late]);
    return { value, ms: clock.read() - from };
  } finally {
    clearInterval(timer);
  }
}

/**
 * 从系统日志的电源事件认出睡着的几段。Power-Troubleshooter 1 自己带着睡下和醒来的时刻；
 * Kernel-Power 42 睡下、107 醒来，506、507 是新式待机的进和出，两两配对，配不上的不要。
 */
export function sleepSpans(events) {
  const spans = [];
  const open = {};
  for (const e of [...events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    if (e.id === 1) spans.push({ from: Date.parse(e.sleep), until: Date.parse(e.wake) });
    else if (e.id === 42 || e.id === 506) open[e.id] = Date.parse(e.at);
    else {
      const entered = e.id === 107 ? 42 : 506;
      if (open[entered] !== undefined) spans.push({ from: open[entered], until: Date.parse(e.at) });
      delete open[entered];
    }
  }
  return spans.filter((s) => s.until > s.from);
}

/**
 * 停过的每一段是睡着还是卡住：Windows 记着这段时间里醒来过、而且睡着的时间盖得住它（差一分钟以内），才算睡着。
 * events 是系统日志里的电源事件，查不到或者不是 Windows 给 null，那就都算卡住。
 */
export function sortPauses(pauses, events) {
  const spans = events ? sleepSpans(events) : [];
  const sleeps = [];
  const stalls = [];
  for (const { from, until } of pauses) {
    const slept = spans.filter((s) => s.from < until && s.until > from).sort((a, b) => a.from - b.from);
    let covered = 0;
    let reached = from;
    for (const s of slept) {
      covered += Math.max(0, Math.min(s.until, until) - Math.max(s.from, reached));
      reached = Math.max(reached, Math.min(s.until, until));
    }
    const woke = slept.some((s) => s.until <= until + PAUSE_MS);
    const entry = { from: new Date(from).toISOString(), until: new Date(until).toISOString(), minutes: Math.round((until - from) / 6000) / 10 };
    if (woke && until - from - covered < PAUSE_MS) sleeps.push(entry);
    else stalls.push({ ...entry, why: !events ? '整台电脑停过，查不到系统日志，分不清是不是睡着' : woke ? '系统日志里睡着的时间比这段短得多' : '整台电脑停过，系统日志里没有这段时间醒来的记录' });
  }
  return { sleeps, stalls };
}

/** 问 Windows 这段时间的电源事件；查不到、不是 Windows 返回 null，查到了一条都没有是 []。 */
export function powerEvents(since) {
  if (process.platform !== 'win32') return null;
  const script = `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$since = [DateTimeOffset]::FromUnixTimeMilliseconds(${Math.floor(since)}).LocalDateTime
try { $found = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; Id = 1, 42, 107, 506, 507; StartTime = $since }) }
catch { if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') { $found = @() } else { throw } }
$rows = @($found | Where-Object { $_.ProviderName -eq 'Microsoft-Windows-Kernel-Power' -or ($_.ProviderName -eq 'Microsoft-Windows-Power-Troubleshooter' -and $_.Id -eq 1) } | ForEach-Object {
  $row = @{ id = $_.Id; at = $_.TimeCreated.ToUniversalTime().ToString('o') }
  if ($_.Id -eq 1) { foreach ($d in ([xml]$_.ToXml()).Event.EventData.Data) { if ($d.Name -eq 'SleepTime') { $row.sleep = $d.'#text' } elseif ($d.Name -eq 'WakeTime') { $row.wake = $d.'#text' } } }
  $row
})
ConvertTo-Json -InputObject $rows -Compress`;
  try {
    return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 60_000 }));
  } catch {
    return null;
  }
}

/** 进程占多少：常驻内存（MB）、线程、打开的句柄、直接的子进程；读不到的给 null。 */
export function processUse(pid) {
  if (process.platform === 'win32') return windowsUse(pid);
  if (!existsSync('/proc')) {
    const rss = Math.round(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' })) / 1024);
    return { rssMb: rss, handles: null, children: null };
  }
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const rssMb = Math.round(Number(/VmRSS:\s+(\d+)/.exec(status)[1]) / 1024);
  const threads = Number(/Threads:\s+(\d+)/.exec(status)[1]);
  const children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim();
  return { rssMb, threads, handles: readdirSync(`/proc/${pid}/fd`).length, children: children ? children.split(' ').length : 0 };
}

/** Windows：一次问全。控制台窗口的宿主（conhost）是系统配的，不算子进程；问不到的这次给 null。 */
function windowsUse(pid) {
  const script = `$p = Get-Process -Id ${pid}; $c = @(Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${pid}' | Where-Object Name -ne 'conhost.exe'); "$($p.WorkingSet64) $($p.PrivateMemorySize64) $($p.Threads.Count) $($p.HandleCount) $($c.Count) $($c.Name -join ',')"`;
  try {
    const [rss, own, threads, handles, children, childNames] = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30_000 }).trim().split(' ');
    return { rssMb: Math.round(Number(rss) / 1024 / 1024), privateMb: Math.round(Number(own) / 1024 / 1024), threads: Number(threads), handles: Number(handles), children: Number(children), ...(childNames ? { childNames } : {}) };
  } catch {
    return { rssMb: null, privateMb: null, threads: null, handles: null, children: null };
  }
}

/** 占多少字节；正好有文件被删掉、被换走的时候算不出，给 null，不打断长跑。 */
function bytes(path) {
  try {
    return sizeOf(path);
  } catch {
    return null;
  }
}
const inUnit = (value, unit, digits = 0) => (value === null ? null : Number((value / unit).toFixed(digits)));

export function makeRepo(path) {
  mkdirSync(path, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', path, ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(path, 'README.md'), '# 长跑用的项目\n');
  git('add', '-A');
  git('-c', 'user.name=soak', '-c', 'user.email=soak@localhost', 'commit', '-q', '-m', 'init');
}

/** 起服务进程并连上；环境里的执行器全换成模拟的，家目录也指到临时目录。 */
async function startService(work, dataRoot, log, onOutput) {
  const { IpcClient, createIpcPath, createToken } = await import(pathToFileURL(join(root, 'packages/platform/dist/index.js')).href);
  const env = {
    ...process.env,
    PALDOCK_CODEX_PATH: join(root, 'packages/runtime-codex/mock/mock-app-server.mjs'),
    PALDOCK_CLAUDE_PATH: join(root, 'packages/runtime-claude/mock/mock-claude.mjs'),
    CODEX_HOME: join(work, 'mock-codex'),
    CLAUDE_CONFIG_DIR: join(work, 'mock-claude'),
    PALDOCK_LOOP_MONITOR: '1',
  };
  const child = fork(join(root, 'apps/local-service/dist/main.js'), [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => onOutput(String(chunk)));
  const token = createToken();
  const ipcPath = createIpcPath(dataRoot);
  const client = new IpcClient(() => {});
  const clock = awakeClock();
  try {
    await withLimit(clock, START_MS, () => new Promise((done, fail) => {
      child.on('message', (m) => (m.type === 'ready' ? done() : m.type === 'fatal' ? fail(new Error(m.message)) : undefined));
      child.once('exit', (code) => fail(new Error(`服务退出了（${code}）`)));
      // 带上认库的编号文件：每 5 分钟记一次（先把 -wal 并进主库），停多久算进 loopMaxMs，超过 100 毫秒的服务自己写日志
      child.send({ type: 'init', dataRoot, ipcPath, token, restoreGuardPath: join(work, 'user-data', 'restore-guard.json') });
    }));
    await withLimit(clock, CALL_MS, () => client.connect(ipcPath, token));
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
  return { child, client };
}

/** 请 Windows 这段时间不要自己睡：一个隐藏的 PowerShell 占着，脚本退出（标准输入断开）它就跟着退。没拦住返回 undefined。 */
function keepAwake() {
  const script = `Add-Type -Name P -Namespace Soak -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
if ([Soak.P]::SetThreadExecutionState([uint32]2147483649) -ne 0) { [Console]::Out.WriteLine('awake'); [Console]::In.ReadLine() | Out-Null }`;
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  holder.stdin.on('error', () => {});
  return new Promise((done) => {
    holder.stdout.once('data', () => done(holder));
    for (const event of ['error', 'exit']) holder.once(event, () => done(undefined));
  });
}

function checkDatabase(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('PRAGMA quick_check(10)').all().map((row) => row.quick_check).join('; ');
  } catch (error) {
    return error.message;
  } finally {
    db.close();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = (name, fallback) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : fallback;
  };
  if (!opt('out')) {
    console.error('用法：node scripts/p6/soak.mjs --out <结果目录> [--data <数据目录>] [--minutes 1440] [--every 20] [--backup-every 60] [--awake] [--keep]');
    process.exit(2);
  }
  const out = resolve(opt('out'));
  const minutes = Number(opt('minutes', 1440));
  const everyMs = Number(opt('every', 20)) * 1000;
  const backupEveryMs = Number(opt('backup-every', 60)) * 60_000;
  mkdirSync(out, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), 'pd-soak-'));
  const dataRoot = join(work, 'data');
  const repo = join(work, 'repo');
  if (opt('data')) cpSync(resolve(opt('data')), dataRoot, { recursive: true });
  else mkdirSync(dataRoot);
  makeRepo(repo);
  const stopFile = join(out, 'stop');
  rmSync(stopFile, { force: true });
  const holder = argv.includes('--awake') && process.platform === 'win32' ? await keepAwake() : undefined;
  if (argv.includes('--awake') && process.platform === 'win32' && !holder) {
    // 跑到半夜睡过去就白跑了
    console.error('没能让电脑不自己睡，不跑了');
    process.exit(2);
  }

  const log = createWriteStream(join(out, 'service-output.log'));
  /** 上次采样以来，事件循环最长停了多久。 */
  let loop = { loopMaxMs: null, loopP99Ms: null };
  /** 服务最近一次报的内存分项。 */
  let heap = { heapUsedMb: null, externalMb: null, arrayBuffersMb: null };
  const readLoop = (text) => {
    for (const [, max, p99] of text.matchAll(/loop delay max (\d+)ms p99 (\d+)ms/g)) loop = { loopMaxMs: Math.max(loop.loopMaxMs ?? 0, Number(max)), loopP99Ms: Math.max(loop.loopP99Ms ?? 0, Number(p99)) };
    for (const [, used, external, buffers] of text.matchAll(/memory heapUsed ([\d.]+)MB external ([\d.]+)MB arrayBuffers ([\d.]+)MB/g)) heap = { heapUsedMb: Number(used), externalMb: Number(external), arrayBuffersMb: Number(buffers) };
  };
  let service;
  let clock;
  let workspace;
  let sessionId;
  try {
    service = await startService(work, dataRoot, log, readLoop);
    clock = awakeClock();
    setInterval(clock.read, 1000).unref();
    workspace = (await withLimit(clock, BACKUP_MS, () => service.client.request('workspace.add', { rootPath: repo }))).value;
    ({ sessionId } = (await withLimit(clock, BACKUP_MS, () => service.client.request('chat.newSession', { workspaceId: workspace.id, title: '长跑' }))).value);
  } catch (error) {
    service?.child.kill('SIGKILL');
    console.error(`起不来：${error.message}`);
    process.exit(2);
  }
  const { child, client } = service;
  const gone = () => child.exitCode !== null || child.signalCode !== null;
  if (process.platform === 'win32' && processUse(child.pid).rssMb === null) {
    // 跑几个小时却没有内存数就白跑了
    child.kill();
    console.error('问不到服务进程占多少内存，不跑了');
    process.exit(2);
  }
  const samplesFile = join(out, 'samples.jsonl');
  writeFileSync(samplesFile, '');
  const samples = [];
  const latencies = {};
  /** 每个命令的用时，不归哪一页的也在；只看不判。 */
  const callMs = {};
  const errors = [];
  const errorsFile = join(out, 'errors.jsonl');
  writeFileSync(errorsFile, '');
  const backups = [];
  const openTasks = new Set();
  const done = { rounds: 0, tasks: 0, says: 0 };

  /** 连着多少次等到时限也没有回。 */
  let unanswered = 0;
  const hung = () => unanswered >= HUNG_AFTER;

  /** 调一个命令；page 给了就把用时也记到这一页名下。报错只记命令和原因，接着跑；认定服务不会回了就不再调。 */
  const call = async (name, args, page, limitMs = CALL_MS) => {
    if (hung()) return undefined;
    try {
      const { value, ms } = await withLimit(clock, limitMs, () => client.request(name, args));
      unanswered = 0;
      (callMs[name] ??= []).push(ms);
      if (page) (latencies[page] ??= []).push(ms);
      return value;
    } catch (error) {
      unanswered = error.code === 'soak_timeout' ? unanswered + 1 : 0;
      errors.push({ at: new Date().toISOString(), name, message: error.message });
      appendFileSync(errorsFile, `${JSON.stringify({ ...errors.at(-1), code: error.code, stack: error.stack })}\n`);
      if (errors.length <= 50) console.log(`报错 ${JSON.stringify(errors.at(-1))}`);
      if (hung()) console.log(`连着 ${HUNG_AFTER} 次没有回，不等了，停手收尾`);
      return undefined;
    }
  };
  const walSize = () => statSync(join(dataRoot, 'paldock.db-wal'), { throwIfNoEntry: false })?.size ?? 0;
  const backUp = async () => {
    const result = await call('maintenance.backup', {}, undefined, BACKUP_MS);
    if (result) backups.push({ at: new Date().toISOString(), ms: callMs['maintenance.backup'].at(-1), mb: Math.round(sizeOf(result.path) / 1e6), named: result.named });
  };
  const sample = () => {
    const s = { at: new Date().toISOString(), ...done, open: openTasks.size, errors: errors.length, ...processUse(child.pid), ...heap, ...loop, backups: backups.length, backupMs: backups.at(-1)?.ms ?? null, dbMb: inUnit(bytes(join(dataRoot, 'paldock.db')), 1e6, 1), walMb: inUnit(walSize(), 1e6, 1), logsKb: inUnit(bytes(join(dataRoot, 'logs')), 1e3), dataMb: inUnit(bytes(dataRoot), 1e6) };
    loop = { loopMaxMs: null, loopP99Ms: null };
    samples.push(s);
    appendFileSync(samplesFile, `${JSON.stringify(s)}\n`);
    const { at, ...shown } = s;
    console.log(`第 ${Math.round((Date.now() - startedAt) / 60_000)} 分钟 ${JSON.stringify(shown)}`);
  };

  const visitPages = async () => {
    await call('attention.list', {}, '待我处理');
    const tasks = await call('task.list', { limit: 100 }, '任务列表');
    const some = tasks?.[done.rounds % tasks.length];
    if (some) await call('task.get', { taskId: some.task.id }, '任务详情');
    await call('chat.overview', {}, '对话列表');
    await call('chat.get', { sessionId }, '对话');
    await call('todo.board', {}, '待办');
    await call('steward.board', {}, '项目看板');
    await call('workspace.stats', {}, '项目列表');
    const to = new Date();
    await call('usage.report', { from: new Date(to.getTime() - 30 * 86_400_000).toISOString(), to: to.toISOString(), by: 'role' }, '用量');
  };
  const settleTasks = async () => {
    for (const taskId of openTasks) {
      const detail = await call('task.get', { taskId });
      if (detail?.subtask.status === 'review') await call('review.decide', { subtaskId: detail.subtask.id, expectedVersion: detail.subtask.version, decision: 'accept' });
      else if (detail && ['succeeded', 'failed', 'cancelled'].includes(detail.task.status)) openTasks.delete(taskId);
    }
  };

  // 只有一次的那一步放在开始量之前
  if (backupEveryMs > 0) await backUp();
  const startedAt = Date.now();
  let endsAt = startedAt + minutes * 60_000;
  let nextSample = startedAt;
  let nextBackup = backupEveryMs > 0 ? startedAt + backupEveryMs : Infinity;
  const awakeAtStart = clock.read();
  /** 已经顺延过的停顿有几段。 */
  let extended = clock.pauses.length;
  /** 电脑没停过、一轮却用了很久的几段。 */
  const slowRounds = [];
  let stoppedEarly = false;
  while (!gone() && !hung()) {
    const awakeAt = clock.read();
    const roundAt = Date.now();
    for (const { from, until } of clock.pauses.slice(extended)) {
      extended++;
      endsAt += until - from;
      nextSample = roundAt;
      nextBackup += until - from;
      console.log(`整台电脑停了 ${Math.round((until - from) / 60_000)} 分钟，不算进时长，接着跑；是不是睡着，收尾时查系统日志`);
    }
    // 先顺延再看到没到点：睡着的时候过了点不算跑满
    if (roundAt >= endsAt) break;
    if (existsSync(stopFile)) {
      stoppedEarly = true;
      break;
    }
    done.rounds++;
    await visitPages();
    const title = `长跑待办 ${done.rounds}`;
    await call('todo.add', { text: title });
    const board = await call('todo.board', {});
    const todo = board && [...board.today, ...board.upcoming, ...board.parked].find((t) => t.title === title);
    if (todo) await call('todo.act', { todoId: todo.id, expectedVersion: todo.version, action: 'done' });
    done.says++;
    await call('chat.send', { sessionId, text: `第 ${done.rounds} 句：现在怎么样了`, idempotencyKey: `soak-say-${done.rounds}` });
    if (done.rounds % 5 === 1) {
      const created = await call('task.create', { rootPath: repo, goal: `长跑任务 ${++done.tasks}`, idempotencyKey: `soak-task-${done.tasks}` });
      if (created) openTasks.add(created.task.id);
    }
    await settleTasks();
    if (Date.now() >= nextBackup) {
      await backUp();
      nextBackup += backupEveryMs;
    }
    if (Date.now() >= nextSample) {
      sample();
      nextSample += 60_000;
    }
    const took = clock.read() - awakeAt;
    if (took > everyMs + SLOW_ROUND_MS) slowRounds.push({ from: new Date(roundAt).toISOString(), until: new Date().toISOString(), minutes: Math.round(took / 6000) / 10, why: '电脑没停，这一轮用了这么久' });
    await sleep(Math.max(0, Math.min(roundAt + everyMs, endsAt) - Date.now()));
  }
  const ranMinutes = Math.round((clock.read() - awakeAtStart) / 60_000);

  // 停手，等手上的都做完（最多两分钟）再采最后一次
  const quietBy = Date.now() + 120_000;
  while (!hung() && Date.now() < quietBy && (openTasks.size > 0 || (processUse(child.pid).children ?? 0) > 0)) {
    await settleTasks();
    await sleep(1000);
  }
  const crashed = gone();
  if (!crashed) sample();
  const verdict = judge(samples, latencies, errors);
  await client.close();
  if (!crashed) {
    const exited = new Promise((r) => child.once('exit', () => r(true)));
    child.send({ type: 'shutdown' });
    const quit = await Promise.race([exited, sleep(35_000)]);
    if (!quit) {
      child.kill('SIGKILL');
      await Promise.race([exited, sleep(10_000)]);
    }
    verdict.checks.push({ name: '服务正常退出', ok: !!quit, detail: quit ? '收到就退了' : '35 秒没有退，强制结束的' });
  }
  clock.read();
  const { sleeps, stalls } = sortPauses(clock.pauses, clock.pauses.length > 0 ? powerEvents(startedAt - 86_400_000) : []);
  stalls.push(...slowRounds);
  const total = (parts) => Math.round(parts.reduce((sum, p) => sum + p.minutes, 0) * 10) / 10;
  verdict.checks.push({ name: '没有卡住过', ok: stalls.length === 0, detail: stalls.length === 0 ? '0 段' : `${stalls.length} 段，共 ${total(stalls)} 分钟。要人看是睡着还是卡住：${stalls.map((p) => `${p.from} 起 ${p.minutes} 分钟（${p.why}）`).join('；')}` });
  // 正常退出会把 -wal 并进主库再删掉；都退了再从头查，查的就是磁盘上的样子
  const walLeft = walSize();
  const quickCheck = checkDatabase(join(dataRoot, 'paldock.db'));
  verdict.checks.push({ name: '退出以后数据库从头查没有问题', ok: quickCheck === 'ok', detail: `${quickCheck}，剩下的 -wal ${walLeft} 字节` });
  verdict.checks.push({ name: `跑满 ${minutes} 分钟`, ok: !stoppedEarly && !crashed && !hung(), detail: `${ranMinutes} 分钟${stoppedEarly ? '，中途叫停' : ''}${hung() ? '，服务不回了，提前收尾' : ''}${sleeps.length > 0 ? `；另有 ${sleeps.length} 段睡着，共 ${total(sleeps)} 分钟，不算` : ''}` });
  verdict.ok = !crashed && verdict.checks.every((c) => c.ok);
  const calls = Object.fromEntries(Object.entries(callMs).map(([name, ms]) => [name, { times: ms.length, p95: percentile(ms, 0.95), max: Math.max(...ms) }]));
  const summary = { minutes, ranMinutes, sleeps, stalls, calls, everySeconds: everyMs / 1000, startedAt: new Date(startedAt).toISOString(), endedAt: new Date().toISOString(), crashed, ...done, first: samples[0], last: samples.at(-1), backups, quickCheck, ...verdict, errors: errors.slice(0, 50) };
  writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
  for (const c of verdict.checks) console.log(`${c.ok ? '过  ' : '没过'}  ${c.name}：${c.detail}`);
  console.log(`只看不判  内存分项和线程（热身后 → 最后）：${Object.entries(verdict.parts).map(([key, v]) => `${key} ${v.from} → ${v.to}`).join('，')}`);
  console.log(`只看不判  每个命令最久一次（毫秒）：${Object.entries(calls).map(([name, c]) => `${name} ${c.max}`).join('，')}`);
  if (crashed) console.log(`没过  服务中途退出（${child.exitCode ?? child.signalCode}）`);
  if (argv.includes('--keep')) console.log(`数据留在 ${work}`);
  else rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  holder?.stdin.end();
  process.exit(verdict.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
