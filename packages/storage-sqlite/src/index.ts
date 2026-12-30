import { AgentRequestRepository } from './agent-request-repository.js';
import { DispatchRepository } from './dispatch-repository.js';
import { RequirementRepository } from './requirement-repository.js';
import { KickoffRepository } from './kickoff-repository.js';
import { HostedRepository } from './hosted-repository.js';
import { OutputRepository } from './output-repository.js';
import { UserActionRepository } from './user-action-repository.js';
import { TodoRepository } from './todo-repository.js';
import { PreferenceRepository } from './preference-repository.js';
import { MemoryRepository } from './memory-repository.js';
import { InspectionRepository } from './inspection-repository.js';
import { BriefRepository } from './brief-repository.js';
import { MentionRepository } from './mention-repository.js';
import { LaunchRepository } from './launch-repository.js';
import { MemberRepository } from './member-repository.js';
import { UsageRepository } from './usage-repository.js';
export { REWORK_SQL } from './usage-repository.js';
import { ReceiptRepository } from './receipt-repository.js';
import { RestoreRepository } from './restore-repository.js';
import { OldFiles } from './old-files.js';
import { DiagnosticQueries } from './diagnostic-queries.js';
import { GrantRepository } from './grant-repository.js';
import { join } from 'node:path';
import { CodedError, type BackupResult, type InterruptedExecutors, type PersistentEvent, type RecoveryItem, type RecoveryReport, type RunEndCode, type StorePort } from '@paldock/contracts';
import { AgentRepository } from './agent-repository.js';
import { AttentionQueries } from './attention.js';
import { AuditLog } from './audit-log.js';
import { RoleSessionRepository } from './role-session-repository.js';
import { ProjectSettingsRepository } from './project-settings-repository.js';
import { GitRepository } from './git-repository.js';
import { QuestionRepository } from './question-repository.js';
import { FocusRepository } from './focus-repository.js';
import { UserProfileRepository } from './user-profile-repository.js';
import { RolePromptRepository } from './role-prompt-repository.js';
import { ExternalClientRepository } from './external-client-repository.js';
import { backupDataRoot, type BackupOptions } from './backup.js';
import { ChannelRepository } from './channel-repository.js';
import { Clock } from './clock.js';
import { Database } from './database.js';
import { EventLog } from './event-log.js';
import { Inbox } from './inbox.js';
import { MessageStore } from './messages.js';
import { MIGRATIONS, migrate, type MigrateResult } from './migrations/index.js';
import { Outbox } from './outbox.js';
import { PlanRepository } from './plan-repository.js';
import { MergeRepository } from './merge-repository.js';
import { CleanupRepository } from './cleanup-repository.js';
import { CoordinatorRepository } from './coordinator-repository.js';
import { AutoDecisionLog } from './auto-decisions.js';
import { interruptActiveWork } from './recovery.js';
import { RunRepository } from './run-repository.js';
import { TaskRepository } from './task-repository.js';
import { assertDataPresent, assertSound, assertWritable, fileSize, isBlank } from './open-check.js';
import { assertNotNewer } from './upgrade-guard.js';

export type { AgentRepository } from './agent-repository.js';
export type { AttentionQueries } from './attention.js';
export { manualBackupHasMemory, type BackupManifest } from './backup.js';
export type { ChannelRepository } from './channel-repository.js';
export { Clock } from './clock.js';
export { Database } from './database.js';
export type { EventLog } from './event-log.js';
export type { Inbox, InboxItem } from './inbox.js';
export type { MessageStore } from './messages.js';
export type { Outbox } from './outbox.js';
export type { PlanRepository } from './plan-repository.js';
export type { MergeRepository } from './merge-repository.js';
export type { CleanupRepository } from './cleanup-repository.js';
export type { CoordinatorRepository } from './coordinator-repository.js';
export type { AutoDecisionLog } from './auto-decisions.js';
export { MIGRATIONS, migrate, type MigrateResult, type Migration } from './migrations/index.js';
export { ACTIVE_RUN_STATUSES, interruptActiveWork } from './recovery.js';
export type { RunRepository } from './run-repository.js';
export type { TaskRepository } from './task-repository.js';
export { asDamage, DataDamagedError, DataMissingError, DataReadOnlyError, isDamage, peek } from './open-check.js';
export { repairData, RepairFailedError } from './repair.js';
export { brokenLinksIn, memoryAfterRestore, restoreBackup, RestoreJournalError, restoreOpened, restoreUndone, undoHalfRestore, unopenedRestoreAt, unopenedRestoreFaults, unopenedRestoreMark } from './file-restore.js';
export { freeBytes } from './disk-space.js';
export { NewerDataError, UpgradeFailedError, upgradeFailedText } from './upgrade-guard.js';

