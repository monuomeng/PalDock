// 权限矩阵（docs/design/07-permission-matrix.md）的钉住测试：表一每一行按 deriveScope、grantEnforcementOf 对一遍，
// 表二每个审计代码在 run-supervisor.ts 里都要找得到，「从不到宿主的命令」那一节依据的启动参数也钉住。改规则时先改文档和这张表。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Enforcement, GrantAccess, GrantApprover, GrantNetwork, GrantOp, GrantTier } from '@paldock/contracts';
import { deriveScope, grantEnforcementOf, OP_TEXT } from '@paldock/domain';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..', '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const DOC = read('docs/design/07-permission-matrix.md');

type Project = { access: GrantAccess; approver: GrantApprover; network: GrantNetwork };
const DEFAULT: Project = { access: 'project', approver: 'coordinator', network: 'delegated' };
const tierOf = (project: Project, role: string, op: GrantOp): GrantTier =>
  deriveScope(project, { role, workspaceMode: 'worktree', cwd: '/w', projectRoot: '/p', verify: null }).tiers[op];

const A = 'allowed';
const D = 'delegable';
const U = 'ask_user';
/** 表一：默认（可写角色）、只读角色、「我来批」、联网关、完全访问；Claude / Codex 在 Windows 上实测的能力。 */
const TABLE: Record<GrantOp, { writer: GrantTier; readonly: GrantTier; me: GrantTier; networkOff: GrantTier; full: GrantTier; claude: Enforcement; codex: Enforcement }> = {
  read: { writer: A, readonly: A, me: A, networkOff: A, full: A, claude: 'unverified', codex: 'sandbox' },
  write: { writer: A, readonly: U, me: A, networkOff: A, full: A, claude: 'unverified', codex: 'unverified' },
  run_commands: { writer: A, readonly: A, me: A, networkOff: A, full: A, claude: 'unverified', codex: 'unverified' },
  inventory_worktrees: { writer: A, readonly: A, me: A, networkOff: A, full: A, claude: 'unverified', codex: 'unverified' },
  install_dependencies: { writer: D, readonly: U, me: U, networkOff: U, full: D, claude: 'host_text', codex: 'unverified' },
  network: { writer: D, readonly: D, me: U, networkOff: U, full: D, claude: 'host_text', codex: 'none' },
  delete_in_project: { writer: D, readonly: U, me: U, networkOff: D, full: D, claude: 'unverified', codex: 'unverified' },
  read_outside: { writer: D, readonly: D, me: U, networkOff: D, full: D, claude: 'unverified', codex: 'unverified' },
  read_sensitive: { writer: U, readonly: U, me: U, networkOff: U, full: U, claude: 'unverified', codex: 'unverified' },
  launch_outside_sandbox: { writer: U, readonly: U, me: U, networkOff: U, full: U, claude: 'host_text', codex: 'sandbox' },
  write_outside: { writer: U, readonly: U, me: U, networkOff: U, full: D, claude: 'host_text', codex: 'sandbox' },
  push: { writer: U, readonly: U, me: U, networkOff: U, full: U, claude: 'host_text', codex: 'unverified' },
  merge: { writer: U, readonly: U, me: U, networkOff: U, full: U, claude: 'host_text', codex: 'unverified' },
  rewrite_history: { writer: U, readonly: U, me: U, networkOff: U, full: U, claude: 'host_text', codex: 'unverified' },
  send_external: { writer: U, readonly: U, me: U, networkOff: U, full: U, claude: 'unverified', codex: 'unverified' },
  start_process: { writer: U, readonly: U, me: U, networkOff: U, full: U, claude: 'host_pre', codex: 'host_pre' },
};

/** 表二的审计代码（宿主另外判的规则）。 */
const HOST_CODES = [
  'deny:cancelled', 'deny:kickoff', 'deny:personal_readonly', 'deny:protected_path', 'deny:git_write', 'deny:readonly', 'ask:remote_change',
  'allow:read_job_log', 'allow:reply_readonly', 'allow:coordinator_readonly', 'deny:coordinator_test', 'deny:tests_while_editing', 'allow:grant:inventory_worktrees',
  'allow:delegate_readonly', 'deny:delegate_seat', 'allow:look', 'deny:env_names', 'deny:credential_sweep', 'deny:git_remote_redacted', 'ask:script_credentials', 'deny:split_request', 'deny:readonly_install', 'deny:judge_failed',
];

