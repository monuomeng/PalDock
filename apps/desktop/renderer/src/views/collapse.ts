import { h } from '../dom.js';

/**
 * 栏的收起状态（任务列表、对话列表、对话页右栏）：记在本机，重启后照旧；存不了（隐私模式等）就只在这次打开里有效。
 * 没设过时用 fallback（比如窗口窄时右栏默认收起）。
 */
export function persistedFlag(key: string, fallback: () => boolean): { get: () => boolean; set: (value: boolean) => void } {
  let value: boolean;
  try {
    const stored = localStorage.getItem(key);
    value = stored === null ? fallback() : stored === '1';
  } catch {
    value = fallback();
  }
  return {
    get: () => value,
    set: (next) => {
      value = next;
      try {
        localStorage.setItem(key, next ? '1' : '0');
      } catch {
        // 存不下只影响下次打开
      }
    },
  };
}

/** 收起 / 展开按钮：collapse 为 true 时是「收起」。arrow 是收起时的箭头（左栏 «，右栏 »），展开的反过来。 */
export function collapseButton(o: { collapse: boolean; label: string; title?: string; arrow: '«' | '»'; e2e: string; onclick: (button: HTMLButtonElement) => void }): HTMLButtonElement {
  const other = o.arrow === '«' ? '»' : '«';
  const button = h('button', { type: 'button', class: 'icon-button', title: o.title ?? o.label, 'aria-label': o.label, 'aria-expanded': String(!o.collapse), 'data-e2e': o.e2e }, o.collapse ? o.arrow : other) as HTMLButtonElement;
  button.addEventListener('click', () => o.onclick(button));
  return button;
}

/** 一组可以各自收起的东西（对话页左栏的项目分组）：记收起的那些 ID，存法同 persistedFlag。 */
export function persistedSet(key: string): { has: (id: string) => boolean; set: (id: string, on: boolean) => void } {
  let ids: Set<string>;
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    ids = new Set(Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    ids = new Set();
  }
  return {
    has: (id) => ids.has(id),
    set: (id, on) => {
      if (on) ids.add(id);
      else ids.delete(id);
      try {
        localStorage.setItem(key, JSON.stringify([...ids]));
      } catch {
        // 存不下只影响下次打开
      }
    },
  };
}
