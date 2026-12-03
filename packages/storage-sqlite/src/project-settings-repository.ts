import {
  CodedError,
  DEFAULT_PROJECT_ROLES,
  type Change,
  type ProjectAgentSettings,
  type ProjectRolePatch,
  type ProjectRoleSetting,
  type ProjectSettingsPatch,
  type ProjectSettingsStorePort,
} from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';
import type { EventLog } from './event-log.js';

type SettingsRow = Omit<ProjectAgentSettings, 'soloReview' | 'kickoff'> & { soloReview: number; kickoff: number };
type RoleRow = Omit<ProjectRoleSetting, 'enabled'> & { enabled: number };

const SQL = {
  settings: `
    SELECT workspace_id AS workspaceId, mode, solo_executor AS soloExecutor, solo_isolation AS soloIsolation,
           solo_approval AS soloApproval, solo_review AS soloReview, kickoff, version
      FROM project_agent_settings WHERE workspace_id = ?`,
  upsertSettings: `
    INSERT INTO project_agent_settings (workspace_id, mode, solo_executor, solo_isolation, solo_approval, solo_review, kickoff, version, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?9, 1, ?8)
    ON CONFLICT (workspace_id) DO UPDATE SET mode = ?2, solo_executor = ?3, solo_isolation = ?4, solo_approval = ?5, solo_review = ?6,
      kickoff = ?9, version = version + 1, updated_at = ?8
    WHERE version = ?7`,
  role: `
    SELECT workspace_id AS workspaceId, role, enabled, isolation, approval, version, source, source_task_id AS sourceTaskId, source_at AS sourceAt
      FROM project_role_settings WHERE workspace_id = ? AND role = ?`,
  roles: `SELECT role FROM agent_profiles WHERE role <> 'coordinator' ORDER BY rowid`,
  access: `SELECT workspace_access AS access FROM agent_profiles WHERE role = ?`,
  upsertRole: `
    INSERT INTO project_role_settings (workspace_id, role, enabled, isolation, approval, version, updated_at, source, source_task_id, source_at)
    VALUES (?1, ?2, ?3, ?4, ?5, 1, ?7, ?8, ?9, ?10)
    ON CONFLICT (workspace_id, role) DO UPDATE SET enabled = ?3, isolation = ?4, approval = ?5, version = version + 1, updated_at = ?7,
      source = ?8, source_task_id = ?9, source_at = ?10
    WHERE version = ?6`,
  // 排队、在跑、等审批 / 依赖、卡住、待审的步骤都算还有活（subtasks_by_task + tasks 按项目的索引）
  activeSteps: `
    SELECT s.role, count(*) AS n FROM tasks t JOIN subtasks s ON s.task_id = t.id
     WHERE t.workspace_id = ? AND s.status IN ('queued', 'running', 'waiting_approval', 'waiting_dependency', 'blocked', 'review')
     GROUP BY s.role`,
} as const;

/**
 * 项目级助手设置（2026-11-26 已定）。没有行时返回默认值（version 0），第一次保存插入；之后按版本号更新，先到者为准。
 * 默认：团队模式；单人模式直接在项目目录里改、worktree 内自动批准、不审阅；只启用协调和审阅（AU-22），可写角色独立 worktree、只读角色只读。
 */
export class ProjectSettingsRepository implements ProjectSettingsStorePort {
  constructor(
    private readonly db: Database,
    private readonly events: EventLog,
    private readonly clock: Clock,
  ) {}

  get(workspaceId: string): ProjectAgentSettings {
    const row = this.db.get<SettingsRow>(SQL.settings, workspaceId);
    if (!row) return { workspaceId, mode: 'team', soloExecutor: null, soloIsolation: 'direct', soloApproval: 'worktree_auto', soloReview: false, kickoff: true, version: 0 };
    return { ...row, soloReview: row.soloReview === 1, kickoff: row.kickoff === 1 };
  }

