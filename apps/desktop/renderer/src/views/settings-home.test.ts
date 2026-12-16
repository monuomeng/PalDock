import type { RuntimeDiscovery } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { executorRows } from './settings-home.js';

describe('设置首页的执行器卡片', () => {
  it('程序来源（0.4.0 挡发布 #3）：环境变量指定的路径照实写，不指向设置页里不存在的一项', () => {
    const found = { runtime: 'codex', available: true, version: '0.166.0', minimumVersion: '0.166.0', executable: { path: 'D:/tools/codex.exe', source: 'configured' } } as unknown as RuntimeDiscovery;
    const program = executorRows(found, [], undefined).rows.find(([label]) => label === '程序')![1];
    expect(program).toBe('D:/tools/codex.exe（环境变量指定的路径）');
    expect(program).not.toContain('设置里');
  });
});
