import { z } from 'zod';
import type { PersistentEvent } from './events.js';
import type { Change } from './storage.js';

/**
 * 项目记忆（P5-12 M1，设计见 /mnt/project-files/p5/p5-12-m1-design.md 和监督审 V1–V26）。
 * 正文和改口链在 octop-memory 里（每个项目一个库文件，由本地服务看管的垫片进程读写）；
 * PalDock 这边只有：每条记忆的来源和状态（memory_items，不存正文）、待写队列（memory_ops，做完就清掉正文）、墓碑、候选。
 * 审批、权限、命令判定、授权都不读这几张表。
 */
export const MEMORY_KINDS = ['Decision', 'Fact'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/** pending：还在队列里没写进去；active：当前的；superseded：改口顶掉的（历史）；unclean：忘掉了但库文件里还没清干净（已停用，查不到）。忘干净的行直接删，只留墓碑。 */
export const MEMORY_STATUSES = ['pending', 'active', 'superseded', 'unclean'] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

/** own_words：他自己那一轮说的（宿主先认或协调助手按四条判的）；page：项目页上写的；confirmed：候选确认来的；recovered：从备份恢复以后从记忆文件里补回来的，原来的来源不知道。 */
export const MEMORY_SOURCES = ['own_words', 'page', 'confirmed', 'recovered'] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];

export type MemoryChannel = 'desk' | 'feishu' | 'telegram';

export interface MemoryItemRecord {
  id: string;
  workspaceId: string;
  kind: MemoryKind;
  status: MemoryStatus;
  /** 改口顶掉的那条（编号）。 */
  supersedes: string | null;
  source: MemorySource;
  channel: MemoryChannel | null;
  sessionId: string | null;
  sourceMessageId: number | null;
  sourceRunId: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export type NewMemoryItem = Pick<MemoryItemRecord, 'id' | 'workspaceId' | 'kind' | 'source'> &
  Partial<Pick<MemoryItemRecord, 'supersedes' | 'channel' | 'sessionId' | 'sourceMessageId' | 'sourceRunId'>> & {
    /** 清理后正文的 SHA-256（同一句再说一遍时查重；不是正文，不进 MemoryItemRecord）。 */
    textHash?: string;
  };

export const MEMORY_OPS = ['remember', 'correct', 'forget'] as const;
export type MemoryOpKind = (typeof MEMORY_OPS)[number];

/**
 * 队列里一步的内容：remember / correct 带正文和种类（correct 另带被顶掉的那条），forget 带要删的几条。做完的一步 payload 清空。
 * held：数据从备份恢复过，这一步是备份那时排着的，后来忘掉没有不知道，不能照写。 */
export type MemoryOpPayload =
  | { op: 'remember'; text: string; kind: MemoryKind; held?: true }
  | { op: 'correct'; text: string; kind: MemoryKind; oldMemoryId: string; held?: true }
  | { op: 'forget'; memoryIds: string[] };

export interface MemoryOpRecord {
  seq: number;
  opId: string;
  memoryId: string;
  workspaceId: string;
  op: MemoryOpKind;
  /** null = 做完了，正文已经清掉。 */
  payload: MemoryOpPayload | null;
  state: 'pending' | 'done' | 'dropped' | 'failed';
  attempts: number;
  lastError: string | null;
  createdAt: string;
}

export interface MemoryTombstone {
  memoryId: string;
  workspaceId: string;
  forgottenAt: string;
  /** 忘掉那一步的 op_id（没清干净时拿它重放）；整个项目清掉的那条为 null。 */
  opId: string | null;
  clean: boolean;
}

/** 垫片 list 回的一条。认不出类别的算事实（和垫片重建时一样）；缺编号、正文、状态的不过，由用的人决定怎么办。 */
export const UpstreamMemory = z.object({
  mem_id: z.string().min(1),
  text: z.string().min(1),
  kind: z.enum(MEMORY_KINDS).catch('Fact'),
  state: z.enum(['current', 'superseded', 'disabled']),
  supersedes: z.string().nullable().catch(null),
});
export type UpstreamMemory = z.infer<typeof UpstreamMemory>;

/** 从记忆文件里补回来的一条；supersedes 是它顶掉的那条。 */
export type RecoveredMemory = Pick<MemoryItemRecord, 'id' | 'kind' | 'supersedes'> & { status: 'active' | 'superseded'; textHash: string };

export interface MemoryCandidateRecord {
  id: string;
  workspaceId: string;
  kind: MemoryKind;
  text: string;
  quote: string;
  sourceRunId: string | null;
  createdAt: string;
}

export interface MemoryStorePort {
  // ---- 每条记忆的来源和状态 ----
  getItem(id: string): MemoryItemRecord | undefined;
  /** 一个项目的全部（页面用），新的在前。 */
  itemsOf(workspaceId: string): MemoryItemRecord[];
  /** 这个项目有没有当前的正式记忆（成员给不给 memory_recall、要不要「项目记忆」那一层）。 */
  hasActive(workspaceId: string): boolean;
  /** 这个项目里生效或排队、没标忘掉、正文摘要一样的那条的编号。 */
  currentByText(workspaceId: string, textHash: string): string | undefined;
  /** 记一条新的，并把对应的写入排进队列（同一个事务）；correct 时被顶掉的那条同时改成 superseded。 */
  enqueueWrite(item: NewMemoryItem, op: { opId: string; payload: Extract<MemoryOpPayload, { op: 'remember' | 'correct' }> }): Change<MemoryItemRecord>;
  /** 排一步忘掉（几条一起）：同一个事务记墓碑（clean 先记 false），从这一刻起这几条不再显示、不再给助手；行等做完再删。 */
  enqueueForget(workspaceId: string, opId: string, memoryIds: readonly string[]): PersistentEvent[];
  setStatus(id: string, status: MemoryStatus): Change<MemoryItemRecord>;
  /** 忘干净了：删这几行，墓碑改成 clean。 */
  removeItems(ids: readonly string[], clean: boolean): PersistentEvent[];

