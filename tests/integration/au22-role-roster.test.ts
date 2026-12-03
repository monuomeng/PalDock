/**
 * AU-22 项目页的助手名单：审阅助手不能撤；还有步骤排队或在跑的不能撤，做完才能撤；助手表带来源任务的标题和不能撤的原因。
 */
import { AgentService } from '@paldock/application';
import { openStore } from '@paldock/storage-sqlite';
import { describe, expect, it } from 'vitest';

describe('项目页的助手名单（AU-22）', () => {
  it('审阅助手、有活的助手不能撤，原因写在助手表里；做完才能撤；来源任务写标题；协调助手在表里', async () => {
    const store = await openStore(':memory:', () => new Date('2026-12-03T10:00:00Z'));
    const agents = new AgentService({ store, runtimes: {}, publish: () => {} });
    const ws = store.tasks.ensureWorkspace('p', 'D:/p').id;
    const task = store.tasks.createTask({ workspaceId: ws, title: '修复导出', goal: 'g', role: 'tester', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k-12345678' }).record;
    store.projectSettings.enableForTask(ws, 'tester', task.task.id);
    const row = async (role: string) => (await agents.projectAssistants(ws)).roles.find((r) => r.profile.role === role)!;
    const version = (role: string) => store.projectSettings.role(ws, role).version;

    expect((await agents.projectAssistants(ws)).roles.map((r) => r.profile.role)).toContain('coordinator');
    expect(await row('reviewer')).toMatchObject({ lockReason: '判定完成要用，不能撤', sourceTaskTitle: null });
    expect(() => agents.setProjectRole(ws, 'reviewer', version('reviewer'), { enabled: false })).toThrow('审阅助手判定完成要用，不能撤');
    // 审阅助手只改隔离、审批照样可以
    agents.setProjectRole(ws, 'reviewer', version('reviewer'), { approval: 'all' });

    // 新建的测试步骤在排队：不能撤
    expect(await row('tester')).toMatchObject({ lockReason: '有 1 个步骤在排队或在跑，做完才能撤', sourceTaskTitle: '修复导出' });
    expect(() => agents.setProjectRole(ws, 'tester', version('tester'), { enabled: false })).toThrow('测试助手有 1 个步骤在排队或在跑，做完才能撤');
    store.db.run(`UPDATE subtasks SET status = 'succeeded' WHERE id = ?`, task.subtask.id);
    expect((await row('tester')).lockReason).toBeNull();
    agents.setProjectRole(ws, 'tester', version('tester'), { enabled: false });
    expect(await row('tester')).toMatchObject({ setting: { enabled: false, source: 'manual' }, lockReason: null, sourceTaskTitle: null });
    // 没启用的不锁：再加回来随时可以
    expect((await row('docs')).lockReason).toBeNull();
    agents.setProjectRole(ws, 'docs', version('docs'), { enabled: true });
    expect((await row('docs')).setting).toMatchObject({ enabled: true, source: 'manual' });
    store.close();
  });

  it('老项目升级前取消勾选过的审阅助手：项目页照样显示启用并锁定，撤不掉', async () => {
    const store = await openStore(':memory:');
    const agents = new AgentService({ store, runtimes: {}, publish: () => {} });
    const ws = store.tasks.ensureWorkspace('p', 'D:/p').id;
    // 升级时补出来的样子：审阅那一行 enabled = 0、来源 original
    store.db.run(`INSERT INTO project_role_settings (workspace_id, role, enabled, isolation, approval, version, updated_at, source) VALUES (?, 'reviewer', 0, 'readonly', 'worktree_auto', 1, 't', 'original')`, ws);
    const reviewer = (await agents.projectAssistants(ws)).roles.find((r) => r.profile.role === 'reviewer')!;
    expect(reviewer).toMatchObject({ setting: { enabled: true, source: 'original' }, lockReason: '判定完成要用，不能撤' });
    expect(() => agents.setProjectRole(ws, 'reviewer', reviewer.setting.version, { enabled: false })).toThrow('审阅助手判定完成要用，不能撤');
    store.close();
  });
});
