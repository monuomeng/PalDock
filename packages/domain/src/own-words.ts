import { oneLine } from './preferences.js';

/**
 * 「亲口说」的两条判断（独立审查第 3 条，2026-12-23 监督线程定）：记成正式的只存你原话里完整的分句，删除要你原话里有删除的说法。
 * 都只看你这一轮说的那句话，按原来的字符比：形近字、拆开写的一律不认。
 */

/** 分句的边界。逗号、句点后面紧跟着字的不断开（1,000、10.0.0.8、v1.2）；冒号不断开，前后往往是一句话。 */
const CLAUSE_END = /[。；！？;!?，\n]|[,.](?=\s|$)/;

/** 开头的引导词：去掉以后剩下的才是要记的内容。里面没有「不、别」，否定的说法不会被去掉。 */
const KEEP = '(?:记住|记一下|记下来|记下|记着)(?:了)?(?:这个|这条|这点)?';
const LEAD = new RegExp(`^(?:[\\s，,：:。]+|(?:请)?(?:你)?(?:帮我)?${KEEP}(?:啊|哦|吧|呀)?(?=[\\s，,：:。]|$|[^错混得])|从现在起|(?:以后|今后)(?:每次都?|都)?|每次都?)`);
/** 改一条时多认的开头：「把那条改成…」「把汇报那条改成…」。 */
const EDIT_LEAD = /^(?:把)?(?:(?:[^，。；别不没勿莫]{0,20}?[这那]条|它)(?:偏好|记忆)?)?(?:改成|换成|改为)/;
/** 末尾的「你记住」「记一下这个」和语气词。 */
const TAIL = new RegExp(`(?:[\\s，,。]+|(?:请)?(?:你)?(?:帮我)?${KEEP}|[吧啊哦呀啦])$`);
/** 整句不能当成「记下来」的：说了不用记，或者在问。 */
const KEEP_NEGATED = /(?:别|不用|不要|不必|不需要|没|勿|莫)(?:再)?(?:帮我)?记/;
const ASKS = /[?？]\s*$|(?:吗|么|呢)\s*$|是不是|有没有|能不能|要不要|怎么|什么|为啥|哪/;

interface Clause {
  text: string;
  start: number;
  end: number;
}

/** 分句，带在原话里的位置；end 含后面那个标点（问句看得出来）。 */
function clausesOf(said: string): Clause[] {
  const out: Clause[] = [];
  for (let start = 0; start < said.length; ) {
    const found = CLAUSE_END.exec(said.slice(start));
    const end = found ? start + found.index + found[0].length : said.length;
    if (said.slice(start, end).trim()) out.push({ text: said.slice(start, end), start, end });
    start = end;
  }
  return out;
}

function trimmed(text: string, edit: boolean): string {
  let out = text;
  for (let before = ''; before !== out; ) {
    before = out;
    out = out.replace(LEAD, '').replace(TAIL, '');
    if (edit) out = out.replace(EDIT_LEAD, '');
  }
  return out;
}

/** 比的时候空白和句读归一：全角半角一样，空白和分句的标点不算。 */
const plain = (text: string): string => oneLine(text).normalize('NFKC').replace(/[,.](?=\s|$)/g, '').replace(/[\s。；！？;!?，]/g, '').replace(/,(?!\d)/g, '');

/**
 * 助手给的正文是不是你原话里一个或几个连着的完整分句；是就返回宿主从原话里切出来的那一段（去掉引导词），存它，不存助手给的字。
 * 对不上返回 null：换了说法、少了半句、去掉了「不」的都对不上。edit：改一条时也认「改成…」开头。
 */
export function ownClauses(said: string, text: string, edit = false): string | null {
  if (KEEP_NEGATED.test(said)) return null;
  const want = plain(trimmed(text, edit));
  if (!want) return null;
  const clauses = clausesOf(said);
  for (let i = 0; i < clauses.length; i += 1) {
    for (let j = i; j < clauses.length; j += 1) {
      const cut = trimmed(said.slice(clauses[i]!.start, clauses[j]!.end), edit);
      if (plain(cut) === want) return clauses.slice(i, j + 1).some((c) => ASKS.test(c.text)) ? null : oneLine(cut).replace(/[。；！？;!?，,]+$/, '');
    }
  }
  return null;
}

/** 删除的说法。 */
const FORGET = /忘掉|(?<=^\s*(?:请|帮我|麻烦)?你?(?:帮我)?把.+)忘了|忘了(?=[这那它吧第刚])|删掉|删除|删了|删(?=[这那它第一])|去掉|清掉|(?:别|不用|不要)记(?![错混得])/;
/** 说法前面有否定就不算。 */
const NEGATED = /[别不没勿莫]/;
/** 忘了的是他自己（「我忘了这条怎么说的」）；「帮我忘掉」不是。 */
const FORGOT_BY_SOMEONE = /(?<![帮给替])[我你他她咱]们?(?:都|又|差点)?$/;

/** 你这句话里有没有让它忘掉、删掉一条：一个分句里有删除的说法，前面没有否定，也不是在问。 */
export const asksToForget = (said: string): boolean =>
  clausesOf(said).some(({ text }) => {
    const found = FORGET.exec(text);
    if (!found || ASKS.test(text)) return false;
    const before = text.slice(0, found.index);
    return !NEGATED.test(before) && !(found[0].startsWith('忘') && FORGOT_BY_SOMEONE.test(before));
  });

export const NOT_VERBATIM_CANDIDATE = '正文不是他的原话，先记成候选；用他原话里完整的一句再记一次，就直接生效';
export const NOT_VERBATIM_REFUSED = '正文不是他的原话，这类不记成候选；用他原话里完整的一句再记一次';
export const notVerbatimEdit = (page: string): string => `新的正文不是他的原话，没改；用他原话里完整的一句再改一次，或请他到${page}改`;
export const notAskedToForget = (page: string): string => `他这句话里没有让你删，没删；请他明说删掉哪一条，或到${page}删`;
export const oneForgetPerRound = (page: string): string => `一轮只能删一条；要删多条，请他到${page}里删`;

/** 回执里说「哪天记的」：本机日期，X 月 X 日。 */
export const recordedDay = (iso: string): string => {
  const at = new Date(iso);
  return `${at.getMonth() + 1} 月 ${at.getDate()} 日记的`;
};