export interface Store extends StorePort {
  db: Database;
  events: EventLog;
  tasks: TaskRepository;
  runs: RunRepository;
  agents: AgentRepository;
  plans: PlanRepository;
  merges: MergeRepository;
  coordinator: CoordinatorRepository;
  autoDecisions: AutoDecisionLog;
  audit: AuditLog;
  inbox: Inbox;
  attention: AttentionQueries;
  messages: MessageStore;
  channels: ChannelRepository;
  outbox: Outbox;
  roleSessions: RoleSessionRepository;
  projectSettings: ProjectSettingsRepository;
  grants: GrantRepository;
  git: GitRepository;
  cleanups: CleanupRepository;
  questions: QuestionRepository;
  focus: FocusRepository;
  externalClients: ExternalClientRepository;
  agentRequests: AgentRequestRepository;
  dispatches: DispatchRepository;
  requirements: RequirementRepository;
  kickoffs: KickoffRepository;
  processes: HostedRepository;
  outputs: OutputRepository;
  userActions: UserActionRepository;
  todos: TodoRepository;
  preferences: PreferenceRepository;
  memory: MemoryRepository;
  inspection: InspectionRepository;
  briefs: BriefRepository;
  mentions: MentionRepository;
  launches: LaunchRepository;
  members: MemberRepository;
  receipts: ReceiptRepository;
  diagnostics: DiagnosticQueries;
  usage: UsageRepository;
  userProfile: UserProfileRepository;
  rolePrompts: RolePromptRepository;
  migration: MigrateResult;
  /** 中断所有未结束的工作（启动恢复、正常退出前）。 */
  interruptActiveWork(reason: string, code?: RunEndCode, executors?: InterruptedExecutors): RecoveryReport;
  recordRecovery(item: Omit<RecoveryItem, 'at'>): PersistentEvent;
  /** 能清的旧文件（P6-04）。在备份时不清，清的时候不备份。 */
  oldFiles: Pick<OldFiles, 'list' | 'remove'>;
  /** 手动备份（数据库、artifacts/、项目记忆、桌面设置）；内存库不支持。 */
  backup(): Promise<BackupResult>;
  /** 多个仓储写入合成一个事务（内层用 SAVEPOINT）。 */
  transaction<T>(fn: () => T): T;
  close(): void;
}

/**
 * 正式打开之前的检查，全程不写库：该有数据却没有、比程序新、坏了，各抛各的错。
 * 从头查一遍只在上次没正常退出、旁边留着有内容的 -wal、或者要升级时做：平时启动不多等，升级时先查好，坏库不会升到一半才发现。
 */
export function checkBeforeOpen(dataRoot: string, options: { openedBefore?: boolean | undefined; unclean?: boolean | undefined; checking?: (() => void) | undefined } = {}): void {
  assertDataPresent(dataRoot, options.openedBefore);
  const file = join(dataRoot, 'paldock.db');
  const latest = MIGRATIONS.at(-1)!.version;
  const version = assertNotNewer(file, latest);
  if (version === 0) return void (fileSize(file) && isBlank(file) && assertDataPresent(dataRoot, options.openedBefore, true));
  // 正常退出会把 -wal 并进主库再删掉。还在就要查，不管锁还在不在：可能是放回备份时没移走的旧的，套上去会把好的备份弄坏
  const unclean = options.unclean || !!fileSize(`${file}-wal`);
  if (!unclean && version === latest) return;
  options.checking?.();
  assertSound(file);
}

