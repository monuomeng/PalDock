import type { Executor, ModelOption } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';

const EXECUTORS = ['claude', 'codex'] as const;
const LABEL: Record<Executor, string> = { claude: 'Claude', codex: 'Codex' };

/** 模型列表读到哪一步：页面不等它（AU-01②），输入框的提示随它变；没读到时的说明在列表下面一行（列窄，放不进输入框）。 */
type ListState = 'loading' | 'ready' | 'missing';
const states = new Map<Executor, ListState>();
/** 当前页面上的模型输入框（还没换进页面的也在内）；每次新建页面时清空。 */
const inputs = new Set<HTMLInputElement>();

const PLACEHOLDER: Record<ListState, string> = { loading: '正在读取模型列表…', ready: '执行器默认', missing: '执行器默认' };

/**
 * 执行器里可选的模型（P4-11）：两个执行器各一份 datalist，立即返回，列表读到后再填进去（AU-01②，页面不等模型列表）。
 * 没读到时显示一行说明和「重新读取」；仍可手填。
 */
export function modelLists(): HTMLElement {
  const box = h('div', { class: 'model-lists' });
  inputs.clear();
  // 连点「重新读取」时只认最后一次的结果
  let seq = 0;
  const load = (refresh: boolean) => {
    const mine = ++seq;
    // 重绘时沿用上次读到的状态，不闪回「正在读取」
    for (const executor of EXECUTORS) if (refresh || !states.has(executor)) setState(executor, 'loading');
    box.replaceChildren();
    void Promise.all(EXECUTORS.map(async (executor) => [executor, await call('agent.models', { executor, refresh }).catch(() => [] as ModelOption[])] as const)).then((lists) => {
      if (mine !== seq) return;
      for (const [executor, options] of lists) setState(executor, options.length > 0 ? 'ready' : 'missing');
      const missing = lists.filter(([, options]) => options.length === 0).map(([executor]) => LABEL[executor]);
      box.replaceChildren(
        ...lists.map(([executor, options]) => h('datalist', { id: `models-${executor}` }, ...options.map((m) => h('option', { value: m.id }, m.isDefault ? `${m.label}（默认）` : m.label)))),
        ...(missing.length
          ? [h('p', { class: 'hint', role: 'status' }, `没读到 ${missing.join('、')} 的模型列表，模型可以手填。`, ' ', h('button', { type: 'button', onclick: () => load(true) }, '重新读取'))]
          : []),
      );
    });
  };
  load(false);
  return box;
}

/** 更新某个执行器的模型输入框提示（已经建好的和以后新建的都按这个）。 */
function setState(executor: Executor, state: ListState): void {
  states.set(executor, state);
  for (const input of inputs) if (input.getAttribute('list') === `models-${executor}`) input.placeholder = PLACEHOLDER[state];
}

/** 模型输入框：留空跟随执行器默认；改完（失焦或回车）才提交。unavailable：执行器没检测到，提示里不说「正在读取」。 */
export function modelInput(label: string, executor: Executor, current: string | null, onCommit: (model: string | null) => void, unavailable = false): HTMLInputElement {
  const placeholder = unavailable ? '执行器不可用' : PLACEHOLDER[states.get(executor) ?? 'loading'];
  const input = h('input', { type: 'text', class: 'model', list: `models-${executor}`, value: current ?? '', placeholder, 'aria-label': label, spellcheck: false }) as HTMLInputElement;
  if (!unavailable) inputs.add(input);
  input.addEventListener('change', () => {
    const value = input.value.trim() || null;
    if (value !== current) onCommit(value);
  });
  return input;
}
