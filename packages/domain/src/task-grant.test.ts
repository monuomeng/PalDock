import { describe, expect, it } from 'vitest';
import { DEFAULT_PROJECT_GRANT, deriveScope, enforcementGaps, projectGrantRule, routeByGrant, scopeFingerprint } from './task-grant.js';

const ctx = { role: 'developer', workspaceMode: 'current' as const, cwd: 'D:/p', projectRoot: 'D:/p', verify: null };

describe('任务授权', () => {
  it('新项目默认：当前项目 + 协调助手代批；范围内的直接做，联网可代批，推送和首次沙箱外运行问你', () => {
    const scope = deriveScope(DEFAULT_PROJECT_GRANT, ctx);
    expect(routeByGrant(scope, [], 'run_commands', null)).toBe('allow');
    expect(routeByGrant(scope, [], 'inventory_worktrees', null)).toBe('allow');
    expect(routeByGrant(scope, [], 'install_dependencies', null)).toBe('coordinator');
    expect(routeByGrant(scope, [], 'push', null)).toBe('user');
    expect(routeByGrant(scope, [], 'launch_outside_sandbox', null)).toBe('user');
  });

  it('「我来批」：能代批的一律改为问你；联网关时安装依赖问你', () => {
    const scope = deriveScope({ access: 'project', approver: 'me', network: 'off' }, ctx);
    expect(routeByGrant(scope, [], 'install_dependencies', null)).toBe('user');
    expect(routeByGrant(scope, [], 'read_outside', null)).toBe('user');
    expect(routeByGrant(scope, [], 'write', null)).toBe('allow');
  });

  it('换执行器不改范围：范围只来自项目授权和角色', () => {
    expect(deriveScope(DEFAULT_PROJECT_GRANT, ctx)).toEqual(deriveScope(DEFAULT_PROJECT_GRANT, ctx));
    const reviewer = deriveScope(DEFAULT_PROJECT_GRANT, { ...ctx, role: 'reviewer' });
    expect(reviewer.writeDirs).toEqual([]);
    expect(routeByGrant(reviewer, [], 'write', null)).toBe('user');
  });

  it('批准过的例外只对同一范围指纹生效：换产物、新增上传都要重新判断', () => {
    const scope = deriveScope(DEFAULT_PROJECT_GRANT, ctx);
    const fp = scopeFingerprint({ target: 'D:\\p\\dist\\snake.exe', artifactSha256: 'aa', dirs: ['D:\\p\\dist'] });
    const exceptions = [{ op: 'launch_outside_sandbox' as const, fingerprint: fp, label: '隔离桌面验收 snake.exe', decidedBy: 'you' as const, at: '' }];
    expect(routeByGrant(scope, exceptions, 'launch_outside_sandbox', scopeFingerprint({ target: 'd:/p/dist/snake.exe', artifactSha256: 'aa', dirs: ['d:/p/dist'] }))).toBe('allow');
    expect(routeByGrant(scope, exceptions, 'launch_outside_sandbox', scopeFingerprint({ target: 'D:\\p\\dist\\snake.exe', artifactSha256: 'bb', dirs: ['D:\\p\\dist'] }))).toBe('user');
    expect(routeByGrant(scope, exceptions, 'launch_outside_sandbox', scopeFingerprint({ target: 'D:\\p\\dist\\snake.exe', artifactSha256: 'aa', dirs: ['D:\\p\\dist'], upload: true }))).toBe('user');
  });

  it('项目页的一句话规则', () => {
    expect(projectGrantRule(DEFAULT_PROJECT_GRANT)).toMatch(/^当前项目，由协调助手代批。允许读项目文件、改项目文件、运行构建和测试、只读盘点本仓库已登记的工作树。联网安装依赖.*由协调助手按任务判断。.*推送远端.*时问我。$/);
    expect(projectGrantRule({ access: 'project', approver: 'me', network: 'off' })).not.toContain('协调助手按任务判断');
  });

  it('派单前的差异：Codex 在 Windows 上挡不住项目外写入，Claude 只能按命令文本拦', () => {
    const scope = deriveScope(DEFAULT_PROJECT_GRANT, ctx);
    expect(enforcementGaps('codex', 'win32', scope)).toContain('项目外写入：挡不住，PalDock 也收不到请求');
    expect(enforcementGaps('claude', 'win32', scope)).toContain('项目外写入：命令里写明的能事前拦住，脚本内部做的挡不住');
    expect(enforcementGaps('codex', 'darwin', scope)).toEqual([]);
  });
});