/** 打开数据根下的 paldock.db 并迁移到最新版本；库比程序新、升级没成功都抛错，不留打开的连接。`:memory:` 用于测试。 */
export async function openStore(dataRoot: string | ':memory:', now: () => Date = () => new Date(), backupExtras: Pick<BackupOptions, 'program' | 'computer' | 'desktopSettings'> = {}): Promise<Store> {
  const inMemory = dataRoot === ':memory:';
  const clock = new Clock(now);
  if (!inMemory) {
    assertNotNewer(join(dataRoot, 'paldock.db'), MIGRATIONS.at(-1)!.version);
    assertWritable(dataRoot);
  }
  const db = Database.open(inMemory ? ':memory:' : join(dataRoot, 'paldock.db'));
  const migration = await migrate(db, inMemory ? { now } : { backupDir: join(dataRoot, 'backups'), now }).catch((error: unknown) => {
    db.close();
    throw error;
  });
  let backingUp: Promise<BackupResult> | undefined;
  let clearing = false;
  const audit = new AuditLog(db, clock);
  const oldFiles = new OldFiles(db, audit, dataRoot, now);
  const events = new EventLog(db, clock);
  const tasks = new TaskRepository(db, events, clock);
  return {
    db,
    events,
    tasks,
    plans: new PlanRepository(db, events, clock, tasks),
    merges: new MergeRepository(db, clock),
    coordinator: new CoordinatorRepository(db, events, clock),
    autoDecisions: new AutoDecisionLog(db, events, clock),
    runs: new RunRepository(db, events, clock),
    agents: new AgentRepository(db, events, clock),
    audit,
    inbox: new Inbox(db, clock),
    attention: new AttentionQueries(db, clock),
    messages: new MessageStore(db, events, clock),
    channels: new ChannelRepository(db, events, clock),
    outbox: new Outbox(db, clock),
    roleSessions: new RoleSessionRepository(db, clock),
    projectSettings: new ProjectSettingsRepository(db, events, clock),
    grants: new GrantRepository(db, events, clock),
    git: new GitRepository(db, events, clock),
    cleanups: new CleanupRepository(db, events, clock),
    questions: new QuestionRepository(db, events, clock),
    focus: new FocusRepository(db, events, clock),
    externalClients: new ExternalClientRepository(db, clock),
    agentRequests: new AgentRequestRepository(db, events, clock),
    dispatches: new DispatchRepository(db, clock),
    requirements: new RequirementRepository(db, clock),
    kickoffs: new KickoffRepository(db, events, clock),
    processes: new HostedRepository(db, events, clock),
    outputs: new OutputRepository(db, events, clock),
    userActions: new UserActionRepository(db, events, clock),
    todos: new TodoRepository(db, events, clock),
    preferences: new PreferenceRepository(db, events, clock),
    memory: new MemoryRepository(db, events, clock),
    inspection: new InspectionRepository(db, clock),
    briefs: new BriefRepository(db, events, clock),
    mentions: new MentionRepository(db, events, clock),
    launches: new LaunchRepository(db, clock),
    members: new MemberRepository(db, events, clock),
    receipts: new ReceiptRepository(db, clock),
    restores: new RestoreRepository(db, events, clock),
    diagnostics: new DiagnosticQueries(db),
    usage: new UsageRepository(db),
    userProfile: new UserProfileRepository(db, clock),
    rolePrompts: new RolePromptRepository(db, clock),
    migration,
    interruptActiveWork: (reason, code, executors) => interruptActiveWork(db, events, clock, reason, code, executors),
    recordRecovery: ({ kind, targetId, outcome, detail }) =>
      events.append(targetId, { type: 'recovery.performed', payload: detail ? { kind, outcome, detail: detail.slice(0, 500) } : { kind, outcome } }),
    oldFiles: {
      list: () => (inMemory ? Promise.resolve({ files: [], links: [] }) : oldFiles.list()),
      remove: async (picked) => {
        if (inMemory || backingUp || clearing) throw new CodedError('conflict', backingUp ? '正在备份，过一会儿再清' : '正在清理，等这次清完');
        clearing = true;
        try {
          return await oldFiles.remove(picked);
        } finally {
          clearing = false;
        }
      },
    },
    backup: () => {
      if (inMemory) return Promise.reject(new Error('内存库不支持备份'));
      if (clearing) return Promise.reject(new CodedError('conflict', '正在清理旧文件，过一会儿再备份'));
      // 连点两次等的是同一次：开始前要清掉中断的半份，不能把正在写的那份清了
      return (backingUp ??= backupDataRoot(db, { ...backupExtras, dataRoot, now: now() }).finally(() => (backingUp = undefined)));
    },
    transaction: (fn) => db.transaction(fn),
    close: () => db.close(),
  };
}
