/**
 * 执行器报错的类别（原因文案第四部分）：适配器交原文和类别，给人看的第一句由 domain 按类别和执行器名字生成（reason-text.ts）。
 */
export const RUNTIME_ERROR_KINDS = ['quota', 'auth', 'network', 'exited', 'timeout', 'other'] as const;
export type RuntimeErrorKind = (typeof RUNTIME_ERROR_KINDS)[number];

/**
 * 额度真的用完了的写法（套餐的 5 小时 / 每周 / 按模型上限、点数、余额、花费上限、团队共用的预算）。各版本、各种套餐写法不一样，取并集：
 * Claude Code 的见 code.claude.com/docs/en/errors，Codex 的见 openai/codex 的 protocol/src/error.rs（撇号有直有弯）。
 */
const LIMIT_NAME = '(?:5-hour|five-hour|session|daily|weekly|monthly|usage|spend(?:ing)?|opus|sonnet|haiku|fable)';
const USED_UP = [
  // hit your session limit、hit your org's monthly spend limit、hit your team's shared budget；上下文、输出长度、频率的上限不算
  /\b(?:hit|reached) your (?!(?:[\w'’-]+ ){0,3}?(?:context|tokens?|output|turns?|time|rate)\b)(?:[\w'’.-]+ ){0,4}?(?:limits?|budget|spend cap)\b/i,
  new RegExp(`\\b${LIMIT_NAME} limit\\b`, 'i'),
  /\bout of (?:usage |workspace )?credits\b|\bcredit balance is too low\b|\binsufficient.?(?:credit|quota|balance|funds)/i,
  /\busage credits (?:are )?(?:required|ran out)\b|\brequires usage credits\b|\busage is paused\b/i,
  /\bquota exceeded\b|\bexceeded your (?:current )?quota\b|\bspend(?:ing)? cap\b/i,
  /额度用完|额度不足/,
];
/** 只是一时太频繁：等一会儿就好，不说成额度用完（Claude Code 的原文里自己就写着 not your usage limit）。 */
const THROTTLED = /temporarily limiting requests|not your usage limit/i;

export const quotaUsedUp = (text: string): boolean => !THROTTLED.test(text) && USED_UP.some((pattern) => pattern.test(text));

/** 按常见写法从原文猜类别（执行器多半只给英文原文）；猜不出是 other。 */
// 中文只认明确的说法：失败原文里常有助手自己的话（比如任务就是改「登录页」），宽了会误判
const PATTERNS: [RuntimeErrorKind, RegExp][] = [
  ['quota', /rate.?limit|temporarily limiting requests|quota|too many requests|\b429\b|billing/i],
  // 403 / forbidden 不算：走代理时常是地区或网关拦截，说成「要重新登录」会让人白登录一次
  ['auth', /unauthori[sz]ed|\b401\b|not logged in|please run \/login|authenticat|invalid api.?key|token (?:has )?expired|未登录|登录已?失效|请重新登录/i],
  // 只认执行器和接口自己的超时写法；助手跑的命令超时（command timed out）是它这一轮里的事，不是执行器没回应
  ['timeout', /\b(?:request|stream|api|response|connection) timed? ?out\b|\bidle timeout\b|超时（\d+ ?ms）/i],
  ['network', /network error|econn(?:reset|refused|aborted)|e(?:socket)?timedout|enotfound|eai_again|socket hang up|stream disconnected|connection (?:reset|refused|closed|error)|fetch failed|网络错误|网络连接/i],
];

export function runtimeErrorKind(text: string): RuntimeErrorKind {
  if (quotaUsedUp(text)) return 'quota';
  return PATTERNS.find(([, pattern]) => pattern.test(text))?.[0] ?? 'other';
}

/** 适配器抛出的、已知类别的错误（启动失败、续做失败时用）；其他错误按原文猜。 */
export class RuntimeError extends Error {
  constructor(
    message: string,
    readonly kind: RuntimeErrorKind,
  ) {
    super(message);
    this.name = 'RuntimeError';
  }
}

/** 任意错误的类别：RuntimeError 用它自己的，其余按原文猜。 */
export const errorKindOf = (error: unknown): RuntimeErrorKind =>
  error instanceof RuntimeError ? error.kind : runtimeErrorKind(error instanceof Error ? error.message : String(error));

/** 执行器给的时间戳有的版本是秒、有的是毫秒，按大小分；不像时间的不要。 */
export function epochIso(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1e9 || value > 1e14) return undefined;
  return new Date(value < 1e11 ? value * 1000 : value).toISOString();
}
