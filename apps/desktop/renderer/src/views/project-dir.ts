import type { WorkspaceRecord } from '@paldock/contracts';
import { h } from '../dom.js';
import { pickAndAddProject } from './add-project.js';

/** 目录里一行要显示的东西：选中时去哪、右边的标记、显示得淡一些（没事的项目）。 */
export interface DirRow {
  id: string | null;
  name: string;
  path?: string;
  href: string;
  badges: HTMLElement | null;
  quiet?: boolean;
}

/**
 * 项目目录（AU-18 待我处理、AU-19 项目页共用）：头上「项目目录 N」和「添加项目」，第一行「全部项目」，下面每个项目一行
 * （名字最多两行，路径一行、过长从左边省略）。选中的一行浮起来；顺序、标记由调用方给。
 */
export function projectDir(all: DirRow | null, rows: readonly DirRow[], selected: string | null, onAdded: () => void): HTMLElement {
  const error = h('p', { class: 'error', role: 'alert' });
  const add = async () => {
    error.textContent = '';
    try {
      if (await pickAndAddProject()) onAdded();
    } catch (e) {
      error.textContent = (e as Error).message;
    }
  };
  const row = (r: DirRow) =>
    h(
      'a',
      { class: `dir-row${r.quiet ? ' quiet' : ''}`, href: r.href, 'data-e2e': 'dir-row', 'data-ws': r.id ?? '', 'aria-current': r.id === selected ? 'page' : undefined, title: r.path ?? r.name },
      h('span', { class: 'dir-name' }, r.name),
      r.path ? h('span', { class: 'dir-path' }, r.path) : null,
      r.badges,
    );
  return h(
    'nav',
    { class: 'proj-dir', 'aria-label': '项目目录' },
    h('div', { class: 'dir-head' }, h('h2', {}, '项目目录'), h('span', { class: 'hint' }, String(rows.length)), h('button', { type: 'button', class: 'dir-add', 'data-e2e': 'dir-add', onclick: () => void add() }, '＋ 添加项目')),
    error,
    h('div', { class: 'dir-scroll' }, all ? row(all) : null, all ? h('hr', { class: 'dir-sep' }) : null, ...rows.map(row)),
  );
}

/** 按项目的目录行（路径用项目根目录）。 */
export const workspaceRow = (w: WorkspaceRecord, href: string, badges: HTMLElement | null, quiet = false): DirRow => ({ id: w.id, name: w.name, path: w.rootPath, href, badges, quiet });
