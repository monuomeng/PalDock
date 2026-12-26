/**
 * p6 几个检查脚本共用的（startup-check.mjs、restore-check.mjs）：起产品自己的服务进程、占住一个文件、给数据目录拍一张、一种一种情形跑。先要 pnpm build。
 */
import { fork, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const load = (path) => import(new URL(`../../${path}/dist/index.js`, import.meta.url).href);
export const { openStore, checkBeforeOpen } = await load('packages/storage-sqlite');
export const { createIpcPath, createToken, IpcClient } = await load('packages/platform');
const MAIN = fileURLToPath(new URL('../../apps/local-service/dist/main.js', import.meta.url));
export const windows = process.platform === 'win32';
/** 整段编码后交给 PowerShell：引号、换行都不用再转。 */
export const encoded = (script) => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : undefined;
export const say = (value) => {
  const line = typeof value === 'string' ? value : JSON.stringify(value);
  console.log(line);
  if (out) appendFileSync(out, `${line}\n`);
};

const children = new Set();
export const track = (child) => (children.add(child), child.once('exit', () => children.delete(child)), child);
export const gone = (child) => child.exitCode !== null || child.signalCode !== null;
export async function until(ready, ms) {
  for (const end = performance.now() + ms; performance.now() < end; await sleep(25)) if (await ready()) return true;
  return ready();
}

/** 起服务，等到它说好了、或停下了。extra：随 init 带的（repair、restore）。 */
export async function boot(dataRoot, extra = {}) {
  const init = { type: 'init', dataRoot, ipcPath: createIpcPath(dataRoot), token: createToken(), ...extra };
  const child = track(fork(MAIN, [], { silent: true, windowsHide: true }));
  const run = { child, init, said: [], out: '', ms: 0 };
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (run.out += d));
  child.on('message', (m) => run.said.push(m));
  const from = performance.now();
  child.send(init);
  const settled = () => run.said.find((m) => m.type === 'ready' || m.type === 'fatal');
  await until(() => settled() || gone(child), 120_000);
  run.ms = Math.round(performance.now() - from);
  run.end = settled() ?? { type: '什么都没说', code: child.exitCode, tail: run.out.slice(-600) };
  run.checked = run.said.some((m) => m.type === 'checking');
  if (run.end.type !== 'ready') await until(() => gone(child), 10_000);
  return run;
}
export const stop = async ({ child }) => {
  if (!gone(child)) child.send({ type: 'shutdown' });
  if (!(await until(() => gone(child), 20_000))) throw new Error('服务 20 秒没退');
};

/** 目录里每个文件的大小、修改时间、摘要。日志不算；skip：文件名认得的也不算（读都不读）。 */
export function shot(dir, skip = /^$/, at = '') {
  return readdirSync(join(dir, at), { withFileTypes: true }).filter((e) => (at || e.name !== 'logs') && !skip.test(e.name)).flatMap((e) => {
    const name = at ? `${at}/${e.name}` : e.name;
    if (e.isDirectory()) return [name, ...shot(dir, skip, name)];
    const { size, mtimeMs } = statSync(join(dir, name));
    return [`${name} ${size} ${mtimeMs} ${createHash('sha256').update(readFileSync(join(dir, name))).digest('hex').slice(0, 12)}`];
  });
}
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Windows：另一个程序开着这个文件，返回放开它的函数。none：谁都打不开；rw：别人能读能写，但不能改名、删除（杀毒、备份软件常这样）。文件还没有就等它出现。 */
export async function hold(file, share) {
  const mode = { none: 'None', rw: 'ReadWrite' }[share];
  const script = `$f=$null; while(!$f){ try { $f=[IO.File]::Open('${file.replaceAll("'", "''")}','Open','Read','${mode}') } catch { Start-Sleep -Milliseconds 5 } }; Write-Output HELD; [Console]::In.ReadLine() | Out-Null; $f.Close()`;
  const child = track(spawn('powershell.exe', encoded(script), { windowsHide: true }));
  let text = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (text += d));
  if (!(await until(() => text.includes('HELD') || gone(child), 60_000)) || gone(child)) throw new Error(`没占住 ${file}：${text}`);
  return async () => {
    child.stdin.write('\n');
    await until(() => gone(child), 10_000);
  };
}

/** 一份正常退出过的小数据：一份手动备份、一个产物。more：备份之前再放点什么。 */
export async function seed(dataRoot, more = () => {}) {
  mkdirSync(dataRoot);
  const run = await boot(dataRoot);
  if (run.end.type !== 'ready') throw new Error(`第一次就没起来：${JSON.stringify(run.end)}`);
  await stop(run);
  mkdirSync(join(dataRoot, 'artifacts'), { recursive: true });
  writeFileSync(join(dataRoot, 'artifacts', 'a.txt'), '产物');
  more();
  const store = await openStore(dataRoot);
  const { path } = await store.backup();
  store.close();
  return path;
}

/**
 * 一种一种情形跑，各用自己的目录；没达到预期的退出码记 1。一种 = (目录, 要写进结果的, check) => 跳过的原因或什么都不返回。
 * atOnce：同时跑几种。after：都跑完以后还要做的，拿到临时目录。完了结束这个脚本带起来的进程、删掉临时目录。
 */
export async function runCases(prefix, cases, { atOnce = 1, after } = {}) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  let failed = 0;
  try {
    say({ platform: process.platform, node: process.versions.node, at: new Date().toISOString() });
    const left = Object.entries(cases).map(([name, run], i) => ({ name, run, data: join(root, `c${i + 1}`) }));
    const worker = async () => {
      for (let one = left.shift(); one; one = left.shift()) {
        const seen = {};
        const problems = [];
        const skipped = await one.run(one.data, seen, (ok, text) => void (ok || problems.push(text))).catch((error) => void problems.push(error.message));
        say({ case: one.name, ...(skipped ? { 跳过: skipped } : { ...seen, problems }) });
        if (problems.length) failed++;
      }
    };
    await Promise.all(Array.from({ length: atOnce }, worker));
    await after?.(root);
  } finally {
    for (const child of children) child.kill('SIGKILL');
    await sleep(500);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  say(failed ? `${failed} 种没达到预期` : '都达到预期');
  process.exitCode = failed ? 1 : 0;
}
