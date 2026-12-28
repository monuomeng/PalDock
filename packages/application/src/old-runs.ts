import { uptime } from 'node:os';
import { CodedError, type InterruptedExecutors, type OldRunLock, type OldRunView, type PersistentEvent, type RunExitTree, type RunRecord, type StorePort } from '@paldock/contracts';
import { ancestorsOf, describe, findLeftBehind, isInsideReal, LOCK_BEAT_MS, withDescendants, workingDirs, type ProcessInfo } from '@paldock/platform';
import { realProcessOps, verifyAndKill, type ProcessOps } from './exit-check.js';
import { runPolicy } from './project-policy.js';
import { nodeTitle } from './task-graph-scheduler.js';

/** 叫停以后核实不了退出的，核实时知道的那些。 */
export interface StillThere {
  /** 叫停时开始列进程的时刻（ISO）；没列过为 null。 */
  seenAt: string | null;
  /** 追踪到的进程，已经退了的也给（它们起的还能顺着父进程号认出来）。 */
  members: RunExitTree['members'];
  /** 执行器主进程已经退了。 */
  mainExited: boolean;
}

export interface OldRunsDeps {
  store: StorePort;
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
  /** 列进程、结束单个进程（测试替换）；缺省用 platform 的实现。 */
  processes?: ProcessOps;
  /** 解开以后：续做、推一下排着的。 */
  onReleased?: (runId: string, resume: boolean) => void;
  /** 在排队、等这一把锁的（哪个任务、任务或步骤的名字）。 */
  waiting?: (lock: OldRunLock) => { taskId: string; name: string }[];
  bootAt?: () => number;
  windows?: boolean;
  workingDirs?: typeof workingDirs;
  pollMs?: number;
}

/** 隔这么久看一眼：进程号还在不在（便宜）；都在的话隔 RELIST_MS 才重新列一次进程。 */
const POLL_MS = 10_000;
const RELIST_MS = 30_000;
/** 刚开机时列一次进程可能要好几秒。 */
const LIST_MS = 15_000;
/** 上一个服务最后一次说「还在」以后，它可能又活了一小会儿。 */
const BEAT_SLACK_MS = 30_000;
/**
 * 认「是它起的」时只多算到下一次本该说「还在」的时候：根进程一没，它的进程号就可能给别人，算多了会把别人的程序当成它的。
 * 这一段到上面那 30 秒之间起的，算说不清。
 */
const ROOT_SLACK_MS = LOCK_BEAT_MS + 2_000;

/** 上一个服务最后一次说「还在」是什么时候（毫秒，不知道为 null）：被打断的执行器最晚活到什么时候按它算，和中断一起记下。 */
export const lastSeen = (beat: number | null): Required<Pick<InterruptedExecutors, 'until' | 'rootSeenAt'>> =>
  beat === null ? { until: null, rootSeenAt: null } : { until: new Date(beat + BEAT_SLACK_MS).toISOString(), rootSeenAt: new Date(beat + ROOT_SLACK_MS).toISOString() };

const shown = ({ known: _, ...lock }: OldRunLock): string => JSON.stringify(lock);

/** 锁着目录的原因，排队、提卡片时照着说。 */
export const oldRunText = (lock: OldRunLock): string => {
  if (lock.state === 'checking') return '正在核实上次的执行器退了没有';
  const what = lock.processes.length > 0 ? `：${describe(lock.processes)}` : lock.why ? `：${lock.why}` : '';
  return lock.state === 'alive' ? `上次的执行器或它跑的命令还在${what}` : `说不清上次的执行器和它跑的命令退了没有${what}`;
};

/**
 * 上次没有正常退出时，被打断的执行器、它跑的命令可能还在写（P6-03；2026-12-24 Willem 定：确认不了就不续做，
 * 别的写入任务也不接手那个目录，认不出是谁的进程不自动结束）。
 *
 * 中断写进库的同一步就把每个被打断的运行记成没核实（interruptActiveWork），启动时照着锁上，再列进程核实：都没了就解开；还在、说不清就一直锁着，
 * 每隔一会儿再看，它自己结束了就解开。锁记在库里，再重启也还在。这里从不自动结束进程，只有他点了才做。
 *
 * 只读的（开工会、答复轮、只读的对话）也核实，没退干净它那一步不接着跑；它不写东西，不锁目录。
 * 平时叫停的，从叫停到核实完目录先锁着，核实不了就接着锁，和上面一样看着；叫停过的解开以后不自动续做。
 */