  /** 从备份恢复以后，记忆文件里有、这里没有的补一行；按给的先后。 */
  recover(workspaceId: string, items: readonly RecoveredMemory[]): PersistentEvent[];
  /** 这里有、记忆文件里没有的（后来忘掉、清掉了）：删行、留干净的墓碑，挡住旧写入重放。 */
  removeGone(workspaceId: string, ids: readonly string[]): PersistentEvent[];
  /** 换下来的那份库里忘掉了、文件里还没清干净的：墓碑搬过来接着清，这几条马上不显示，排着的写入作废。返回其中有几条在这份数据里本来看得见。 */
  adoptForgotten(tombstones: readonly MemoryTombstone[]): number;

  // ---- 待写队列 ----
  /** 这个项目还没做的，按 seq。 */
  pendingOps(workspaceId: string): MemoryOpRecord[];
  /** 从备份恢复以后：排着的记住、改口都标上 held（忘掉照做）。 */
  holdWrites(): void;
  /** 有没做完的队列的项目。 */
  pendingWorkspaces(): string[];
  /** 这一步做完（done / dropped）：payload 清空；失败只记次数和原因（原因不带正文）。 */
  finishOp(seq: number, state: 'done' | 'dropped'): void;
  failOp(seq: number, error: string): void;

  // ---- 墓碑 ----
  isTombstoned(memoryId: string): boolean;
  /** 还没清干净的（每天、启动时重试）。 */
  uncleanTombstones(): MemoryTombstone[];
  markClean(memoryIds: readonly string[]): void;

  // ---- 候选 ----
  addCandidate(input: Omit<MemoryCandidateRecord, 'id' | 'createdAt'>): Change<MemoryCandidateRecord>;
  candidatesOf(workspaceId: string): MemoryCandidateRecord[];
  candidatesOfRun(runId: string): MemoryCandidateRecord[];
  getCandidate(id: string): MemoryCandidateRecord | undefined;
  removeCandidate(id: string): PersistentEvent[];
  pruneCandidates(before: string): { count: number; events: PersistentEvent[] };

  /** 「清掉这个项目的记忆」：这个项目的条目、队列、候选全删，墓碑只记一条整个项目的（编号用 workspace:<ID>）。 */
  removeWorkspace(workspaceId: string): { count: number; events: PersistentEvent[] };
  /** 忘掉、清除做完以后：把 WAL 写回主库并截断（删掉的字不再留在 -wal 里，监督审 f4387e6 R5）；做不成不报错。 */
  checkpoint(): void;
}

/**
 * 垫片进程的一次调用（本地服务的看管代码实现，MemoryService 只认这个口子）。
 * 垫片自己拒绝的回它的 code（bad_text、not_found、conflict、too_short…）；看管这边的：
 * unavailable（没有运行时、macOS、连崩停用）、timeout、crashed（这一步进行中进程没了）。
 */
export type MemoryEngineReply = { ok: true; result: Record<string, unknown> } | { ok: false; code: string; message: string };

export type MemoryEngineState =
  | { state: 'idle' | 'running' }
  | { state: 'unavailable'; reason: 'no_runtime' | 'unsupported_platform' }
  | { state: 'backoff'; until: string }
  | { state: 'stopped'; crashes: number };

export interface MemoryEnginePort {
  call(method: 'remember' | 'correct' | 'recall' | 'list' | 'forget' | 'close' | 'drop' | 'probe', params: Record<string, unknown>, timeoutMs?: number): Promise<MemoryEngineReply>;
  state(): MemoryEngineState;
  /** 连崩停用以后，他在页面上点「重试」。 */
  retry(): void;
  stop(): Promise<void>;
  /** 换版本时留的记忆库备份里有这个项目的（新的在前）：留下的时刻、自动删的时刻（V20）。 */
  backups(project: string): { at: string; deleteAt: string }[];
  /** 清掉这个项目的记忆时连备份里的一起删。 */
  dropBackups(project: string): void;
}

// ---- 项目页「记忆」块（设计 Q4 草图）----

export interface MemoryPageItem {
  id: string;
  kind: MemoryKind;
  status: 'pending' | 'active' | 'superseded';
  text: string;
  /** 「你在桌面说的」「协调助手记的（你那一轮说的）」「你在项目页写的」「候选确认的」。 */
  sourceText: string;
  createdAt: string;
  supersedes: string | null;
  /** 去原消息（有的话）。 */
  sessionId: string | null;
  sourceMessageId: number | null;
}

export interface MemoryPageCandidate {
  id: string;
  kind: MemoryKind;
  text: string;
  quote: string;
  createdAt: string;
}

export interface MemoryPage {
  workspaceId: string;
  /** 记忆进程的状态一句话：「正常」「没在跑，用到时再起」「刚出过错，稍后再试」「停了」；用不了时是原因。 */
  stateText: string;
  /** 能不能改（用不了、停了时按钮灰掉）。 */
  writable: boolean;
  /** 停了：给「再试一次」。 */
  canRetry: boolean;
  /** 读不到时列的是上次读到的（缓存）。 */
  stale: boolean;
  items: MemoryPageItem[];
  candidates: MemoryPageCandidate[];
  /** 还没清干净的条数（「删除没做完」）。 */
  unclean: number;
  /** 换版本时留的记忆库备份里有这个项目的（V20）：忘掉、清掉的确认里说实话。 */
  backups: { at: string; deleteAt: string }[];
}
