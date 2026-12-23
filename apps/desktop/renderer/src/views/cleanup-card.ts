import type { CleanupAction, CleanupCategory, CleanupItem, CleanupRecord, CleanupResult, CleanupScan } from '@paldock/contracts';
import { call } from '../api.js';
import { autoCode, h } from '../dom.js';
import { keepSig, time } from '../format.js';
import type { Act } from './approval-card.js';

/**
 * 工作树清理卡片（P4-17）：四类分组，每项写明依据；待确认时每项选处置，确认后由 PalDock 执行；
 * 执行完逐项写结果，执行前内容变了的写「已跳过」和原因（验收 B）。
 * 允许的处置和默认处置与 contracts 的 CLEANUP_CHOICES 一致（页面只引类型，这里留一份标签）。
 */
const CATEGORY: Record<CleanupCategory, { label: string; hint: string }> = {
  dirty: { label: '含未提交改动', hint: '默认保留；可以选「备份后删」：未提交的文件先复制到 PalDock 数据目录' },
  commits: { label: '有独有提交', hint: '分支一定保留；可以选只删工作目录' },
  clean: { label: '可直接删', hint: '默认删工作目录和分支（git branch -d，没合进去的分支不会删）' },
  keep: { label: '必须保留', hint: '项目目录本身、还没结束的任务在用的、你上次选了保留的' },
};
const ORDER: CleanupCategory[] = ['dirty', 'commits', 'clean', 'keep'];
/** 第一个是默认处置。 */
const CHOICES: Record<CleanupCategory, CleanupAction[]> = {
  clean: ['remove', 'remove_keep_branch', 'keep'],
  dirty: ['keep', 'backup_remove'],
  commits: ['keep', 'remove_keep_branch'],
  keep: ['keep'],
};
const ACTION_LABEL: Record<CleanupAction, string> = {
  remove: '删工作目录和分支',
  remove_keep_branch: '只删工作目录，留分支',
  backup_remove: '备份未提交的文件后删工作目录，留分支',
  keep: '保留',
};
const STATUS_LABEL: Record<CleanupRecord['status'], string> = { proposed: '待你确认', running: '正在清理', done: '已完成', cancelled: '已取消' };
const STATE_LABEL: Record<CleanupResult['state'], string> = { pending: '等待', done: '已处理', kept: '保留', skipped: '已跳过', failed: '出错' };

const nameOf = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) ?? path;

/** 四类分组；pending 时每项带处置下拉框（收进 selects）。 */
function groupsView(scan: CleanupScan, pending: boolean, selects: Map<string, HTMLSelectElement>, results: readonly CleanupResult[]): (HTMLElement | null)[] {
  return ORDER.map((category) => {
    const items = scan.items.filter((i) => i.category === category);
    if (items.length === 0) return null;
    return h(
      'section',
      { class: `cleanup-group cleanup-${category}` },
      h('h4', {}, `${CATEGORY[category].label}（${items.length}）`),
      pending ? h('p', { class: 'hint' }, CATEGORY[category].hint) : null,
      h('ul', { class: 'cleanup-items' }, ...items.map((item) => itemRow(item, pending, selects, results.find((r) => r.path === item.path)))),
    );
  });
}

/** 只读盘点的结果（项目页「盘点」）：四类和依据，没有处置。 */
export function scanView(scan: CleanupScan): HTMLElement {
  return h('section', { class: 'cleanup-card', 'aria-label': '工作目录盘点' }, h('p', { class: 'hint' }, `盘点于 ${time(scan.scannedAt)}，只读，没有改动任何东西。`), ...groupsView(scan, false, new Map(), []));
}

