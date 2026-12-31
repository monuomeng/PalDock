import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  CodedError,
  EXTERNAL_TOOLS,
  externalToolDefinitions,
  type ExternalClientRecord,
  type ExternalClientView,
  type ExternalLaunch,
  type ExternalToolName,
  type McpToolDefinition,
  type StorePort,
} from '@paldock/contracts';
import type { CoordinatorService } from './coordinator.js';
import { isPersonalSpace } from './personal-space.js';
import type { TaskService } from './task-service.js';

export interface ExternalMcpDeps {
  store: StorePort;
  coordinator: CoordinatorService;
  tasks: TaskService;
  /** Claude Desktop 等客户端启动对外服务的命令（由本地服务按安装位置给出）；没有时设置页不给配置。 */
  launch?: () => ExternalLaunch | undefined;
  /** 等协调助手回复时的轮询间隔（测试里调小）。 */
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const TOKEN_PREFIX = 'pdx_';
/** 范围里有个人空间的令牌（以前生成的）：客户端调任何工具都回这一句。 */
const PERSONAL_CLOSED = '个人空间不再对外开放，这个令牌已不能用。请在 PalDock 的「设置 → 对外接口」里作废它，再给代码项目生成一个新的';
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * 对外 MCP 接口（试验）：外部客户端令牌的生成、作废、认证，以及六个工具。
 * 令牌只在生成时返回一次，库里只存 sha256；每个令牌限定能看到的项目，越界一律按「不存在」回。
 * 只有读和 send_message（对协调助手说一句话，写明是这个客户端发来的）；协调助手能做的事照旧受计划确认与审批约束。
 * 每次认证和工具调用写一条审计（actor `external:<客户端 ID>`）。
 */
export class ExternalMcpService {
  private readonly pollMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: ExternalMcpDeps) {
    this.pollMs = deps.pollMs ?? 500;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  // ---- 令牌（只在桌面有入口）----

  list(): ExternalClientView[] {
    return this.deps.store.externalClients.list().map((c) => ({ ...c, personalClosed: this.coversPersonal(c) }));
  }

  /** 范围里有个人空间吗（直接给的，或绑的是它的一个会话）：有就整个令牌都不能用。生成时已经不许，这里管以前生成的。 */
  private coversPersonal(client: ExternalClientRecord): boolean {
    const { store } = this.deps;
    const session = client.sessionId ? store.coordinator.getMainSession(client.sessionId) : undefined;
    return [...client.workspaceIds, ...(session ? [session.workspaceId] : [])].some((id) => isPersonalSpace(store, id));
  }

  /** 生成令牌：开放若干项目，或只绑定一个会话（sessionId，项目随会话）。返回令牌原文和可以直接粘进 Claude Desktop 的配置。 */
  create(name: string, workspaceIds: string[], sessionId?: string): { client: ExternalClientRecord; token: string; config: string | null } {
    const { store } = this.deps;
    const session = sessionId ? store.coordinator.getMainSession(sessionId) : undefined;
    if (sessionId && !session) throw new CodedError('not_found', '会话不存在');
    const unique = session ? [session.workspaceId] : [...new Set(workspaceIds)];
    for (const id of unique) if (!store.tasks.getWorkspace(id)) throw new CodedError('not_found', '项目不存在');
    // 个人空间不开放给外部客户端：直接给项目、只绑定一个会话都一样
    if (unique.some((id) => isPersonalSpace(store, id))) throw new CodedError('bad_request', '个人空间不能开放给外部客户端，请选代码项目或项目里的会话');
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const client = store.externalClients.create({ name, tokenHash: hashOf(token), workspaceIds: unique, sessionId: session?.sessionId ?? null });
    store.audit.append('desktop', 'external.create', client.id, session ? 'session:1' : `projects:${unique.length}`);
    return { client, token, config: this.config(token) };
  }

  /** Claude Desktop 的 claude_desktop_config.json 里 mcpServers 的一项；token 缺省时留占位。 */
  config(token = '<在这里填令牌>'): string | null {
    const launch = this.deps.launch?.();
    if (!launch) return null;
    return JSON.stringify({ mcpServers: { paldock: { ...launch, env: { ...launch.env, PALDOCK_EXTERNAL_TOKEN: token } } } }, null, 2);
  }

  revoke(id: string): void {
    if (!this.deps.store.externalClients.revoke(id)) throw new CodedError('not_found', '令牌不存在或已作废');
    this.deps.store.audit.append('desktop', 'external.revoke', id, 'ok');
  }

  // ---- MCP ----

  authenticate(token: string): ExternalClientRecord | undefined {
    if (!token.startsWith(TOKEN_PREFIX)) return undefined;
    const client = this.deps.store.externalClients.byTokenHash(hashOf(token));
    this.deps.store.audit.append(client ? `external:${client.id}` : 'external:unknown', 'ext.hello', null, client ? 'ok' : 'denied:invalid_token');
    if (client) this.deps.store.externalClients.touch(client.id);
    return client;
  }

  tools(): McpToolDefinition[] {
    return externalToolDefinitions();
  }

  async call(client: ExternalClientRecord, tool: string, rawArgs: unknown): Promise<unknown> {
    const actor = `external:${client.id}`;
    const audit = (target: string | null, result: string) => this.deps.store.audit.append(actor, `ext.${tool.slice(0, 64)}`, target, result);
    // 每次调用都重新读令牌：桌面上作废后立即生效
    const current = this.deps.store.externalClients.list().find((c) => c.id === client.id);
    if (!current || current.revokedAt) {
      audit(null, 'denied:revoked');
      throw new CodedError('unauthorized', '令牌已作废');
    }
    if (this.coversPersonal(current)) {
      audit(null, 'denied:personal_space');
      throw new CodedError('unauthorized', PERSONAL_CLOSED);
    }
    if (!(tool in EXTERNAL_TOOLS)) {
      audit(null, 'denied:unknown_tool');
      throw new CodedError('bad_request', `没有这个工具：${tool}`);
    }
    const parsed = EXTERNAL_TOOLS[tool as ExternalToolName].args.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      audit(null, 'denied:bad_args');
      throw new CodedError('bad_request', parsed.error.issues[0]?.message ?? '参数错误');
    }
    const args = parsed.data as Record<string, unknown>;
    const target = (args.sessionId ?? args.projectId ?? args.taskId ?? null) as string | null;
    try {
      const value = await this.dispatch(current, tool as ExternalToolName, args);
      audit(target, tool === 'send_message' ? `ok:${(value as { status: string }).status}` : 'ok');
      return value;
    } catch (error) {
      audit(target, `error:${error instanceof CodedError ? error.code : 'internal'}`);
      throw error;
    }
  }

