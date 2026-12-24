import { CodedError, type CheckStatus, type RunRecord, type RunResultRecord, type StorePort, type SubtaskRecord } from '@paldock/contracts';
import { visibleLine } from '@paldock/domain';
import { readCheckOutput } from './check-output.js';
import { statFiles } from './diff-stat.js';
import { originSession } from './landing-session.js';

/**
 * 固定结构的交接（自主协作专项 AR-2，handoff_card 组，评估开关后面）。两部分分开写：
 * 宿主核实的（库和 git 里算得出来的）和助手自己说的；对不上的以宿主为准，单独列出来。
 * 用现有的记录现拼，不加列。长的只给开头和引用，要看全文用 read_evidence 取。
 */

/** 助手说的结论、留给下一步的事各给这么多字，更长的给引用。 */
const SUMMARY_CHARS = 1200;
const NOTES_CHARS = 1200;
const MAX_FILES = 20;
/** read_evidence 一次最多给多少字。 */
export const EVIDENCE_CHARS = 8000;

/** 能按引用取的三种：检查命令的输出、交接全文、那一轮最后的回复。 */
export const EVIDENCE_KINDS = ['check', 'handoff', 'reply'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
export const evidenceRef = (kind: EvidenceKind, runId: string): string => `${kind}:${runId}`;

const CHECK_TEXT: Record<CheckStatus, string> = {
  not_configured: '没有设检查命令',
  not_confirmed: '检查命令没有确认过，没有跑',
  passed: '通过',
  failed: '没通过',
  timed_out: '超时',
  cancelled: '被中止',
  error: '没能运行',
};
const checkText = (result: RunResultRecord): string => `${CHECK_TEXT[result.checkStatus]}${result.checkExitCode === null ? '' : `（退出码 ${result.checkExitCode}）`}`;

/** 说自己测过了、测试通过了（只用来提醒宿主没核对过，不据此判过不过）。 */
const CLAIMS_TESTED = /(?:测试|用例|检查)[^。；\n]{0,12}(?:通过|全过|都过)|tests?\s+(?:all\s+)?pass/i;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…（全文 ${text.length} 字）` : text);
/** 助手写的每一行前面都加引用号：它写不出一行看着像宿主核实的话。 */
const quoted = (text: string): string => text.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).map((line) => `  > ${visibleLine(line)}`).join('\n');

/** 宿主和助手说的对不上的地方（以宿主为准）；没有时为空。 */
export function handoffMismatches(store: StorePort, subtask: SubtaskRecord, work: RunRecord): string[] {
  const handoff = store.runs.getHandoff(work.id);
  const result = store.runs.getResult(work.id);
  const said = `${handoff?.summary ?? ''}\n${handoff?.notes ?? ''}`;
  const out: string[] = [];
  const check = result?.checkStatus;
  if (result && (check === 'failed' || check === 'timed_out' || check === 'error') && (handoff?.goalMet || CLAIMS_TESTED.test(said))) {
    out.push(`助手说${handoff?.goalMet ? '目标达成' : '检查通过'}，PalDock 跑的检查：${checkText(result)}`);
  } else if (CLAIMS_TESTED.test(said) && check !== 'passed') {
    out.push('助手说测过了，PalDock 没有跑过这一步的检查，这句没核实');
  }
  const used = store.launches.get(work.id)?.requirementVersion;
  const current = store.requirements.current(subtask.taskId, subtask.id)?.version;
  if (used != null && current !== undefined && used < current) out.push(`这次是按第 ${used} 版要求做的，现在是第 ${current} 版`);
  if (result?.outOfScope?.length) out.push(`改了交付范围以外的文件：${result.outOfScope.slice(0, MAX_FILES).join('、')}`);
  return out;
}

/** 一步的交接（它最近一次工作 Run）；还没做过返回 null。 */
export function handoffCard(store: StorePort, subtask: SubtaskRecord): string | null {
  const work = store.runs.latestRun(subtask.id);
  if (!work) return null;
  const handoff = store.runs.getHandoff(work.id);
  const result = store.runs.getResult(work.id);
  const files = statFiles(result?.diffStat);
  const version = store.launches.get(work.id)?.requirementVersion;
  const reworks = store.runs.autoReworkCount(subtask.id);
  const host = [
    ...(version != null ? [`按第 ${version} 版要求做`] : []),
    files.length > 0 ? `改了 ${files.length} 个文件：${files.slice(0, MAX_FILES).join('、')}${files.length > MAX_FILES ? ' 等' : ''}` : '没有记到改动的文件',
    ...(result?.commitSha ? [`提交 ${result.commitSha.slice(0, 12)}${subtask.baseCommit ? `，基线 ${subtask.baseCommit.slice(0, 12)}` : ''}`] : []),
    `检查：${result ? checkText(result) : '还没有结果'}${result?.checkOutputRef ? `，输出 ${evidenceRef('check', work.id)}` : ''}`,
    ...(reworks > 0 ? [`自动退回过 ${reworks} 次`] : []),
  ];
  const mismatches = handoffMismatches(store, subtask, work);
  const reply = handoff ? null : (result?.finalMessage ?? null);
  const long = (handoff?.summary.length ?? 0) > SUMMARY_CHARS || (handoff?.notes?.length ?? 0) > NOTES_CHARS;
  return [
    `  PalDock 核实的：${host.join('；')}`,
    ...(mismatches.length > 0 ? [`  对不上的（以 PalDock 核实的为准）：${mismatches.join('；')}`] : []),
    ...(handoff
      ? [
          `  助手说的（目标${handoff.goalMet === null ? '有没有达成没说' : handoff.goalMet ? '达成' : '没有达成'}）：\n${quoted(clip(handoff.summary, SUMMARY_CHARS))}`,
          ...(handoff.notes ? [`  留给下一步的：\n${quoted(clip(handoff.notes, NOTES_CHARS))}`] : []),
        ]
      : [reply ? `  没有交接，那一轮最后的回复：\n${quoted(clip(reply, SUMMARY_CHARS))}` : '  没有交接说明']),
    ...(long ? [`  交接全文：${evidenceRef('handoff', work.id)}`] : []),
    ...(reply && reply.length > SUMMARY_CHARS ? [`  回复全文：${evidenceRef('reply', work.id)}`] : []),
  ].join('\n');
}

export interface Evidence {
  ref: string;
  /** 过了保留期、文件已经没了：没有正文，只有这句说明。 */
  expired?: string;
  text?: string;
  total?: number;
  /** 后面还有时，接着取要传的 offset。 */
  nextOffset?: number;
}

/**
 * read_evidence：按引用取原文。每次都重新核对：专业助手只能取自己这个任务里的，协调助手只能取自己这个对话发起的任务里的；
 * 不许看的和不存在的说法一样，不透露别处有什么。
 */
export function readEvidence(store: StorePort, dataRoot: string | undefined, callerRunId: string, ref: string, offset = 0): Evidence {
  const [kind, runId, ...rest] = ref.split(':');
  const missing = () => new CodedError('not_found', `没有这个引用，或这一轮不能看：${ref.slice(0, 80)}`);
  if (!EVIDENCE_KINDS.includes(kind as EvidenceKind) || !runId || rest.length > 0) throw missing();
  const caller = store.runs.getRun(callerRunId);
  const callerTask = caller && store.tasks.getTask(store.tasks.getSubtask(caller.subtaskId)?.taskId ?? '');
  const target = store.runs.getRun(runId);
  const task = target && store.tasks.getTask(store.tasks.getSubtask(target.subtaskId)?.taskId ?? '');
  if (!callerTask || !task || task.kind !== 'work' || task.workspaceId !== callerTask.workspaceId) throw missing();
  if (callerTask.kind === 'conversation' ? originSession(store, task.id)?.sessionId !== caller!.sessionId : callerTask.id !== task.id) throw missing();

  const text = textOf(store, dataRoot, kind as EvidenceKind, runId);
  if (text === undefined) throw missing();
  if (text === null) return { ref, expired: '过了保留期，原文已经清掉了；要看就重新跑一次' };
  const part = text.slice(offset, offset + EVIDENCE_CHARS);
  const next = offset + part.length;
  return { ref, text: part, total: text.length, ...(next < text.length ? { nextOffset: next } : {}) };
}

/** undefined：从来没有这一份；null：有过，文件已经清掉了。 */
function textOf(store: StorePort, dataRoot: string | undefined, kind: EvidenceKind, runId: string): string | null | undefined {
  if (kind === 'handoff') {
    const handoff = store.runs.getHandoff(runId);
    return handoff && (handoff.notes ? `${handoff.summary}\n\n${handoff.notes}` : handoff.summary);
  }
  const result = store.runs.getResult(runId);
  if (kind === 'reply') return result?.finalMessage ?? undefined;
  return result?.checkOutputRef && dataRoot ? readCheckOutput(dataRoot, result.checkOutputRef) : undefined;
}