export class OldRuns {
  private readonly locks = new Map<string, OldRunLock>();
  private readonly ops: ProcessOps;
  private readonly windows: boolean;
  private listedAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private checking: Promise<void> | undefined;
  /** 叫停了、监管器还在等它退出的：由它核实，这里先不看。 */
  private readonly settling = new Set<string>();
  /** 还没核实完，他就在那个对话里又发了话的。 */
  private readonly spoken = new Set<string>();
  /** 说不清、按他新发的话接着做了的对话：回他的第一条前面带一行说明。 */
  private readonly wentOn = new Set<string>();
  private stopped = false;

  constructor(private readonly deps: OldRunsDeps) {
    this.ops = deps.processes ?? realProcessOps;
    this.windows = deps.windows ?? process.platform === 'win32';
  }

  /**
   * 服务中断完上次没做完的以后马上调（同步）：库里记着没核实的都先锁上，核实完再说。只看库里的，不管是这次还是以前中断的。
   * 还没看过会不会写的，这时看。
   */
  begin(): void {
    const { store } = this.deps;
    for (const { runId, lock } of store.runs.oldLocks()) {
      const run = store.runs.getRun(runId);
      const writes = lock.writes ?? (run && this.placeOf(run)?.writes) ?? true;
      const checked: OldRunLock = { ...lock, writes, state: 'checking' };
      this.locks.set(runId, checked);
      if (lock.writes === null) store.runs.setOldLock(runId, checked);
    }
  }

  /** 叫停了一个会写东西的：从现在到核实完，它的目录先锁着。只读的不锁，他再说话照样开新的一轮。 */
  hold(runId: string): void {
    const run = this.deps.store.runs.getRun(runId);
    const place = run && this.placeOf(run);
    if (!place?.writes || this.locks.has(runId)) return;
    this.settling.add(runId);
    this.lock(runId, { ...place, stopped: true, resume: false, until: null, rootSeenAt: null });
  }

  /** 叫停的核实完了：都退了（left 为 null）就解开；核实不了的接着锁，和重启以后的一样看着。 */
  settle(runId: string, left: StillThere | null): void {
    const lock = this.locks.get(runId);
    if (!this.settling.delete(runId) || !lock) return;
    if (!left) return this.release(runId, '都退出了');
    const { seenAt, members, mainExited } = left;
    const pid = this.deps.store.runs.getRun(runId)?.pid;
    this.lock(runId, {
      ...lock,
      until: mainExited ? new Date(Date.now() + BEAT_SLACK_MS).toISOString() : null,
      known: seenAt === null ? [] : members.map((m) => ({ ...m, seenAt })),
      rootSeenAt: members.some((m) => m.pid === pid) ? seenAt : null,
    });
    // 正在列的那一次没带上它：等列完再列一次
    void (this.checking ?? Promise.resolve()).then(() => this.check()).catch((error: Error) => this.deps.log(`old runs check failed: ${error.message}`));
  }

  /** 只读的对话说不清退了没有时，他在里面又发了话：算他同意，接着做。认得出还在的照样等。 */
  onEvents(events: readonly PersistentEvent[]): void {
    if (this.locks.size === 0) return;
    for (const e of events) {
      // 外部 MCP 客户端发来的不是他说的
      if (e.type !== 'message.created' || e.payload.role !== 'user' || this.deps.store.messages.get(Number(e.aggregateId))?.source) continue;
      for (const [runId, lock] of [...this.locks]) {
        if (lock.writes || this.deps.store.runs.getRun(runId)?.sessionId !== e.payload.sessionId) continue;
        if (lock.state === 'checking') this.spoken.add(runId);
        else if (lock.state === 'unclear') this.goOn(runId, lock);
      }
    }
  }

  private goOn(runId: string, lock: OldRunLock): void {
    this.deps.store.audit.append(`run:${runId}`, 'old_run.go_on', runId, oldRunText(lock));
    const sessionId = this.deps.store.runs.getRun(runId)?.sessionId;
    if (sessionId) this.wentOn.add(sessionId);
    this.release(runId, '你又发了话，接着做');
  }

  /** 这个对话是说不清上次退了没有、按他新发的话接着做的：回他时要先说的那一行；只给一次。 */
  goOnNote(sessionId: string): string | undefined {
    return this.wentOn.delete(sessionId) ? '说不清上次那一轮的执行器退了没有；你又发了话，就按你新发的接着做了。' : undefined;
  }

  private lock(runId: string, lock: Omit<OldRunLock, 'state' | 'since' | 'processes' | 'known' | 'why'> & Partial<OldRunLock>): void {
    const full: OldRunLock = { since: new Date().toISOString(), known: [], ...lock, state: 'checking', processes: [], why: null };
    this.locks.set(runId, full);
    this.deps.store.runs.setOldLock(runId, full);
  }

