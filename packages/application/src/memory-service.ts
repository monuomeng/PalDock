import { createHash, randomUUID } from 'node:crypto';
import { CodedError, UpstreamMemory, type MemoryPage, type MemoryPageItem, type MemoryCandidateRecord, type MemoryToolArgs, type MemoryChannel, type MemoryEnginePort, type MemoryEngineReply, type MemoryItemRecord, type MemoryKind, type MemoryOpRecord, type MemorySource, type MessageRecord, type RecoveredMemory, type PersistentEvent, type StorePort } from '@paldock/contracts';
import { HOST_SOURCE } from './stop-service.js';
import { waitAtMost } from './util.js';
import { asksToForget, localDate, MEMORY_KIND_TEXT, memoryBackground, NOT_VERBATIM_CANDIDATE, NOT_VERBATIM_REFUSED, notAskedToForget, notVerbatimEdit, oneForgetPerRound, ownClauses, recordedDay, type LayerMemory, APPROVAL_WORDS, CANDIDATE_REFUSED, NOTIFY_WORDS, runMachine, looksSecret, MEMORY_PROJECT_REFUSED, MEMORY_RECALL_LIMIT, memoryKindOf, memoryProjectOk, memoryText, MEMORY_SECRET_RECEIPT } from '@paldock/domain';

/**
 * 项目记忆（P5-12 M1，设计 /mnt/project-files/p5/p5-12-m1-design.md，监督审 V1–V26）。
 * - 写（记住、改口、忘掉）先进 PalDock 自己的队列（同一个事务记条目、墓碑），再按 seq 一步步交给垫片；
 *   每步带 op_id，垫片同一个事务记下做过的，重放直接回上次的结果；墓碑里的记忆，写入一律不做（两层挡旧内容回来）。
 * - 离线时的改口一步步照做，不合并；唯一的例外：忘掉时这几条还没写进去的记住 / 改口直接作废（监督审）。
 * - 查之前等这个项目的队列走完；查回来的只认 PalDock 这边是「当前」的（显示信息从 memory_items 来，V9）。
 * - 审计只记编号和结果，不记正文（V14）。
 */
export interface MemoryDeps {
  store: StorePort;
  engine: MemoryEnginePort;
  publish(events: PersistentEvent[]): void;
  now?: () => Date;
  log?: (message: string) => void;
  /** 晚于 since 的手动备份里有没有这个项目的记忆。 */
  manualBackup?: (workspaceId: string, since: string) => boolean;
}

export interface MemoryOrigin {
  source: MemorySource;
  channel?: MemoryChannel | null;
  sessionId?: string | null;
  sourceMessageId?: number | null;
  sourceRunId?: string | null;
}

export interface RecalledMemory {
  id: string;
  text: string;
  kind: MemoryKind;
  createdAt: string;
  source: MemorySource;
  channel: MemoryChannel | null;
}

export interface ListedMemory extends RecalledMemory {
  status: MemoryItemRecord['status'];
  supersedes: string | null;
}

/** 用不了的明白话（工具、页面、项目记忆那一层共用）。 */
export const MEMORY_UNREADABLE = '项目记忆这会儿读不到';
/** 记忆进程是好的，走队列、和记忆文件对的时候自己出了错：说清楚不是没有，也不是记忆进程不在。原话在服务日志里。 */
export const MEMORY_FAULT = '项目记忆暂时用不了：把排着的写入做完、和记忆文件对的时候出了错，过一会儿会再试，原因记在服务日志里';
/** 协调助手那一轮、成员开工前等记忆最多等多久（监督审 f4387e6 R3）：到点不带记忆先走，下一轮再补。真包冷启动的数等 [memrt] 量。 */
export const MEMORY_WAIT_MS = 5_000;
export const MEMORY_LATE = `项目记忆 ${MEMORY_WAIT_MS / 1000} 秒内没读出来，这一轮先不带`;

/** 退出时等手上那一步最多多久：垫片自己 5 秒不退就杀，这里多给一点。 */
const MEMORY_STOP_MS = 10_000;
/** 项目页新增、确认候选时，当前已经有一样的一条。 */
const ALREADY_KEPT = '这条已经记着了。';
/** 垫片回的一条里的编号；没有回 undefined。 */
const upstreamId = (item: { mem_id?: unknown } | null): string | undefined => (typeof item?.mem_id === 'string' && item.mem_id ? item.mem_id : undefined);
/** 清理后正文的摘要（同一句再说一遍时在本地库查；反推不出正文）。 */
const textHash = (text: string): string => createHash('sha256').update(text).digest('hex');
const CLEAR_UNAVAILABLE = '项目记忆这会儿用不了';
const PERSONAL_REFUSED = '个人空间不建项目记忆，要记进项目就到那个项目的对话里说。';
/** 垫片这边的毛病（不是这一步本身的错）：留在队列里，下次再试。 */
const TRANSIENT = new Set(['unavailable', 'timeout', 'crashed']);
/** 同一步真的发给垫片、又超时或让它崩了这么多次：问过垫片是好的、再试一次还不成就跳过这一步，不让它一直挡着后面的。 */
const OP_TRIES = 3;
const CLEARING = '正在清掉这个项目的记忆，等清完再用';
/** 忘掉、重建可能要读写整个库文件。 */
const FORGET_MS = 120_000;
const DAY_MS = 86_400_000;
/** 一个项目最多几条（设计 Q8 补）。 */
const ITEMS_MAX = 2000;
const CHANNEL_TEXT: Record<MemoryChannel, string> = { desk: '桌面', feishu: '飞书', telegram: 'Telegram' };

/** 一轮最多记几条候选、没回的留几天、原话至少几个字（和偏好一样，监督审 V17 / V18）。 */
const CANDIDATES_PER_ROUND = 5;
const CANDIDATE_DAYS = 7;
const QUOTE_MIN = 4;
/** 直接记成正式的要的明确说法（触发这一轮的那条消息里得有）。 */
const EXPLICIT = /记住|记一下|记下|以后|别再|不要再|每次都/;
const PREFERENCE_KIND = '称呼、汇报、通知、审批、权限这类是偏好，用 pref_save';
const PAGE = '项目页「记忆」';
const NOT_OWN_ROUND = '只有用户这一轮亲口说了才改；请他在项目页「记忆」里改，或直接说';

/** 主对话那一轮（网关按 Run 身份给，和偏好工具同一个判法）。 */
export interface MemoryRound {
  runId: string;
  sessionId: string;
  workspaceId: string;
  ownWords: MessageRecord | undefined;
  onlyPaldockTools: boolean;
}

const memId = () => `mem_${randomUUID()}`;
const opId = () => `op_${randomUUID()}`;

