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

/**
 * 老计划里审阅助手当执行者的步骤（2026-12-04 起不允许，老数据不迁移）：还在等确认的这种计划不能确认，
 * 桌面卡片和确认报错用这一句，「退回重出」带 REDO_REVIEWER_NOTE 交给协调助手。
 */
export const OLD_REVIEWER_PLAN = '这份计划里有审阅助手当执行者的步骤，现在不支持，请让协调助手重新出一份';
export const REDO_REVIEWER_NOTE = '这份计划里有审阅助手当执行者的步骤，现在不支持：请重新出一份，审阅由 PalDock 在交付后自动安排，不要把它排成步骤。';
