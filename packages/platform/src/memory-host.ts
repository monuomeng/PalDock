import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MemoryEngineReply, MemoryEngineState, MemoryEnginePort } from '@paldock/contracts';
import { backupOnVersionChange, dropProjectBackups, memoryBackups } from './memory-backups.js';
import { findSame, killPid as killPidReal, listProcesses as listReal, type ProcessList } from './process-snapshot.js';

/**
 * 项目记忆垫片的看管（P5-12 M1，设计 §3）：用到时才起，一次只跑一个请求，闲 10 分钟关掉。
 * - 一行一个 JSON，按 id 对回答；单个请求默认等 30 秒，忘掉 / 重建这类给 120 秒，超时杀掉进程算一次崩；
 * - 崩了按 1、2、4…60 秒退避；10 分钟里崩满 5 次停用，等他点「重试」；垫片开头的隔离检查不过（退出码 3）直接停用；
 * - 起好以后把 PID + 创建时间 + 进程名写进 `<root>/memshim.pid`；下次起之前，上次留下的那个三样都对得上才杀（PID 会被复用）；
 * - 环境变量由调用方按白名单给（childEnv），Python 由调用方带 -I -B -X utf8。
 */
/** version：运行时里 octop-memory 的版本，换了版本先备份记忆库（V20）；不给就不管备份。 */
export type MemoryLaunch = { file: string; args: readonly string[]; env: NodeJS.ProcessEnv; version?: string } | { unavailable: 'no_runtime' | 'unsupported_platform' };

export interface MemoryHostLimits {
  callMs: number;
  idleMs: number;
  crashWindowMs: number;
  crashMax: number;
  backoffMaxMs: number;
  closeWaitMs: number;
}

const DEFAULT_LIMITS: MemoryHostLimits = { callMs: 30_000, idleMs: 600_000, crashWindowMs: 600_000, crashMax: 5, backoffMaxMs: 60_000, closeWaitMs: 5_000 };
/** 垫片开头的隔离检查没过：同一个运行时再起也一样，不退避重试。 */
const ISOLATION_EXIT = 3;
const PID_FILE = 'memshim.pid';

export interface MemoryHostOptions {
  launch: MemoryLaunch;
  root: string;
  limits?: Partial<MemoryHostLimits>;
  now?: () => number;
  log?: (message: string) => void;
  /** 测试注入。 */
  processes?: { list: () => Promise<ProcessList>; kill: (pid: number) => Promise<boolean> };
}

interface Live {
  child: ChildProcess;
  waiting: Map<number, (reply: MemoryEngineReply) => void>;
  closing: boolean;
}

export class MemoryHost implements MemoryEnginePort {
  private readonly limits: MemoryHostLimits;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly processes: NonNullable<MemoryHostOptions['processes']>;
  private live: Live | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private nextId = 0;
  private crashes: number[] = [];
  private backoffUntil = 0;
  private stopped = false;
  /** 起的时候文件不在或没有权限（R2）：当运行时不全，页面写「这台电脑上的记忆组件不全」；重启 PalDock 才再试。 */
  private missing = false;
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(private readonly options: MemoryHostOptions) {
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
    this.processes = options.processes ?? { list: () => listReal(), kill: killPidReal };
  }

  state(): MemoryEngineState {
    const { launch } = this.options;
    if ('unavailable' in launch) return { state: 'unavailable', reason: launch.unavailable };
    if (this.missing) return { state: 'unavailable', reason: 'no_runtime' };
    if (this.stopped) return { state: 'stopped', crashes: this.recentCrashes().length };
    if (this.backoffUntil > this.now()) return { state: 'backoff', until: new Date(this.backoffUntil).toISOString() };
    return { state: this.live ? 'running' : 'idle' };
  }

  call(method: Parameters<MemoryEnginePort['call']>[0], params: Record<string, unknown>, timeoutMs = this.limits.callMs): Promise<MemoryEngineReply> {
    const run = this.queue.then(() => this.run(method, params, timeoutMs));
    this.queue = run.catch(() => {});
    return run;
  }

