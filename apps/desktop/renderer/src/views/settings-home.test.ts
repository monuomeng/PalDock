import type { RuntimeDiscovery } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { settingsPreview } from '@paldock/domain';
import { executorRows, ROLES_NOTE } from './settings-home.js';

describe('设置首页的执行器卡片', () => {
  it('程序来源（0.4.0 挡发布 #3）：环境变量指定的路径照实写，不指向设置页里不存在的一项', () => {
    const found = { runtime: 'codex', available: true, version: '0.166.0', minimumVersion: '0.166.0', executable: { path: 'D:/tools/codex.exe', source: 'configured' } } as unknown as RuntimeDiscovery;
    const program = executorRows(found, [], undefined).rows.find(([label]) => label === '程序')![1];
    expect(program).toBe('D:/tools/codex.exe（环境变量指定的路径）');
    expect(program).not.toContain('设置里');
  });

  it('版本比实测过的新：多一行说没测过，状态还是正常；实测过的版本没有这一行', () => {
    const found = { runtime: 'codex', available: true, version: '0.170.0', minimumVersion: '0.166.0', testedVersion: '0.168.0', executable: { path: 'codex', source: 'path' } } as unknown as RuntimeDiscovery;
    const { status, tone, rows } = executorRows(found, [], undefined);
    expect([status, tone]).toEqual(['正常', 'ok']);
    expect(rows.find(([label]) => label === '没测过')?.[1]).toContain('只实测到 0.168.0');
    const { testedVersion: _, ...tested } = found;
    expect(executorRows(tested, [], undefined).rows.map(([label]) => label)).toEqual(['程序', '登录', '版本']);
  });
});

describe('「每类操作现在怎么走」下面那句（0.4.0 挡发布 #6）', () => {
  it('不再指向项目页里不存在的审批严格度入口；和服务端预览同一句', () => {
    expect(ROLES_NOTE).not.toContain('以那里为准');
    expect(ROLES_NOTE).not.toMatch(/审批严格度|每条都审批|0\.3/);
    const preview = settingsPreview({ grant: { access: 'project', approver: 'coordinator', network: 'delegated' }, remoteApprovalLevel: 'L1', focus: undefined, nowMs: 0 });
    expect(preview.approve.at(-1)).toBe(ROLES_NOTE);
  });
});
