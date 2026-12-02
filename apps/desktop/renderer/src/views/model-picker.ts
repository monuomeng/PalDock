import type { Executor, ModelOption } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';

const EXECUTORS = ['claude', 'codex'] as const;
const LABEL: Record<Executor, string> = { claude: 'Claude', codex: 'Codex' };

/** 模型列表读到哪一步：页面不等它（AU-01②），下拉框随它填；没读到时的说明在列表下面一行（列窄，放不进下拉框）。 */
type ListState = 'loading' | 'ready' | 'missing';
const states = new Map<Executor, ListState>();
/** 各执行器读到的模型；重绘时沿用，不闪回「正在读取」。 */
const lists = new Map<Executor, ModelOption[]>();
/** 当前页面上的模型下拉框（还没换进页面的也在内），列表读到后重填；每次新建页面时清空。 */
const pickers = new Set<{ executor: Executor; fill: () => void }>();

/** 第几次新建页面：旧页面没回来的读取不再改共享的列表（同一页里连点「重新读取」也只认最后一次）。 */
let generation = 0;

/** 「手填其他…」这一项的值（模型 ID 不会是它）。 */
const CUSTOM = '\u0000custom';

/**
 * 执行器里可选的模型（P4-11）：立即返回，列表读到后再填进各个下拉框（AU-01②，页面不等模型列表）。
 * 没读到时显示一行说明和「重新读取」；仍可手填。
 */
export function modelLists(): HTMLElement {
  const box = h('div', { class: 'model-lists' });
  pickers.clear();
  const load = (refresh: boolean) => {
    const mine = ++generation;
    delete box.dataset.loaded;
    for (const executor of EXECUTORS) if (refresh || !states.has(executor)) setState(executor, 'loading');
    box.replaceChildren();
    void Promise.all(EXECUTORS.map(async (executor) => [executor, await call('agent.models', { executor, refresh }).catch(() => [] as ModelOption[])] as const)).then((loaded) => {
      if (mine !== generation) return;
      for (const [executor, options] of loaded) {
        lists.set(executor, options);
        setState(executor, options.length > 0 ? 'ready' : 'missing');
      }
      box.dataset.loaded = '1';
      const missing = loaded.filter(([, options]) => options.length === 0).map(([executor]) => LABEL[executor]);
      if (missing.length > 0) {
        box.replaceChildren(h('p', { class: 'hint', role: 'status' }, `没读到 ${missing.join('、')} 的模型列表，模型可以手填。`, ' ', h('button', { type: 'button', onclick: () => load(true) }, '重新读取')));
      }
    });
  };
  load(false);
  return box;
}

/** 记下某个执行器的列表状态，重填它的下拉框（已经建好的和以后新建的都按这个）。 */
function setState(executor: Executor, state: ListState): void {
  states.set(executor, state);
  for (const picker of pickers) if (picker.executor === executor) picker.fill();
}

/**
 * 模型选择（Willem 2026-12-02 06:29Z：以前是输入框 + datalist，选过一个之后下拉里只剩它）：真正的下拉框，
 * 第一项「执行器默认」，然后是读到的全部模型；列表里没有的当前值单列一项；最后一项「手填其他…」换出输入框，改完（失焦或回车）才提交，Esc 放弃。
 * 用方向键在收起的下拉框上翻（Windows 上每按一下都发 change）不立刻提交，离开或回车时才提交。
 * unavailable：执行器没检测到，第一项写「执行器不可用」（列表读到了照样填）。
 */
export function modelInput(label: string, executor: Executor, current: string | null, onCommit: (model: string | null) => void, unavailable = false): HTMLElement {
  const select = h('select', { class: 'model', 'aria-label': label });
  const custom = h('input', { type: 'text', class: 'model', value: current ?? '', placeholder: '模型 ID', 'aria-label': `${label}（手填）`, spellcheck: false, hidden: true });
  const commit = (value: string | null) => value !== current && onCommit(value);
  const fill = () => {
    const options = lists.get(executor) ?? [];
    const first = unavailable ? '执行器不可用' : states.get(executor) === 'loading' ? '执行器默认（正在读取模型列表…）' : '执行器默认';
    select.replaceChildren(
      h('option', { value: '' }, first),
      ...options.map((m) => h('option', { value: m.id }, m.isDefault ? `${m.label}（默认）` : m.label)),
      // 列表读到了还没有的才算手填；还在读、没读到时照原样列出
      ...(current && !options.some((m) => m.id === current) ? [h('option', { value: current }, states.get(executor) === 'ready' ? `${current}（手填）` : current)] : []),
      h('option', { value: CUSTOM }, '手填其他…'),
    );
    select.value = current ?? '';
  };
  fill();
  pickers.add({ executor, fill });
  /** 换回下拉框，回到当前值。 */
  const showSelect = () => {
    custom.value = select.value = current ?? '';
    custom.hidden = true;
    select.hidden = false;
  };
  // 方向键翻动时记下，离开或回车再提交
  let browsing = false;
  let pending = false;
  const settle = () => {
    if (select.value === CUSTOM) {
      select.hidden = true;
      custom.hidden = false;
      custom.focus();
    } else commit(select.value || null);
  };
  select.addEventListener('keydown', (e) => {
    browsing = /^(Arrow|Page|Home$|End$)/.test(e.key);
    if (e.key === 'Enter' && pending) {
      pending = false;
      settle();
    }
  });
  select.addEventListener('pointerdown', () => (browsing = false));
  select.addEventListener('change', () => (browsing ? (pending = true) : settle()));
  select.addEventListener('blur', () => {
    if (!pending) return;
    pending = false;
    settle();
  });
  custom.addEventListener('keydown', (e) => e.key === 'Escape' && showSelect());
  custom.addEventListener('change', () => commit(custom.value.trim() || null));
  // 没改就离开：换回下拉框
  custom.addEventListener('blur', () => (custom.value.trim() || null) === current && showSelect());
  return h('span', { class: 'model-pick' }, select, custom);
}
