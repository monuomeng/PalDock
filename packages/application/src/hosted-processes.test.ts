import type { HostedProcessRecord } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { hostedGate } from './hosted-processes.js';

const p = (patch: Partial<HostedProcessRecord>): HostedProcessRecord => ({ kind: 'service', name: '网页', fingerprint: 'a', status: 'running', outcome: 'met', outcomeText: null, ...patch }) as HostedProcessRecord;

describe('闸门看的托管进程结论（AU-14）', () => {
  it('还在等审批或核实的先不判；没达成的带名字和原因；没起过的不影响', () => {
    expect(hostedGate([])).toEqual({ pending: false });
    expect(hostedGate([p({ status: 'asking', outcome: null })])).toEqual({ pending: true });
    expect(hostedGate([p({ status: 'starting', outcome: null }), p({ fingerprint: 'b', outcome: 'unmet' })])).toEqual({ pending: true });
    expect(hostedGate([p({ status: 'exited', outcome: 'unmet', outcomeText: '启动后就退出了，退出码 1' })])).toEqual({ pending: false, unmet: '「网页」启动后就退出了，退出码 1' });
    expect(hostedGate([p({ status: 'denied', outcome: 'unmet', outcomeText: '启动的审批过期了' }), p({ fingerprint: 'b', name: '接口' })])).toEqual({ pending: false, unmet: '「网页」启动的审批过期了' });
    // 长任务等到有结论：在跑的先不判，没跑完的带原因算未达成
    expect(hostedGate([p({ kind: 'job', status: 'running', outcome: null })])).toEqual({ pending: true });
    expect(hostedGate([p({ kind: 'job', name: '回归测试', status: 'stopped', outcome: 'unmet', outcomeText: '超过最长运行时间 2 小时，PalDock 停掉了它，没有跑完' })])).toEqual({
      pending: false,
      unmet: '「回归测试」超过最长运行时间 2 小时，PalDock 停掉了它，没有跑完',
    });
  });

  it('同一条命令在这一轮里起过几次（修好后重起）：只看最后一次', () => {
    expect(hostedGate([p({ status: 'exited', outcome: 'unmet', outcomeText: '退出码 1' }), p({})])).toEqual({ pending: false });
    expect(hostedGate([p({}), p({ status: 'exited', outcome: 'unmet', outcomeText: '退出码 1' })])).toMatchObject({ unmet: '「网页」退出码 1' });
  });
});
