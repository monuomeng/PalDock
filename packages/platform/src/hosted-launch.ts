import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync, truncateSync } from 'node:fs';
import { childEnv, nodeRuntimeEnv } from './child-env.js';

/**
 * 托管进程的启动包装（AU-14）：宿主用 PalDock 自带的 Node（Electron 以 Node 模式）跑这段小脚本，由它去起真正的命令。
 * - stdout / stderr 直接写进日志文件，不经过 PalDock 的管道：PalDock 退出或崩了，进程照样能写，重启后接着读；
 * - 起了命令后把命令的 PID 写进 `<日志>.pid`，命令结束后把退出码写进 `<日志>.exit`（先写临时文件再改名，读到的总是完整的）；
 * - 包装自己 detached 启动、不挂 PalDock 的标准输入输出（Windows 上 windowsHide，macOS 上新开一个进程组）。
 * 环境变量和执行器一样走白名单（childEnv），不带 PalDock 的令牌；规格经一个环境变量传进去，包装起命令前删掉它。
 */
const WRAPPER = String.raw`
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const spec = JSON.parse(process.env.PALDOCK_HOSTED_SPEC);
delete process.env.PALDOCK_HOSTED_SPEC;
if (spec.dropRunAsNode) delete process.env.ELECTRON_RUN_AS_NODE;
const done = (body) => {
  fs.writeFileSync(spec.log + '.exit.tmp', JSON.stringify(body));
  fs.renameSync(spec.log + '.exit.tmp', spec.log + '.exit');
};
const out = fs.openSync(spec.log, 'a');
let child;
try {
  child = spawn(spec.file, spec.args, { cwd: spec.cwd, env: process.env, stdio: ['ignore', out, out], windowsHide: true, windowsVerbatimArguments: spec.verbatim });
} catch (error) {
  fs.appendFileSync(spec.log, '\n启动失败：' + error.message + '\n');
  done({ code: null, signal: null, error: error.message });
  process.exit(1);
}
if (child.pid) fs.writeFileSync(spec.log + '.pid', String(child.pid));
child.on('error', (error) => {
  fs.appendFileSync(spec.log, '\n启动失败：' + error.message + '\n');
  done({ code: null, signal: null, error: error.message });
  process.exit(1);
});
child.on('exit', (code, signal) => {
  done({ code, signal });
  process.exit(0);
});
`;

export interface HostedSpawnSpec {
  /** 已按平台解析好的可执行文件和参数（同检查命令的 planSpawn）。 */
  file: string;
  args: readonly string[];
  verbatim: boolean;
  cwd: string;
  logPath: string;
}

/** 包装写的退出记录。 */
export interface HostedExit {
  code: number | null;
  signal: string | null;
  error?: string;
}

/**
 * 起包装进程，返回它的 PID（立即返回，不等命令起来）。nodePath 缺省是当前进程的可执行文件（Electron 里带 ELECTRON_RUN_AS_NODE）。
 * 起不来时抛错。
 */
export function launchHosted(spec: HostedSpawnSpec, nodePath: string = process.execPath): number {
  const runAsNode = nodeRuntimeEnv(nodePath);
  const env = childEnv({
    ...runAsNode,
    PALDOCK_HOSTED_SPEC: JSON.stringify({ file: spec.file, args: spec.args, verbatim: spec.verbatim, cwd: spec.cwd, log: spec.logPath, dropRunAsNode: 'ELECTRON_RUN_AS_NODE' in runAsNode }),
  });
  const wrapper = spawn(nodePath, ['-e', WRAPPER], { cwd: spec.cwd, env, detached: true, stdio: 'ignore', windowsHide: true });
  if (wrapper.pid === undefined) throw new Error('启动包装没有起来');
  wrapper.on('error', () => {});
  wrapper.unref();
  return wrapper.pid;
}

/** 包装写的退出记录；还没结束（或包装没来得及写）为 undefined。 */
export function readHostedExit(logPath: string): HostedExit | undefined {
  try {
    return JSON.parse(readFileSync(`${logPath}.exit`, 'utf8')) as HostedExit;
  } catch {
    return undefined;
  }
}

/** 包装起的命令的 PID；还没写为 undefined。 */
export function readHostedChildPid(logPath: string): number | undefined {
  try {
    const pid = Number(readFileSync(`${logPath}.pid`, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** 包装是什么时候写下命令的 PID 的（毫秒）；还没写为 undefined。那一刻包装和命令都已经起来了，两个进程号都在我们手里。 */
export function hostedChildPidAt(logPath: string): number | undefined {
  return statSync(`${logPath}.pid`, { throwIfNoEntry: false })?.mtimeMs;
}

/** 文件末尾最多 maxBytes 字节，和文件一共多大。 */
function readEnd(path: string, maxBytes: number): { end: Buffer; size: number } {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    return { end: buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, size - buffer.length)), size };
  } finally {
    closeSync(fd);
  }
}

/** 日志最后几行（只读文件末尾 maxBytes 字节）；没有日志为空串。 */
export function tailLog(logPath: string, lines: number, maxBytes = 64 * 1024): string {
  if (!existsSync(logPath)) return '';
  const text = readEnd(logPath, maxBytes).end.toString('utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '');
  return text.split('\n').slice(-lines).join('\n');
}

/**
 * 删掉日志里旧的，只留最后 keepBytes 字节（从整行开始），最前面写一句 note；本来就不超过的不动。返回截了没有。
 * 命令还在往里写也能截：包装是按追加打开的，清空以后它接着从头写。读完到清空之间写进来的几行会丢，
 * 清空到写回之间写进来的会排到前面。
 */
export function trimLog(logPath: string, keepBytes: number, note: string): boolean {
  const { end, size } = readEnd(logPath, keepBytes);
  if (size <= keepBytes) return false;
  // 留的那段里除了末尾没有别的换行（一行特别长）：从中间切开也留着
  const line = end.indexOf(0x0a) + 1;
  const kept = Buffer.concat([Buffer.from(`${note}\n`), end.subarray(line === end.length ? 0 : line)]);
  truncateSync(logPath);
  appendFileSync(logPath, kept);
  return true;
}
