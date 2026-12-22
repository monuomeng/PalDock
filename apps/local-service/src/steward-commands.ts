import type { CoordinatorService, CredentialPort, InspectionService, StewardService } from '@paldock/application';
import type { InspectionSettingsView, StorePort } from '@paldock/contracts';
import type { Handlers, StewardCommand } from './commands.js';

const HAND_OVER_TEXT = {
  // 同一条上一次交接还在排队或在跑（审 0490f63 K3）：不再开一轮
  busy: '这条已经交给助手了，回复在对话里。',
  other_session: '这个对话不是这个项目的。',
} as const;

const NO_WATCH = { issues: false, prs: false, assigned: false, actions: false, urgentLabels: [] };

/**
 * 巡检的令牌（监督答复第一节 2）：第一次用时从系统凭据库读，读到的放进程内存；不进库、不进日志、不进任何返回。
 * 读不到的不记，下次再读。换令牌 = 先写凭据库、丢掉缓存，再用同一个名字调 configure。
 */
export class GithubTokens {
  private readonly cache = new Map<string, string>();

  constructor(private readonly credentials: CredentialPort) {}

  /** 这个项目的令牌在凭据库里那一项的名字。 */
  static nameOf(workspaceId: string): string {
    return `paldock/github/${workspaceId}`;
  }

  async read(name: string): Promise<string | null> {
    const cached = this.cache.get(name);
    if (cached !== undefined) return cached;
    const secret = (await this.credentials.read(name).catch(() => undefined))?.secret || null;
    if (secret) this.cache.set(name, secret);
    return secret;
  }

  /** 写进或删掉这个项目的令牌，返回给 configure 的凭据名（删掉为 null）。 */
  async save(workspaceId: string, token: string | null): Promise<string | null> {
    const name = GithubTokens.nameOf(workspaceId);
    this.cache.delete(name);
    if (token === null) {
      await this.credentials.remove(name);
      return null;
    }
    await this.credentials.write(name, { user: 'github', secret: token });
    return name;
  }
}

export interface StewardCommandDeps {
  store: StorePort;
  steward: StewardService;
  inspection: InspectionService;
  coordinator: CoordinatorService;
  tokens: GithubTokens;
  /** 正在打开巡检的项目：那一次的出事不另说（回执已经说了）。 */
  enabling: Set<string>;
  log: (message: string) => void;
}

/** 系统凭据库存不进去（审 cc2f131 小 3）：以前抛普通错误，页面上只看到「内部错误」；原因写日志，不带令牌。 */
const TOKEN_SAVE_FAILED = '系统凭据库存不进去，令牌没变。过一会儿再试，或者先不带令牌查。';

function settingsView(store: StorePort, inspection: InspectionService, steward: StewardService, workspaceId: string): InspectionSettingsView {
  const src = store.inspection.source(workspaceId);
  return {
    workspaceId,
    connected: src !== null,
    enabled: src?.enabled ?? false,
    repo: src ? `${src.owner}/${src.repo}` : null,
    defaultBranch: src?.defaultBranch ?? null,
    branches: src?.branches ?? [],
    watch: src?.watch ?? NO_WATCH,
    login: src?.login ?? null,
    hasToken: (src?.credential ?? null) !== null,
    intervalMinutes: src?.enabled ? inspection.intervalMinutes(src) : null,
    status: steward.inspectColumn(workspaceId),
  };
}

/** 项目管家的桌面命令（P5 第三片接线）：只接桌面，没有 MCP 工具、没有渠道命令。 */
export function stewardHandlers({ store, steward, inspection, coordinator, tokens, enabling, log }: StewardCommandDeps): Pick<Handlers, StewardCommand> {
  return {
    'steward.board': () => steward.board(),
    'steward.project': ({ workspaceId, before, limit }) => steward.project(workspaceId, { ...(before ? { before } : {}), ...(limit ? { limit } : {}) }),
    'steward.setStage': ({ workspaceId, stage }) => steward.setStage(workspaceId, stage),
    'steward.setMilestone': ({ workspaceId, title, on }) => steward.setMilestone(workspaceId, title, on),
    'steward.acknowledge': ({ hitId }) => steward.acknowledge(hitId),
    'steward.hitToTodo': ({ hitId }) => {
      const { ok, text } = steward.hitToTodo(hitId, 'desk');
      return { ok, text };
    },
    'steward.handOver': ({ hitId, sessionId }) => {
      const handed = steward.handOver(hitId);
      if (!handed) return { ok: false, text: '这条命中已经不在了，或者这个项目没接巡检。', sessionId: null };
      const woke = coordinator.handOver(handed.workspaceId, sessionId ?? null, hitId, handed.line, handed.prompt);
      if (typeof woke === 'object') return { ok: true, text: 'woke' in woke ? '交给助手了，回复在对话里。' : HAND_OVER_TEXT.busy, sessionId: 'woke' in woke ? woke.woke : woke.busy };
      return { ok: false, text: HAND_OVER_TEXT[woke], sessionId: null };
    },
    'steward.ruleAdd': ({ workspaceId, kind, label }) => steward.addRule(workspaceId, kind, label ?? null, 'page'),
    'steward.rulePause': ({ ruleId, paused }) => steward.pauseRule(ruleId, paused),
    'steward.ruleRemove': ({ ruleId }) => steward.removeRule(ruleId),
    'inspection.view': ({ workspaceId }) => settingsView(store, inspection, steward, workspaceId),
    'inspection.enable': async ({ workspaceId, login }) => {
      enabling.add(workspaceId);
      try {
        return await inspection.enable(workspaceId, login === undefined ? {} : { login });
      } finally {
        enabling.delete(workspaceId);
      }
    },
    'inspection.disable': ({ workspaceId }) => {
      inspection.disable(workspaceId);
      return { ok: true, text: '巡检关了，不再查。记下的命中留着。' };
    },
    'inspection.configure': async ({ workspaceId, branches, watch, login, token }) => {
      if (!store.inspection.source(workspaceId)) return { ok: false, text: '这个项目还没接巡检。先打开一次巡检。' };
      let credential: string | null | undefined;
      try {
        credential = token === undefined ? undefined : await tokens.save(workspaceId, token);
      } catch (error) {
        // 令牌只在内存：万一凭据库的报错里带了原文，写日志前去掉
        const message = error instanceof Error ? error.message : String(error);
        const reason = token ? message.split(token).join('…') : message;
        log(`inspection: credential store failed for ${workspaceId}: ${reason}`);
        return { ok: false, text: TOKEN_SAVE_FAILED };
      }
      return inspection.configure(workspaceId, {
        ...(branches ? { branches } : {}),
        ...(watch ? { watch } : {}),
        ...(login !== undefined ? { login } : {}),
        ...(credential !== undefined ? { credential } : {}),
      });
    },
    'inspection.checkNow': async ({ workspaceId }) => ({ text: await inspection.checkNow(workspaceId) }),
  };
}