  /** 要在这里核实的：叫停了、监管器还在等的先不算。 */
  private pending(): [string, OldRunLock][] {
    return [...this.locks].filter(([runId]) => !this.settling.has(runId));
  }

  /** 列一次进程，把每把锁核实一遍；同时只跑一次。 */
  check(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.checking ??= this.checkAll().finally(() => (this.checking = undefined));
    return this.checking;
  }

  /** 没核实清楚的，隔一会儿看一眼。 */
  watch(): void {
    this.timer ??= setInterval(() => {
      const all = this.pending().map(([, lock]) => lock);
      if (all.length === 0) return;
      const quiet = all.every((l) => l.state !== 'checking' && l.processes.length > 0 && l.processes.every((p) => this.ops.exists(p.pid)));
      if (quiet && Date.now() - this.listedAt < RELIST_MS) return;
      void this.check().catch((error: Error) => this.deps.log(`old runs check failed: ${error.message}`));
    }, this.deps.pollMs ?? POLL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    await this.checking?.catch(() => {});
  }

  /** 要在这个目录里写时，被谁锁着：同一个目录，或者一个在另一个里面。 */
  lockOn(dir: string): OldRunLock | undefined {
    for (const lock of this.locks.values()) if (lock.writes && (isInsideReal(lock.dir, dir) || isInsideReal(dir, lock.dir))) return lock;
    return undefined;
  }

  /** 这一步自己上次的执行器还没退干净：不管只读还是要写，都不再开一轮。 */
  lockOfStep(subtaskId: string): OldRunLock | undefined {
    for (const [runId, lock] of this.locks) if (this.deps.store.runs.getRun(runId)?.subtaskId === subtaskId) return lock;
    return undefined;
  }

  /** 锁着的目录，只读的也算：它还在里面，工作树删不得。 */
  dirs(): string[] {
    return [...this.locks.values()].map((l) => l.dir);
  }

  get(runId: string): OldRunLock | undefined {
    return this.locks.get(runId);
  }

  /** 核实过、还锁着的；taskId 只要和这个任务有关的（它自己的，或者它的步骤在等的）。 */
  list(taskId?: string): OldRunView[] {
    const { store } = this.deps;
    return [...this.locks].flatMap(([runId, lock]) => {
      const run = store.runs.getRun(runId);
      const subtask = run && store.tasks.getSubtask(run.subtaskId);
      const task = subtask && store.tasks.getTask(subtask.taskId);
      if (!task || lock.state === 'checking') return [];
      const waiting = this.deps.waiting?.(lock) ?? [];
      if (taskId && task.id !== taskId && !waiting.some((w) => w.taskId === taskId)) return [];
      const title = subtask.planId ? `${task.title} · ${nodeTitle(store, subtask)}` : task.title;
      const processes = lock.processes.map(({ pid, name, startedAt }) => ({ pid, name, startedAt }));
      const { state, dir, writes, stopped, resume, since, why } = lock;
      return [{ runId, taskId: task.id, title, talk: !writes && task.kind === 'conversation', state, dir, writes, stopped, resume, since, processes, why, waiting: waiting.map((w) => w.name) }];
    });
  }

  /**
   * 他点了「结束它们」：只结束认得出是它的。重新列一遍，进程号和创建时间都对得上才结束，从叶子到根一个一个来。
   * 返回结束以后还剩什么（没有为 null，那时已经解开）。
   */
  async end(runId: string): Promise<{ left: string | null }> {
    await this.check();
    const lock = this.locks.get(runId);
    if (!lock) return { left: null };
    if (lock.state !== 'alive') throw new CodedError('conflict', '这几个进程认不出是不是它的，不替你结束。请自己看一眼，确认没有在跑再点「我看过了，没有在跑」');
    this.deps.store.audit.append(`run:${runId}`, 'old_run.end', runId, describe(lock.processes, 20));
    await verifyAndKill(this.ops, { members: lock.processes, gaps: [] }, { deadline: 0, pollMs: 300, rounds: 2, roundWaitMs: 3_000 });
    await this.check();
    const now = this.locks.get(runId);
    return { left: now ? oldRunText(now) : null };
  }

  /** 他看过了，说没有在跑：解开。只在说不清时给；认得出还在的不能这么说。不结束任何进程。 */
  async clear(runId: string): Promise<void> {
    await this.check();
    const lock = this.locks.get(runId);
    if (!lock) return;
    if (lock.state !== 'unclear') throw new CodedError('conflict', `${oldRunText(lock)}。等它结束，或者点「结束它们」`);
    this.deps.store.audit.append(`run:${runId}`, 'old_run.clear', runId, oldRunText(lock));
    this.release(runId, '你看过了，说没有在跑');
  }

  private async checkAll(): Promise<void> {
    if (this.pending().length === 0) return;
    // 列的过程中退出的也可能在单子上：按开始列的时刻算「看见它活着」
    const seenAt = new Date().toISOString();
    const list = await this.ops.list(LIST_MS);
    this.listedAt = Date.now();
    if (!list.ok) {
      for (const [runId, lock] of this.pending()) this.update(runId, { ...lock, state: 'unclear', processes: [], why: `列不出进程（${list.detail}）` });
      return;
    }
    const above = ancestorsOf(process.pid, list.processes);
    const ours = this.ours(list.processes, above);
    for (const [runId, lock] of this.pending()) {
      const run = this.deps.store.runs.getRun(runId);
      if (!run) {
        this.locks.delete(runId);
        continue;
      }
      const found = await findLeftBehind(
        { root: { pid: run.pid, startedAt: run.rootStartedAt, seenAt: lock.rootSeenAt }, known: lock.known, from: run.startedAt, until: lock.until, dir: lock.dir },
        { processes: list.processes, ours, above, bootAt: (this.deps.bootAt ?? (() => Date.now() - uptime() * 1000))(), windows: this.windows, workingDirs: this.deps.workingDirs ?? workingDirs },
      );
      // 核实的这一会儿他点了「我看过了」
      if (!this.locks.has(runId)) continue;
      if (found.state === 'gone') this.release(runId, '都退出了');
      // 它还在就还可能起新的进程，以后来路不明的也要算进来
      else {
        const alive = found.state === 'alive';
        // 说不清的那几个不能当成它的，下次也不从它们往下找
        this.update(runId, { ...lock, state: found.state, processes: found.processes, known: alive ? found.processes.map((p) => ({ ...p, seenAt })) : [], why: found.why ?? null, until: alive ? null : lock.until });
      }
    }
  }

  /** PalDock 自己和父辈、它带起来的，还有托管着的进程：不是上次的执行器留下的。 */
  private ours(processes: readonly ProcessInfo[], above: ReadonlySet<number>): Set<number> {
    const hosted = this.deps.store.processes.active().flatMap((p) => [p.pid, p.childPid].filter((pid) => pid !== null));
    return new Set([...above, ...withDescendants([process.pid, ...hosted], processes)]);
  }

  private update(runId: string, lock: OldRunLock): void {
    const before = this.locks.get(runId);
    this.locks.set(runId, lock);
    if (lock.state === 'unclear' && this.spoken.delete(runId)) return this.goOn(runId, lock);
    // 只是又看见它活着一次：记在内存里就行，不写库、不发事件（重启后按旧的时刻算，只会少认，不会多认）
    if (before && shown(before) === shown(lock)) return;
    const text = oldRunText(lock);
    this.deps.log(`old run ${runId}: ${lock.state}, ${describe(lock.processes, 20) || lock.why}`);
    this.deps.publish(this.deps.store.runs.setOldLock(runId, lock, text));
  }

  private release(runId: string, reason: string): void {
    const lock = this.locks.get(runId);
    this.locks.delete(runId);
    this.spoken.delete(runId);
    this.deps.publish(this.deps.store.runs.setOldLock(runId, null, reason));
    this.deps.onReleased?.(runId, lock?.resume ?? false);
  }

  /**
   * 这次运行干活的目录（起执行器时记下的那个）、会不会写。没记下就是还没起执行器，没有要核实的。
   * 只读的是开工会、答复轮、只读的协调助手。
   */
  private placeOf(run: RunRecord): Pick<OldRunLock, 'dir' | 'writes'> | null {
    const { store } = this.deps;
    const subtask = store.tasks.getSubtask(run.subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    const launch = store.launches.get(run.id);
    if (!task || (run.pid === null && !launch)) return null;
    const readOnly = run.purpose === 'kickoff' || run.purpose === 'reply' || (task.kind === 'conversation' && run.purpose === 'work' && runPolicy(store, task, subtask.role, 'conversation').isolation === 'readonly');
    const dir = launch?.cwd ?? subtask.worktreePath ?? store.tasks.getWorkspace(task.workspaceId)?.rootPath;
    return dir ? { dir, writes: !readOnly } : null;
  }
}