export class MemoryService {
  private readonly now: () => Date;
  /** 每个项目正在走的队列（同一个项目一次只走一条）。 */
  private readonly draining = new Map<string, Promise<boolean>>();
  /** 正在交给垫片的那一步：忘掉时先不作废它（可能已经写进去了）。 */
  private readonly inFlight = new Map<string, number>();
  /**
   * 忘掉时正在交给垫片的写入（监督 12-22）：写成了由后面那步忘掉去真删；垫片明确没写（用不了）就作废；
   * 结果不知道（超时被杀、进程崩）按可能写进去了处理：不再重写，后面那步忘掉一定到垫片，以垫片列出来的为准。
   */
  private readonly dropIfUnwritten = new Set<number>();
  /** 恢复之前排着、没有写的（每个项目几条）：队列走完时说一句。 */
  private readonly notWritten = new Map<string, number>();
  /** 问过垫片是好的、只剩最后一次的那几步（重启后没有了，多试一次）。 */
  private readonly lastTry = new Set<number>();
  /** 从备份恢复以后还没和记忆文件对过的项目（第一次用到时从库里读）：对完之前不查、不列、不写。 */
  private toCheck?: Set<string>;
  /** 正在清掉记忆的项目：队列停着，不收新的写入。 */
  private readonly clearing = new Map<string, Promise<{ count: number } | { unavailable: string }>>();
  private lastUncleanRetry = 0;
  /** 每个项目当前记忆的正文（给协调助手那一层；变了就作废，用到时再从垫片列）：'unavailable' = 读不到。 */
  private readonly layerCache = new Map<string, { at: number; items: LayerMemory[] | 'unavailable' }>();
  private readonly warming = new Map<string, Promise<void>>();
  /** 项目页上次读到的（记忆进程停了时照常列出来，按钮灰掉）。 */
  private readonly lastPage = new Map<string, MemoryPageItem[]>();
  /** 回执说了「记下要忘了」的：清干净以后补一句「忘掉了」（按 op_id；服务重启就不补了，项目页看得见）。 */
  private readonly owedReceipts = new Map<string, { sessionId: string; what: string; backupNote: string }>();
  /** 每个对话最近一次用工具忘掉东西的是哪一轮（一轮只忘一条，独立审查第 3 条）。 */
  private readonly forgotIn = new Map<string, string>();
  /** 服务在退出：队列不再往下走，不再碰库（监督审 a52341c 第七节）。 */
  private stopping = false;

