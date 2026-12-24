import type { GraphNode, MentionRecord, RequirementCheck, RequirementReviewNote, StorePort, SubtaskRecord, TaskRequirementRecord } from '@paldock/contracts';
import { evalOn } from './coordinator-eval.js';
import { memberName } from './members.js';
import { MAX_REQUIREMENT } from './requirements.js';
import { nodeTitle } from './task-graph-scheduler.js';
import { roleName } from './task-service.js';

/**
 * 改要求（AU-10）用到的查询：哪条 @ 还在等判定、哪些节点要等它。
 * 「待判定」只在评估开关开着时记（MentionService.mention），开关关着时这里永远查不到，下游照旧放行。
 */

/** 这一步还在等判定、会挡住下游的 @：没送出去就放弃了的（未送达）不算。 */
export function judgingOf(store: StorePort, subtaskId: string): MentionRecord | undefined {
  return store.mentions.judging(subtaskId).find((m) => m.status !== 'undelivered');
}

/**
 * 这一步要等的 @：它直接依赖的上游的（依赖开发的测试、审阅等开发那条判定完）；判通过前（withOwn）再加它自己的。
 * 开工不看自己的：给它自己的 @ 要等它开工时才带上，看了就互相等死。graph 不给时现查（调度器手上已经有了就传进来）。
 */
export function waitingFor(store: StorePort, taskId: string, subtaskId: string, options: { withOwn?: boolean; graph?: readonly GraphNode[] } = {}): MentionRecord | undefined {
  const nodes = options.graph ?? store.plans.graph(taskId);
  const deps = nodes.find((n) => n.id === subtaskId)?.dependsOn ?? [];
  for (const id of options.withOwn ? [subtaskId, ...deps] : deps) {
    const mention = judgingOf(store, id);
    if (mention) return mention;
  }
  return undefined;
}

/**
 * 等你判定的 @：宿主判不了的。送达未知，或交到了但那一轮失败、被叫停（正常结束的宿主判为追问）。
 * 进「待我处理」、任务的「等你」和角标，提醒一次（和 storage 的 MENTION_NEEDS_YOU 同一口径）；评估开关关着时没有。
 */
export function awaitsUser(store: StorePort, mention: MentionRecord): boolean {
  if (!evalOn('requirement_change') || mention.judgement !== 'pending') return false;
  if (mention.status === 'unknown') return true;
  if (mention.status !== 'delivered' || !mention.targetRunId) return false;
  const status = store.runs.getRun(mention.targetRunId)?.status;
  return status === 'failed' || status === 'cancelled';
}

/** 任务群成员的名字（同一角色有几个时带字母）。 */
export function memberNameOf(store: StorePort, memberId: string): string {
  const member = store.members.get(memberId)!;
  const sameRole = store.members.ofTask(member.taskId).filter((m) => m.role === member.role).length;
  return memberName(member, sameRole, (role) => roleName(store, role));
}

/** 等你判定时写在节点、待我处理卡片和提醒上的那句。 */
export const judgingReason = (store: StorePort, mention: MentionRecord): string => `等你判定 @${memberNameOf(store, mention.memberId)} 的那句是问问还是改要求`;

/** 依赖这一步的节点（直接和间接的），按图里的顺序。 */
export function dependentsOf(graph: readonly GraphNode[], subtaskId: string): GraphNode[] {
  const found = new Set<string>([subtaskId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of graph) {
      if (!found.has(node.id) && node.dependsOn.some((d) => found.has(d))) {
        found.add(node.id);
        grew = true;
      }
    }
  }
  return graph.filter((n) => n.id !== subtaskId && found.has(n.id));
}

/** 这一步和它的上游（直接和间接的）的编号。 */
export function upstreamOf(graph: readonly GraphNode[], subtaskId: string): Set<string> {
  const byId = new Map(graph.map((n) => [n.id, n]));
  const found = new Set<string>([subtaskId]);
  const queue = [subtaskId];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!found.has(dep)) {
        found.add(dep);
        queue.push(dep);
      }
    }
  }
  return found;
}

export { MAX_REQUIREMENT };
/** 改要求时你那句原话最长多少字：超了不登记（新一版里你这句要完整保留，上一版至少还要留一半地方）。 */
export const MAX_CHANGE_WORDS = 4000;

