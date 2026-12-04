import type { WorkspaceRecord } from '@paldock/contracts';
import { h } from '../dom.js';
import { createEmptyProject, pickAndAddProject } from './add-project.js';

/** 目录里一行要显示的东西：选中时去哪、右边的标记、显示得淡一些（没事的项目）。 */
export interface DirRow {
  id: string | null;
  name: string;
  path?: string;
  href: string;
  badges: HTMLElement | null;
  quiet?: boolean;
  /** 个人空间（AU-16）：不算进项目个数；项目页排第一行，和下面的项目隔开（待我处理按有没有事排）。 */
  personal?: boolean;
}

/** 点了「添加项目」、还没做完：添加的几种方式开着，新项目名字写了一半留着（事件重绘不丢）。 */
let adding: { name: string } | null = null;
/** 刚新建的空项目建在了哪（完整路径）：写在目录里，直到下一次添加。 */
let created: string | null = null;

/**
 * 项目目录（AU-18 待我处理、AU-19 项目页共用）：头上「项目目录 N」和「添加项目」，第一行「全部项目」（有的话），再是个人空间（有的话，AU-16），下面每个项目一行
 * （名字最多两行，路径一行、过长从左边省略）。选中的一行浮起来；顺序、标记由调用方给。
 * 「添加项目」点开是三种方式：已有的 git 仓库、普通文件夹（先列出初始化步骤，你确认后才做）、新建空项目（起个名字，选放在哪）。
 * openAdd：没有项目时一打开就把这几种方式摆出来。
 */
export function projectDir(all: DirRow | null, rows: readonly DirRow[], selected: string | null, onAdded: (workspace: WorkspaceRecord) => void, openAdd = false): HTMLElement {
  const error = h('p', { class: 'error', role: 'alert' });
  const ways = h('div', { class: 'dir-ways' });
  // 做成了返回加好的项目；新建空项目另外记下建在了哪
  const run = async (work: () => Promise<WorkspaceRecord | null>, fresh = false) => {
    error.textContent = '';
    try {
      const done = await work();
      if (done) {
        adding = null;
        created = fresh ? done.rootPath : null;
        onAdded(done);
      }
    } catch (e) {
      error.textContent = (e as Error).message;
    }
  };
  const draw = () => {
    if (!adding && !openAdd) return ways.replaceChildren();
    const state = (adding ??= { name: '' });
    const name = h('input', { type: 'text', 'data-keep': 'new-project-name', placeholder: '新项目的名字', 'aria-label': '新项目的名字', maxlength: 80 }) as HTMLInputElement;
    name.value = state.name;
    name.addEventListener('input', () => (state.name = name.value));
    const create = () => (name.value.trim() ? void run(() => createEmptyProject(name.value.trim()), true) : name.focus());
    ways.replaceChildren(
      h(
        'ul',
        { class: 'add-ways' },
        h('li', {}, h('strong', {}, '已有的 git 仓库'), '：直接加成项目。'),
        h('li', {}, h('strong', {}, '普通文件夹'), '：先列出要做的初始化步骤（初始化 git、第一次提交、忽略规则），你确认后才做；取消就什么都不动。'),
      ),
      h('button', { type: 'button', class: 'primary', 'data-e2e': 'dir-pick', onclick: () => void run(pickAndAddProject) }, '选择文件夹…'),
      h('p', { class: 'hint' }, h('strong', {}, '新建空项目'), '：起个名字，再选放在哪个文件夹下，PalDock 建好文件夹、初始化 git 并做第一次提交。'),
      h('div', { class: 'row' }, name, h('button', { type: 'button', 'data-e2e': 'dir-create', onclick: create }, '选位置并新建…')),
      ...(openAdd ? [] : [h('button', { type: 'button', class: 'quiet', onclick: () => ((adding = null), draw()) }, '算了')]),
    );
  };
  draw();
  const row = (r: DirRow) =>
    h(
      'a',
      { class: `dir-row${r.quiet ? ' quiet' : ''}${r.personal ? ' personal' : ''}`, href: r.href, 'data-e2e': 'dir-row', 'data-ws': r.id ?? '', 'aria-current': r.id === selected ? 'page' : undefined, title: r.path ?? r.name },
      h('span', { class: 'dir-name' }, r.name),
      r.path ? h('span', { class: 'dir-path' }, r.path) : null,
      r.badges,
    );
  return h(
    'nav',
    { class: 'proj-dir', 'aria-label': '项目目录' },
    h(
      'div',
      { class: 'dir-head' },
      h('h2', {}, '项目目录'),
      h('span', { class: 'hint' }, String(rows.filter((r) => !r.personal).length)),
      openAdd ? null : h('button', { type: 'button', class: 'dir-add', 'data-e2e': 'dir-add', 'aria-expanded': String(!!adding), onclick: () => ((adding = adding ? null : { name: '' }), (created = null), draw()) }, '＋ 添加项目'),
    ),
    error,
    created ? h('p', { class: 'hint dir-created', role: 'status', 'data-e2e': 'dir-created' }, '新项目建好了，在 ', h('code', {}, created)) : null,
    ways,
    h('div', { class: 'dir-scroll' }, all ? row(all) : null, all ? h('hr', { class: 'dir-sep' }) : null, ...rows.flatMap((r, i) => (r.personal && i === 0 && rows.length > 1 ? [row(r), h('hr', { class: 'dir-sep' })] : [row(r)]))),
  );
}

/** 按项目的目录行（路径用项目根目录）。 */
export const workspaceRow = (w: WorkspaceRecord, href: string, badges: HTMLElement | null, quiet = false): DirRow => ({ id: w.id, name: w.name, path: w.rootPath, href, badges, quiet, personal: w.kind === 'personal' });
