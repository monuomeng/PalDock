import type { ApprovalStatus, PlanStatus, RunStatus, SubtaskStatus, TaskStatus } from '@paldock/contracts';
import { DomainError } from './errors.js';

export interface StateMachine<S extends string> {
  readonly name: string;
  canTransition(from: S, to: S): boolean;
  /** 不允许的迁移抛出 `invalid_transition`；调用方在事务内先校验再写库。 */
  assertTransition(from: S, to: S): void;
  isTerminal(state: S): boolean;
}

function defineMachine<S extends string>(name: string, table: Readonly<Record<S, readonly S[]>>): StateMachine<S> {
  const allowed = new Map<S, ReadonlySet<S>>(
    (Object.entries(table) as [S, readonly S[]][]).map(([from, to]) => [from, new Set(to)]),
  );
  const canTransition = (from: S, to: S) => allowed.get(from)?.has(to) ?? false;
  return {
    name,
    canTransition,
    assertTransition(from, to) {
      if (!canTransition(from, to)) {
        throw new DomainError('invalid_transition', `${name}: ${from} → ${to} 不允许`);
      }
    },
    isTerminal: (state) => (allowed.get(state)?.size ?? 0) === 0,
  };
}

export const taskMachine = defineMachine<TaskStatus>('task', {
  draft: ['queued', 'cancelled'],
  // queued → blocked：服务重启时排队中的任务转为阻塞（恢复程序）
  queued: ['running', 'blocked', 'cancelled'],
  running: ['waiting_approval', 'waiting_dependency', 'blocked', 'succeeded', 'failed', 'cancelled'],
  waiting_approval: ['running', 'failed', 'cancelled'],
  waiting_dependency: ['running', 'blocked', 'cancelled'],
  blocked: ['queued', 'failed', 'cancelled'],
  succeeded: [],
  failed: [],
  cancelled: [],
});

/**
 * 子任务交付后只能进入 `review`，`running → succeeded` 不存在：
 * 模型说「完成」不会推进状态，必须经过验收闸门或用户。
 * `review → queued` 是退回重做，次数不设上限，由调用方记录原因和累计次数。
 */
export const subtaskMachine = defineMachine<SubtaskStatus>('subtask', {
  draft: ['queued', 'cancelled'],
  // queued → blocked：任务到上限，排着还没开的交回给你（run_limits）
  queued: ['running', 'waiting_dependency', 'blocked', 'cancelled'],
  running: ['waiting_approval', 'blocked', 'review', 'failed', 'cancelled'],
  waiting_approval: ['running', 'failed', 'cancelled'],
  waiting_dependency: ['queued', 'blocked', 'cancelled'],
  // blocked → failed：服务重启后被中断、用户选择放弃；blocked → waiting_dependency：阻塞它的上游恢复了
  blocked: ['queued', 'waiting_dependency', 'failed', 'cancelled'],
  // review → waiting_dependency：这一轮起了长任务（AU-14），交付先不判，等它跑完再叫醒成员（waiting_dependency → queued）
  review: ['succeeded', 'failed', 'queued', 'waiting_dependency', 'cancelled'],
  succeeded: [],
  failed: ['queued'],
  cancelled: [],
});

/**
 * 改要求时重开做完的节点（AU-10）：只认 succeeded → queued（被 @ 的那一步回到待做）、succeeded → waiting_dependency
 * （依赖它的验收结论作废、等它重做）和 succeeded → review（更正后重新核对同一次交付，决定 86）。单独一张表、单独的写入口，subtaskMachine 里 succeeded 仍是终态。
 */
export const subtaskReopenMachine = defineMachine<SubtaskStatus>('subtask', {
  draft: [],
  queued: [],
  running: [],
  waiting_approval: [],
  waiting_dependency: [],
  blocked: [],
  review: [],
  // review：改要求后重新核对同一次交付（决定 86，评估开关后），不重做
  succeeded: ['queued', 'waiting_dependency', 'review'],
  failed: [],
  cancelled: [],
});

/**
 * 打断并纠偏（AU-09 第 6 条）：这一轮停下、核实执行器退出后，这一步回到待做、续用原会话开新一轮。只认 running → queued，
 * 单独一张表、单独的写入口，subtaskMachine 里 running 照旧不能直接回 queued。
 */
export const subtaskCorrectionMachine = defineMachine<SubtaskStatus>('subtask', {
  draft: [],
  queued: [],
  running: ['queued'],
  waiting_approval: [],
  waiting_dependency: [],
  blocked: [],
  review: [],
  succeeded: [],
  failed: [],
  cancelled: [],
});

/**
 * `unconfirmed` 只能在重新查到原生会话状态后离开，不猜测结果。
 * `interrupted → running` 表示按原生会话 ID 恢复成功。
 */
export const runMachine = defineMachine<RunStatus>('run', {
  starting: ['running', 'unconfirmed', 'interrupted', 'failed', 'cancelled'],
  running: ['waiting_approval', 'unconfirmed', 'interrupted', 'succeeded', 'failed', 'cancelled'],
  waiting_approval: ['running', 'unconfirmed', 'interrupted', 'failed', 'cancelled'],
  unconfirmed: ['running', 'waiting_approval', 'interrupted', 'succeeded', 'failed', 'cancelled'],
  // interrupted → succeeded：服务重启后按原生会话查实这一轮已经完成（只在核对后用，不猜）
  interrupted: ['running', 'succeeded', 'failed', 'cancelled'],
  succeeded: [],
  failed: [],
  cancelled: [],
});

/** 每版计划只决定一次：确认、退回，或被同一任务的新一版取代（确认后的也可以被运行中确认的新一版取代）。确认后内容不可修改。 */
export const planMachine = defineMachine<PlanStatus>('plan', {
  proposed: ['confirmed', 'rejected', 'superseded'],
  // 运行中确认了新一版：旧的确认版本被取代
  confirmed: ['superseded'],
  rejected: [],
  superseded: [],
});

export const approvalMachine = defineMachine<ApprovalStatus>('approval', {
  pending: ['approved', 'denied', 'expired', 'cancelled'],
  approved: [],
  denied: [],
  expired: [],
  cancelled: [],
});
