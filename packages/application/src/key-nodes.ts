import type { DispatchRecord, KeyNode, PlanDetail, RequirementReviewNote, RunDetail, RunHandoffRecord, TaskMemberView, TaskRecord, TaskRequirementRecord } from '@paldock/contracts';
import { headline, orderByDeps } from '@paldock/domain';
import type { TimelineUnit } from './team-timeline.js';

/** 关键节点要的记录（都是任务详情已经读出来的，外加交接和派工）。 */
export interface KeyNodeSources {
  task: TaskRecord;
  requirements: readonly TaskRequirementRecord[];
  plan: PlanDetail | null;
  /** 计划节点，或单子任务当成的一个节点；按计划顺序。 */
  units: readonly TimelineUnit[];
  members: readonly TaskMemberView[];
  nameOf: (role: string) => string;
  handoffOf: (runId: string) => RunHandoffRecord | undefined;
  dispatchesOf: (subtaskId: string) => DispatchRecord[];
  /** 要求更正后的复核记录（决定 86，评估开关开着时才有）。 */
  requirementReviews?: readonly RequirementReviewNote[];
}

const HOST = { memberId: null, name: 'PalDock', you: false };
const YOU = { memberId: null, name: '你', you: true };
/** 决定来源没有记下的老数据（3.8）。 */
const UNKNOWN = { memberId: null, name: '来源没有记录', you: false };
const VIA: Record<string, string> = { feishu: '（在飞书上）', telegram: '（在 Telegram 上）' };
const TASK_END: Record<string, string> = { succeeded: '任务完成', failed: '任务失败', cancelled: '任务取消了' };
/** 复核的每一步怎么写（决定 86）；要你处理的标 decide。 */
const REVIEW_STEP: Record<RequirementReviewNote['step'], { text: string; decide?: true }> = {
  marked: { text: '要求已变化，待复核' },
  still_valid: { text: '判旧验收仍有效' },
  reverify: { text: '按现在的要求重新核对' },
  over_cap: { text: '要不要重新核对，等你在卡片上定', decide: true },
  to_user: { text: '复核交给你决定', decide: true },
  reverified: { text: '重新核对通过' },
  failed: { text: '重新核对没通过', decide: true },
};

type Who = KeyNode['who'];
type NewNode = Pick<KeyNode, 'at' | 'who' | 'kind' | 'text'> & Partial<KeyNode>;

/**
 * 运行记录的关键节点（AU-02 c 段，稿 v2.1）：这个任务一路走过来的要紧几件事，从早到晚。
 * 验收依据各版、计划提出和确认、开工预检、每一步开始和结束（结果短词 + 一句原因）、审阅开始和结论、要你批的审批、你对一步的决定、任务结束。
 * 普通发言、命令、工具调用、宿主按授权直接放行的都不进来。只读，全部从已有记录拼，不加新数据。
 */