/**
 * 新一版要求的内容：上一版 + 这次改的（addition，含你的原话，完整保留）。超过上限时截上一版的中段，
 * 头尾留着，中间写明省略了、全文见上一版。
 */
export function appendChange(previous: { body: string; version: number | null }, addition: string): string {
  const whole = `${previous.body}\n\n${addition}`;
  if (whole.length <= MAX_REQUIREMENT) return whole;
  const marker = `\n…（中间省略，全文见 ${previous.version === null ? '上一版' : `v${previous.version}`}）…\n`;
  const room = Math.max(0, MAX_REQUIREMENT - addition.length - marker.length - 2);
  const head = Math.ceil(room / 2);
  const kept = `${previous.body.slice(0, head)}${marker}${previous.body.slice(previous.body.length - (room - head))}`;
  return `${kept}\n\n${addition}`;
}

/**
 * 一次 Run 开工（按要求 v used）之后又改过、它没看到的要求版本（AU-10，ReviewGate.staleVersion 和决定 86 的「待复核」共用）。
 * 不算的：改的是别的分支上的步骤；是这次 Run 自己登记的改动（它看过新版本）。
 * 更正那一版按被撤的那条 @ 是哪一步的算（不看判定，不套用「自己登记的」豁免）；被撤的是哪条看不出来时照旧算没看过。
 * 没有没看到的返回 undefined；upstreamOnly：没看到的都是 @ 上游改的；corrections：没看到的里有更正。
 */
export function unseenSince(store: StorePort, taskId: string, subtaskId: string, used: number, runId: string | null): { upstreamOnly: boolean; upstream: string; corrections: boolean; onlyCorrections: boolean } | undefined {
  const mentions = store.mentions.ofTask(taskId);
  const upstream = upstreamOf(store.plans.graph(taskId), subtaskId);
  const all = store.requirements.list(taskId);
  // 同一条消息可能有好几行 @（重发的只有新发的那行带判定）：有判为改要求的取它，否则取任意一行（只看是哪一步的）
  const rowOf = (messageId: number | undefined) => {
    const rows = messageId === undefined ? [] : mentions.filter((m) => m.messageId === messageId);
    return rows.find((m) => m.judgement === 'change') ?? rows[0];
  };
  const mentionOf = (r: { kind: string; sourceMessageIds: readonly number[] }) => {
    const m = r.kind === 'change' ? rowOf(r.sourceMessageIds.at(-1)) : undefined;
    return m?.judgement === 'change' ? m : undefined;
  };
  /** 更正那一版撤掉的 @：前一版的来源消息里有、它自己没有的那些；差不出、或有一条找不到 @ 时返回 undefined（照旧算没看过）。 */
  const withdrawnBy = (r: TaskRequirementRecord) => {
    const previous = all.filter((x) => x.version < r.version).at(-1);
    const gone = (previous?.sourceMessageIds ?? []).filter((id) => !r.sourceMessageIds.includes(id)).map(rowOf);
    return gone.length > 0 && gone.every((m) => m !== undefined) ? (gone as MentionRecord[]) : undefined;
  };
  const unseen = all.filter((r) => {
    if (r.version <= used || r.status !== 'active' || (r.subtaskId !== null && r.subtaskId !== subtaskId)) return false;
    if (r.kind === 'correction') {
      const withdrawn = withdrawnBy(r);
      return !withdrawn || withdrawn.some((m) => upstream.has(m.subtaskId));
    }
    if (r.kind !== 'change') return true;
    const mention = rowOf(r.sourceMessageIds.at(-1));
    if (!mention) return true;
    if (mention.judgement !== 'change') return upstream.has(mention.subtaskId);
    return upstream.has(mention.subtaskId) && !(mention.adoptedRunId === runId && mention.judgedBy === 'assistant');
  });
  if (unseen.length === 0) return undefined;
  // 没看到的都是 @ 上游改的（这一步自己的要求没变）：上游已经按新要求重做过，这一轮作废重来就行，不用交给你
  const ups = unseen.map((r) => mentionOf(r)?.subtaskId).filter((id) => id !== undefined && id !== subtaskId);
  const first = ups[0] && store.tasks.getSubtask(ups[0]);
  const corrections = unseen.filter((r) => r.kind === 'correction').length;
  return { upstreamOnly: ups.length === unseen.length, upstream: first ? nodeTitle(store, first) : '', corrections: corrections > 0, onlyCorrections: corrections === unseen.length };
}

