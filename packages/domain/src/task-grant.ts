import type { Enforcement, GrantAccess, GrantException, GrantOp, GrantTier, ProjectGrant, TaskGrantScope } from '@paldock/contracts';
import type { OperationKind } from './approval-policy.js';

/**
 * 项目授权与任务授权（P4-14，2026-11-27 Willem 定）。
 * - 你对整个项目只配置一次：助手可以在哪里工作、需要批准时谁来决定；不再按开发、测试、审阅分别设。
 * - 协调助手派单时从项目授权里给每个子任务划一份范围（任务授权记录）；角色说明、启动参数、宿主审批、团队动态都从这份记录取值。
 * - 换执行器不改范围：范围只来自项目授权和角色，执行器只决定「强制方式」（哪些限制能事前挡住）。
 * 这里只有纯函数和类型；存储在 storage-sqlite，执行在 application。
 */

/** 新项目的默认（2026-11-27 已定）：当前项目 + 协调助手代批，联网可代批。升级来的项目在迁移时写成较严格的一份。 */
export const DEFAULT_PROJECT_GRANT: Omit<ProjectGrant, 'workspaceId' | 'version'> = { access: 'project', approver: 'coordinator', network: 'delegated', externalMcp: [] };

/** 读写角色和只读角色的区别是角色本身的性质（审阅、调研只读），不是你要配置的东西。 */
const READONLY_ROLES = new Set(['reviewer', 'researcher']);

/**
 * 按项目授权和角色算一份任务授权的范围。只读角色和「只读」项目没有写入；
 * 「我来批」时可以代批的一律改为问你；「完全访问」时项目外读写也可以代批，推送、合并、改历史、对外发消息始终问你。
 */
export function deriveScope(
  project: Pick<ProjectGrant, 'access' | 'approver' | 'network'>,
  ctx: { role: string; workspaceMode: 'current' | 'worktree'; cwd: string; projectRoot: string; verify: TaskGrantScope['verify']; artifacts?: TaskGrantScope['artifacts'] },
): TaskGrantScope {
  const readonly = project.access === 'readonly' || READONLY_ROLES.has(ctx.role);
  const full = project.access === 'full';
  const tiers: Record<GrantOp, GrantTier> = {
    read: 'allowed',
    write: readonly ? 'ask_user' : 'allowed',
    run_commands: 'allowed',
    inventory_worktrees: 'allowed',
    install_dependencies: readonly ? 'ask_user' : project.network === 'delegated' ? 'delegable' : 'ask_user',
    network: project.network === 'delegated' ? 'delegable' : 'ask_user',
    delete_in_project: readonly ? 'ask_user' : 'delegable',
    read_outside: 'delegable',
    read_sensitive: 'ask_user',
    launch_outside_sandbox: 'ask_user',
    write_outside: full && !readonly ? 'delegable' : 'ask_user',
    push: 'ask_user',
    merge: 'ask_user',
    rewrite_history: 'ask_user',
    send_external: 'ask_user',
  };
  if (project.approver === 'me') for (const op of Object.keys(tiers) as GrantOp[]) if (tiers[op] === 'delegable') tiers[op] = 'ask_user';
  return {
    role: ctx.role,
    workspaceMode: ctx.workspaceMode,
    cwd: ctx.cwd,
    verify: ctx.verify,
    readDirs: [ctx.projectRoot],
    writeDirs: readonly ? [] : [ctx.cwd],
    tiers,
    network: project.network,
    artifacts: ctx.artifacts ?? [],
  };
}

/** 现有的操作分类 → 授权里的操作。 */
export function grantOpOf(operation: OperationKind): GrantOp {
  switch (operation) {
    case 'read':
      return 'read';
    case 'write_in_worktree':
      return 'write';
    case 'run_tests':
    case 'run_command_in_worktree':
      return 'run_commands';
    case 'install_dependencies':
      return 'install_dependencies';
    case 'network_in_worktree':
      return 'network';
    case 'delete_in_worktree':
      return 'delete_in_project';
    case 'push_remote':
      return 'push';
    case 'merge_branch':
      return 'merge';
    case 'rewrite_git_history':
      return 'rewrite_history';
    case 'write_outside_worktree':
    case 'delete_outside_worktree':
    case 'expand_permissions':
      return 'write_outside';
    case 'send_external_message':
      return 'send_external';
  }
}

/**
 * 一次请求按授权怎么处理：已在范围内 → 宿主放行；有同指纹的例外 → 宿主放行；
 * 可以代批 → 交协调助手（独立协调回合）；其余问你。
 */
export function routeByGrant(scope: TaskGrantScope, exceptions: readonly GrantException[], op: GrantOp, fingerprint: string | null): 'allow' | 'coordinator' | 'user' {
  const tier = scope.tiers[op];
  if (tier === 'allowed') return 'allow';
  if (fingerprint && exceptions.some((e) => e.op === op && e.fingerprint === fingerprint)) return 'allow';
  return tier === 'delegable' ? 'coordinator' : 'user';
}

/**
 * 范围指纹：同一个产物（哈希）、同一个运行目标、同一组目录、同样的网络、没有新增上传，才算「同范围」。
 * 只凭脚本文件名相同不算（2026-11-27 已定）。字段按键排序后拼接，调用方负责算好哈希。
 */