  set(workspaceId: string, expectedVersion: number, patch: ProjectSettingsPatch): Change<ProjectAgentSettings> {
    return this.db.transaction(() => {
      const current = this.get(workspaceId);
      if (current.version !== expectedVersion) throw new CodedError('conflict', '项目设置已被修改，请刷新');
      const next = { ...current, ...patch };
      const changed = this.db.run(
        SQL.upsertSettings,
        workspaceId,
        next.mode,
        next.soloExecutor,
        next.soloIsolation,
        next.soloApproval,
        next.soloReview ? 1 : 0,
        expectedVersion,
        this.clock.iso(),
        next.kickoff ? 1 : 0,
      );
      if (changed === 0) throw new CodedError('conflict', '项目设置已被修改，请刷新');
      return { record: this.get(workspaceId), events: [this.events.append(workspaceId, { type: 'project.settings_changed', payload: { role: null } })] };
    });
  }

  role(workspaceId: string, role: string): ProjectRoleSetting {
    const row = this.db.get<RoleRow>(SQL.role, workspaceId, role);
    // 协调和审阅一直在（AU-22）：老项目升级前取消勾选过的审阅行（迁移 052 保留了 enabled = 0）也按启用算，审阅关卡本来就照样用它
    if (row) return { ...row, enabled: row.enabled === 1 || DEFAULT_PROJECT_ROLES.includes(role) };
    // 没有行 = 新项目（老项目升级时已补齐，迁移 052）：只启用协调和审阅
    const access = this.db.get<{ access: string }>(SQL.access, role)?.access;
    const isolation = access === 'worktree_write' ? 'worktree' : 'readonly';
    return { workspaceId, role, enabled: DEFAULT_PROJECT_ROLES.includes(role), isolation, approval: 'worktree_auto', version: 0, source: 'default', sourceTaskId: null, sourceAt: null };
  }

  roles(workspaceId: string): ProjectRoleSetting[] {
    return this.db.all<{ role: string }>(SQL.roles).map(({ role }) => this.role(workspaceId, role));
  }

  setRole(workspaceId: string, role: string, expectedVersion: number, patch: ProjectRolePatch): Change<ProjectRoleSetting> {
    return this.db.transaction(() => {
      const current = this.role(workspaceId, role);
      if (current.version !== expectedVersion) throw new CodedError('conflict', '项目设置已被修改，请刷新');
      const toggled = patch.enabled !== undefined && patch.enabled !== current.enabled;
      const next: ProjectRoleSetting = { ...current, ...patch, ...(toggled ? { source: 'manual', sourceTaskId: null, sourceAt: this.clock.iso() } : {}) };
      return this.write(next, expectedVersion);
    });
  }

  enableForTask(workspaceId: string, role: string, taskId: string): Change<ProjectRoleSetting> | null {
    return this.db.transaction(() => {
      const current = this.role(workspaceId, role);
      if (current.enabled) return null;
      return this.write({ ...current, enabled: true, source: 'task', sourceTaskId: taskId, sourceAt: this.clock.iso() }, current.version);
    });
  }

  activeSteps(workspaceId: string): Record<string, number> {
    return Object.fromEntries(this.db.all<{ role: string; n: number }>(SQL.activeSteps, workspaceId).map((r) => [r.role, r.n]));
  }

  private write(next: ProjectRoleSetting, expectedVersion: number): Change<ProjectRoleSetting> {
    const { workspaceId, role } = next;
    const at = this.clock.iso();
    const changed = this.db.run(SQL.upsertRole, workspaceId, role, next.enabled ? 1 : 0, next.isolation, next.approval, expectedVersion, at, next.source, next.sourceTaskId, next.sourceAt);
    if (changed === 0) throw new CodedError('conflict', '项目设置已被修改，请刷新');
    return { record: this.role(workspaceId, role), events: [this.events.append(workspaceId, { type: 'project.settings_changed', payload: { role } })] };
  }
}