export function keyNodes(s: KeyNodeSources): KeyNode[] {
  const out: KeyNode[] = [];
  const add = (n: NewNode) => out.push({ runId: null, approvalId: null, nodeKey: null, why: null, tone: null, ...n });
  const coordinator = memberOr(s.members, 'coordinator', s.nameOf);

  for (const r of s.requirements) {
    add({ at: r.createdAt, who: HOST, kind: 'requirement', text: r.version === 1 ? '记下验收依据 v1：你的原话' : `验收依据改成 v${r.version}：并进你后来说的话` });
  }
  if (s.plan) planNodes(s.plan, coordinator, add);

  const single = s.units.length === 1 && !s.units[0]!.subtask?.planId;
  // 第几步和计划表、右栏计划摘要的编号一致（按依赖排）
  const stepNo = new Map(orderByDeps(s.plan?.nodes ?? [], (n) => n.node).map(({ item }, i) => [item.node.key, i + 1]));
  s.units.forEach((unit, i) => {
    const subtask = unit.subtask;
    if (!subtask) return;
    const step = single ? '' : `第 ${stepNo.get(unit.node.key) ?? i + 1} 步`;
    const stepName = step || '这一步';
    const nodeKey = unit.node.key;
    const reviews = unit.runs.flatMap((d) => d.reviews);
    const byReviewer = new Map(reviews.flatMap((r) => (r.reviewerRunId ? [[r.reviewerRunId, r] as const] : [])));
    // 你自己判的（交给你之后点「通过」「继续」）；迁移 060 之前的没有记来源，单独写「来源没有记录」，不猜
    const yours = reviews.filter((r) => r.decidedBy === 'user');
    const unknown = reviews.filter((r) => r.decidedBy === null && r.reviewerRunId === null);
    let works = 0;
    for (const detail of unit.runs) {
      const { run } = detail;
      const who = runWho(detail, s.members, s.nameOf, unit.node.role, nodeKey);
      const base = { runId: run.id, nodeKey };
      if (run.purpose === 'kickoff') {
        // 开工会那一轮（AU-13）：只读看计划、交问题，不算开始干活
        add({ ...base, at: run.startedAt, who, kind: 'step', text: '开工会：看计划，提问题' });
      } else if (run.purpose === 'review') {
        add({ ...base, at: run.startedAt, who, kind: 'review', text: `开始审${step || '交付'}` });
        const review = byReviewer.get(run.id);
        if (review) add({ ...base, at: review.decidedAt, who, kind: 'review', text: `审阅结论 · ${review.decision === 'accept' ? '通过' : '退回'}`, why: review.requirementMet === false ? '对照你的原话没做到' : clip(review.note), tone: review.decision === 'accept' ? null : 'decide' });
        else if (run.endedAt) add({ ...base, at: run.endedAt, who, kind: 'review', text: '审阅结束 · 没写结论', tone: 'decide' });
      } else {
        works += 1;
        const nth = works === 1 ? '' : `第 ${works} 次`;
        add({ ...base, at: run.startedAt, who, kind: 'step', text: nth ? `${step}${nth}开始` : step ? `开始${step}` : '开始干活' });
        if (run.endedAt) add({ ...base, at: run.endedAt, who, kind: 'step', ...runEnd(detail, s.handoffOf(run.id), `${step}${nth}`) });
      }
      for (const a of detail.approvals) {
        // 只记要人或协调助手决定的；宿主按授权直接放行的不是审批记录
        add({ ...base, approvalId: a.id, at: a.requestedAt, who, kind: 'approval', text: `申请：${clip(a.summary, 60)}`, tone: a.status === 'pending' ? 'decide' : null });
        if (a.status === 'approved' || a.status === 'denied') {
          const by = a.decidedVia === 'coordinator' ? coordinator : a.decidedVia === 'policy' ? HOST : YOU;
          add({ ...base, approvalId: a.id, at: a.decidedAt ?? a.requestedAt, who: by, kind: 'approval', text: `${a.status === 'approved' ? '批准了' : '拒绝了'}：${clip(a.summary, 40)}${by.you ? VIA[a.decidedVia ?? ''] ?? '' : ''}` });
        }
      }
    }
    for (const r of yours) add({ at: r.decidedAt, who: YOU, kind: 'decision', text: `${stepName}：${r.decision === 'accept' ? '判了通过' : '选了继续'}`, why: clip(r.note), nodeKey });
    for (const r of unknown) add({ at: r.decidedAt, who: UNKNOWN, kind: 'decision', text: `${stepName}：${r.decision === 'accept' ? '判了通过' : '继续做'}`, why: clip(r.note), nodeKey });
    // 检查没过、PalDock 自动退回（4.7 第 1 条）
    for (const r of reviews.filter((x) => x.decidedBy === 'host')) add({ at: r.decidedAt, who: HOST, kind: 'review', text: `${stepName}：${r.note ?? '检查没过'}，自动退回`, runId: r.runId, nodeKey });
    // 你派的工：第一次是建任务，你退回重做的那次审阅里已有一行（按先后一一对上），剩下的是「续做」「重新开始」
    let pending = [...yours, ...unknown].filter((r) => r.decision === 'rework').length;
    for (const d of s.dispatchesOf(subtask.id).slice(1).filter((d) => d.origin === 'you')) {
      if (d.kind === 'rework' && pending > 0) {
        pending -= 1;
        continue;
      }
      add({ at: d.dispatchedAt, who: YOU, kind: 'decision', text: `${stepName}：${d.kind === 'resume' ? '续做' : '重新开始'}`, runId: d.runId, nodeKey });
    }
    if (subtask.status === 'succeeded' && subtask.outcome === 'unmet') add({ at: subtask.updatedAt, who: YOU, kind: 'decision', text: `${stepName}：接受并关闭（未达成）`, nodeKey });
    // 要求更正后的复核（决定 86）：理由原样（仍有效的理由要给你看全，不截）
    for (const n of s.requirementReviews?.filter((x) => x.subtaskId === subtask.id) ?? []) {
      const who = n.by === 'user' ? YOU : n.by === 'coordinator' ? coordinator : HOST;
      const step = REVIEW_STEP[n.step];
      add({ at: n.at, who, kind: 'decision', text: `${stepName}：${step.text}（要求 v${n.version}）`, why: n.step === 'still_valid' ? n.reason : clip(n.reason), tone: step.decide ? 'decide' : null, nodeKey });
    }
  });

  if (TASK_END[s.task.status]) add({ at: s.task.updatedAt, who: HOST, kind: 'end', text: TASK_END[s.task.status]! });
  // 同一时刻按加入的先后（开始在结束前、申请在决定前）
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

function planNodes(view: PlanDetail, coordinator: Who, add: (n: NewNode) => void): void {
  const { plan, preflight, nodes } = view;
  add({ at: plan.createdAt, who: coordinator, kind: 'plan', text: `提出计划第 ${plan.revision} 版：${nodes.length} 步`, tone: plan.status === 'proposed' ? 'decide' : null });
  if (preflight?.status === 'issues') {
    const choice = preflight.choice === 'shared' ? '你选了「改用共享当前分支」' : preflight.choice === 'ignore' ? '你选了「不需要这些文件，照常开工」' : '等你选';
    add({ at: preflight.checkedAt, who: HOST, kind: 'plan', text: `开工预检：${preflight.issues.length} 个文件在独立工作目录里拿不到`, why: choice, tone: preflight.choice ? null : 'decide' });
  }
  if (!plan.decidedAt) return;
  const via = VIA[plan.decidedVia ?? ''] ?? '';
  if (plan.status === 'rejected') add({ at: plan.decidedAt, who: YOU, kind: 'plan', text: `退回了计划${via}`, why: clip(plan.decisionNote) });
  else if (plan.status === 'confirmed' || plan.status === 'superseded') {
    const auto = !plan.decidedVia && plan.autoConfirmAt;
    add({ at: plan.decidedAt, who: auto ? HOST : YOU, kind: 'plan', text: auto ? '简单计划到时间自动确认' : `确认了计划${via}` });
  }
}

/** 一步结束：结果短词和一句原因。 */
function runEnd(detail: RunDetail, handoff: RunHandoffRecord | undefined, step: string): Pick<KeyNode, 'text' | 'why' | 'tone'> {
  const { run } = detail;
  const done = step ? `${step}结束` : '这一轮结束';
  if (run.status === 'cancelled') return { text: `${done} · 停了`, why: clip(run.failureReason), tone: null };
  if (run.status === 'failed' || run.status === 'interrupted') return { text: `${done} · ${run.status === 'failed' ? '失败' : '中断'}`, why: clip(run.failureReason), tone: 'decide' };
  if (handoff?.goalMet === false) return { text: `${done} · 未达成`, why: clip(handoff.summary), tone: 'decide' };
  if (handoff?.goalMet === true) return { text: `${done} · 交付了`, why: clip(handoff.summary), tone: null };
  return { text: `${done} · ${run.status === 'succeeded' ? '交付了' : '没说做到没有'}`, why: clip(handoff?.summary ?? detail.result?.finalMessage), tone: null };
}

function runWho(detail: RunDetail, members: readonly TaskMemberView[], nameOf: (role: string) => string, role: string, nodeKey: string): Who {
  const m = detail.run.memberId ? members.find((x) => x.id === detail.run.memberId) : undefined;
  if (m) return { memberId: m.id, name: m.name, you: false };
  return detail.run.purpose === 'review' ? memberOr(members, 'reviewer', nameOf) : memberOr(members, role, nameOf, nodeKey);
}

function memberOr(members: readonly TaskMemberView[], role: string, nameOf: (role: string) => string, nodeKey?: string): Who {
  // 没记成员的老 Run：先找负责这一步的，再按角色取第一个（和 members.ts 的推断一致）
  const m = (nodeKey ? members.find((x) => x.role === role && x.steps.includes(nodeKey)) : undefined) ?? members.find((x) => x.role === role);
  return m ? { memberId: m.id, name: m.name, you: false } : { memberId: null, name: nameOf(role), you: false };
}

/** 一句原因：第一行，最多 60 字。 */
function clip(text: string | null | undefined, max = 60): string | null {
  const line = text ? (headline(text).split('\n')[0] ?? '').trim() : '';
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
