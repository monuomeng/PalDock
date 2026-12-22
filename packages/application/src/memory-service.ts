import { randomUUID } from 'node:crypto';
import { CodedError, type MemoryChannel, type MemoryEnginePort, type MemoryEngineReply, type MemoryItemRecord, type MemoryKind, type MemoryOpRecord, type MemorySource, type PersistentEvent, type StorePort } from '@paldock/contracts';
import { hasSecretValue, MEMORY_PROJECT_REFUSED, MEMORY_RECALL_LIMIT, MEMORY_RECALL_MIN_SHARED, memoryKindOf, memoryProjectOk, memoryText, SECRET_RECEIPT } from '@paldock/domain';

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
const PERSONAL_REFUSED = '个人空间不建项目记忆，要记进项目就到那个项目的对话里说。';
/** 垫片这边的毛病（不是这一步本身的错）：留在队列里，下次再试。 */
const TRANSIENT = new Set(['unavailable', 'timeout', 'crashed']);
/** 忘掉、重建可能要读写整个库文件。 */
const FORGET_MS = 120_000;
const DAY_MS = 86_400_000;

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
  private lastUncleanRetry = 0;

  constructor(private readonly deps: MemoryDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get store() {
    return this.deps.store;
  }

  /** 这个项目能不能用记忆；不能的话给一句明白话（不是报错）。 */
  unavailableReason(workspaceId: string): string | null {
    const workspace = this.store.tasks.getWorkspace(workspaceId);
    if (!workspace) return '项目已经不在了';
    if (workspace.kind === 'personal') return PERSONAL_REFUSED;
    if (!memoryProjectOk(workspaceId)) return MEMORY_PROJECT_REFUSED;
    const state = this.deps.engine.state();
    if (state.state === 'unavailable') return state.reason === 'unsupported_platform' ? '这台电脑上这一版还用不了项目记忆' : '这台电脑上的记忆组件不全，项目记忆用不了';
    if (state.state === 'stopped') return '记忆进程连着出错，已经停用；到项目页「记忆」里点重试';
    return null;
  }

  // ---- 写 ----

  remember(workspaceId: string, raw: string, origin: MemoryOrigin, kind?: MemoryKind): { id: string; text: string; kind: MemoryKind } {
    const text = this.writable(workspaceId, raw);
    const record = this.enqueue(workspaceId, { op: 'remember', text, kind: kind ?? memoryKindOf(text) }, origin);
    return { id: record.id, text, kind: record.kind };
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
  forget(workspaceId: string, ids: readonly string[], actor: 'user' | 'assistant'): { count: number } {
    const reason = this.unavailableReason(workspaceId);
    if (reason && !reason.startsWith('记忆进程')) throw new CodedError('bad_request', reason);
    const unique = [...new Set(ids)];
    if (unique.length === 0 || unique.length > 50) throw new CodedError('bad_request', '一次忘 1 到 50 条');
    unique.forEach((id) => this.ownItem(workspaceId, id));
    const events = this.dropUnwritten(workspaceId, unique);
    events.push(...this.store.memory.enqueueForget(workspaceId, opId(), unique));
    this.deps.publish(events);
    unique.forEach((id) => this.store.audit.append(actor, 'memory.forget', id, 'queued'));
    void this.drain(workspaceId);
    return { count: unique.length };
  }

  // ---- 读 ----

  /** 按字面查（不是语义检索）：等队列走完再查，只回 PalDock 这边当前的。 */
  async recall(workspaceId: string, query: string, limit = MEMORY_RECALL_LIMIT): Promise<{ items: RecalledMemory[] } | { unavailable: string } | { tooShort: true }> {
    const reason = this.unavailableReason(workspaceId);
    if (reason) return { unavailable: reason };
    if (!this.store.memory.hasActive(workspaceId) && this.store.memory.pendingOps(workspaceId).length === 0) return { items: [] };
    if (!(await this.drain(workspaceId))) return { unavailable: MEMORY_UNREADABLE };
    const reply = await this.deps.engine.call('recall', { project: workspaceId, query, limit, min_shared: MEMORY_RECALL_MIN_SHARED });
    if (!reply.ok) return reply.code === 'too_short' ? { tooShort: true } : { unavailable: MEMORY_UNREADABLE };
    const hits = (reply.result.items as { mem_id: string; text: string }[]) ?? [];
    return { items: hits.flatMap((hit) => this.shown(hit.mem_id, hit.text, ['active'])) };
  }

  /** 项目页：全部（当前、历史、还在队列里的），新的在前；忘掉了的不列。正文从垫片来，还没写进去的从队列来。 */
  async list(workspaceId: string): Promise<{ items: ListedMemory[] } | { unavailable: string }> {
    const reason = this.unavailableReason(workspaceId);
    if (reason) return { unavailable: reason };
    const rows = this.store.memory.itemsOf(workspaceId).filter((r) => !this.store.memory.isTombstoned(r.id));
    if (rows.length === 0) return { items: [] };
    const queued = new Map(this.store.memory.pendingOps(workspaceId).flatMap((op) => (op.payload && op.payload.op !== 'forget' ? [[op.memoryId, op.payload.text] as const] : [])));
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

  private async drainLoop(workspaceId: string): Promise<boolean> {
    for (;;) {
      const op = this.store.memory.pendingOps(workspaceId)[0];
      if (!op) return true;
      this.inFlight.set(workspaceId, op.seq);
      if (!(await this.apply(op))) return false;
    }
  }

  /** 做一步；垫片暂时用不了回 false（这一步留着）。 */
  private async apply(op: MemoryOpRecord): Promise<boolean> {
    const payload = op.payload;
    if (!payload) return this.finish(op, 'dropped', []);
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
    if (written.length === 0) return this.finish(op, 'done', this.store.memory.removeItems(ids, true));
    const reply = await this.deps.engine.call('forget', { project: op.workspaceId, op_id: op.opId, mem_ids: written }, FORGET_MS);
    if (!reply.ok && TRANSIENT.has(reply.code)) return this.failed(op, reply.code);
    const clean = reply.ok && reply.result.clean === true;
    this.store.audit.append('host', 'memory.purge', op.memoryId, reply.ok ? `${String(reply.result.route)}:${clean ? 'clean' : 'unclean'}` : `refused:${reply.code}`);
    // 没清干净：行留着标 unclean（查不到、不显示），墓碑留着，每天和启动时拿同一个 op_id 重放
    const events = clean ? this.store.memory.removeItems(ids, true) : written.flatMap((id) => this.store.memory.setStatus(id, 'unclean').events);
    if (!clean) events.push(...this.store.memory.removeItems(ids.filter((id) => !written.includes(id)), true));
    return this.finish(op, 'done', events);
  }

  private finish(op: MemoryOpRecord, state: 'done' | 'dropped', events: PersistentEvent[]): true {
    this.store.memory.finishOp(op.seq, state);
    this.deps.publish(events);
    return true;
  }

  private failed(op: MemoryOpRecord, code: string): boolean {
    if (this.dropIfUnwritten.delete(op.seq)) {
      // unavailable 是看管那边没发出去就回的：确实没写。别的（timeout、crashed）不知道写没写，被顶掉的那条也不动
      if (code === 'unavailable') {
        this.deps.publish(this.dropped(op));
      } else {
        // 标 unclean（本来就要忘、可能还在库里）：后面那步忘掉看到它不是 pending，一定去问垫片
        this.store.memory.finishOp(op.seq, 'dropped');
        this.deps.publish(this.store.memory.setStatus(op.memoryId, 'unclean').events);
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
      if (this.unavailableReason(workspaceId)) continue;
      const reply = await this.deps.engine.call('forget', { project: workspaceId, op_id: op, mem_ids: ids }, FORGET_MS);
      if (!reply.ok || reply.result.clean !== true) continue;
      this.deps.publish(this.store.memory.removeItems(ids, true));
      this.store.audit.append('host', 'memory.purge', ids[0]!, `retry:clean:${ids.length}`);
      cleaned += ids.length;
    }
    return cleaned;
  }

  /** 启动时和定时：没走完的队列接着走，没清干净的重试。 */
  async tick(): Promise<void> {
    for (const workspaceId of this.store.memory.pendingWorkspaces()) {
      if (!this.unavailableReason(workspaceId)) await this.drain(workspaceId);
    }
    await this.retryUnclean();
  }

  /** 「清掉这个项目的记忆」（页面两次确认）：垫片删库文件，PalDock 删条目、队列、候选，墓碑只记一条整个项目的。 */
  async clearProject(workspaceId: string): Promise<{ count: number } | { unavailable: string }> {
    if (!this.store.tasks.getWorkspace(workspaceId)) throw new CodedError('not_found', '项目已经不在了');
    if (memoryProjectOk(workspaceId)) {
      const reply = await this.deps.engine.call('drop', { project: workspaceId });
      if (!reply.ok && this.deps.engine.state().state !== 'unavailable') return { unavailable: MEMORY_UNREADABLE };
    }
    const { count, events } = this.store.memory.removeWorkspace(workspaceId);
    this.deps.publish(events);
    this.store.audit.append('user', 'memory.clear', workspaceId, `count:${count}`);
    return { count };
  }

  // ---- 内部 ----

  /** 正文能不能记：项目用得了、一行、不超长、不带密码这类值。 */
  private writable(workspaceId: string, raw: string): string {
    const reason = this.unavailableReason(workspaceId);
    // 记忆进程停用时照样排进队列（恢复后补写）；别的用不了直接说
    if (reason && !reason.startsWith('记忆进程')) throw new CodedError('bad_request', reason);
    const { text, problem } = memoryText(raw);
    if (problem) throw new CodedError('bad_request', `记不了：${problem}`);
    if (hasSecretValue(text)) throw new CodedError('bad_request', SECRET_RECEIPT);
    return text;
  }

  private enqueue(workspaceId: string, payload: { op: 'remember'; text: string; kind: MemoryKind } | { op: 'correct'; text: string; kind: MemoryKind; oldMemoryId: string }, origin: MemoryOrigin): MemoryItemRecord {
    const { record, events } = this.store.memory.enqueueWrite({ id: memId(), workspaceId, kind: payload.kind, ...origin }, { opId: opId(), payload });
    this.deps.publish(events);
    this.store.audit.append(origin.source === 'page' ? 'user' : origin.source === 'confirmed' ? 'user' : 'host', `memory.${payload.op}`, record.id, 'queued');
    void this.drain(workspaceId);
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
