import type { PlanDetail, PlanStatus, TaskStatus } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { sideTaskState } from './side-tasks.js';

const of = (planStatus: PlanStatus, taskStatus: TaskStatus) => sideTaskState({ plan: { status: planStatus } as PlanDetail['plan'], taskStatus });

describe('对话页右栏的任务状态（2026-11-30 实测：已取消的任务仍显示「已确认」）', () => {
  it('计划已确认时按任务真实状态显示，结束了的收进「已结束」', () => {
    expect(of('confirmed', 'cancelled')).toEqual({ label: '已取消', tone: '', ended: true });
    expect(of('confirmed', 'succeeded')).toMatchObject({ label: '已完成', ended: true });
    expect(of('confirmed', 'failed')).toMatchObject({ label: '失败', ended: true });
    expect(of('confirmed', 'running')).toMatchObject({ label: '进行中', ended: false });
    expect(of('confirmed', 'waiting_approval')).toMatchObject({ label: '等你批准', ended: false });
  });

  it('待确认的计划显示「等你确认」；草稿就被取消的仍算已取消；退回的算结束', () => {
    expect(of('proposed', 'draft')).toEqual({ label: '等你确认', tone: 'waiting', ended: false });
    expect(of('proposed', 'cancelled')).toMatchObject({ label: '已取消', ended: true });
    expect(of('rejected', 'draft')).toMatchObject({ label: '已退回', ended: true });
  });
});
