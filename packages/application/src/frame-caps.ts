import type { ApprovalRecord, ConversationDetail, MessageRecord, RunDetail } from '@paldock/contracts';
import { textHead, utf8Bytes } from '@paldock/domain';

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
} as const;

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

/** 对话页一整帧：计划、卡片、问题这些先放（各自条数和长度有上限），剩下的字节给消息。 */
export function fitConversation<T extends Pick<ConversationDetail, 'messages'>>(detail: T): T {
  const rest = utf8Bytes(JSON.stringify({ ...detail, messages: [] }));
  return { ...detail, messages: fitMessages(detail.messages, FRAME_CAPS.conversation - rest) };
}
