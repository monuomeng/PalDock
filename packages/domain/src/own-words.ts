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
/** 改一条时多认的开头：「把那条改成…」「把汇报那条改成…」。点名那一段里有否定、是别人让改的、在问的不认。 */
const EDIT_LEAD = /^(?:(?:请|麻烦|你|帮我|那就|现在|直接)*把)?(?:(?:(?:(?!觉得|认为|希望|建议|要求)[^，。；别不没勿莫让叫说问谁想把]){0,20}?[这那]条|它)(?:偏好|记忆)?)?(?:改成|换成|改为)/;
/** 末尾的「你记住」「记一下这个」和语气词。 */
const TAIL = new RegExp(`(?:[\\s，,。]+|(?:请)?(?:你)?(?:帮我)?${KEEP}|[吧啊哦呀啦])$`);
/** 整句不能当成「记下来」的：说了不用记，或者在问。 */
const KEEP_NEGATED = /(?:别|不用|不要|不必|不需要|没|勿|莫)(?:再)?(?:帮我)?记/;
const ASKS = /[?？]\s*$|(?:吗|么|呢)\s*$|是不是|有没有|能不能|要不要|怎么|什么|为啥|哪/;

/** 接着上半句说的开头：单拿出来，前面的条件就丢了。 */
const CONTINUES = /^(?:那?就(?![近绪地])|则|才|否则|不然|但(?!凡)|可是|不过(?!滤|期)|而是|而且|并且|所以|因此)/;
/** 下一句还没说完的分句：条件、让步，或者「张总说，…」这种转述。 */
const OPEN = /^(?:如果|要是|假如|只要|除非|除了|虽然|即使|就算|万一)|的话$|(?<!我(?:跟你|再|先|就)?)(?:说|讲)$/;
/** 把上一句收回、加例外的开头。 */
const TAKES_BACK = /^(?:但(?!凡)|可是|不过(?!滤|期)|除非|除了|只是|不然|否则|这种?话)/;
/** 删除只看例外和收回：「把那条删掉，但别动另一条」说的还是删。 */
const TAKES_BACK_FORGET = /^(?:除非|不然|否则|这种?话)/;
const SENTENCE_END = /[。！？!?\n]\s*$|\.\s*$/;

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

/** 同一句里挨着的那个分句（去掉引导词）；中间单说一句「记住」的跳过，到句末没有了返回空。 */
function neighbor(clauses: readonly Clause[], from: number, step: -1 | 1): string {
  for (let i = from; clauses[i + step]; i += step) {
    if (SENTENCE_END.test(clauses[step === 1 ? i : i - 1]!.text)) return '';
    const text = trimmed(clauses[i + step]!.text, false);
    if (text) return text;
  }
  return '';
}

/** 第 i 到 j 个分句单拿出来，前后的条件、转折、例外会不会丢。 */
function isPartial(clauses: readonly Clause[], i: number, j: number): boolean {
  const first = clauses.slice(i, j + 1).find((c) => trimmed(c.text, false))?.text.trim() ?? '';
  const before = neighbor(clauses, i, -1);
  return CONTINUES.test(first) || OPEN.test(before) || (before !== '' && CONTINUES.test(trimmed(first, false))) || TAKES_BACK.test(neighbor(clauses, j, 1));
}

/** 比的时候空白和句读归一：全角半角一样，空白和分句的标点不算。 */
const plain = (text: string): string => oneLine(text).normalize('NFKC').replace(/[,.](?=\s|$)/g, '').replace(/[\s。；！？;!?，]/g, '').replace(/,(?!\d)/g, '');

/**
 * 助手给的正文是不是你原话里一个或几个连着的完整分句；是就返回宿主从原话里切出来的那一段（去掉引导词），存它，不存助手给的字。
 * 对不上返回 null：换了说法、少了半句、去掉了「不」、丢了前面的条件或后面的例外都对不上。edit：改一条时也认「改成…」开头。
 */
export function ownClauses(said: string, text: string, edit = false): string | null {
  if (KEEP_NEGATED.test(said)) return null;
  const want = plain(trimmed(text, edit));
  if (!want) return null;
  const clauses = clausesOf(said);
  for (let i = 0; i < clauses.length; i += 1) {
    for (let j = i; j < clauses.length; j += 1) {
      const cut = trimmed(said.slice(clauses[i]!.start, clauses[j]!.end), edit);
      if (plain(cut) === want) return isPartial(clauses, i, j) || clauses.slice(i, j + 1).some((c) => ASKS.test(c.text)) ? null : oneLine(cut).replace(/[。；！？;!?，,]+$/, '');
    }
  }
  return null;
}

/**
 * 删除的分句只能由这几样拼成：开头的客气话、要删的那一条、删除的说法、句末语气词。多一个字都不算（「把那条删掉这种话我没说过」「谁让你删掉那条的」）。
 * 点名那一段里不能有否定、条件、转述；「把客户叫张总那条删掉」是他自己在说，叫字放过。
 */
const POLITE = '(?:请|麻烦|帮我|你|那就|现在|直接|\\s)*';
const named = (barred: string) => `(?:(?:(?!如果|要是|觉得|认为|希望|建议|要求)[^，。；别不没勿莫让说问谁想把${barred}]){0,30}[这那](?:[两三几]?条|个)|它|第\\s*[\\d一二三四五六七八九十]+\\s*条|(?:上|最后)一条)(?:偏好|记忆)?`;
const DELETES = '(?:忘掉|删掉|删除|删了|删一下|去掉|清掉|(?:别|不用|不要)记(?![错混得])住?)';
const FORGET = new RegExp(
  `^${POLITE}(?:${[
    `${DELETES}\\s*(?:${named('叫')})?`,
    `删\\s*${named('叫')}`,
    // 单说「忘了」多半是他自己忘了，后面要跟着是哪条
    `忘了\\s*(?:(?:刚才)?[这那](?:条|个)|它|第\\s*[\\d一二三四五六七八九十]+\\s*条)`,
    `把\\s*${named('')}\\s*(?:${DELETES}|忘了)`,
    `${named('叫')}\\s*(?:都|也|可以|请|帮我|现在|直接)*${DELETES}`,
  ].join('|')})(?:吧|了|啦|啊|哦|呀|一下)*[\\s。，！；!;,.]*$`,
);

/** 你这句话里有没有让它忘掉、删掉一条；前面挂着条件、转述，后面收回的不算。 */
export const asksToForget = (said: string): boolean => {
  const clauses = clausesOf(said);
  return clauses.some(({ text }, i) => FORGET.test(text) && !ASKS.test(text) && !OPEN.test(neighbor(clauses, i, -1)) && !TAKES_BACK_FORGET.test(neighbor(clauses, i, 1)));
};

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
