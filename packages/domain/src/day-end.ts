import { hasConfusableChars } from './shell-words.js';

/**
 * 「今天先到这」（P5-10 第二包）：整句白名单，宿主零模型收一下今天停在哪（卡片三栏：已完成 / 卡在哪 / 下一步）。
 * 只认这几句（句尾可带「吧」、句号、叹号）；多一个字、问句、说别人的、夹着零宽或换行的都不认，照旧交给协调助手。
 */
const DAY_END = /^(?:今天(?:先|就)到这(?:里|儿)?|先到这(?:里|儿)?|我?下班了|收工了)吧?[。！!]?$/;

export function parseDayEnd(raw: string): boolean {
  const text = raw.trim();
  return !hasConfusableChars(text) && !/[\r\n\t]/.test(text) && DAY_END.test(text);
}

/**
 * 一份「今天停在哪」里的条目，只存编号（标题、下一步的字出卡片时现查）：
 * done：`todo:<id>`、`task:<id>`；stuck：`confirm:<todoId>`、`others:<todoId>`、`approval:<itemId>@<taskId>`、`blocked:<subtaskId>@<taskId>`、`failed:<taskId>`；
 * next：`step:<todoId>`（在做的那条的下一步）、`today:<todoId>`（明天排在前面的）。
 */
export interface DayEndItems {
  done: string[];
  stuck: string[];
  next: string[];
}

/** 每栏最多记几条（一天的事不会更多；多了卡片也看不过来）。 */
export const DAY_END_LIMIT = 20;
/** 第二天的简报只带 3 天以内的那一份。 */
export const DAY_END_SHOW_DAYS = 3;

export function dayEndReceipt(items: DayEndItems, replaced: boolean): string {
  const base = `好，今天先到这。收了一下：做完 ${items.done.length} 件，卡着 ${items.stuck.length} 件，下一步 ${items.next.length} 件，卡片在下面。明天当天的简报从这里接着说。`;
  return replaced ? `${base}今天早些时候说过一次，这一份替换了那一份。` : base;
}