export function scopeFingerprint(parts: { target: string; artifactSha256?: string | null; dirs?: readonly string[]; network?: string; upload?: boolean }): string {
  const dirs = [...(parts.dirs ?? [])].map((d) => d.replaceAll('\\', '/').toLowerCase()).sort();
  return JSON.stringify({ a: parts.artifactSha256 ?? null, d: dirs, n: parts.network ?? 'none', t: parts.target.replaceAll('\\', '/').toLowerCase(), u: parts.upload ?? false });
}

const OP_TEXT: Record<GrantOp, string> = {
  read: '读项目文件',
  write: '改项目文件',
  run_commands: '运行构建和测试',
  inventory_worktrees: '只读盘点本仓库已登记的工作树',
  install_dependencies: '联网安装依赖',
  network: '其他联网',
  delete_in_project: '在项目里大范围删除',
  read_outside: '读项目外的文件',
  read_sensitive: '读敏感路径（凭据、密钥）',
  launch_outside_sandbox: '首次在沙箱外运行程序',
  write_outside: '项目外写入',
  push: '推送远端',
  merge: '合并分支',
  rewrite_history: '改写提交历史',
  send_external: '对外发消息',
};

const ACCESS_TEXT: Record<GrantAccess, string> = { readonly: '只读', project: '当前项目', full: '完全访问' };

/** 项目页上的一句话规则（2026-11-27 已定：用户能看懂、能改）。按开发角色算。 */
export function projectGrantRule(project: Pick<ProjectGrant, 'access' | 'approver' | 'network'>): string {
  const scope = deriveScope(project, { role: 'developer', workspaceMode: 'current', cwd: '', projectRoot: '', verify: null });
  const pick = (tier: GrantTier) => (Object.keys(scope.tiers) as GrantOp[]).filter((op) => scope.tiers[op] === tier).map((op) => OP_TEXT[op]);
  const who = project.approver === 'coordinator' ? '由协调助手代批' : '由我来批';
  const parts = [`${ACCESS_TEXT[project.access]}，${who}。`, `允许${pick('allowed').join('、')}。`];
  const delegable = pick('delegable');
  if (delegable.length > 0) parts.push(`${delegable.join('、')}由协调助手按任务判断。`);
  parts.push(`${pick('ask_user').join('、')}时问我。`);
  return parts.join('');
}

/** 发给助手的授权说明：它知道什么不用申请、什么会被问。 */
export function scopeBrief(scope: TaskGrantScope): string {
  const pick = (tier: GrantTier) => (Object.keys(scope.tiers) as GrantOp[]).filter((op) => scope.tiers[op] === tier).map((op) => OP_TEXT[op]);
  const lines = [`- 可以直接做：${pick('allowed').join('、')}。`];
  const delegable = pick('delegable');
  if (delegable.length > 0) lines.push(`- 需要时直接去做，由 PalDock 按授权判断（拿不准再问用户）：${delegable.join('、')}。`);
  lines.push(`- 会停下来问用户：${pick('ask_user').join('、')}。确实需要时说清为了完成什么、为什么现在需要。`);
  return lines.join('\n');
}

/**
 * 各执行器在各平台上能把哪些限制挡在执行前（P4-13 能力表，docs/phases/team-delegation/plan.md §5）。
 * 只列实测过的；没列的一律 unverified。实测更新后改这里，界面和派单前的差异提示跟着变。
 */
const GRANT_ENFORCEMENT: Record<string, Partial<Record<GrantOp, Enforcement>>> = {
  // P3-00：workspace-write 在 Windows 上不限制写入，PalDock 收不到请求
  'codex/win32': { write: 'none', write_outside: 'none', read: 'sandbox' },
  // P3-00：文件工具经宿主审批可拦；Shell 只能按命令文本拦
  'claude/win32': { write_outside: 'host_text', install_dependencies: 'host_text', network: 'host_text', launch_outside_sandbox: 'host_text', push: 'host_text', merge: 'host_text', rewrite_history: 'host_text' },
};

export function grantEnforcementOf(executor: string, platform: string, op: GrantOp): Enforcement {
  return GRANT_ENFORCEMENT[`${executor}/${platform}`]?.[op] ?? 'unverified';
}

const WEAK: ReadonlySet<Enforcement> = new Set(['host_text', 'host_post', 'none', 'unverified']);
const ENFORCEMENT_TEXT: Record<Enforcement, string> = {
  sandbox: '执行器沙箱事前挡住',
  host_pre: 'PalDock 事前拦住',
  host_text: '命令里写明的能事前拦住，脚本内部做的挡不住',
  host_post: '只能事后核对',
  none: '挡不住，PalDock 也收不到请求',
  unverified: '还没实测',
};

/**
 * 派单前要告诉你的差异（2026-11-27 已定）：范围里要问人的操作，在这个执行器、这个平台上不能确定事前挡住的。
 * 返回给人看的句子；空表示没有要提醒的。
 */
export function enforcementGaps(executor: string, platform: string, scope: TaskGrantScope): string[] {
  return (Object.keys(scope.tiers) as GrantOp[])
    .filter((op) => scope.tiers[op] !== 'allowed')
    .map((op) => [op, grantEnforcementOf(executor, platform, op)] as const)
    .filter(([, e]) => WEAK.has(e) && e !== 'unverified')
    .map(([op, e]) => `${OP_TEXT[op]}：${ENFORCEMENT_TEXT[e]}`);
}
