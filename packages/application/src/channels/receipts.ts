import type { Card, ConversationRecord, ReceiptRecord, StorePort } from '@paldock/contracts';
import { RECEIPT_LIMITS, receiptStatus, type ReceiptStatus } from '@paldock/domain';
import { lateWake, receiptInput, type ReceiptSupervisor } from '../receipt-input.js';
import { button, notice, warning } from './cards.js';

/**
 * 等待时看得见状态（AU-15）：你在飞书 / Telegram 发给协调助手的一句话，回一张回执卡片，之后原地更新，不新发消息。
 * 状态只写宿主能核实的（见 domain receipt-status）；更新间隔不小于 15 秒、内容没变不更新；回复到了收成一行「已回复」。
 * 协调助手在跑、10 分钟没有任何新动静，另发一张「可能卡住了」提醒（只一次），带「叫停」「继续等」。重启后照样接着更新（回执存库）。
 */

export const receiptSubject = (wakeId: number) => `receipt:${wakeId}`;
const stallSubject = (wakeId: number) => `receipt-stall:${wakeId}`;

/** 回复到了或没做成：这一轮结束，回执收起。 */
const isFinal = (status: ReceiptStatus) => status.stage === 'replied' || status.stage === 'failed';

/** 回执卡片在哪个空间答复：项目，或者个人空间（AU-16，没有默认项目时落到这里；hasProjects：有没有代码项目可去）。 */
export interface ReceiptPlace {
  name: string;
  personal: boolean;
  hasProjects: boolean;
}

/** 在个人空间里答复的那一行；还在处理时说要动代码去哪（有项目切过去，没有项目先添加）。 */
export function personalWhere(place: Pick<ReceiptPlace, 'name' | 'hasProjects'>, final: boolean): string {
  if (final) return `在${place.name}里答复`;
  return place.hasProjects ? `在${place.name}里答复。要动代码请发 /sessions 切到项目的对话` : `在${place.name}里答复（还没有项目）。要动代码先在电脑上添加项目`;
}

/** 回执卡片：标题就是那一句状态；30 秒没开始的写原因；末尾一行是在哪答复（还在处理时提一句怎么直接建任务 / 去项目里）。 */
export function receiptCard(status: ReceiptStatus, place: ReceiptPlace | undefined, late = ''): Card {
  const final = isFinal(status);
  const where = !place ? [] : [place.personal ? personalWhere(place, final) : `项目：${place.name}${final ? '' : '。直接建任务请发 /new 内容'}`];
  const lines = [...(status.reason ? [status.reason] : []), ...where, ...(late ? [`（${late}）`] : [])];
  return status.stage === 'failed' ? warning(status.text, ...lines) : notice(status.text, ...lines);
}

export interface ReceiptServiceDeps {
  store: StorePort;
  supervisor: ReceiptSupervisor;
  /** 叫停协调助手这一轮（CoordinatorService.stopRound）。 */
  stopRound(wakeId: number): 'stopped' | 'ended' | 'queued';
  send(conversation: ConversationRecord, card: Card, subject?: string): void;
  now: () => Date;
  actionTtlMs: number;
}

const STOP_REPLY = { stopped: '已叫停协调助手这一轮；要它接着做什么，直接在这里说', ended: '这一轮已经结束了', queued: '它还在排队，没有在跑的可以叫停' } as const;

export class ReceiptService {
  constructor(private readonly deps: ReceiptServiceDeps) {}

  /** 交给协调助手后马上回一张回执（代替以前的「收到，已交给协调助手」）。 */
  open(conversation: ConversationRecord, wakeId: number): void {
    const { receipts } = this.deps.store;
    receipts.open(wakeId, conversation.id);
    const receipt = receipts.get(wakeId);
    if (receipt) this.update(receipt, true);
  }

  /** 定时扫一遍没收起的回执：该更新的更新，该提醒的提醒，回复到了的收起。 */
  tick(): void {
    for (const receipt of this.deps.store.receipts.active()) this.update(receipt, false);
  }

