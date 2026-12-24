import type { ApprovalRecord, ConversationDetail, MentionRecord, MessageRecord, PlanDetail, PlanRecord, RunDetail, TaskStatus } from '@paldock/contracts';
import { taskMachine, textHead, utf8Bytes } from '@paldock/domain';

/**
 * 随一帧结果回给界面的长文封顶（一帧上限 1 MiB，超了整页变成错误）：库里存全文，只在回给界面时截。
 * 截了的写明一共多少字节、全文在哪。上限按「一页里同类的有好几条」留余量。
 */
export const FRAME_CAPS = {
  /** 一条消息（对话里、执行记录里）。 */
  message: 32 * 1024,
  /** 交接、最后说明、审阅意见这类说明。 */
  prose: 64 * 1024,
  /** 审批详情（命令、改动、代存文件的预览）。 */
  detail: 64 * 1024,
  /** 对话页一整帧（chat.get）：别的部分先放，剩下的给消息；离 1 MiB 留出余量。 */
  conversation: 768 * 1024,
  /** 一个任务回给界面的 @ 投递记录条数（最近的这些）。 */
  mentions: 200,
  /** 群里那条消息已经删了的 @ 原话（随对话删掉，记录里留着的那份）：200 条都到上限也不到 1 MiB 的一半。 */
  mentionBody: 2 * 1024,
} as const;

/**
 * @ 投递记录回给界面：最近 FRAME_CAPS.mentions 条。原话进了任务群的只带开头 200 字（群里那条消息就是全文）；
 * 那条消息已经删了的，按 mentionBody 截，写明全文在数据库里。
 */
export const mentionsForFrame = (list: readonly MentionRecord[]): MentionRecord[] =>
  list.slice(-FRAME_CAPS.mentions).map((m) => ({ ...m, body: m.messageId === null ? capText(m.body, FRAME_CAPS.mentionBody, '在数据库里') : Array.from(m.body).slice(0, 200).join('') }));

/** 一段文字放进 JSON 帧里占多少字节（控制字符、引号要转义，最多一个字符变 6 字节）。 */
export const jsonBytes = (text: string): number => utf8Bytes(JSON.stringify(text));

/** 放进帧里超过 maxBytes（按 JSON 转义后算）就只留开头，后面写一句还有多少、全文在哪。 */
export function capText(text: string, maxBytes: number, where: string): string {
  if (text.length * 6 <= maxBytes || jsonBytes(text) <= maxBytes) return text;
  const budget = maxBytes - 256; // 留给后面那句
  let head = textHead(text, Number.MAX_SAFE_INTEGER, budget).text;
  // 转义多的（日志里的颜色码之类）按比例再缩，直到转义后也放得下
  for (let size = jsonBytes(head); size > budget; size = jsonBytes(head)) head = textHead(head, Number.MAX_SAFE_INTEGER, Math.floor((utf8Bytes(head) * budget) / size) - 1).text;
  return `${head}\n……后面略（共 ${utf8Bytes(text)} 字节），全文${where}`;
}

const capMessage = (m: MessageRecord): MessageRecord => ({ ...m, body: capText(m.body, FRAME_CAPS.message, '在执行记录里') });
const capApproval = (a: ApprovalRecord): ApprovalRecord => (a.detail ? { ...a, detail: capText(a.detail, FRAME_CAPS.detail, '在执行记录里') } : a);

/** 一次执行的详情：最后说明、审阅意见、审批详情、输出消息都封顶。 */
export function capRunDetail(d: RunDetail): RunDetail {
  return {
    ...d,
    result: d.result?.finalMessage ? { ...d.result, finalMessage: capText(d.result.finalMessage, FRAME_CAPS.prose, '在执行记录里') } : d.result,
    reviews: d.reviews.map((r) => (r.note ? { ...r, note: capText(r.note, FRAME_CAPS.prose, '在执行记录里') } : r)),
    approvals: d.approvals.map(capApproval),
    messages: d.messages.map(capMessage),
  };
}

/** 任务详情（task.get）里带全部内容的执行次数：整个任务最近这么多次，更早的折成一行。 */
export const FULL_RUNS = 20;

