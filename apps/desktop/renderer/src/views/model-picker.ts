import type { Executor, ModelOption } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';

/** 执行器里可选的模型（P4-11）：两个执行器各一份 datalist；拿不到列表时为空，仍可手填。 */
export async function modelLists(): Promise<HTMLElement> {
  const lists = await Promise.all(
    (['claude', 'codex'] as const).map(async (executor) => [executor, await call('agent.models', { executor }).catch(() => [] as ModelOption[])] as const),
  );
  return h(
    'div',
    { hidden: true },
    ...lists.map(([executor, options]) => h('datalist', { id: `models-${executor}` }, ...options.map((m) => h('option', { value: m.id }, m.isDefault ? `${m.label}（默认）` : m.label)))),
  );
}

/** 模型输入框：留空跟随执行器默认；改完（失焦或回车）才提交。 */
export function modelInput(label: string, executor: Executor, current: string | null, onCommit: (model: string | null) => void): HTMLInputElement {
  const input = h('input', { type: 'text', class: 'model', list: `models-${executor}`, value: current ?? '', placeholder: '执行器默认', 'aria-label': label, spellcheck: false }) as HTMLInputElement;
  input.addEventListener('change', () => {
    const value = input.value.trim() || null;
    if (value !== current) onCommit(value);
  });
  return input;
}