export function cleanupCard(record: CleanupRecord, act: Act): HTMLElement {
  const pending = record.status === 'proposed';
  const selects = new Map<string, HTMLSelectElement>();
  const groups = groupsView(record.scan, pending, selects, record.results);
  // 事件重画时保住选的处置；键里带卡片版本和整份盘点的条目，盘点变了就回到默认
  const keep = `cleanup-${record.id}-${record.version}-${keepSig(...record.scan.items.flatMap((i) => [i.path, i.category]))}`;
  for (const [path, el] of selects) el.dataset.keep = `${keep}-${path}`;
  const decide = (decision: 'confirm' | 'cancel') =>
    act(async () => {
      const actions = [...selects.entries()].map(([path, el]) => ({ path, action: el.value as CleanupAction }));
      const backups = actions.filter((a) => a.action === 'backup_remove').length;
      if (decision === 'confirm' && backups > 0 && !window.confirm(`有 ${backups} 个工作目录会先备份未提交的文件再删掉（分支保留）。确定吗？`)) return;
      await call('cleanup.decide', { cleanupId: record.id, expectedVersion: record.version, decision, ...(decision === 'confirm' ? { actions } : {}) });
    });
  const counts = (state: CleanupResult['state']) => record.results.filter((r) => r.state === state).length;
  return h(
    'section',
    { class: 'cleanup-card', 'aria-label': '工作目录清理' },
    h('p', {}, h('strong', {}, '工作目录清理 · '), h('span', { class: `status cleanup-${record.status}` }, STATUS_LABEL[record.status]), h('span', { class: 'hint' }, ` 盘点于 ${time(record.scan.scannedAt)}`)),
    pending ? h('p', { class: 'hint' }, '盘点只读，没有改动任何东西。确认后由 PalDock 逐项执行；执行前哪个目录有了变化，就跳过那一项并告诉你原因。') : null,
    record.status === 'done'
      ? h('p', {}, `处理了 ${counts('done')} 项，保留 ${counts('kept')} 项${counts('skipped') ? `，跳过 ${counts('skipped')} 项（执行前内容变了）` : ''}${counts('failed') ? `，${counts('failed')} 项出错` : ''}。`)
      : null,
    ...groups,
    pending
      ? h(
          'div',
          { class: 'actions' },
          h('button', { type: 'button', class: 'primary', onclick: decide('confirm') }, '确认清理'),
          h('button', { type: 'button', onclick: decide('cancel') }, '取消'),
        )
      : null,
  );
}

function itemRow(item: CleanupItem, pending: boolean, selects: Map<string, HTMLSelectElement>, result: CleanupResult | undefined): HTMLElement {
  const unique = item.files.filter((f) => f.unique);
  // 旧记录（加这两个字段之前盘点的）没有，按没有处理
  const guarded = item.protectedIgnored ?? [];
  const guardedTotal = item.protectedIgnoredTotal ?? guarded.length;
  let control: HTMLElement | null = null;
  if (pending && CHOICES[item.category].length > 1) {
    const select = h(
      'select',
      { 'aria-label': `${nameOf(item.path)} 的处置` },
      ...CHOICES[item.category].map((a, i) => h('option', { value: a, selected: i === 0 }, ACTION_LABEL[a])),
    ) as HTMLSelectElement;
    selects.set(item.path, select);
    control = select;
  }
  return h(
    'li',
    { class: `cleanup-item${result ? ` state-${result.state}` : ''}` },
    h('div', { class: 'cleanup-head' }, h('strong', {}, nameOf(item.path)), item.branch ? h('span', { class: 'hint' }, ` 分支 ${item.branch}`) : null, control),
    h('p', { class: 'hint' }, ...autoCode(item.path)),
    ...item.reasons.map((r) => h('p', { class: 'cleanup-reason' }, ...autoCode(r))),
    unique.length > 0
      ? h('ul', { class: 'cleanup-files' }, ...unique.map((f) => h('li', {}, h('code', { class: 'inline' }, f.path), ` · ${f.state === 'untracked' ? '没跟踪的新文件' : '改过的文件'}${f.size !== null ? ` · ${f.size} 字节` : ''} · 唯一一份`)))
      : null,
    guarded.length > 0
      ? h(
          'ul',
          { class: 'cleanup-files', 'aria-label': '要保护的被忽略文件' },
          ...guarded.map((g) => h('li', {}, h('code', { class: 'inline' }, g.path), ` · ${g.reason}`)),
          guardedTotal > guarded.length ? h('li', { class: 'hint' }, `共 ${guardedTotal} 个，只列出前 ${guarded.length} 个`) : null,
        )
      : null,
    result && result.state !== 'pending'
      ? h('p', { class: `cleanup-result result-${result.state}` }, h('strong', {}, `${STATE_LABEL[result.state]}：`), ...autoCode(result.note ?? ''))
      : null,
  );
}
