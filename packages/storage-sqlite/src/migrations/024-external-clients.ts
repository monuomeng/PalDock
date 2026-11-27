/**
 * 对外 MCP 接口（P4-06，试验版并入）：外部客户端令牌。只存令牌的 sha256；作废后保留记录（审计里还会引用）。约定同 001。
 * - session_id：令牌只绑定一个会话时的会话 ID（只能读写这一个会话），否则为 null。
 * - messages.source：消息从哪个外部客户端来（客户端名称）；飞书 / Telegram 仍记在 channel。
 */
export const externalClientsSchema = /* sql */ `
CREATE TABLE external_clients (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  -- 能看到的项目 ID，JSON 数组
  workspace_ids TEXT NOT NULL CHECK (json_valid(workspace_ids) AND json_type(workspace_ids) = 'array'),
  created_at    TEXT NOT NULL,
  revoked_at    TEXT,
  last_used_at  TEXT,
  session_id    TEXT
) STRICT;
ALTER TABLE messages ADD COLUMN source TEXT;
`;
