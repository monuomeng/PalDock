/**
 * 协调助手的说法要和宿主记录对上（管理端改版 AU-00）：它在任务事件之后说「完成 / 成功」，宿主核对任务状态。
 * 只认没带限定的整体说法：说的是一部分（部分 / 子任务 / 节点 / 步骤）、还在进行（还在 / 正在 / 接下来 / 开始）、
 * 等你确认，或带否定（未 / 没 / 失败）的，说的不是整件事做完了，不拦。宁可漏拦，不可错拦。
 */
const CLAIM = /完成|做完|成功|搞定|办好/;
const QUALIFIED = /部分|子任务|节点|步骤|还在|正在|接下来|开始|确认|未|没|失败|不是|并非/;

export function claimsDone(text: string): boolean {
  return CLAIM.test(text) && !QUALIFIED.test(text);
}

/** 任务事件唤醒的去重键（evt:<序号>:task:<任务>）里的任务 ID。 */
export function eventTaskOf(dedupeKey: string): string | undefined {
  return /^evt:\d+:task:(.+)$/.exec(dedupeKey)?.[1];
}