/** 折成一行：留 Run 本身、在哪干活、检查结论和改动的头几行；最后说明、审阅、审批、输出点开再取（run.get）。 */
function foldRun({ run, launch, result, binding }: RunDetail): RunDetail {
  const diffStat = result?.diffStat ? result.diffStat.split('\n').slice(0, 6).join('\n') : null;
  return { run, launch, ...(binding ? { binding } : {}), result: result && { ...result, finalMessage: null, diffStat }, reviews: [], approvals: [], messages: [], folded: true };
}

/**
 * 一个任务的各次执行（单子任务一组，计划每个节点一组）：按开始时间最近 keep 次带全，更早的折起。
 * 还没结束的、有审批在等的不折（界面要就地显示）。
 */
export function foldRuns(groups: readonly RunDetail[][], keep = FULL_RUNS): RunDetail[][] {
  const all = groups.flat();
  if (all.length <= keep) return groups.map((g) => [...g]);
  // 同一时刻开始的按列表里的先后（每组按第几次排好了）
  const byRecent = all.map((d, i) => ({ d, i })).sort((a, b) => b.d.run.startedAt.localeCompare(a.d.run.startedAt) || b.i - a.i);
  const recent = new Set(byRecent.slice(0, keep).map(({ d }) => d.run.id));
  const full = (d: RunDetail) => recent.has(d.run.id) || !d.run.endedAt || d.approvals.some((a) => a.status === 'pending');
  return groups.map((g) => g.map((d) => (full(d) ? d : foldRun(d))));
}

/** 折起的一版计划：只留计划本身和几步；节点、各次执行、团队动态在任务群里看。 */
export function foldPlan(plan: PlanRecord, steps: number, taskStatus: TaskStatus): PlanDetail {
  const actions = { confirm: false, reject: false, edit: false };
  return { plan, nodes: [], preflight: null, canShare: false, sharedOverride: false, adds: [], readOnlyPlan: false, actions, confirmedRevision: null, taskStatus, folded: { steps } };
}

/**
 * 对话里的消息：每条封顶，再从新到旧放进 budget 字节（按 JSON 算，含每条的其他字段）；放不下的更早的消息这一帧不带（对话页显示最近的那些）。
 * 最新的一条总会带上。
 */
export function fitMessages(messages: readonly MessageRecord[], budget: number): MessageRecord[] {
  const kept: MessageRecord[] = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    const capped = { ...m, body: capText(m.body, FRAME_CAPS.message, '在数据库里，回复里可以让协调助手分段说') };
    used += utf8Bytes(JSON.stringify(capped));
    if (used > budget && kept.length > 0) break;
    kept.push(capped);
  }
  return kept.reverse();
}

/**
 * 对话页一整帧：计划、卡片、问题这些先放（各自条数和长度有上限），剩下的字节给消息。
 * 计划这部分超过一半（每版都带着各次执行和团队动态）时，从已结束任务的、较早的开始折起，直到放得下；等你确认的不折。
 */
export function fitConversation<T extends Pick<ConversationDetail, 'messages'> & { plans?: PlanDetail[] }>(detail: T): T {
  const fitted = detail.plans ? { ...detail, plans: fitPlans(detail.plans, FRAME_CAPS.conversation / 2) } : detail;
  const rest = utf8Bytes(JSON.stringify({ ...fitted, messages: [] }));
  return { ...fitted, messages: fitMessages(detail.messages, FRAME_CAPS.conversation - rest) };
}

function fitPlans(plans: readonly PlanDetail[], budget: number): PlanDetail[] {
  const out = [...plans];
  const size = (p: PlanDetail) => utf8Bytes(JSON.stringify(p));
  let used = out.reduce((n, p) => n + size(p), 0);
  if (used <= budget) return out;
  // 先折已结束任务的，再折别的；同一类里从早到晚
  const order = out
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => !p.folded && !p.actions.confirm)
    .sort((a, b) => Number(!taskMachine.isTerminal(a.p.taskStatus)) - Number(!taskMachine.isTerminal(b.p.taskStatus)) || a.i - b.i);
  for (const { p, i } of order) {
    if (used <= budget) break;
    const folded = foldPlan(p.plan, p.nodes.length, p.taskStatus);
    used += size(folded) - size(p);
    out[i] = folded;
  }
  return out;
}
