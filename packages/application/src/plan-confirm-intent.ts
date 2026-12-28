import type { PlanRecord, StorePort } from '@paldock/contracts';
import { canConfirmPlanRemotely, momentText, taskMachine, withLate } from '@paldock/domain';
import { planSubject, questionSubject, SAY_AGAIN, type AnswerOrder } from './answer-order.js';
import type { PlanService, PreflightAction } from './plan-service.js';
import { titleForModel } from './handover.js';
import { HOST_SOURCE } from './stop-service.js';
import { errorText } from './util.js';

/**
 * 对话里用文字确认计划（2026-11-27 实测：回「确认」后协调助手说「要在卡片上点确认」）：
 * 宿主自己识别不带条件的确认，和卡片上的按钮走同一个确认操作，不交给协调助手转述。
 * 只认整句就是确认（「确认」「可以，开始吧」）；带了修改意见、条件或问题的照常交给协调助手。
 */
const CONFIRM = /^(?:确认|确定|可以|行|好|好的|同意|没问题|开始|开始吧|就这样|按计划来|按这个来|照这个来|ok|okay|yes|confirm)(?:了|吧|啊|呀|的)*$/i;

export function isPlanConfirm(text: string): boolean {
  const clauses = text
    .trim()
    .split(/[，,。.!！~～\s]+/)
    .filter(Boolean);
  return clauses.length > 0 && clauses.length <= 3 && clauses.every((c) => CONFIRM.test(c));
}

/**
 * 开工预检有问题时的文字回答（AU-00）：整句就是卡片上的一个选项才认；「放弃」等于退回。
 * 和确认一样只在这个对话里正好有一份在等、而且预检在等你选的时候拦下来。
 */
const PREFLIGHT_REPLIES: readonly [RegExp, PreflightAction | 'abandon'][] = [
  [/^(?:重新检查|再查一次|再检查一次|(?:我)?(?:已经)?提交了(?:，?重新检查)?)$/, 'recheck'],
  [/^(?:照常开工|不需要这些文件(?:，?照常开工)?|不用这些文件)$/, 'ignore'],
  [/^(?:改用共享当前分支|用共享当前分支|共享当前分支)$/, 'shared'],
  [/^(?:放弃|放弃这个计划|不做了)$/, 'abandon'],
];

export function preflightReply(text: string): PreflightAction | 'abandon' | undefined {
  const clean = text.trim().replace(/[。.!！~～\s]+$/, '');
  return PREFLIGHT_REPLIES.find(([pattern]) => pattern.test(clean))?.[1];
}

export interface PlanConfirmDeps {
  store: StorePort;
  plans: () => PlanService | undefined;
  publish(events: ReturnType<StorePort['messages']['append']>['events']): void;
  log(message: string): void;
  now?: () => Date;
  /** 他说的是改之前的那一版：手机上的卡片换成现在这一版（按钮带现在的版本号）。返回那边有没有卡片可看。 */
  showCurrent?: (planId: string, sessionId: string) => boolean;
}

type Handled = { handled: false } | { handled: true; note: string };

/** 交接那一轮提的计划，文字确认不算。 */
const HANDOVER_PLAN_TEXT = '这份计划是助手看了外面来的资料以后提的，要在计划卡片上点确认。';

export class PlanConfirmIntent {
  private readonly now: () => Date;