  retry(): void {
    this.stopped = false;
    this.crashes = [];
    this.backoffUntil = 0;
  }

  /** 退出时：不等队列（忘掉可能要两分钟），关 stdin 让垫片做完手上这一步，5 秒不退就杀；没回话的那一步下次按同一个 op_id 重放。 */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.close();
  }

  private async run(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<MemoryEngineReply> {
    const state = this.state();
    if (state.state === 'unavailable' || state.state === 'stopped') return { ok: false, code: 'unavailable', message: state.state === 'stopped' ? '记忆进程连着出错，已经停用' : '这台电脑上用不了项目记忆' };
    if (state.state === 'backoff') return { ok: false, code: 'unavailable', message: '记忆进程刚出过错，稍后再试' };
    const live = this.live ?? (await this.start());
    if (!live) return { ok: false, code: 'unavailable', message: '记忆进程起不来' };
    clearTimeout(this.idleTimer);
    const reply = await this.send(live, method, params, timeoutMs);
    if (this.live === live) {
      this.idleTimer = setTimeout(() => void this.queueClose(), this.limits.idleMs);
      this.idleTimer.unref();
    }
    return reply;
  }

  private send(live: Live, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<MemoryEngineReply> {
    return new Promise((resolve) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        live.waiting.delete(id);
        this.log(`memory: ${method} timed out after ${timeoutMs} ms, killing`);
        resolve({ ok: false, code: 'timeout', message: `${method} 超过 ${Math.round(timeoutMs / 1000)} 秒没回` });
        this.crashed(live);
      }, timeoutMs);
      live.waiting.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      live.child.stdin?.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  private async start(): Promise<Live | undefined> {
    const launch = this.options.launch;
    if ('unavailable' in launch) return undefined;
    mkdirSync(this.options.root, { recursive: true });
    await this.killLeftover();
    if (launch.version !== undefined && !this.backedUp(launch.version)) return undefined;
    const child = spawn(launch.file, [...launch.args, '--root', this.options.root], { env: launch.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const live: Live = { child, waiting: new Map(), closing: false };
    this.live = live;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    let buf = '';
    child.stdout?.on('data', (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        this.onLine(live, line);
      }
    });
    // stderr 只数字节，日志里只记长度（里面可能有记忆正文）
    let stderrBytes = 0;
    child.stderr?.on('data', (chunk: string) => (stderrBytes += chunk.length));
    child.stdin?.on('error', () => {});
    let ended = false;
    /** 进程没了：等着的马上回 crashed，清掉 live；正常关的不算崩。exit 和起不来的 error 只算一次。 */
    const end = (why: string, then: () => void) => {
      if (ended) return;
      ended = true;
      for (const done of live.waiting.values()) done({ ok: false, code: 'crashed', message: '记忆进程中途退出了' });
      live.waiting.clear();
      if (this.live === live) this.live = undefined;
      if (live.closing) return;
      this.log(why);
      then();
    };
    // 起不来（没有 pid）时 Node 只发 error 和 close，不发 exit（监督审 f4387e6 R2）：按退出处理。
    // 文件不在、没有权限再起也一样，当运行时不全；别的错记一次崩。起来以后的 error（比如杀不掉）等 exit。
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (child.pid !== undefined) return this.log(`memory: shim error (${error.code ?? error.name})`);
      end(`memory: shim could not start (${error.code ?? error.name})`, () => {
        if (error.code === 'ENOENT' || error.code === 'EACCES') this.missing = true;
        else this.recordCrash();
      });
    });
    child.on('exit', (code, signal) =>
      end(`memory: shim exited code=${code} signal=${signal} stderr=${stderrBytes}B`, () => {
        if (code === ISOLATION_EXIT) this.stopped = true;
        else this.recordCrash();
      }),
    );
    if (child.pid !== undefined) await this.writePidFile(child.pid);
    return this.live === live ? live : undefined;
  }

  private onLine(live: Live, line: string): void {
    if (!line.trim()) return;
    let msg: { id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
    try {
      msg = JSON.parse(line);
    } catch {
      this.log('memory: shim wrote a non-JSON line, killing');
      return this.crashed(live);
    }
    const done = typeof msg.id === 'number' ? live.waiting.get(msg.id) : undefined;
    if (!done) return;
    live.waiting.delete(msg.id as number);
    if (msg.error) done({ ok: false, code: String(msg.error.code ?? 'internal'), message: String(msg.error.message ?? '') });
    else done({ ok: true, result: (msg.result ?? {}) as Record<string, unknown> });
  }

  /** 超时或乱回：杀掉，exit 那边记一次崩。 */
  private crashed(live: Live): void {
    live.child.kill('SIGKILL');
  }

  private recentCrashes(): number[] {
    const since = this.now() - this.limits.crashWindowMs;
    this.crashes = this.crashes.filter((t) => t > since);
    return this.crashes;
  }

  private recordCrash(): void {
    this.crashes.push(this.now());
    const n = this.recentCrashes().length;
    if (n >= this.limits.crashMax) {
      this.stopped = true;
      this.log(`memory: ${n} crashes in window, stopped until retry`);
      return;
    }
    this.backoffUntil = this.now() + Math.min(1000 * 2 ** (n - 1), this.limits.backoffMaxMs);
  }

  private queueClose(): Promise<void> {
    const run = this.queue.then(() => this.close());
    this.queue = run.catch(() => {});
    return run;
  }

  /** 正常关：关掉 stdin，垫片读到结束自己退；等不到就杀。 */
  private async close(): Promise<void> {
    clearTimeout(this.idleTimer);
    const live = this.live;
    if (!live) return;
    live.closing = true;
    const exited = new Promise<void>((resolve) => live.child.once('exit', () => resolve()));
    live.child.stdin?.end();
    const timer = setTimeout(() => live.child.kill('SIGKILL'), this.limits.closeWaitMs);
    await exited;
    clearTimeout(timer);
    rmSync(join(this.options.root, PID_FILE), { force: true });
  }

  /** 换了 octop-memory 版本：起之前先备份记忆库；备份失败不起（新版本可能改库），停用等他点「重试」。 */
  private backedUp(version: string): boolean {
    try {
      const made = backupOnVersionChange(this.options.root, version, this.now());
      if (made) this.log(`memory: backed up before version change (${made})`);
      return true;
    } catch (error) {
      this.log(`memory: backup before version change failed (${(error as Error).name})`);
      this.stopped = true;
      return false;
    }
  }

  backups(project: string): { at: string; deleteAt: string }[] {
    return memoryBackups(this.options.root)
      .filter((b) => b.projects.includes(project))
      .map(({ at, deleteAt }) => ({ at, deleteAt }));
  }

  dropBackups(project: string): void {
    dropProjectBackups(this.options.root, project);
  }

  private async writePidFile(pid: number): Promise<void> {
    const list = await this.processes.list();
    const me = list.ok ? list.processes.find((p) => p.pid === pid) : undefined;
    if (!me?.startedAt) return this.log('memory: could not read shim start time, pid file not written');
    writeFileSync(join(this.options.root, PID_FILE), JSON.stringify({ pid, startedAt: me.startedAt, name: me.name }));
  }

  /** 上次没关干净（PalDock 崩了）留下的垫片：PID、创建时间、进程名都对得上才杀。 */
  private async killLeftover(): Promise<void> {
    const file = join(this.options.root, PID_FILE);
    if (!existsSync(file)) return;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown; startedAt?: unknown; name?: unknown };
      if (typeof saved.pid === 'number' && typeof saved.startedAt === 'string' && typeof saved.name === 'string') {
        const list = await this.processes.list();
        const same = list.ok ? findSame({ pid: saved.pid, startedAt: saved.startedAt }, list.processes) : undefined;
        if (same && same.name === saved.name) {
          this.log(`memory: killing leftover shim pid=${same.pid}`);
          await this.processes.kill(same.pid);
        }
      }
    } catch {
      // 文件坏了：当没有
    }
    rmSync(file, { force: true });
  }
}