  private async dispatch(client: ExternalClientRecord, tool: ExternalToolName, args: Record<string, unknown>): Promise<unknown> {
    const { store, coordinator, tasks } = this.deps;
    switch (tool) {
      case 'list_projects':
        return {
          projects: client.workspaceIds
            .map((id) => store.tasks.getWorkspace(id))
            .filter((w) => w !== undefined)
            .map((w) => ({ id: w.id, name: w.name, rootPath: w.rootPath })),
        };
      case 'list_sessions': {
        const workspaceId = this.project(client, args.projectId as string);
        const sessions = client.sessionId ? [store.coordinator.getMainSession(client.sessionId)!].filter(Boolean) : coordinator.sessions(workspaceId);
        return { sessions: sessions.map((s) => ({ sessionId: s.sessionId, title: s.title, createdAt: s.createdAt })) };
      }
      case 'read_messages': {
        const sessionId = this.sessionOf(client, args.sessionId as string);
        return { messages: store.coordinator.recentMessages(sessionId, args.limit as number).map(messageView) };
      }
      case 'send_message':
        return this.send(client, this.sessionOf(client, args.sessionId as string), args.text as string, args.waitSeconds as number);
      case 'list_tasks': {
        const workspaceId = this.project(client, args.projectId as string);
        return {
          tasks: store.tasks
            .listTasksOfWorkspace(workspaceId, args.limit as number)
            .filter(({ task }) => this.taskVisible(client, task.id))
            .map(({ task, lastActivityAt }) => ({
            id: task.id,
            title: task.title,
            status: task.status,
            lastActivityAt,
          })),
        };
      }
      case 'get_task': {
        const task = store.tasks.getTask(args.taskId as string);
        if (!task || !client.workspaceIds.includes(task.workspaceId) || !this.taskVisible(client, task.id)) throw new CodedError('not_found', '任务不存在');
        const detail = tasks.getTask(task.id);
        return {
          id: task.id,
          title: task.title,
          goal: task.goal,
          status: task.status,
          integrationBranch: task.integrationBranch,
          plan: detail.plan && {
            revision: detail.plan.plan.revision,
            status: detail.plan.plan.status,
            nodes: detail.plan.nodes.map(({ node, subtask, executor }) => ({
              key: node.key,
              title: node.title,
              role: node.role,
              executor,
              dependsOn: node.dependsOn,
              status: subtask?.status ?? 'not_started',
              stage: subtask?.gateStage ?? null,
              statusReason: subtask?.statusReason ?? null,
            })),
          },
        };
      }
    }
  }

