import { CodedError, type RolePrompt, type RolePromptInput, type RolePromptStorePort } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';

const COLS = 'workspace_id AS workspaceId, role, duty, habits, reporting, version, updated_at AS updatedAt';

/** 按项目、按助手的提示词（AU-21）：主键（项目，角色），存时比对版本。 */
export class RolePromptRepository implements RolePromptStorePort {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  get(workspaceId: string, role: string): RolePrompt | null {
    return this.db.get<RolePrompt>(`SELECT ${COLS} FROM role_prompts WHERE workspace_id = ? AND role = ?`, workspaceId, role) ?? null;
  }

  /** expectedVersion 0 = 还没有这一行（新建）；否则只在版本对上时更新。对不上抛 conflict。 */
  set(input: RolePromptInput): RolePrompt {
    const { workspaceId, role, duty, habits, reporting, expectedVersion } = input;
    const now = this.clock.iso();
    const row =
      expectedVersion === 0
        ? this.db.get<RolePrompt>(
            `INSERT INTO role_prompts (workspace_id, role, duty, habits, reporting, version, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?)
             ON CONFLICT (workspace_id, role) DO NOTHING RETURNING ${COLS}`,
            workspaceId, role, duty, habits, reporting, now,
          )
        : this.db.get<RolePrompt>(
            `UPDATE role_prompts SET duty = ?, habits = ?, reporting = ?, version = version + 1, updated_at = ?
              WHERE workspace_id = ? AND role = ? AND version = ? RETURNING ${COLS}`,
            duty, habits, reporting, now, workspaceId, role, expectedVersion,
          );
    if (!row) throw new CodedError('conflict', '这个助手的提示词刚被改过，重新打开再改');
    return row;
  }
}
