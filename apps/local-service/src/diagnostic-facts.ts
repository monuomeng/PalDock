import { AGENT_ROLES, APP_VERSION_PATTERN, ASSISTANT_STYLES, CHANNEL_STATES, CHECK_STATUSES, EXECUTORS, PROACTIVITY_LEVELS, RUN_END_CODES, RUN_PURPOSES, RUN_STATUSES, type ChannelOverview, type DiagnosticFacts, type RuntimeDiscovery } from '@paldock/contracts';
import type { Store } from '@paldock/storage-sqlite';
import { diskUse } from './disk-use.js';

/** 最近多少次运行。 */
const RUNS = 200;

/** 库里的字符串不直接往外写：不在已知取值里、不像时间或版本号的，一律写成这个。 */
const UNKNOWN = '（认不得的值）';
const matching = (ok: (text: string) => boolean) => (value: string | null | undefined): string | null => (value === null || value === undefined ? null : ok(value) ? value : UNKNOWN);
const oneOf = (list: readonly string[]) => matching((text) => list.includes(text));
/** newId 出的编号：前缀_UUID。 */
const id = matching((text) => /^[a-z]{1,12}_[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(text));
const at = matching((text) => /^\d{4}-\d\d-\d\dT[\d:.]{8,12}Z$/.test(text));
const version = matching((text) => APP_VERSION_PATTERN.test(text));
const role = oneOf(AGENT_ROLES);
const executor = oneOf(EXECUTORS);

/**
 * 诊断包里要问本地服务的几样（P6-06）：数据库、设置、执行器、最近的运行。只有数字、开关、已知取值、时间和版本号；
 * 项目按 1、2、3 编号，不写名字和路径。加新的一项时照样过上面几个函数，用例会在每张表里埋词再搜。
 */
export async function diagnosticFacts(deps: { store: Store; dataRoot: string; dbVersion: number; startedAt: string; runtimes: () => Promise<readonly RuntimeDiscovery[]>; channels: () => readonly ChannelOverview[] }): Promise<DiagnosticFacts> {
  const { store } = deps;
  const [use, runtimes] = await Promise.all([diskUse(deps.dataRoot), deps.runtimes()]);
  const size = store.diagnostics.size();
  const assistant = store.briefs.settings();
  return {
    data: {
      版本: deps.dbVersion,
      本次启动: at(deps.startedAt),
      升级记录: store.diagnostics.migrations().map((m) => ({ 版本: m.version, 时间: at(m.at) })),
      数据库字节: size.bytes,
      其中空闲: size.free,
      各项占用: use.bytes,
      盘上还空着: use.free,
      没权限看的: use.unread,
      各表行数: store.diagnostics.tableRows(),
    },
    settings: {
      说话风格: oneOf(ASSISTANT_STYLES)(assistant.style),
      主动程度: oneOf(PROACTIVITY_LEVELS)(assistant.proactivity),
      每日上限: assistant.dailyCap,
      外部渠道: deps.channels().map(({ settings, status }) => ({ 渠道: oneOf(['feishu', 'telegram'])(settings.provider), 开着: settings.enabled, 用了代理: settings.proxyUrl !== null, 状态: oneOf(CHANNEL_STATES)(status.state), 从: at(status.since) })),
      各角色: store.agents.listProfiles().map((p) => ({ 角色: role(p.role), 执行器: executor(p.executor), 另选了模型: p.model !== null })),
      项目: store.tasks.listWorkspaces().map((w, index) => {
        const grant = store.grants.project(w.id);
        return {
          编号: index + 1,
          类型: oneOf(['project', 'personal'])(w.kind),
          工作方式: oneOf(['current', 'worktree'])(w.workspaceMode),
          远程审批: oneOf(['L0', 'L1', 'L2'])(w.remoteApprovalLevel),
          能在哪里工作: oneOf(['readonly', 'project', 'full'])(grant.access),
          谁批: oneOf(['me', 'coordinator'])(grant.approver),
          联网: oneOf(['off', 'delegated'])(grant.network),
          设了准备命令: w.prepareCommand !== null,
          暂停着: w.pausedReason !== null,
        };
      }),
    },
    executors: runtimes.map((r) => ({ 执行器: executor(r.runtime), 能用: r.available, 版本: version(r.version), 最低要求: version(r.minimumVersion), 没测过这个版本: r.testedVersion !== undefined, 已登录: r.loggedIn ?? null })),
    runs: store.diagnostics.runs(RUNS).map((r) => ({
      运行: id(r.runId),
      任务: id(r.taskId),
      角色: role(r.role),
      执行器: executor(r.executor),
      做什么: oneOf(RUN_PURPOSES)(r.purpose),
      第几次: r.attempt,
      接着上一次: r.resumed === 1,
      状态: oneOf(RUN_STATUSES)(r.status),
      结束原因: oneOf(RUN_END_CODES)(r.endCode),
      开始: at(r.startedAt),
      结束: at(r.endedAt),
      检查: oneOf(CHECK_STATUSES)(r.checkStatus),
      退干净没有: oneOf(['pending', 'exited', 'unverified'])(r.exitState),
      输入: r.inputTokens,
      输出: r.outputTokens,
      执行器版本: version(r.executorVersion),
      程序版本: version(r.appVersion),
    })),
  };
}