describe('权限矩阵（docs/design/07-permission-matrix.md）', () => {
  it('表一覆盖所有授权类别，每一行写着类别名', () => {
    expect(Object.keys(TABLE).sort()).toEqual(Object.keys(OP_TEXT).sort());
    for (const op of Object.keys(TABLE)) expect(DOC, op).toMatch(new RegExp(`^\\| ${op} `, 'm'));
  });

  it('表一的分层和 deriveScope 一致（默认、只读角色、我来批、联网关、完全访问）', () => {
    for (const [op, row] of Object.entries(TABLE) as [GrantOp, (typeof TABLE)[GrantOp]][]) {
      expect(tierOf(DEFAULT, 'developer', op), `${op} 默认`).toBe(row.writer);
      expect(tierOf(DEFAULT, 'reviewer', op), `${op} 审阅`).toBe(row.readonly);
      expect(tierOf(DEFAULT, 'researcher', op), `${op} 调研`).toBe(row.readonly);
      expect(tierOf({ ...DEFAULT, approver: 'me' }, 'developer', op), `${op} 我来批`).toBe(row.me);
      expect(tierOf({ ...DEFAULT, network: 'off' }, 'developer', op), `${op} 联网关`).toBe(row.networkOff);
      expect(tierOf({ ...DEFAULT, access: 'full' }, 'developer', op), `${op} 完全访问`).toBe(row.full);
    }
  });

  it('表一的执行器实际能力和能力表一致（Windows 实测；macOS 一律未实测）', () => {
    for (const [op, row] of Object.entries(TABLE) as [GrantOp, (typeof TABLE)[GrantOp]][]) {
      expect(grantEnforcementOf('claude', 'win32', op), `claude ${op}`).toBe(row.claude);
      expect(grantEnforcementOf('codex', 'win32', op), `codex ${op}`).toBe(row.codex);
      if (op !== 'start_process') for (const executor of ['claude', 'codex']) expect(grantEnforcementOf(executor, 'darwin', op), `${executor} mac ${op}`).toBe('unverified');
    }
  });

  it('库里留着的审批严格度：high_only 按 worktree_auto 算（runPolicy），all 原样传；文档写着同一句', () => {
    expect(read('packages/application/src/project-policy.ts')).toContain("(stored === 'high_only' ? 'worktree_auto' : stored)");
    expect(read('packages/application/src/run-supervisor.ts')).not.toContain("approval === 'high_only'");
    expect(DOC).toContain('`runPolicy`（packages/application/src/project-policy.ts）把 high_only 一律按 worktree_auto 算（角色设置和单人设置都算）；all 原样传，实测（tests/integration/stored-strictness.test.ts）');
  });

  it('表二的审计代码都在宿主里、也都写进了文档', () => {
    const supervisor = read('packages/application/src/run-supervisor.ts');
    for (const code of HOST_CODES) {
      expect(supervisor, code).toContain(code);
      expect(DOC, code).toContain(code);
    }
  });

  it('「从不到宿主的命令」依据的启动参数：Claude 的权限模式和设置来源、Codex 的沙箱和审批方式', () => {
    const claude = read('packages/runtime-claude/src/claude-adapter.ts');
    expect(claude).toContain(`'--permission-mode', 'default'`);
    expect(claude).toContain(`'--setting-sources', ''`);
    expect(claude).toContain(`'--strict-mcp-config'`);
    expect(claude).toContain(`ask: ['Bash', 'PowerShell', 'Grep'`);
    expect(read('packages/runtime-codex/src/codex-adapter.ts')).toContain(`const THREAD_POLICY = { sandbox: 'workspace-write', approvalPolicy: 'on-request' } as const;`);
    for (const flag of ['--permission-mode default', "--setting-sources ''", '--strict-mcp-config', '--settings', 'sandbox: workspace-write', 'approvalPolicy: on-request']) expect(DOC, flag).toContain(flag);
  });

  // P5-04：偏好只影响怎么说话和提醒。审批、权限、命令判定、授权都不读偏好表；读它的只有下面这几处（加一处先改这里；delivery.ts 是通知规则经 effectiveFocus 管「打不打断」和压住的事什么时候告诉你，不管「放不放行」；personal-data.ts 是偏好页「个人数据」导出时把偏好原样写进文件）
  it('偏好表只有提示词和提醒那几处读，审批和权限的代码一处都不读', () => {
    const readers = (dir: string) =>
      readdirSync(join(root, dir))
        .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
        .filter((f) => /\bpreferences\.(?:active|all|get|candidatesOf)\(|effectivePreferences\(|effectiveFocus\(|activeQuietRules\(/.test(read(`${dir}/${f}`)))
        .sort();
    expect(readers('packages/application/src')).toEqual(['coordinator.ts', 'delivery.ts', 'personal-data.ts', 'preference-layer.ts', 'preference-service.ts', 'todo-service.ts']);
    expect(readers('packages/domain/src')).toEqual(['preferences.ts']);
  });
});
