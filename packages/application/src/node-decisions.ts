import type { StorePort, SubtaskRecord } from '@paldock/contracts';
import { headline, reviewUnfinished } from '@paldock/domain';
import { nodeTitle } from './task-graph-scheduler.js';

/**
 * 交给你决定的一步（AU-00 的未达成、卡住；research-task-analysis.md 3.7）：对话里一张卡片，和「需要你做」同一种样子，
 * 不再是带 Q 编号的系统消息。卡片上的按钮直接调 review.decide、run.recover；飞书、Telegram 发同一张（ChannelNotifier）。
 */
export interface NodeDecision {
  subtask: SubtaskRecord;
  /** 这一步叫什么（计划里的节点名）。 */
  title: string;
  unmet: boolean;
  /** 原因的第一句（细节在桌面任务群里展开看）。 */
  why: string | null;
  /** 合进集成分支没成（冲突、集成检查没过）：要你在电脑上处理，外面只说一句。 */
  mergeFailed: boolean;
  /** 审阅那一轮没出结论：可以用同一次交付再审一次，不用重做。 */
  reviewAgain: boolean;
}

/** 你点过「再审一次」：记在审计里，目标是被审的那次工作 Run。 */
export const REVIEW_AGAIN = 'review.again';
/** 重新审时闸门事件里的说明；外部卡片据此写上你选了什么。 */
export const REVIEW_AGAIN_NOTE = '你点了「再审一次」';
/** 这次交付你点过几次「再审一次」。 */
export const reviewedAgain = (store: StorePort, subtaskId: string, workRunId: string): number =>
  store.audit.ofActor(`subtask:${subtaskId}`, REVIEW_AGAIN).filter((e) => e.target === workRunId).length;

/** 这一步现在在等你决定吗：交付后闸门交给了你、还没处理。 */
export function decisionOf(store: StorePort, subtask: SubtaskRecord | undefined): NodeDecision | undefined {
  if (!subtask?.planId || subtask.status !== 'review' || subtask.gateStage !== 'human') return undefined;
  const merge = store.merges.latestOf(subtask.id);
  return {
    subtask,
    title: nodeTitle(store, subtask),
    unmet: subtask.outcome === 'unmet',
    why: subtask.statusReason ? headline(subtask.statusReason) : null,
    mergeFailed: merge?.phase === 'conflict' || merge?.phase === 'check_failed',
    reviewAgain: reviewUnfinished(subtask.statusReason),
  };
}

/** 卡片标题：没达成的要你决定，卡住的要你处理。 */
export const decisionHead = (d: Pick<NodeDecision, 'unmet' | 'title'>): string => (d.unmet ? `这一步没有达成，要你决定：${d.title}` : `这一步卡住了，要你处理：${d.title}`);

/** 能做的决定（文字，渠道卡片和给协调助手的说明共用）。 */
export const decisionChoices = (d: Pick<NodeDecision, 'unmet' | 'mergeFailed'> & Partial<Pick<NodeDecision, 'reviewAgain'>>): string =>
  d.reviewAgain ? '再审一次（这一步做完的不重做）、换个做法（写下怎么做，接着做）、放弃' : d.mergeFailed ? '交回开发助手重做，或你自己改好后重试合并（要在电脑上处理）' : d.unmet ? '接受（记为没达成并关掉）、换个做法、放弃' : '换个做法（写下怎么做，接着做）、放弃';

/** 这个对话提出的任务里，在等你决定的步骤。 */
export function openDecisions(store: StorePort, sessionId: string): NodeDecision[] {
  const tasks = [...new Set(store.plans.plansOfSession(sessionId, 50).map((p) => p.taskId))];
  return tasks.flatMap((taskId) => store.tasks.listSubtasks(taskId).flatMap((s) => decisionOf(store, s) ?? []));
}

/**
 * 你在对话里说了一句话、对话里有在等你决定的步骤：唤醒里带上卡片原文（只有一张时说明他多半在回它）。
 * 协调助手不能替你选，只能提醒你在卡片上点，或者按你说的新做法提一版计划。
 */
export function withDecisions(store: StorePort, sessionId: string, summary: string): string {
  const open = openDecisions(store, sessionId);
  if (open.length === 0) return summary;
  const cards = open.map((d) => `「${decisionHead(d)}」${d.why ? `，原因：${d.why}` : ''}；可选：${decisionChoices(d)}`).join('\n');
  const which = open.length === 1 ? '他这句话很可能是在回这张卡片。' : '按内容判断他回的是哪张，判断不了就问他一句。';
  return `${summary}\n\n（这个对话里有 ${open.length} 张卡片在等他决定：\n${cards}\n${which}你不能替他选：他说了选哪个，就请他在卡片上点那个按钮；他说了新做法，请他在卡片上点「换个做法」把这句话填进去，或者你按它提一版新计划。）`;
}