  constructor(private readonly deps: PlanConfirmDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * 你在主会话里说的一句话。这个对话里正好有一份在等确认的计划、话又是不带条件的确认时，宿主直接确认。
   * 外部 MCP 客户端的话不算你的决定；外部渠道里按项目的远程审批等级判断（和卡片按钮一样）。by：desktop / feishu / telegram。
   */
  intercept(sessionId: string, text: string, source: string | null, by: string, said?: Date, order?: AnswerOrder): Handled {
    const reply = preflightReply(text);
    if (source !== null || (!reply && !isPlanConfirm(text))) return { handled: false };
    const { store } = this.deps;
    const plans = this.deps.plans();
    if (!plans) return { handled: false };
    const waiting = store.plans.plansOfSession(sessionId, 10).filter((p) => {
      const task = store.tasks.getTask(p.taskId);
      return p.status === 'proposed' && task && !taskMachine.isTerminal(task.status) && !task.stopRequestedAt;
    });
    // 没有或有好几份在等的：交给协调助手问清楚
    if (waiting.length !== 1) return { handled: false };
    const plan = waiting[0]!;
    const task = store.tasks.getTask(plan.taskId)!;
    const title = titleForModel(store, task);
    const say = (text: string) => this.say(sessionId, withLate(text, said, this.now()));
    // 过后才收到的「可以」：发的时候这份计划还没提出来，不是在确认它。那时已经有别的问题在等的，多半是在答那个，交给协调助手
    const verdict = order?.({ subjects: [planSubject(plan.id)], createdAt: plan.createdAt }) ?? 'after';
    if (verdict !== 'after') {
      const asked = store.questions.openOf(sessionId);
      if (verdict === 'other' || (asked && order!({ subjects: [questionSubject(asked.id)], createdAt: asked.createdAt }) === 'after')) return { handled: false };
      const when = verdict === 'before' && said ? `「${text.trim()}」是 ${momentText(said, this.now())} 发的，早于「${title}」的计划，没当作对它的回答。看过计划以后再说一次，或者点计划卡片。` : SAY_AGAIN;
      this.say(sessionId, when);
      return { handled: true, note: verdict === 'before' ? '宿主：这句早于计划，不算确认' : '宿主：分不清在计划之前还是之后，请他再说一次' };
    }
    // 说得清是在这份计划之后，还要说得清是在最近一次改动之后：回的是改之前的那一版，不能当成同意现在这一版（独立审查 2026-12-27 P6-3）
    const changedAt = this.changedAt(plan, reply);
    const current = changedAt ? (order?.({ subjects: [planSubject(plan.id)], createdAt: plan.createdAt, editedAt: changedAt }) ?? 'after') : 'after';
    if (current !== 'after') {
      const shown = this.deps.showCurrent?.(plan.id, sessionId) ?? false;
      const why = current === 'before' ? `「${title}」的计划在你说「${text.trim()}」以后又改过` : `「${title}」的计划刚改过，分不清你说「${text.trim()}」是在改之前还是改之后`;
      say(`${why}，没有当成对现在这一版的回答，什么都没开始。${shown ? '计划卡片已经换成现在这一版，看过以后点卡片上的按钮，或者再说一次。' : '在电脑上看过现在这一版以后再说一次，或者点计划卡片。'}`);
      return { handled: true, note: current === 'before' ? '宿主：这句以后计划又改过，不算回答' : '宿主：分不清在计划改动之前还是之后，请他再说一次' };
    }
    const via = by === 'feishu' || by === 'telegram' ? by : 'desktop';
    if (reply) {
      const preflight = store.plans.preflight(plan.id);
      if (preflight?.status !== 'issues' || preflight.choice) return { handled: false };
      if (reply === 'abandon') {
        plans.reject(plan.id, plan.version, '开工预检后你放弃了这个计划', via);
        say(`已放弃「${title}」的计划。`);
        return { handled: true, note: '宿主：开工预检后放弃计划' };
      }
      if (reply === 'recheck') {
        plans.resolvePreflight(plan.id, plan.version, 'recheck', via).then(
          (again) => say(again.status === 'issues' ? `重新检查了「${title}」：还有 ${again.issues.length} 个文件拿不到，见计划卡片。` : `重新检查了「${title}」：没问题了，可以确认计划。`),
          (error) => say(`没能重新检查：${errorText(error, 200)}`),
        );
        return { handled: true, note: '宿主：开工预检重新检查' };
      }
    }
    // 「交给助手看看」那一轮提的（审 2b9b2f7 K5）：只认卡片按钮，「确认」一类和会开工的预检回答都不执行（放弃、重新检查照旧）
    if (plan.proposedByRunId && store.inspection.isHandOverRun(plan.proposedByRunId)) {
      say(HANDOVER_PLAN_TEXT);
      return { handled: true, note: '宿主：交接那一轮提的计划要点卡片确认' };
    }
    if (via !== 'desktop') {
      const workspace = store.tasks.getWorkspace(task.workspaceId)!;
      const hasChecks = store.plans.nodes(plan.id).some((n) => n.checkCommand !== null);
      if (!canConfirmPlanRemotely(workspace.remoteApprovalLevel, hasChecks)) {
        say(hasChecks ? `「${title}」的计划带检查命令，按项目的远程审批等级只能在电脑上确认。` : `「${title}」的计划按项目的远程审批等级只能在电脑上确认。`);
        return { handled: true, note: '宿主：计划只能在电脑上确认' };
      }
    }
    const start = reply ? plans.resolvePreflight(plan.id, plan.version, reply, via) : plans.confirm(plan.id, plan.version, undefined, via);
    start.then(
      () => say(`已确认「${titleForModel(store, task)}」的计划（第 ${plan.revision} 版），开始执行。`),
      (error) => say(`「${title}」的计划没能确认：${errorText(error, 200)}`),
    );
    return { handled: true, note: '宿主：文字确认计划' };
  }

  /**
   * 他要回答的那些内容最后一次变化的时刻；从提出、发出卡片起没变过为 undefined。
   * 回答开工预检的，卡片发出以后重新查过也算变了：要他选的可能已经是另外几个文件。
   */
  private changedAt(plan: PlanRecord, reply: PreflightAction | 'abandon' | undefined): string | undefined {
    const { plans } = this.deps.store;
    const checkedAt = reply && plans.preflight(plan.id)?.checkedAt;
    const rechecked = checkedAt && plan.escalatedAt && checkedAt > plan.escalatedAt ? checkedAt : null;
    return [plans.editedAt(plan.id), rechecked].filter((at) => at !== null).sort().at(-1);
  }

  private say(sessionId: string, text: string): void {
    this.deps.publish(this.deps.store.messages.append(sessionId, 'system', text, null, null, HOST_SOURCE).events);
  }
}