  /** 「叫停」：停下协调助手这一轮；「继续等」：不再提醒。返回一句结果，由调用方把提醒卡片改成它。 */
  onAction(kind: 'receipt_stop' | 'receipt_wait', wakeId: number): string {
    if (kind === 'receipt_stop') return STOP_REPLY[this.deps.stopRound(wakeId)];
    const wake = this.deps.store.coordinator.getWake(wakeId);
    return wake?.status === 'running' || wake?.status === 'pending' ? '好，继续等；有回复会在这里收起回执' : STOP_REPLY.ended;
  }

  private update(receipt: ReceiptRecord, first: boolean): void {
    const { store, now } = this.deps;
    const { wakeId } = receipt;
    const wake = store.coordinator.getWake(wakeId);
    const conversation = store.channels.getConversation(receipt.conversationId);
    if (!wake || !conversation) return this.close(receipt.conversationId, wakeId);
    const nowMs = now().getTime();
    const input = receiptInput(store, this.deps.supervisor, wake);
    const status = receiptStatus({ ...input, nowMs });
    const final = isFinal(status);
    // 只对在跑的提醒：排队的叫停停不到它自己；有命令在跑时说是命令跑了多久没输出（4.7 第 2 条），连不上模型服务的说连不上（P6-14）
    if (status.stalled && status.stage === 'working' && store.receipts.markStall(wakeId)) this.stallNotice(conversation, wakeId, input.command || input.retry ? status.stallText : null);
    const workspace = store.tasks.getWorkspace(store.coordinator.getMainSession(wake.sessionId)?.workspaceId ?? '');
    const card = receiptCard(status, workspace && { name: workspace.name, personal: workspace.kind === 'personal', hasProjects: store.tasks.listWorkspaces().some((w) => w.kind === 'project') }, lateWake(store, wake));
    const text = [card.title, ...card.lines].join('\n');
    const due = first || receipt.sentAt === null || nowMs - Date.parse(receipt.sentAt) >= RECEIPT_LIMITS.minEditMs;
    if (text !== receipt.sentText && due) {
      this.deps.send(conversation, card, receiptSubject(wakeId));
      store.receipts.markSent(wakeId, text);
    }
    if (final && (text === receipt.sentText || due)) this.close(receipt.conversationId, wakeId);
  }

  /** 收起：每次原地更新都在发件箱记一行，收起时同主题只留最后一行（AU-15 返工）。 */
  private close(conversationId: string, wakeId: number): void {
    const { store } = this.deps;
    store.transaction(() => {
      store.receipts.close(wakeId);
      store.outbox.pruneSubject(conversationId, receiptSubject(wakeId));
      store.outbox.pruneSubject(conversationId, stallSubject(wakeId));
    });
  }

  /** 「可能卡住了」：另发一张（要提醒到你，不能只改回执），带「叫停」「继续等」；群里叫停不了，只给「继续等」。 */
  private stallNotice(conversation: ConversationRecord, wakeId: number, why: string | null): void {
    const { store, actionTtlMs } = this.deps;
    const token = (kind: 'receipt_stop' | 'receipt_wait') => store.channels.createAction({ conversationId: conversation.id, kind, targetId: `wake:${wakeId}`, ttlMs: actionTtlMs }).token;
    const dm = conversation.kind === 'dm';
    const minutes = RECEIPT_LIMITS.stalledMs / 60_000;
    this.deps.send(
      conversation,
      {
        ...warning('可能卡住了', `${why ? `协调助手这一轮：${why}。` : `协调助手已经 ${minutes} 分钟没有新动静。`}${dm ? '可以叫停这一轮，也可以继续等。' : '群里只能继续等。'}`),
        buttons: [...(dm ? [button('叫停', token('receipt_stop'), 'danger')] : []), button('继续等', token('receipt_wait'))],
      },
      stallSubject(wakeId),
    );
  }

  /** 按了按钮后把提醒卡片改成一句结果。 */
  settleStall(conversation: ConversationRecord, wakeId: number, text: string): void {
    this.deps.send(conversation, notice(text), stallSubject(wakeId));
  }
}
