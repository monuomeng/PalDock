import type { Database } from '../database.js';
import { NewerDataError, UpgradeFailedError, backupBeforeUpgrade, forgetUpgradeAttempt } from '../upgrade-guard.js';
import { initialSchema } from './001-initial.js';
import { p1Schema } from './002-p1-sessions-runs.js';
import { p2Schema } from './003-p2-channels.js';
import { taskContinuationSchema } from './004-task-continuation.js';
import { agentProfilesSchema } from './005-agent-profiles.js';
import { mcpBridgeSchema } from './006-mcp-bridge.js';
import { taskGraphSchema } from './007-task-graph.js';
import { reviewGateSchema } from './008-review-gate.js';
import { integrationBranchSchema } from './009-integration-branch.js';
import { prepareCommandSchema } from './010-prepare-command.js';
import { coordinatorSchema } from './011-coordinator.js';
import { planEditAutoSchema } from './012-plan-edit-auto.js';
import { externalMainSessionSchema } from './013-external-main-session.js';
import { planAutoConfirmSchema } from './014-plan-auto-confirm.js';
import { roleSessionsSchema } from './015-role-sessions.js';
import { projectSettingsSchema } from './016-project-settings.js';
import { currentWorkspaceSchema } from './017-current-workspace.js';
import { commitScopeSchema } from './018-commit-scope.js';
import { approvalQuestionsSchema } from './019-approval-questions.js';
import { wakeMessageSchema } from './020-wake-message.js';
import { questionDecisionsSchema } from './021-question-decisions.js';
import { focusDeliveriesSchema } from './022-focus-deliveries.js';
import { agentModelsSchema } from './023-agent-models.js';
import { externalClientsSchema } from './024-external-clients.js';
import { deliveryInterruptTimeSchema } from './025-delivery-interrupt-time.js';
import { grantsSchema } from './026-grants.js';
import { delegationSchema } from './027-delegation.js';
import { agentRequestsSchema } from './028-agent-requests.js';
import { stopIntentSchema } from './029-stop-intent.js';
import { teamTraceSchema } from './030-team-trace.js';
import { outsideWritesSchema } from './031-outside-writes.js';
import { requestEscalationSchema } from './032-request-escalation.js';
import { sessionManageSchema } from './033-session-manage.js';
import { exitTreeSchema } from './034-exit-tree.js';
import { worktreeCleanupsSchema } from './035-worktree-cleanups.js';
import { doneCriteriaSchema } from './036-done-criteria.js';
import { runLaunchesSchema } from './037-run-launches.js';
import { launchRefsSchema } from './038-launch-refs.js';
import { taskMembersSchema } from './039-task-members.js';
import { approvalContentSchema } from './040-approval-content.js';
import { memberRunsSchema } from './041-member-runs.js';
import { exceptionHistorySchema } from './042-exception-history.js';
import { channelReceiptsSchema } from './043-channel-receipts.js';
import { outboxBySubjectSchema } from './044-outbox-by-subject.js';
import { runsByStartSchema } from './045-runs-by-start.js';
import { messageTaskSchema } from './046-message-task.js';
import { wakeByMessageSchema } from './047-wake-by-message.js';
import { taskFromConversationSchema } from './048-task-from-conversation.js';
import { userProfileSchema } from './049-user-profile.js';
import { freshSessionSchema } from './050-fresh-session.js';
import { rolePromptsSchema } from './051-role-prompts.js';
import { roleRosterSchema } from './052-role-roster.js';
import { kickoffsSchema } from './053-kickoffs.js';
import { kickoffRunsSchema } from './054-kickoff-runs.js';
import { hostedProcessesSchema } from './055-hosted-processes.js';
import { hostedQuitReportSchema } from './056-hosted-quit-report.js';
import { hostedLogWarnedSchema } from './057-hosted-log-warned.js';
import { personalSpaceSchema } from './058-personal-space.js';
import { savedOutputsSchema } from './059-saved-outputs.js';
import { decidedBySchema } from './060-decided-by.js';
import { userActionsSchema } from './061-user-actions.js';
import { eventWakeCursorSchema } from './062-event-wake-cursor.js';
import { mentionsSchema } from './063-mentions.js';
import { replyRunsSchema } from './064-reply-runs.js';
import { gitRevertSchema } from './065-git-revert.js';
import { requirementCheckSchema } from './066-requirement-check.js';
import { todosSchema } from './067-todos.js';
import { preferencesSchema } from './068-preferences.js';
import { memorySchema } from './069-memory.js';
import { stewardSchema } from './070-steward.js';
import { briefsSchema } from './071-briefs.js';
import { dayEndsSchema } from './072-day-ends.js';
import { runFactsSchema } from './073-run-facts.js';
import { memoryRecoveredSchema } from './074-memory-recovered.js';
import { wakeHandlingSchema } from './075-wake-handling.js';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/** 单向递增；已发布的迁移不再修改，只追加新版本。 */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'initial', sql: initialSchema },
  { version: 2, name: 'p1-sessions-runs', sql: p1Schema },
  { version: 3, name: 'p2-channels', sql: p2Schema },
  { version: 4, name: 'task-continuation', sql: taskContinuationSchema },
  { version: 5, name: 'agent-profiles', sql: agentProfilesSchema },
  { version: 6, name: 'mcp-bridge', sql: mcpBridgeSchema },
  { version: 7, name: 'task-graph', sql: taskGraphSchema },
  { version: 8, name: 'review-gate', sql: reviewGateSchema },
  { version: 9, name: 'integration-branch', sql: integrationBranchSchema },
  { version: 10, name: 'prepare-command', sql: prepareCommandSchema },
  { version: 11, name: 'coordinator', sql: coordinatorSchema },
  { version: 12, name: 'plan-edit-auto', sql: planEditAutoSchema },
  { version: 13, name: 'external-main-session', sql: externalMainSessionSchema },
  { version: 14, name: 'plan-auto-confirm', sql: planAutoConfirmSchema },
  { version: 15, name: 'role-sessions', sql: roleSessionsSchema },
  { version: 16, name: 'project-settings', sql: projectSettingsSchema },
  { version: 17, name: 'current-workspace', sql: currentWorkspaceSchema },
  { version: 18, name: 'commit-scope', sql: commitScopeSchema },
  { version: 19, name: 'approval-questions', sql: approvalQuestionsSchema },
  { version: 20, name: 'wake-message', sql: wakeMessageSchema },
  { version: 21, name: 'question-decisions', sql: questionDecisionsSchema },
  { version: 22, name: 'focus-deliveries', sql: focusDeliveriesSchema },
  { version: 23, name: 'agent-models', sql: agentModelsSchema },
  { version: 24, name: 'external-clients', sql: externalClientsSchema },
  { version: 25, name: 'delivery-interrupt-time', sql: deliveryInterruptTimeSchema },
  { version: 26, name: 'grants', sql: grantsSchema },
  { version: 27, name: 'delegation', sql: delegationSchema },
  { version: 28, name: 'agent-requests', sql: agentRequestsSchema },
  { version: 29, name: 'stop-intent', sql: stopIntentSchema },
  { version: 30, name: 'team-trace', sql: teamTraceSchema },
  { version: 31, name: 'outside-writes', sql: outsideWritesSchema },
  { version: 32, name: 'request-escalation', sql: requestEscalationSchema },
  { version: 33, name: 'session-manage', sql: sessionManageSchema },
  { version: 34, name: 'exit-tree', sql: exitTreeSchema },
  { version: 35, name: 'worktree-cleanups', sql: worktreeCleanupsSchema },
  { version: 36, name: 'done-criteria', sql: doneCriteriaSchema },
  { version: 37, name: 'run-launches', sql: runLaunchesSchema },
  { version: 38, name: 'launch-refs', sql: launchRefsSchema },
  { version: 39, name: 'task-members', sql: taskMembersSchema },
  { version: 40, name: 'approval-content', sql: approvalContentSchema },
  { version: 41, name: 'member-runs', sql: memberRunsSchema },
  { version: 42, name: 'exception-history', sql: exceptionHistorySchema },
  { version: 43, name: 'channel-receipts', sql: channelReceiptsSchema },
  { version: 44, name: 'outbox-by-subject', sql: outboxBySubjectSchema },
  { version: 45, name: 'runs-by-start', sql: runsByStartSchema },
  { version: 46, name: 'message-task', sql: messageTaskSchema },
  { version: 47, name: 'wake-by-message', sql: wakeByMessageSchema },
  { version: 48, name: 'task-from-conversation', sql: taskFromConversationSchema },
  { version: 49, name: 'user-profile', sql: userProfileSchema },
  { version: 50, name: 'fresh-session', sql: freshSessionSchema },
  { version: 51, name: 'role-prompts', sql: rolePromptsSchema },
  { version: 52, name: 'role-roster', sql: roleRosterSchema },
  { version: 53, name: 'kickoffs', sql: kickoffsSchema },
  { version: 54, name: 'kickoff_runs', sql: kickoffRunsSchema },
  { version: 55, name: 'hosted_processes', sql: hostedProcessesSchema },
  { version: 56, name: 'hosted_quit_report', sql: hostedQuitReportSchema },
  { version: 57, name: 'hosted_log_warned', sql: hostedLogWarnedSchema },
  { version: 58, name: 'personal_space', sql: personalSpaceSchema },
  { version: 59, name: 'saved_outputs', sql: savedOutputsSchema },
  { version: 60, name: 'decided_by', sql: decidedBySchema },
  { version: 61, name: 'user_actions', sql: userActionsSchema },
  { version: 62, name: 'event_wake_cursor', sql: eventWakeCursorSchema },
  { version: 63, name: 'mentions', sql: mentionsSchema },
  { version: 64, name: 'reply_runs', sql: replyRunsSchema },
  { version: 65, name: 'git_revert', sql: gitRevertSchema },
  { version: 66, name: 'requirement_check', sql: requirementCheckSchema },
  { version: 67, name: 'todos', sql: todosSchema },
  { version: 68, name: 'preferences', sql: preferencesSchema },
  { version: 69, name: 'memory', sql: memorySchema },
  { version: 70, name: 'steward', sql: stewardSchema },
  { version: 71, name: 'briefs', sql: briefsSchema },
  { version: 72, name: 'day_ends', sql: dayEndsSchema },
  { version: 73, name: 'run_facts', sql: runFactsSchema },
  { version: 74, name: 'memory_recovered', sql: memoryRecoveredSchema },
  { version: 75, name: 'wake_handling', sql: wakeHandlingSchema },
];