  /** 说一句话并等协调助手处理完这次唤醒；超时返回 processing（消息已经进会话，不会丢）。 */
  private async send(client: ExternalClientRecord, sessionId: string, text: string, waitSeconds: number) {
    const { store, coordinator } = this.deps;
    const sent = coordinator.send(sessionId, text, `${client.id}:${randomUUID()}`, client.name);
    if (!sent) throw new CodedError('internal', '消息没有写进会话');
    const deadline = Date.now() + waitSeconds * 1000;
    const wake = () => store.coordinator.listWakes(sessionId, 50).find((w) => w.id === sent.wakeId);
    // 只回这次唤醒的 Run 说的话；同一会话里桌面或别的客户端同时说话，不会混进来
    const replies = () => {
      const runId = wake()?.runId;
      if (!runId) return [];
      return store.coordinator
        .recentMessages(sessionId, 50)
        .filter((m) => m.id > sent.messageId && m.role === 'assistant' && m.runId === runId)
        .map(messageView);
    };
    for (;;) {
      const state = wake()?.status;
      if (state && state !== 'pending' && state !== 'running') {
        return { status: state === 'done' ? 'replied' : state, replies: replies() };
      }
      if (Date.now() >= deadline) {
        return { status: 'processing', replies: replies(), hint: '协调助手还在处理，稍后用 read_messages 读回复' };
      }
      await this.sleep(Math.min(this.pollMs, Math.max(0, deadline - Date.now())));
    }
  }

  /** 绑定单会话的令牌只看得到从那个会话发起的任务。 */
  private taskVisible(client: ExternalClientRecord, taskId: string): boolean {
    return !client.sessionId || this.deps.coordinator.sessionOfTask(taskId) === client.sessionId;
  }

  private project(client: ExternalClientRecord, projectId: string): string {
    if (!client.workspaceIds.includes(projectId) || !this.deps.store.tasks.getWorkspace(projectId)) throw new CodedError('not_found', '项目不存在');
    return projectId;
  }

  private sessionOf(client: ExternalClientRecord, sessionId: string): string {
    const session = this.deps.store.coordinator.getMainSession(sessionId);
    // 绑定单会话的令牌只认那一个会话；越界和不存在一样回答
    if (!session || !client.workspaceIds.includes(session.workspaceId) || (client.sessionId && client.sessionId !== session.sessionId)) throw new CodedError('not_found', '会话不存在');
    return session.sessionId;
  }
}

const messageView = (m: { id: number; role: string; body: string; createdAt: string }) => ({ id: m.id, role: m.role, text: m.body, createdAt: m.createdAt });
