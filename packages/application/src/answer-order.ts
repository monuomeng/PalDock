import type { ConversationRecord, StorePort } from '@paldock/contracts';

/**
 * 手机来的一句话是不是在回答某张卡片（P6-05 第二包返工，设计稿 sleep-design.md 11.1）。
 * 过后才收到的旧话不能替他批准后来的事。先看引用和消息编号，再看时间；分不清的不算，请他再说一次。
 */
export type AnswerVerdict = 'after' | 'before' | 'other' | 'unsure';

export interface AnswerTarget {
  /** 这件事发到手机的卡片主题（提醒过的有两张）。 */
  subjects: readonly string[];
  createdAt: string;
  /** 内容后来又改过的时刻：引用、消息编号只说明回的是哪件事，说明不了他看的是哪一版，要看时间。 */
  editedAt?: string | undefined;
}
export type AnswerOrder = (target: AnswerTarget) => AnswerVerdict;

/** 手机来的话随身带的依据。 */
export interface Said {
  /** 他什么时候发的（电脑的钟）；平台没给、没和平台对过钟的为 null，按收到的时候算。 */
  sentAt: string | null;
  order: AnswerOrder;
}

/** 发到手机的卡片主题（通知器按它更新原卡片，这里按它认引用）。 */
export const questionSubject = (questionId: string) => `question:${questionId}`;
export const planSubject = (planId: string) => `plan:${planId}`;
export const actionSubject = (actionId: string) => `action:${actionId}`;
/** 「需要你做」卡片等了 24 小时的那次提醒：另一条，只发一次。 */
export const remindSubject = (actionId: string) => `action-24h:${actionId}`;

/** 两边的钟换算只准到一两秒：离问题这么近的当作分不清。 */
const MARGIN_MS = 2_000;

/** 要他决定的卡片：引用了其中一张，就不是在回答别的。 */
const DECIDES = /^(?:question|plan|approval|approval-group|action|action-24h|decide|notice):/;

export function answerOrder(
  store: Pick<StorePort, 'channels' | 'outbox'>,
  said: { conversation: ConversationRecord; replyTo?: string | undefined; messageId?: string | undefined; sentAt?: string | undefined; unsure?: boolean | undefined },
): AnswerOrder {
  const { conversation, replyTo, messageId, sentAt, unsure } = said;
  const quoted = replyTo && store.channels.subjectOfMessage(conversation.id, replyTo);
  const timed = (from: string): AnswerVerdict => {
    if (unsure || !sentAt) return 'unsure';
    const since = Date.parse(sentAt) - Date.parse(from);
    return since < 0 ? 'before' : since < MARGIN_MS ? 'unsure' : 'after';
  };
  return ({ subjects, createdAt, editedAt }) => {
    if (quoted && !subjects.includes(quoted) && DECIDES.test(quoted)) return 'other';
    if (editedAt) return timed(editedAt);
    if (quoted && subjects.includes(quoted)) return 'after';
    // Telegram 同一个聊天里消息编号只增。编号比卡片小的接着看时间：卡片可能到得晚，他先在电脑上看见了
    if (conversation.provider === 'telegram' && messageId) {
      const cards = subjects.flatMap((s) => store.outbox.messageRef(conversation.id, s) ?? []);
      if (cards.some((ref) => Number(messageId) > Number(ref))) return 'after';
    }
    // 平台没给时间的按刚收到算
    return !unsure && !sentAt ? 'after' : timed(createdAt);
  };
}

/** 不能用来答这个问题的原因：记在问题上，也交给协调助手看。 */
export const NOT_AN_ANSWER: Record<Exclude<AnswerVerdict, 'after'>, string> = {
  before: '这条消息早于问题，不能当作对问题的回答',
  other: '这条消息说的是别的事（引用了别的卡片，或者是以前的话重新交来的），不能当作对这个问题的回答',
  unsure: '分不清这条消息是问题之前还是之后发的，不能当作对问题的回答；请用户再说一次，或者点卡片上的按钮',
};

export const SAY_AGAIN = '还没法确认这句是问题之前还是之后发的，请再说一次或点卡片上的按钮。';
