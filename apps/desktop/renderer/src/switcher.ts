import type { SessionOverview } from '@paldock/contracts';
import { call } from './api.js';
import { h } from './dom.js';
import { chatLink, navigate } from './router.js';

/**
 * Ctrl+K 快速切换会话（P4-10，方案 A）：在等你的排最前，其余按项目；输入筛选，↑↓ 选，Enter 打开，Esc 关闭。
 * 没有匹配时可以在当前项目里按输入的名字新建对话。
 */
export function installSwitcher(currentWorkspace: () => string | undefined): void {
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      void open(currentWorkspace());
    }
  });
}

async function open(workspaceId: string | undefined): Promise<void> {
  if (document.querySelector('dialog.switcher')) return;
  const rows = await call('chat.overview', {}).catch(() => [] as SessionOverview[]);
  const sorted = [...rows.filter((r) => r.waiting), ...rows.filter((r) => !r.waiting)];
  const input = h('input', { type: 'search', placeholder: '搜索会话或项目', 'aria-label': '搜索会话或项目', 'aria-controls': 'switcher-list' }) as HTMLInputElement;
  const list = h('ul', { id: 'switcher-list', role: 'listbox', 'aria-label': '会话' });
  const error = h('p', { class: 'error', role: 'alert' });
  const dialog = h('dialog', { class: 'switcher', 'aria-label': '切换会话' }, input, list, error, h('p', { class: 'hint switcher-keys' }, '↑↓ 选择 · Enter 打开 · Esc 关闭'));
  let matches: SessionOverview[] = [];
  let active = 0;
  let creating = false;
  const close = () => {
    dialog.close();
    dialog.remove();
  };
  const go = (row: SessionOverview | undefined) => {
    const name = input.value.trim();
    if (row) return close(), navigate(chatLink({ sessionId: row.session.sessionId }));
    const target = workspaceId ?? rows[0]?.session.workspaceId;
    if (!target) return close();
    if (creating) return;
    creating = true;
    // 建好了才关：没建成的原因写在这里，名字也还在
    error.textContent = '';
    void call('chat.newSession', { workspaceId: target, ...(name ? { title: name.slice(0, 60) } : {}) }).then(
      (s) => (close(), navigate(chatLink({ sessionId: s.sessionId }))),
      (e: Error) => ((creating = false), (error.textContent = e.message)),
    );
  };
  const render = () => {
    const q = input.value.trim().toLowerCase();
    matches = sorted.filter((r) => !q || `${r.workspaceName} ${r.session.title}`.toLowerCase().includes(q));
    active = Math.min(active, Math.max(0, matches.length - 1));
    list.replaceChildren(
      ...matches.map((r, i) => {
        const item = h(
          'li',
          { role: 'option', 'aria-selected': String(i === active), class: 'switcher-item' },
          h('span', { class: 'name' }, r.session.title),
          r.waiting ? h('span', { class: 'pill waiting' }, '在等你') : null,
          h('span', { class: 'preview' }, `${r.workspaceName}${r.last ? ` · ${r.last.body}` : ''}`),
        );
        item.addEventListener('click', () => go(r));
        return item;
      }),
      ...(matches.length === 0 ? [h('li', { role: 'option', 'aria-selected': 'true', class: 'switcher-item' }, h('span', { class: 'name' }, `新建对话${input.value.trim() ? `「${input.value.trim()}」` : ''}`))] : []),
    );
  };
  input.addEventListener('input', () => {
    active = 0;
    render();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + Math.max(1, matches.length)) % Math.max(1, matches.length);
      render();
    } else if (e.key === 'Escape' && !e.isComposing) {
      // 搜索框里有字时，浏览器把第一下 Esc 用来清空，弹窗不关；这里直接关
      e.preventDefault();
      close();
    } else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      go(matches[active]);
    }
  });
  dialog.addEventListener('close', () => dialog.remove());
  dialog.addEventListener('click', (e) => e.target === dialog && close());
  render();
  document.body.append(dialog);
  dialog.showModal();
  input.focus();
}
