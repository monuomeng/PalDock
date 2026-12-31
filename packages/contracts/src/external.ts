import { z } from 'zod';
import type { McpToolDefinition } from './ipc.js';

/**
 * 对外 MCP 接口（试验）：让外部的 MCP 客户端（例如 Claude Desktop、claude CLI）按规范读写 PalDock。
 * 认证用「外部客户端令牌」：桌面设置里生成、可作废、限定开放哪些项目；库里只存哈希。
 * 只开放读和「给会话发一句话」：没有审批、确认计划、写文件之类的工具。每次调用写审计。
 */
export interface ExternalClientRecord {
  id: string;
  name: string;
  /** 能看到的项目；空数组表示一个都看不到。 */
  workspaceIds: string[];
  /** 只绑定一个会话时的会话 ID（P4-06）：只能列出、读写这一个会话；项目只有它所在的那个。 */
  sessionId: string | null;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

/** 设置页看到的一条令牌。 */
export interface ExternalClientView extends ExternalClientRecord {
  /** 范围里有个人空间：个人空间不再对外开放，这个令牌已不能用（没作废也一样）。 */
  personalClosed: boolean;
}

/** send_message 最多等协调助手回复多久（秒）。MCP 客户端的单次工具调用多有超时，取得保守。 */
export const EXTERNAL_REPLY_WAIT_DEFAULT_S = 45;
export const EXTERNAL_REPLY_WAIT_MAX_S = 110;

const Id = z.string().min(1).max(200);

export const EXTERNAL_TOOLS = {
  list_projects: {
    description: '列出这个令牌能看到的 PalDock 项目（ID、名称、目录）。',
    args: z.object({}).strict(),
  },
  list_sessions: {
    description:
      '列出项目里和协调助手的对话会话（不含已归档的，最近活跃的在前；令牌绑定了某个会话时只列这一个）。项目里没有未归档的会话时，会新建一个空会话并返回它。',
    args: z.object({ projectId: Id.describe('list_projects 返回的项目 ID') }).strict(),
  },
  read_messages: {
    description: '读会话里最近的消息（从旧到新）。',
    args: z
      .object({
        sessionId: Id.describe('list_sessions 返回的会话 ID'),
        limit: z.number().int().min(1).max(100).default(20).describe('最多返回几条，默认 20'),
      })
      .strict(),
  },
  send_message: {
    description:
      '给会话发一句话，交给协调助手处理，并等它回复。协调助手知道这句是客户端发来的，不当作用户本人的确认或回答。等到了返回回复；超时返回 status=processing，之后用 read_messages 读。' +
      '协调助手可能会提计划，计划仍要用户在 PalDock 桌面上确认。',
    args: z
      .object({
        sessionId: Id.describe('list_sessions 返回的会话 ID'),
        text: z.string().trim().min(1).max(4000).describe('要说的话'),
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(EXTERNAL_REPLY_WAIT_MAX_S)
          .default(EXTERNAL_REPLY_WAIT_DEFAULT_S)
          .describe(`最多等回复多少秒，默认 ${EXTERNAL_REPLY_WAIT_DEFAULT_S}`),
      })
      .strict(),
  },
  list_tasks: {
    description: '列出项目里最近的任务（ID、标题、状态）。',
    args: z
      .object({
        projectId: Id.describe('list_projects 返回的项目 ID'),
        limit: z.number().int().min(1).max(50).default(20),
      })
      .strict(),
  },
  get_task: {
    description: '读一个任务的状态：计划节点、各节点的状态与阶段、集成分支。',
    args: z.object({ taskId: Id.describe('list_tasks 返回的任务 ID') }).strict(),
  },
} as const;

export type ExternalToolName = keyof typeof EXTERNAL_TOOLS;

export function externalToolDefinitions(): McpToolDefinition[] {
  return Object.entries(EXTERNAL_TOOLS).map(([name, tool]) => ({
    name,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.args, { io: 'input' }) as Record<string, unknown>,
  }));
}

/** 本地服务启动时写在数据根下、退出时删掉：外部 MCP 服务据此找到本机 IPC 端点（Windows 上管道名每次启动都随机）。 */
export const EXTERNAL_ENDPOINT_FILE = 'external-endpoint.json';
/** 外部 MCP 客户端启动对外服务的方式（Claude Desktop 的 mcpServers 一项）；env 里的令牌由调用方填。 */
export interface ExternalLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface ExternalEndpoint {
  ipcPath: string;
  pid: number;
  serviceVersion: string;
}

export interface ExternalClientStorePort {
  create(input: { name: string; tokenHash: string; workspaceIds: string[]; sessionId?: string | null }): ExternalClientRecord;
  list(): ExternalClientRecord[];
  /** 没作废的才返回。 */
  byTokenHash(tokenHash: string): ExternalClientRecord | undefined;
  revoke(id: string): boolean;
  touch(id: string): void;
}