export interface MigrateResult {
  from: number;
  to: number;
  backupPath?: string;
}

function currentVersion(db: Database): number {
  db.raw.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL
  ) STRICT`);
  return db.get<{ v: number | null }>('SELECT max(version) AS v FROM schema_migrations')?.v ?? 0;
}

export interface MigrateOptions {
  backupDir?: string;
  now?: () => Date;
  migrations?: readonly Migration[];
  /** 盘上还有多少地方（测试用）。 */
  free?: (dir: string) => number;
}

/**
 * 库比 migrations 里最新的一版还新：抛 NewerDataError，不备份、不执行（openStore 在打开前已经只读拦过一次，
 * 这里拦直接调 migrate 的，比如升级核对脚本）。
 * 有待执行的迁移且库里已有数据时，先用 SQLite online backup 备份到 backupDir，
 * 再在一个事务里依次执行；任何一步失败整体回滚、抛 UpgradeFailedError，备份保留供恢复，再试时不重复备份。
 */
export async function migrate(db: Database, options: MigrateOptions = {}): Promise<MigrateResult> {
  const { backupDir, now = () => new Date(), migrations = MIGRATIONS, free } = options;
  const from = currentVersion(db);
  const latest = migrations.at(-1)?.version ?? 0;
  if (from > latest) throw new NewerDataError(from, latest);
  const pending = migrations.filter((m) => m.version > from);
  if (pending.length === 0) return { from, to: from };

  let backupPath: string | undefined;
  let step: number | undefined;
  try {
    if (from > 0 && backupDir) backupPath = await backupBeforeUpgrade(db, backupDir, from, now(), free);
    db.transaction(() => {
      for (const m of pending) {
        step = m.version;
        db.raw.exec(m.sql);
        db.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', m.version, m.name, now().toISOString());
      }
    });
  } catch (error) {
    throw new UpgradeFailedError(from, step, backupPath, error);
  }
  if (backupPath) forgetUpgradeAttempt(db);
  const to = pending.at(-1)!.version;
  return backupPath ? { from, to, backupPath } : { from, to };
}
