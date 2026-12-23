/**
 * 没发出去的字：换到别的页、别的对话再回来还在。只放在这个窗口的内存里，不写盘；发出去（建好）就清，关掉窗口就没了。
 * 同一页内的重画由 main.ts 的 preserveInputs（data-keep）管，这里管离开页面以后。
 */
type Input = HTMLInputElement | HTMLTextAreaElement;

const drafts = new Map<string, string>();

/** 记住这个输入框里的字：上次没发出去的先填回来，之后每次改动都记下。 */
export function keepDraft<T extends Input>(input: T, key: string): T {
  const saved = drafts.get(key);
  if (saved !== undefined) input.value = saved;
  input.addEventListener('input', () => setDraft(key, input.value));
  return input;
}

/** 不是打字填进去的（选了项目目录）也记下；空的不留。 */
export function setDraft(key: string, value: string): void {
  if (value) drafts.set(key, value);
  else drafts.delete(key);
}

export const clearDrafts = (...keys: string[]): void => keys.forEach((key) => drafts.delete(key));

/**
 * 发出去了：清掉这句。发送途中页面可能重画过，屏幕上已经是另一个输入框（字由 data-keep 带了过去），按 data-keep 一起清；
 * 等结果的时候又接着打了字的不清。
 */
export function clearSent(key: string, input: Input, sent: string): void {
  const same = (value: string | undefined) => value?.trim() === sent;
  for (const el of [input, ...document.querySelectorAll<Input>(`[data-keep="${CSS.escape(key)}"]`)]) if (same(el.value)) el.value = '';
  if (same(drafts.get(key))) drafts.delete(key);
}