  constructor(private readonly deps: MemoryDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get store() {
    return this.deps.store;
  }

  /** 发事件；记忆变了的项目，那一层的缓存作废。 */
  private publish(events: PersistentEvent[]): void {
    for (const e of events) if (e.type === 'memory.changed' && !e.payload.candidate) this.layerCache.delete(e.payload.workspaceId);
    this.deps.publish(events);
  }

  /** 这个项目能不能用记忆；不能的话给一句明白话（不是报错）。 */
  unavailableReason(workspaceId: string): string | null {
    return this.blocked(workspaceId)?.text ?? null;
  }

  /** 给不给助手记忆工具：只有暂时的毛病（记忆进程停用，写照样排队）还给；个人空间、旧编号、这台电脑用不了就不给。 */
  offersTools(workspaceId: string): boolean {
    const blocked = this.blocked(workspaceId);
    return !blocked || blocked.transient;
  }

  private blocked(workspaceId: string): { text: string; transient: boolean } | null {
    const workspace = this.store.tasks.getWorkspace(workspaceId);
    if (!workspace) return { text: '项目已经不在了', transient: false };
    if (workspace.kind === 'personal') return { text: PERSONAL_REFUSED, transient: false };
    if (!memoryProjectOk(workspaceId)) return { text: MEMORY_PROJECT_REFUSED, transient: false };
    if (this.clearing.has(workspaceId)) return { text: CLEARING, transient: false };
    const state = this.deps.engine.state();
    if (state.state === 'unavailable') return { text: state.reason === 'unsupported_platform' ? '这一版 macOS 上没有项目记忆' : '这台电脑上的记忆组件不全，项目记忆用不了', transient: false };
    if (state.state === 'stopped') return { text: '记忆进程连着出错，已经停用；到项目页「记忆」里点重试', transient: true };
    return null;
  }

  // ---- 写 ----

  remember(workspaceId: string, raw: string, origin: MemoryOrigin, kind?: MemoryKind): { id: string; text: string; kind: MemoryKind } {
    const text = this.writable(workspaceId, raw);
    const record = this.enqueue(workspaceId, { op: 'remember', text, kind: kind ?? memoryKindOf(text) }, origin);
    return { id: record.id, text, kind: record.kind };
  }

  /**
   * 同一句再说一遍（监督审 3ca86f1 / 7ce5ae2）：这个项目里生效或排队、没标忘掉、正文一字不差的那条（按正文摘要在本地库同步查，不问垫片）。
   */
  private sameCurrent(workspaceId: string, text: string): string | undefined {
    return this.store.memory.currentByText(workspaceId, textHash(text));
  }

  /** 改口：新的一条顶掉旧的（旧的成历史，页面上看得见）。旧的得是这个项目当前的（或还在队列里的）。 */
  correct(workspaceId: string, oldId: string, raw: string, origin: MemoryOrigin, kind?: MemoryKind): { id: string; text: string; kind: MemoryKind; supersedes: string } {
    const old = this.ownItem(workspaceId, oldId);
    if (old.status !== 'active' && old.status !== 'pending') throw new CodedError('bad_request', '那条已经不是当前的了，改当前那条');
    const text = this.writable(workspaceId, raw);
    const record = this.enqueue(workspaceId, { op: 'correct', text, kind: kind ?? old.kind, oldMemoryId: oldId }, origin);
    return { id: record.id, text, kind: record.kind, supersedes: oldId };
  }

  /** 忘掉几条（当前的、历史版本都行，V19）。从这一刻起不显示、不给助手；真删在队列里做。 */
  /** backupNote：备份里还有这几条时，回执末尾加的那句（V20）；没有是空串。 */
  forget(workspaceId: string, ids: readonly string[], actor: 'user' | 'assistant'): { count: number; opId: string; backupNote: string } {
    const blocked = this.blocked(workspaceId);
    if (blocked && !blocked.transient) throw new CodedError('bad_request', blocked.text);
    const unique = [...new Set(ids)];
    if (unique.length === 0 || unique.length > 50) throw new CodedError('bad_request', '一次忘 1 到 50 条');
    unique.forEach((id) => this.ownItem(workspaceId, id));
    const backupNote = this.backupNote(workspaceId, unique);
    const events = this.dropUnwritten(workspaceId, unique);
    const op = opId();
    events.push(...this.store.memory.enqueueForget(workspaceId, op, unique));
    this.publish(events);
    unique.forEach((id) => this.store.audit.append(actor, 'memory.forget', id, 'queued'));
    this.drainLater(workspaceId);
    return { count: unique.length, opId: op, backupNote };
  }

  /** 晚于这几条里最早那条记下的备份还在：换版本时留的写哪天自动清掉（V20），他手动做的写要自己删。 */
  private backupNote(workspaceId: string, ids: readonly string[]): string {
    // 恢复时补回来的不知道原来哪天记的：哪份备份里都可能有
    const items = ids.map((id) => this.store.memory.getItem(id)).filter((item) => item !== undefined);
    const since = items.map((item) => (item.source === 'recovered' ? new Date(0).toISOString() : item.createdAt)).sort()[0];
    if (!since) return '';
    const manual = this.deps.manualBackup?.(workspaceId, since) ? '你手动做的备份里也有，要清就删那份备份。' : '';
    const later = this.deps.engine.backups(workspaceId).filter((b) => b.at > since);
    if (!later.length) return manual;
    const last = new Date(later.map((b) => b.deleteAt).sort().at(-1)!);
    return `换版本时留的记忆库备份里还有，${last.getMonth() + 1} 月 ${last.getDate()} 日自动清掉。${manual}`;
  }

  // ---- 读 ----

  /** 按字面查（不是语义检索）：等队列走完再查，只回 PalDock 这边当前的。 */
  async recall(workspaceId: string, query: string, limit = MEMORY_RECALL_LIMIT): Promise<{ items: RecalledMemory[] } | { unavailable: string } | { tooShort: true }> {
    const reason = this.unavailableReason(workspaceId);
    if (reason) return { unavailable: reason };
    if (!this.unchecked().has(workspaceId) && !this.store.memory.hasActive(workspaceId) && this.store.memory.pendingOps(workspaceId).length === 0) return { items: [] };
    const late = await this.settled(workspaceId);
    if (late) return { unavailable: late };
    // 筛几个共有词只在垫片里定（默认至少 1 个，监督审 f4387e6 D3），这里不传
    const reply = await this.deps.engine.call('recall', { project: workspaceId, query, limit });
    if (!reply.ok) return reply.code === 'too_short' ? { tooShort: true } : { unavailable: MEMORY_UNREADABLE };
    const hits = (reply.result.items as { mem_id: string; text: string }[]) ?? [];
    return { items: hits.flatMap((hit) => this.shown(hit.mem_id, hit.text, ['active'])) };
  }

  /** 项目页：全部（当前、历史、还在队列里的），新的在前；忘掉了的不列。正文从垫片来，还没写进去的从队列来。 */
  async list(workspaceId: string): Promise<{ items: ListedMemory[] } | { unavailable: string }> {
    const reason = this.unavailableReason(workspaceId);
    if (reason) return { unavailable: reason };
    const late = this.unchecked().has(workspaceId) && (await this.settled(workspaceId));
    if (late) return { unavailable: late };
    const rows = this.store.memory.itemsOf(workspaceId).filter((r) => !this.store.memory.isTombstoned(r.id));
    if (rows.length === 0) return { items: [] };
    const queued = new Map(this.store.memory.pendingOps(workspaceId).flatMap((op) => (op.payload && op.payload.op !== 'forget' && !op.payload.held ? [[op.memoryId, op.payload.text] as const] : [])));
    const written = rows.some((r) => r.status !== 'pending') ? await this.deps.engine.call('list', { project: workspaceId }) : ({ ok: true, result: { items: [] } } as MemoryEngineReply);
    if (!written.ok) return { unavailable: MEMORY_UNREADABLE };
    const texts = new Map(((written.result.items as { mem_id: string; text: string }[]) ?? []).map((i) => [i.mem_id, i.text]));
    return {
      items: rows.flatMap((r) => {
        const text = texts.get(r.id) ?? queued.get(r.id);
        return text === undefined ? [] : [{ ...this.display(r, text), status: r.status, supersedes: r.supersedes }];
      }),
    };
  }

  // ---- 交给助手的那几段 ----

  /**
   * 协调助手那一层要的当前记忆（同步）：没有当前记忆回 []；缓存里有回缓存；读不到回 'unavailable'；还没读过回 undefined（先 warm）。
   * 读不到的缓存一分钟后作废，好再试。
   */
  layerItems(workspaceId: string): LayerMemory[] | 'unavailable' | undefined {
    if (!this.offersTools(workspaceId) || !this.store.memory.hasActive(workspaceId)) return [];
    const cached = this.layerCache.get(workspaceId);
    if (cached && (cached.items !== 'unavailable' || this.now().getTime() - cached.at < 60_000)) return cached.items;
    return undefined;
  }

  /** 把这个项目的当前记忆读进缓存（读不到也记下）；同一个项目同时只读一次。 */
  warm(workspaceId: string): Promise<void> {
    const running = this.warming.get(workspaceId);
    if (running) return running;
    const run = this.readLayer(workspaceId)
      .then((items) => void this.layerCache.set(workspaceId, { at: this.now().getTime(), items }))
      .finally(() => this.warming.delete(workspaceId));
    this.warming.set(workspaceId, run);
    return run;
  }

  private async readLayer(workspaceId: string): Promise<LayerMemory[] | 'unavailable'> {
    const listed = await this.list(workspaceId).catch(() => ({ unavailable: MEMORY_UNREADABLE }));
    if ('unavailable' in listed) return 'unavailable';
    return listed.items.filter((i) => i.status === 'active').map((i) => ({ id: i.id, kind: i.kind, createdAt: i.createdAt, text: i.text }));
  }

  /**
   * 成员那一轮的项目背景（V12）：按任务目标查（最多 3 条），再补到 800 字。没有当前记忆回 undefined（提示词和原来一样）。
   * 读不到回 unavailable（背景照旧「无」，快照里写原因）。
   */
  async background(workspaceId: string, goal: string): Promise<{ text: string; ids: string[]; query: string } | { unavailable: string } | undefined> {
    if (!this.offersTools(workspaceId) || !this.store.memory.hasActive(workspaceId)) return undefined;
    const query = goal.replace(/\s+/g, ' ').trim().slice(0, 60);
    const found = query ? await this.recall(workspaceId, query, 3) : { items: [] as RecalledMemory[] };
    if ('unavailable' in found) return { unavailable: found.unavailable };
    if (!this.layerItems(workspaceId)) await this.warm(workspaceId);
    const others = this.layerItems(workspaceId);
    if (others === 'unavailable' || others === undefined) return { unavailable: MEMORY_UNREADABLE };
    const hits = 'items' in found ? found.items : [];
    const picked = memoryBackground(hits, others);
    return picked.text ? { ...picked, query } : undefined;
  }

  // ---- 队列 ----

  /** 把这个项目的队列走完；垫片用不了就停下（下次再试），回是否走完了。 */
  drain(workspaceId: string): Promise<boolean> {
    // 正在走：等它走完；它没走完（垫片用不了）再试一次（问的人赶上了上一轮的失败，给他一次新的机会）
    const running = this.draining.get(workspaceId);
    if (running) return running.then(() => this.drain(workspaceId));
    const run = this.drainLoop(workspaceId).finally(() => {
      this.draining.delete(workspaceId);
      const seq = this.inFlight.get(workspaceId);
      if (seq !== undefined) this.dropIfUnwritten.delete(seq);
      this.inFlight.delete(workspaceId);
    });
    this.draining.set(workspaceId, run);
    return run;
  }

  /** 走完队列，回为什么还用不了；走完了回 null。出错记一行、当成用不了，不往外抛。 */
  private async settled(workspaceId: string): Promise<string | null> {
    try {
      return (await this.drain(workspaceId)) ? null : MEMORY_UNREADABLE;
    } catch (error) {
      this.deps.log?.(`memory: drain of ${workspaceId} failed: ${(error as Error).message}`);
      return MEMORY_FAULT;
    }
  }

  /** 后台走队列：不等它。 */
  private drainLater(workspaceId: string): void {
    void this.settled(workspaceId);
  }

  /**
   * 退出时、关库之前：队列停下，等手上那一步做完（最多 ms 毫秒）。没做完的留在队列里，下次启动按同一个 op_id 接着做。
   * 先调这个再停垫片：垫片停了，手上那一步很快回「用不了」，照常落库。
   */
  async stop(ms = MEMORY_STOP_MS): Promise<void> {
    this.stopping = true;
    await waitAtMost(Promise.allSettled([...this.draining.values()]), ms);
  }

  private async drainLoop(workspaceId: string): Promise<boolean> {
    for (;;) {
      if (this.stopping || this.clearing.has(workspaceId)) return false;
      if (this.unchecked().has(workspaceId)) {
        if (!(await this.reconcile(workspaceId))) return false;
        continue;
      }
      const op = this.store.memory.pendingOps(workspaceId)[0];
      if (!op) {
        this.tellNotWritten(workspaceId);
        return true;
      }
      this.inFlight.set(workspaceId, op.seq);
      if (!(await this.apply(op))) return false;
    }
  }

  /** 做一步；垫片暂时用不了回 false（这一步留着）。 */
  private async apply(op: MemoryOpRecord): Promise<boolean> {
    const payload = op.payload;
    if (!payload) return this.finish(op, 'dropped', []);
    if (payload.op !== 'forget' && payload.held) return this.applyHeld(op);
    if (op.attempts >= OP_TRIES) {
      const settled = await this.settle(op, payload);
      if (settled !== 'try') return settled;
    }
    if (payload.op === 'forget') return this.applyForget(op, payload.memoryIds);
    // 墓碑里的：不写（重放旧写入不把旧内容写回来，第二层）
    if (this.store.memory.isTombstoned(op.memoryId)) return this.finish(op, 'dropped', []);
    const item = this.store.memory.getItem(op.memoryId);
    const params = { project: op.workspaceId, op_id: op.opId, mem_id: op.memoryId, text: payload.text, kind: payload.kind, ...(payload.op === 'correct' ? { old_mem_id: payload.oldMemoryId } : {}) };
    const reply = await this.deps.engine.call(payload.op, params);
    if (!reply.ok && TRANSIENT.has(reply.code)) return this.failed(op, reply.code);
    if (!reply.ok) {
      // 垫片拒了（编号冲突、旧的那条不在了）：这条作废，被它顶掉的那条回到当前
      this.deps.log?.(`memory: ${payload.op} refused (${reply.code})`);
      const events = this.store.memory.removeItems([op.memoryId], true);
      if (payload.op === 'correct') events.push(...this.restore(payload.oldMemoryId));
      this.store.audit.append('host', `memory.${payload.op}`, op.memoryId, `refused:${reply.code}`);
      return this.finish(op, 'dropped', events);
    }
    const events = item?.status === 'pending' ? this.store.memory.setStatus(op.memoryId, 'active').events : [];
    return this.finish(op, 'done', events);
  }

  /**
   * 数据从备份恢复过，这一步是备份那时排着的：后来可能写进去了，也可能忘掉了、整个项目清掉了（做过的编号跟着库文件没了）。
   * 垫片里有的算写好；没有的不写，免得把忘掉的写回来。
   */
  private async applyHeld(op: MemoryOpRecord): Promise<boolean> {
    const listed = await this.deps.engine.call('list', { project: op.workspaceId });
    if (!listed.ok) return this.failed(op, 'unavailable');
    const found = (listed.result.items as { mem_id: string; state: string }[]).find((i) => i.mem_id === op.memoryId);
    if (found) return this.finish(op, 'done', this.store.memory.getItem(op.memoryId) ? this.store.memory.setStatus(op.memoryId, found.state === 'current' ? 'active' : 'superseded').events : []);
    this.store.audit.append('host', `memory.${op.op}`, op.memoryId, 'held:not_written');
    const events = [...this.dropped(op), ...this.store.memory.removeItems([op.memoryId], true)];
    this.notWritten.set(op.workspaceId, (this.notWritten.get(op.workspaceId) ?? 0) + 1);
    this.publish(events);
    return true;
  }

  private unchecked(): Set<string> {
    return (this.toCheck ??= new Set(this.store.restores.memoryToCheck()));
  }

  /**
   * 数据从备份恢复过，记忆文件比数据库新（P6-02）：以文件里的为准对一遍，队列里的写入都排在这之后。
   * 文件里有、库里没有的补一行，来源写 recovered；忘掉过的不补，接着清。库里有、文件里没有的去掉，留墓碑。
   * 两边都有的，当前还是历史照文件里的。还排着写入、忘掉的那几条由队列管。读不到就先不对，回 false。
   * 缺编号、正文、状态的认不出来：不补，数出来写在说明卡上，别的照补。
   */
  private async reconcile(workspaceId: string): Promise<boolean> {
    const listed = await this.deps.engine.call('list', { project: workspaceId });
    if (!listed.ok) this.deps.log?.(`memory: reconcile waits (${listed.code})`);
    if (!listed.ok || this.stopping || this.clearing.has(workspaceId)) return false;
    const { memory } = this.store;
    const items = listed.result.items;
    if (!Array.isArray(items)) throw new Error('memory: list returned no items');
    const read = items.map((item: unknown) => UpstreamMemory.safeParse(item).data);
    const found = read.filter((item) => item !== undefined);
    // 读不出来的那几条的编号；编号也没有的是 undefined
    const odd = items.filter((_, n) => read[n] === undefined).map(upstreamId);
    // 备份那时排着的改口（held）多半不会写：被它顶掉的那条照文件里的
    const queued = new Set(memory.pendingOps(workspaceId).flatMap(({ memoryId, payload }) => (payload?.op === 'forget' ? payload.memoryIds : payload?.op === 'correct' && !payload.held ? [memoryId, payload.oldMemoryId] : [memoryId])));
    const rows = new Map(memory.itemsOf(workspaceId).map((r) => [r.id, r]));
    const upstream = new Set([...found.map((i) => i.mem_id), ...odd]);
    // 垫片说停用了的（disabled）分不清是忘到一半的，还是后一版忘掉以后留下的历史：不补，也不当成当前的
    const statusOf = (state: string) => (state === 'current' ? 'active' : 'superseded');
    const missing = found.filter((i) => i.state !== 'disabled' && !rows.has(i.mem_id) && !memory.isTombstoned(i.mem_id)).reverse();
    const unreadable = odd.filter((id) => id === undefined || (!rows.has(id) && !memory.isTombstoned(id))).length;
    // 列满了就可能还有没列出来的，有一条连编号都没有就可能正是它：不能说文件里没有
    const forgotten = memory.uncleanTombstones().filter((t) => t.workspaceId === workspaceId).map((t) => t.memoryId);
    const gone = items.length < ITEMS_MAX && !odd.includes(undefined) ? [...new Set([...rows.keys(), ...forgotten])].filter((id) => !upstream.has(id) && !queued.has(id)) : [];
    const events = this.store.transaction(() => {
      const out = memory.recover(workspaceId, missing.map((i): RecoveredMemory => ({ id: i.mem_id, kind: i.kind, supersedes: i.supersedes, status: statusOf(i.state), textHash: textHash(i.text) })));
      for (const { mem_id: id, state } of found) {
        const row = rows.get(id);
        if (row && !queued.has(id) && !memory.isTombstoned(id) && row.status !== statusOf(state)) out.push(...memory.setStatus(id, statusOf(state)).events);
      }
      const removed = gone.filter((id) => !memory.isTombstoned(id)).length;
      out.push(...memory.removeGone(workspaceId, gone), this.store.restores.memoryChecked({ workspaceId, added: missing.length, removed, unreadable }));
      this.store.audit.append('host', 'memory.reconcile', workspaceId, `added:${missing.length} removed:${removed} unreadable:${unreadable}`);
      return out;
    });
    this.unchecked().delete(workspaceId);
    this.publish(events);
    await this.retryUnclean(true);
    return true;
  }

  /** 恢复之前排着、没有写的：在这个项目最近的对话里说一句。不带正文（可能正是他忘掉的那条），不发到手机。 */
  private tellNotWritten(workspaceId: string): void {
    const count = this.notWritten.get(workspaceId);
    this.notWritten.delete(workspaceId);
    const sessionId = count && this.store.coordinator.mainSessions(workspaceId).at(-1)?.sessionId;
    if (!sessionId) return;
    this.publish(this.store.messages.append(sessionId, 'system', `备份那时有 ${count} 条话排着要记进项目记忆，不确定你后来忘掉没有，没有记。还要的话再说一次。`, null, null, null, 'paldock').events);
  }

  /**
   * 试够次数的一步：先问垫片这个项目里有什么。问不到就是垫片自己的毛病，这一步留着；问得到就再做最后一次（回 'try'，
   * 之前几次可能是整个垫片不好），还不成就是这一步的毛病，跳过它，后面的接着走。
   * 其实写进去了（回话丢了）当写成；没写进去的作废并告诉他；没删掉的标 unclean，每天按原来的 op_id 再试。
   */
  private async settle(op: MemoryOpRecord, payload: NonNullable<MemoryOpRecord['payload']>): Promise<boolean | 'try'> {
    const listed = await this.deps.engine.call('list', { project: op.workspaceId });
    if (!listed.ok) return this.failed(op, 'unavailable');
    const upstream = new Set((listed.result.items as { mem_id: string }[]).map((i) => i.mem_id));
    const left = payload.op === 'forget' ? payload.memoryIds.filter((id) => upstream.has(id)) : [];
    const landed = payload.op === 'forget' ? left.length === 0 : upstream.has(op.memoryId);
    if (!landed && !this.lastTry.has(op.seq)) {
      this.lastTry.add(op.seq);
      return 'try';
    }
    this.lastTry.delete(op.seq);
    this.dropIfUnwritten.delete(op.seq);
    if (payload.op === 'forget') {
      this.store.audit.append('host', 'memory.purge', op.memoryId, landed ? 'gave_up:clean' : `gave_up:unclean:${left.length}`);
      const events = left.flatMap((id) => this.store.memory.setStatus(id, 'unclean').events);
      events.push(...this.store.memory.removeItems(payload.memoryIds.filter((id) => !upstream.has(id)), true));
      if (landed) this.payReceipt(op.opId);
      return this.finish(op, 'done', events);
    }
    const item = this.store.memory.getItem(op.memoryId);
    if (landed) return this.finish(op, 'done', item?.status === 'pending' ? this.store.memory.setStatus(op.memoryId, 'active').events : []);
    this.store.audit.append('host', `memory.${payload.op}`, op.memoryId, 'gave_up');
    const forgotten = this.store.memory.isTombstoned(op.memoryId);
    const events = this.dropped(op);
    if (!forgotten) events.push(...this.store.memory.removeItems([op.memoryId], true));
    this.publish(events);
    const sessionId = item?.sessionId ?? this.store.coordinator.mainSessions(op.workspaceId).at(-1)?.sessionId;
    if (!forgotten && sessionId) this.reply(sessionId, `这条没能记进项目记忆，试了几次都没成：${payload.text}。${payload.op === 'correct' ? '原来那条没有变。' : ''}换个说法再说一次。`);
    return true;
  }

  private async applyForget(op: MemoryOpRecord, ids: readonly string[]): Promise<boolean> {
    // 写没写进去以垫片列出来的为准；只有这几条全都确实没写过（还是 pending：写入在本地作废了）才不问垫片
    const maybe = ids.some((id) => {
      const item = this.store.memory.getItem(id);
      return item !== undefined && item.status !== 'pending';
    });
    let written: string[] = [];
    if (maybe) {
      const listed = await this.deps.engine.call('list', { project: op.workspaceId });
      if (!listed.ok) return this.failed(op, listed.code);
      const upstream = new Set(((listed.result.items as { mem_id: string }[]) ?? []).map((i) => i.mem_id));
      written = ids.filter((id) => upstream.has(id));
    }
    if (written.length === 0) {
      this.payReceipt(op.opId);
      this.finish(op, 'done', this.store.memory.removeItems(ids, true));
      this.store.memory.checkpoint();
      return true;
    }
    const reply = await this.deps.engine.call('forget', { project: op.workspaceId, op_id: op.opId, mem_ids: written }, FORGET_MS);
    if (!reply.ok && TRANSIENT.has(reply.code)) return this.failed(op, reply.code);
    const clean = reply.ok && reply.result.clean === true;
    this.store.audit.append('host', 'memory.purge', op.memoryId, reply.ok ? `${String(reply.result.route)}:${clean ? 'clean' : 'unclean'}` : `refused:${reply.code}`);
    // 没清干净：行留着标 unclean（查不到、不显示），墓碑留着，每天和启动时拿同一个 op_id 重放
    const events = clean ? this.store.memory.removeItems(ids, true) : written.flatMap((id) => this.store.memory.setStatus(id, 'unclean').events);
    if (clean) this.payReceipt(op.opId);
    if (!clean) events.push(...this.store.memory.removeItems(ids.filter((id) => !written.includes(id)), true));
    this.finish(op, 'done', events);
    // 删掉的字不留在 -wal 里（R5）。不开 secure_delete：排队时先落进主库、再写完再忘的那种情形量过，checkpoint 后主库里找不到
    this.store.memory.checkpoint();
    return true;
  }

  private finish(op: MemoryOpRecord, state: 'done' | 'dropped', events: PersistentEvent[]): true {
    this.store.memory.finishOp(op.seq, state);
    this.publish(events);
    return true;
  }

  private failed(op: MemoryOpRecord, code: string): boolean {
    if (this.dropIfUnwritten.delete(op.seq)) {
      // unavailable 是看管那边没发出去就回的：确实没写。别的（timeout、crashed）不知道写没写，被顶掉的那条也不动
      if (code === 'unavailable') {
        this.publish(this.dropped(op));
      } else {
        // 标 unclean（本来就要忘、可能还在库里）：后面那步忘掉看到它不是 pending，一定去问垫片
        this.store.memory.finishOp(op.seq, 'dropped');
        this.publish(this.store.memory.setStatus(op.memoryId, 'unclean').events);
      }
      return true;
    }
    this.store.memory.failOp(op.seq, code);
    return false;
  }

  /** 没清干净的：按当初那一步的 op_id 重放（垫片从留着的记忆重建一次）。一天最多一轮，启动时一轮。 */
  async retryUnclean(force = false): Promise<number> {
    const at = this.now().getTime();
    if (!force && at - this.lastUncleanRetry < DAY_MS) return 0;
    this.lastUncleanRetry = at;
    const groups = new Map<string, { workspaceId: string; ids: string[] }>();
    for (const t of this.store.memory.uncleanTombstones()) {
      if (!t.opId) continue;
      const group = groups.get(t.opId) ?? { workspaceId: t.workspaceId, ids: [] };
      group.ids.push(t.memoryId);
      groups.set(t.opId, group);
    }
    let cleaned = 0;
    for (const [op, { workspaceId, ids }] of groups) {
      if (this.unavailableReason(workspaceId) || this.unchecked().has(workspaceId)) continue;
      const reply = await this.deps.engine.call('forget', { project: workspaceId, op_id: op, mem_ids: ids }, FORGET_MS);
      if (!reply.ok || reply.result.clean !== true) continue;
      this.publish(this.store.memory.removeItems(ids, true));
      this.store.audit.append('host', 'memory.purge', ids[0]!, `retry:clean:${ids.length}`);
      this.payReceipt(op);
      cleaned += ids.length;
    }
    if (cleaned) this.store.memory.checkpoint();
    return cleaned;
  }

  /** 启动时和定时：没走完的队列接着走，没清干净的重试，过期的候选删掉。一个项目出错不挡别的。 */
  async tick(): Promise<void> {
    this.pruneCandidates();
    for (const workspaceId of new Set([...this.unchecked(), ...this.store.memory.pendingWorkspaces()])) {
      if (!this.unavailableReason(workspaceId)) await this.settled(workspaceId);
    }
    await this.retryUnclean();
  }

  /** 「清掉这个项目的记忆」（页面两次确认）：垫片删库文件，PalDock 删条目、队列、候选，墓碑只记一条整个项目的。 */
  clearProject(workspaceId: string): Promise<{ count: number } | { unavailable: string }> {
    const running = this.clearing.get(workspaceId);
    if (running) return running;
    const run = this.clearNow(workspaceId).finally(() => {
      this.clearing.delete(workspaceId);
      // 没清成：排着的接着写
      this.drainLater(workspaceId);
    });
    this.clearing.set(workspaceId, run);
    return run;
  }

  /** 队列先停、等手上那一步做完，再让垫片删：不然删完以后手上和排着的写入会把它写回来。 */
  private async clearNow(workspaceId: string): Promise<{ count: number } | { unavailable: string }> {
    if (!this.store.tasks.getWorkspace(workspaceId)) throw new CodedError('not_found', '项目已经不在了');
    // 让 clearing 先登记上，再看队列
    await Promise.resolve();
    await this.draining.get(workspaceId)?.catch(() => {});
    if (memoryProjectOk(workspaceId)) {
      // 这台电脑用不了记忆（页面上按钮也是灰的）：服务端也拒，不然只删了 PalDock 这边、引擎的文件没删（监督审 f4387e6 N2）
      if (this.deps.engine.state().state === 'unavailable') return { unavailable: CLEAR_UNAVAILABLE };
      const reply = await this.deps.engine.call('drop', { project: workspaceId });
      if (!reply.ok) return { unavailable: MEMORY_UNREADABLE };
      // 换版本时留的备份里这个项目的文件一起删（V20）
      this.deps.engine.dropBackups(workspaceId);
    }
    const { count, events } = this.store.memory.removeWorkspace(workspaceId);
    this.publish(events);
    this.store.memory.checkpoint();
    this.store.audit.append('user', 'memory.clear', workspaceId, `count:${count}`);
    return { count };
  }

  // ---- 宿主先认（偏好那边分到「项目里分不出种类」的那一支，设计 Q1）----

  /** 你本人在项目对话（或接在项目对话上的单聊）说的「记住…」：零模型存进这个项目的记忆，宿主发回执。 */
  hostRemember(workspaceId: string, sessionId: string, text: string, kind: MemoryKind, channel: MemoryChannel, messageId: number): string {
    try {
      const clean = this.writable(workspaceId, text);
      if (this.sameCurrent(workspaceId, clean)) {
        this.reply(sessionId, this.rememberReceipt(workspaceId, clean, true));
        return '宿主没另记：项目记忆里已经有一样的';
      }
      const saved = this.remember(workspaceId, clean, { source: 'own_words', channel, sessionId, sourceMessageId: messageId }, kind);
      this.reply(sessionId, this.rememberReceipt(workspaceId, saved.text));
      return '宿主记进了项目记忆';
    } catch (error) {
      if (!(error instanceof CodedError)) throw error;
      this.reply(sessionId, error.message);
      return '宿主没记进项目记忆';
    }
  }

  // ---- 工具（主对话那一轮；成员只有 recall）----

  /**
   * memory_remember：直接记成正式的要同时满足——用户本人那一轮；到这次调用为止执行器没用过自己的工具；
   * 那条消息里有明确说法；quote 是那条消息里逐字出现的原文（至少 4 个字）。少一条只记候选（监督审 V17）。
   * 正文也要对得上他原话里完整的分句，存的是宿主从原话里切出来的那一段；对不上降成候选（独立审查第 3 条）。
   */
  toolRemember(args: MemoryToolArgs<'memory_remember'>, round: MemoryRound): { saved: 'active' | 'candidate'; id: string; note: string } {
    const said = round.ownWords?.body ?? '';
    const quote = args.quote.trim();
    const explicit = round.ownWords !== undefined && round.onlyPaldockTools && EXPLICIT.test(said) && [...quote].length >= QUOTE_MIN && said.includes(quote);
    const own = explicit ? ownClauses(said, args.text) : null;
    const { text, problem } = memoryText(own ?? args.text);
    if (problem) throw new CodedError('bad_request', `记不了：${problem}`);
    if (APPROVAL_WORDS.test(text) || NOTIFY_WORDS.test(text)) throw new CodedError('bad_request', PREFERENCE_KIND);
    if (own !== null) {
      if (looksSecret(quote)) throw new CodedError('bad_request', MEMORY_SECRET_RECEIPT);
      const origin: MemoryOrigin = { source: 'own_words', channel: round.ownWords!.channel ?? 'desk', sessionId: round.sessionId, sourceMessageId: round.ownWords!.id, sourceRunId: round.runId };
      const clean = this.writable(round.workspaceId, text);
      this.dropReworded(round.runId, quote);
      const same = this.sameCurrent(round.workspaceId, clean);
      if (same) {
        this.reply(round.sessionId, this.rememberReceipt(round.workspaceId, clean, true));
        return { saved: 'active', id: same, note: '已经有一条一样的，没有另记；回执 PalDock 发了，不用再复述' };
      }
      const saved = this.remember(round.workspaceId, clean, origin, args.kind);
      this.reply(round.sessionId, this.rememberReceipt(round.workspaceId, saved.text));
      return { saved: 'active', id: saved.id, note: '已记进项目记忆，回执 PalDock 发了，不用再复述' };
    }
    // 推断的：见审批、权限、密码这类词就拒；一轮最多 5 条；一样的候选不另记
    const reason = this.unavailableReason(round.workspaceId);
    if (reason) throw new CodedError('bad_request', reason);
    if (CANDIDATE_REFUSED.test(text)) throw new CodedError('bad_request', explicit ? NOT_VERBATIM_REFUSED : '这类只能由用户本人明说');
    // 候选的正文和原话都会存下、列进对话：带值的样子就拒（R4）
    if (looksSecret(text) || looksSecret(quote)) throw new CodedError('bad_request', MEMORY_SECRET_RECEIPT);
    const same = this.store.memory.candidatesOf(round.workspaceId).find((c) => c.text === text);
    if (same) return { saved: 'candidate', id: same.id, note: '已经有一条一样的候选，没有另记' };
    if (this.store.memory.candidatesOfRun(round.runId).length >= CANDIDATES_PER_ROUND) throw new CodedError('bad_request', `这一轮候选已经 ${CANDIDATES_PER_ROUND} 条，挑要紧的`);
    const { record, events } = this.store.memory.addCandidate({ workspaceId: round.workspaceId, kind: args.kind ?? memoryKindOf(text), text, quote: quote.slice(0, 200), sourceRunId: round.runId });
    this.publish(events);
    this.store.audit.append('assistant', 'memory.candidate', record.id, 'ok');
    return { saved: 'candidate', id: record.id, note: explicit ? NOT_VERBATIM_CANDIDATE : '记成候选，这一轮结束后 PalDock 会在对话里列出来，用户在项目页「记忆」里确认' };
  }

  /** 同一轮里先换了说法（记成候选）、又用原话记成了：撤掉引的是同一处原话的那条候选。 */
  private dropReworded(runId: string, quote: string): void {
    const reworded = this.store.memory.candidatesOfRun(runId).findLast((c) => c.quote !== null && (c.quote.includes(quote) || quote.includes(c.quote)));
    if (reworded) this.publish(this.store.memory.removeCandidate(reworded.id));
  }

  /** memory_recall：回来的每条带编号、种类、日期；用不了回一句明白话（不报错）。 */
  async toolRecall(args: MemoryToolArgs<'memory_recall'>, workspaceId: string): Promise<{ items: { id: string; kind: MemoryKind; date: string; text: string }[]; note?: string }> {
    const found = await this.recall(workspaceId, args.query, args.limit ?? MEMORY_RECALL_LIMIT);
    if ('unavailable' in found) return { items: [], note: found.unavailable };
    if ('tooShort' in found) return { items: [], note: '问得太短，拆不出词，换个具体点的说法' };
    // 默认筛只要求共有 1 个两字词：回来的是字面上沾边的，要模型自己判断（监督 12-22）
    return { items: found.items.map((i) => ({ id: i.id, kind: i.kind, date: localDate(new Date(i.createdAt)), text: i.text })), note: found.items.length ? '字面上沾边的，不一定相关；用之前自己判断是不是在说同一件事' : '没查到；按字面比对，换个说法可能查得到' };
  }

  /** memory_correct：只有用户这一轮亲口说了、执行器没用过自己的工具（V17）；新的正文也要是他原话里完整的分句。 */
  toolCorrect(args: MemoryToolArgs<'memory_correct'>, round: MemoryRound): { applied: boolean; id?: string; note: string } {
    if (round.ownWords === undefined || !round.onlyPaldockTools) return { applied: false, note: NOT_OWN_ROUND };
    if (looksSecret(round.ownWords.body)) throw new CodedError('bad_request', MEMORY_SECRET_RECEIPT);
    const own = ownClauses(round.ownWords.body, args.text, true);
    const { text } = memoryText(own ?? args.text);
    if (APPROVAL_WORDS.test(text) || NOTIFY_WORDS.test(text)) throw new CodedError('bad_request', PREFERENCE_KIND);
    if (own === null) return { applied: false, note: notVerbatimEdit(PAGE) };
    const origin: MemoryOrigin = { source: 'own_words', channel: round.ownWords.channel ?? 'desk', sessionId: round.sessionId, sourceMessageId: round.ownWords.id, sourceRunId: round.runId };
    const saved = this.correct(round.workspaceId, args.id, text, origin);
    this.reply(round.sessionId, `改好了：${saved.text}。原来那条留作历史，项目页「记忆」里看得见。`);
    return { applied: true, id: saved.id, note: '回执 PalDock 发了，不用再复述' };
  }

  /** memory_forget：同上的条件，另外他那句话里要有删除的说法、一轮只忘一条；等这一步做完再回，清干净了才说「忘掉了」（监督 12-22）。 */
  async toolForget(args: MemoryToolArgs<'memory_forget'>, round: MemoryRound): Promise<{ applied: boolean; note: string }> {
    if (round.ownWords === undefined || !round.onlyPaldockTools) return { applied: false, note: NOT_OWN_ROUND };
    if (!asksToForget(round.ownWords.body)) return { applied: false, note: notAskedToForget(PAGE) };
    if (new Set(args.ids).size > 1 || this.forgotIn.get(round.sessionId) === round.runId) return { applied: false, note: oneForgetPerRound(PAGE) };
    const what = this.whatItWas(args.ids[0]!);
    const { opId: op, backupNote } = this.forget(round.workspaceId, args.ids, 'assistant');
    this.forgotIn.set(round.sessionId, round.runId);
    await this.settled(round.workspaceId);
    const gone = args.ids.every((id) => this.store.memory.getItem(id) === undefined);
    if (gone) {
      this.reply(round.sessionId, `忘掉了 1 条项目记忆（${what}）。${backupNote}`);
      return { applied: true, note: '已真删，回执 PalDock 发了' };
    }
    this.owedReceipts.set(op, { sessionId: round.sessionId, what, backupNote });
    this.reply(round.sessionId, `记下要忘了 1 条（${what}），等项目记忆恢复后清掉；从现在起不显示，也不再给助手。${backupNote}`);
    return { applied: true, note: '记下要忘了，还没清干净；回执 PalDock 发了，照实说，不要说已经忘掉' };
  }

  /** 回执里说是哪一条：哪天记的、哪一类。不带正文，不然忘掉的内容又留在对话里。 */
  private whatItWas(id: string): string {
    const item = this.store.memory.getItem(id);
    return item ? `${item.source === 'recovered' ? '恢复时补回来的' : recordedDay(item.createdAt)}${MEMORY_KIND_TEXT[item.kind]}` : '';
  }

  // ---- 项目页「记忆」块（你本人点的，设计 Q4）----

  async page(workspaceId: string): Promise<MemoryPage> {
    const blocked = this.blocked(workspaceId);
    const state = this.deps.engine.state();
    const stateText = blocked
      ? blocked.text
      : state.state === 'running'
        ? '正常'
        : state.state === 'backoff'
          ? '刚出过错，稍后再试'
          : '没在跑，用到时再起';
    const base = {
      workspaceId,
      stateText,
      writable: !blocked || blocked.transient,
      canRetry: state.state === 'stopped',
      unclean: this.store.memory.itemsOf(workspaceId).filter((r) => r.status === 'unclean').length,
      backups: memoryProjectOk(workspaceId) ? this.deps.engine.backups(workspaceId) : [],
    };
    if (blocked && !blocked.transient) return { ...base, writable: false, stale: false, items: [], candidates: [] };
    const candidates = this.store.memory.candidatesOf(workspaceId).map((c) => ({ id: c.id, kind: c.kind, text: c.text, quote: c.quote, createdAt: c.createdAt }));
    const listed = blocked ? { unavailable: blocked.text } : await this.list(workspaceId);
    if ('unavailable' in listed) return { ...base, writable: false, stale: true, items: this.lastPage.get(workspaceId) ?? [], candidates };
    const items = listed.items.flatMap((i): MemoryPageItem[] => {
      if (i.status === 'unclean') return [];
      const row = this.store.memory.getItem(i.id)!;
      return [{ id: i.id, kind: i.kind, status: i.status, text: i.text, sourceText: this.sourceText(row), createdAt: i.createdAt, supersedes: i.supersedes, sessionId: row.sessionId, sourceMessageId: row.sourceMessageId }];
    });
    this.lastPage.set(workspaceId, items);
    return { ...base, stale: false, items, candidates };
  }

  pageAdd(workspaceId: string, text: string, kind?: MemoryKind): { receipt: string } {
    const clean = this.writable(workspaceId, text);
    if (this.sameCurrent(workspaceId, clean)) return { receipt: ALREADY_KEPT };
    const saved = this.remember(workspaceId, clean, { source: 'page' }, kind);
    return { receipt: `记下了：${saved.text}。` };
  }

  pageCorrect(workspaceId: string, id: string, text: string): { receipt: string } {
    const saved = this.correct(workspaceId, id, text, { source: 'page' });
    return { receipt: `改好了：${saved.text}。原来那条留作历史。` };
  }

  /** 忘掉：等这一步做完再回，清干净了才说「忘掉了」。 */
  async pageForget(workspaceId: string, ids: readonly string[]): Promise<{ receipt: string }> {
    const { count, backupNote } = this.forget(workspaceId, ids, 'user');
    await this.settled(workspaceId);
    const gone = ids.every((id) => this.store.memory.getItem(id) === undefined);
    return { receipt: (gone ? `忘掉了 ${count} 条。` : '记下要忘了，等项目记忆恢复后清掉；从现在起不显示，也不再给助手。') + backupNote };
  }

  pageCandidate(id: string, action: 'confirm' | 'reject'): { receipt: string } {
    if (action === 'reject') {
      this.rejectCandidate(id);
      return { receipt: '好，这条不记。' };
    }
    const candidate = this.candidate(id);
    // 确认的候选和当前的一条一样：候选去掉，不另记
    if (this.sameCurrent(candidate.workspaceId, candidate.text)) {
      this.publish(this.store.memory.removeCandidate(id));
      return { receipt: ALREADY_KEPT };
    }
    this.confirmCandidate(id);
    return { receipt: `记下了：${candidate.text}。` };
  }

  /** 清掉这个项目的记忆：项目名对上才清（页面两次确认，第二步输入项目名）。 */
  async pageClear(workspaceId: string, confirmName: string): Promise<{ receipt: string }> {
    const workspace = this.store.tasks.getWorkspace(workspaceId);
    if (!workspace) throw new CodedError('not_found', '项目已经不在了');
    if (confirmName.trim() !== workspace.name) throw new CodedError('bad_request', '项目名没对上，没有清');
    const done = await this.clearProject(workspaceId);
    // 用不了、读不到都是同一个说法：没有清，能用了再点（监督审 d18eaf1 C）
    if ('unavailable' in done) throw new CodedError('unavailable', `${done.unavailable}，没有清。等它能用了再点一次。`);
    this.lastPage.delete(workspaceId);
    return { receipt: `清掉了这个项目的 ${done.count} 条记忆。` };
  }

  /** 记忆进程停了以后「再试一次」。 */
  async retryEngine(): Promise<{ receipt: string }> {
    this.deps.engine.retry();
    await this.tick();
    return { receipt: '好，再试一次。' };
  }

  private sourceText(row: MemoryItemRecord): string {
    if (row.source === 'page') return '你在项目页写的';
    if (row.source === 'recovered') return '恢复数据时从记忆文件里补回来的，原来在哪说的没有记下';
    if (row.source === 'confirmed') return '候选确认的（助手猜的，你确认了）';
    return row.sourceRunId ? '协调助手记的（你那一轮说的）' : `你在${CHANNEL_TEXT[row.channel ?? 'desk']}说的`;
  }

  // ---- 候选（确认、不要在项目页点）----

  confirmCandidate(id: string): { id: string } {
    const candidate = this.candidate(id);
    const saved = this.remember(candidate.workspaceId, candidate.text, { source: 'confirmed', sourceRunId: candidate.sourceRunId }, candidate.kind);
    this.publish(this.store.memory.removeCandidate(id));
    return { id: saved.id };
  }

  rejectCandidate(id: string): void {
    this.candidate(id);
    this.publish(this.store.memory.removeCandidate(id));
    this.store.audit.append('user', 'memory.candidate_reject', id, 'ok');
  }

  /** 没回的候选 7 天后删（审计只记条数）。 */
  pruneCandidates(): number {
    const { count, events } = this.store.memory.pruneCandidates(new Date(this.now().getTime() - CANDIDATE_DAYS * DAY_MS).toISOString());
    if (count === 0) return 0;
    this.publish(events);
    this.store.audit.append('host', 'memory.candidate_prune', 'memory', `count:${count}`);
    return count;
  }

  /** 一轮里记了候选：这一轮结束后在这个对话发一条只在桌面的系统消息（最多列 5 条，V18）。 */
  onEvents(events: PersistentEvent[]): void {
    for (const event of events) {
      if (event.type !== 'run.status_changed' || !runMachine.isTerminal(event.payload.to)) continue;
      try {
        this.noteCandidates(event.aggregateId);
      } catch (error) {
        this.deps.log?.(`memory candidates note failed: ${(error as Error).message}`);
      }
    }
  }

  private noteCandidates(runId: string): void {
    const sessionId = this.store.runs.getRun(runId)?.sessionId;
    if (!sessionId || !this.store.coordinator.getMainSession(sessionId)) return;
    const found = this.store.memory.candidatesOfRun(runId);
    if (!found.length) return;
    const shown = found.slice(0, CANDIDATES_PER_ROUND).map((c, i) => `${i + 1}. ${c.text}`);
    const text = `这一轮我猜了 ${found.length} 条可以记进项目记忆的，记成候选：${shown.join(' ')}。你确认了才算，没确认的 7 天后自动删，到项目页「记忆」里确认。`;
    this.publish(this.store.messages.append(sessionId, 'system', text, null, null, null, 'paldock').events);
  }

  // ---- 内部 ----

  private candidate(id: string): MemoryCandidateRecord {
    const candidate = this.store.memory.getCandidate(id);
    if (!candidate) throw new CodedError('not_found', '这条候选已经不在了');
    return candidate;
  }

  private rememberReceipt(workspaceId: string, text: string, already = false): string {
    const name = this.store.tasks.getWorkspace(workspaceId)?.name ?? '';
    return already ? `这条已经记着了：${text}（项目「${name}」的记忆）。` : `记住了：${text}（项目「${name}」的记忆）。项目页「记忆」里能改或忘掉。`;
  }

  private payReceipt(op: string): void {
    const owed = this.owedReceipts.get(op);
    if (!owed) return;
    this.owedReceipts.delete(op);
    this.reply(owed.sessionId, `忘掉了 1 条项目记忆（${owed.what}，刚才记下要忘的，已经清干净）。${owed.backupNote}`);
  }

  /** 回执：接着群的对话只发在桌面（同偏好）。 */
  reply(sessionId: string, text: string): void {
    const deskOnly = this.store.channels.conversationOfMainSession(sessionId)?.kind === 'group';
    const change = deskOnly ? this.store.messages.append(sessionId, 'system', text, null, null, null, 'paldock') : this.store.messages.append(sessionId, 'system', text, null, null, HOST_SOURCE);
    this.publish(change.events);
  }

  /** 正文能不能记：项目用得了、一行、不超长、不带密码这类值。 */
  private writable(workspaceId: string, raw: string): string {
    // 记忆进程停用时照样排进队列（恢复后补写）；别的用不了直接说
    const blocked = this.blocked(workspaceId);
    if (blocked && !blocked.transient) throw new CodedError('bad_request', blocked.text);
    const { text, problem } = memoryText(raw);
    if (problem) throw new CodedError('bad_request', `记不了：${problem}`);
    if (looksSecret(text)) throw new CodedError('bad_request', MEMORY_SECRET_RECEIPT);
    if (this.store.memory.itemsOf(workspaceId).length >= ITEMS_MAX) throw new CodedError('bad_request', `项目记忆满了（${ITEMS_MAX} 条），先在项目页忘掉一些`);
    return text;
  }

  private enqueue(workspaceId: string, payload: { op: 'remember'; text: string; kind: MemoryKind } | { op: 'correct'; text: string; kind: MemoryKind; oldMemoryId: string }, origin: MemoryOrigin): MemoryItemRecord {
    const { record, events } = this.store.memory.enqueueWrite({ id: memId(), workspaceId, kind: payload.kind, ...origin, textHash: textHash(payload.text) }, { opId: opId(), payload });
    this.publish(events);
    this.store.audit.append(origin.source === 'page' ? 'user' : origin.source === 'confirmed' ? 'user' : 'host', `memory.${payload.op}`, record.id, 'queued');
    this.drainLater(workspaceId);
    return record;
  }

  private ownItem(workspaceId: string, id: string): MemoryItemRecord {
    const item = this.store.memory.getItem(id);
    if (!item || item.workspaceId !== workspaceId || this.store.memory.isTombstoned(id)) throw new CodedError('not_found', '这个项目里没有这条记忆');
    return item;
  }

  /** 忘掉时：这几条还没写进去的记住 / 改口作废（正在写的那一步除外）；改口作废了，被它顶掉的回到当前。 */
  private dropUnwritten(workspaceId: string, ids: readonly string[]): PersistentEvent[] {
    const busy = this.inFlight.get(workspaceId);
    const events: PersistentEvent[] = [];
    for (const op of this.store.memory.pendingOps(workspaceId)) {
      if (!op.payload || op.payload.op === 'forget' || !ids.includes(op.memoryId)) continue;
      if (op.seq === busy) this.dropIfUnwritten.add(op.seq);
      else events.push(...this.dropped(op, ids));
    }
    return events;
  }

  /** 作废一步还没写进去的记住 / 改口；改口作废了，被它顶掉的回到当前（那条也在这次忘掉里的除外）。 */
  private dropped(op: MemoryOpRecord, forgetting: readonly string[] = []): PersistentEvent[] {
    this.store.memory.finishOp(op.seq, 'dropped');
    return op.payload?.op === 'correct' && !forgetting.includes(op.payload.oldMemoryId) ? this.restore(op.payload.oldMemoryId) : [];
  }

  private restore(id: string): PersistentEvent[] {
    const item = this.store.memory.getItem(id);
    if (!item || item.status !== 'superseded' || this.store.memory.isTombstoned(id)) return [];
    const written = !this.store.memory.pendingOps(item.workspaceId).some((op) => op.memoryId === id && op.payload?.op !== 'forget');
    return this.store.memory.setStatus(id, written ? 'active' : 'pending').events;
  }

  private shown(id: string, text: string, statuses: readonly MemoryItemRecord['status'][]): RecalledMemory[] {
    const row = this.store.memory.getItem(id);
    if (!row || !statuses.includes(row.status) || this.store.memory.isTombstoned(id)) return [];
    return [this.display(row, text)];
  }

  private display(row: MemoryItemRecord, text: string): RecalledMemory {
    return { id: row.id, text, kind: row.kind, createdAt: row.createdAt, source: row.source, channel: row.channel };
  }
}