/** 一步要求已变、待复核（决定 86）：通过时按的版本、现在的版本。 */
export interface RequirementMark {
  subtask: SubtaskRecord;
  used: number;
  current: number;
}

/**
 * 待复核的步骤（决定 86，评估开关后；关着时永远是空，不读复核结论那两列）：已通过的计划步骤，做出这次通过的那一方（审阅 Run，
 * 跳过审阅时的工作 Run，或你在桌面上点的通过）按的要求版本比现在旧，而且中间有一版是更正、撤掉的那条 @ 是这一步或它的上游的。
 * 协调助手判过「仍有效」或重新核对通过的，按那时的版本算（requirement_checked_version）。按计划顺序。
 */
export function marksOf(store: StorePort, taskId: string): RequirementMark[] {
  if (!evalOn('requirement_change')) return [];
  const graph = store.plans.graph(taskId);
  const marks: RequirementMark[] = [];
  for (const node of graph) {
    const subtask = node.status === 'succeeded' ? store.tasks.getSubtask(node.id) : undefined;
    const passed = subtask && passedAt(store, subtask);
    if (!subtask || !passed) continue;
    const used = Math.max(passed.version, requirementCheckOf(store, subtask.id).version ?? 0);
    const current = store.requirements.current(taskId, subtask.id)?.version;
    if (current === undefined || used >= current) continue;
    if (unseenSince(store, taskId, subtask.id, used, passed.runId)?.corrections) marks.push({ subtask, used, current });
  }
  return marks;
}

/**
 * 这一步的通过按的是要求的哪一版：最近一次工作 Run 上最后一个通过的结论——审阅助手交的按审阅 Run 开工时的版本，
 * 你点的按你点的时候的版本；没有审阅结论（跳过审阅、只读角色直接通过）按工作 Run 开工时的版本。开工时没记版本的（改版前的 Run）不算。
 */
function passedAt(store: StorePort, subtask: SubtaskRecord): { version: number; runId: string } | undefined {
  const work = store.runs.latestRun(subtask.id);
  if (!work) return undefined;
  const review = store.runs.reviewsOfRun(work.id).findLast((r) => r.decision === 'accept');
  if (review?.reviewerRunId) {
    const version = store.launches.get(review.reviewerRunId)?.requirementVersion;
    return version === undefined || version === null ? undefined : { version, runId: review.reviewerRunId };
  }
  if (review) {
    const seen = store.requirements.list(subtask.taskId).filter((r) => r.createdAt <= review.decidedAt).at(-1);
    return seen ? { version: seen.version, runId: work.id } : undefined;
  }
  const version = store.launches.get(work.id)?.requirementVersion;
  return version === undefined || version === null ? undefined : { version, runId: work.id };
}

/** 复核时间线的审计动作（决定 86）：actor task:<任务>，target 步骤，result 是 JSON（step、by、version、reason）。 */
export const REQUIREMENT_REVIEW_AUDIT = 'requirement.review';

/** 这个任务时间线上的复核记录，按时间（评估开关关着时没有）。 */
export function requirementReviewNotes(store: StorePort, taskId: string): RequirementReviewNote[] {
  if (!evalOn('requirement_change')) return [];
  return store.audit.ofActor(`task:${taskId}`, REQUIREMENT_REVIEW_AUDIT).flatMap((e) => {
    try {
      return [{ at: e.at, subtaskId: e.target ?? '', ...(JSON.parse(e.result) as Omit<RequirementReviewNote, 'at' | 'subtaskId'>) }];
    } catch {
      return [];
    }
  });
}

/** 迁移 066 的两列只在评估开关开着时读写（决定 86）：关着时走到这里是代码错了，直接报错，不悄悄读写。 */
function assertEvalOn(): void {
  if (!evalOn('requirement_change')) throw new Error('requirement check columns are only used with the coordinator eval switch on');
}

export function requirementCheckOf(store: StorePort, subtaskId: string): RequirementCheck {
  assertEvalOn();
  return store.tasks.requirementCheck(subtaskId);
}

export function setRequirementCheck(store: StorePort, subtaskId: string, check: RequirementCheck): void {
  assertEvalOn();
  store.tasks.setRequirementCheck(subtaskId, check);
}
