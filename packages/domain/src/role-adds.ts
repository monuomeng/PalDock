/**
 * 计划卡片上「确认后会加上」那一行（AU-22）：桌面、飞书、Telegram 同一句，服务端和页面用同一份（scripts/copy-shared.mjs 复制到页面）。
 * removedByYou：你撤掉过的助手，这份计划不自动确认。没有要加的为 null。
 */
export function addsText(adds: readonly { name: string; removedByYou: boolean }[]): string | null {
  if (adds.length === 0) return null;
  const removed = adds.filter((a) => a.removedByYou).map((a) => a.name);
  const line = `确认后会加上：${adds.map((a) => a.name).join('、')}`;
  return removed.length ? `${line}。${removed.join('、')}是你撤掉过的，这份计划要你点确认，不会自动开始。` : `${line}。`;
}
