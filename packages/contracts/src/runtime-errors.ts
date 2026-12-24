/**
 * 执行器报错的类别（原因文案第四部分）：适配器交原文和类别，给人看的第一句由 domain 按类别和执行器名字生成（reason-text.ts）。
 */
export const RUNTIME_ERROR_KINDS = ['quota', 'auth', 'network', 'exited', 'timeout', 'other'] as const;
export type RuntimeErrorKind = (typeof RUNTIME_ERROR_KINDS)[number];

/** 按常见写法从原文猜类别（执行器多半只给英文原文）；猜不出是 other。 */
// 中文只认明确的说法：失败原文里常有助手自己的话（比如任务就是改「登录页」），宽了会误判
const PATTERNS: [RuntimeErrorKind, RegExp][] = [
  ['quota', /usage limit|rate.?limit|quota|too many requests|\b429\b|insufficient.?credit|billing|额度用完|额度不足/i],
  // 403 / forbidden 不算：走代理时常是地区或网关拦截，说成「要重新登录」会让人白登录一次
  ['auth', /unauthori[sz]ed|\b401\b|not logged in|please run \/login|authenticat|invalid api.?key|token (?:has )?expired|未登录|登录已?失效|请重新登录/i],
  // 只认执行器和接口自己的超时写法；助手跑的命令超时（command timed out）是它这一轮里的事，不是执行器没回应
  ['timeout', /\b(?:request|stream|api|response|connection) timed? ?out\b|\bidle timeout\b|超时（\d+ ?ms）/i],
  ['network', /network error|econn(?:reset|refused|aborted)|e(?:socket)?timedout|enotfound|eai_again|socket hang up|stream disconnected|connection (?:reset|refused|closed|error)|fetch failed|网络错误|网络连接/i],
];

export function runtimeErrorKind(text: string): RuntimeErrorKind {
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
