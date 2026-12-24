import type { KeptOldFile, OldFile, OldFileKind, OldFilesRemoved } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';
import { shortTime, sizeText } from '../format.js';

/** 各类叫什么、为什么能清、删了会怎样。按这个先后列；换下来的数据删了就回不去，默认不勾。 */
const KINDS: readonly { kind: OldFileKind; name: string; why: string; ticked: boolean }[] = [
  { kind: 'upgrade_backup', name: '升级前的自动备份', why: '最近 5 份留着，这些是更早的。删了不能再退回那几版', ticked: true },
  { kind: 'before_rebuild', name: '重建搜索索引前抄的数据库', why: '放了 14 天以上。里面的索引是坏的，消息都在现在的数据库里', ticked: true },
  { kind: 'process_log', name: '结束了的进程的日志', why: '结束 14 天以上。删了以后进程卡上没有最近输出', ticked: true },
  { kind: 'loose_check', name: '没有记录指着的检查输出', why: '放了 30 天以上，没有地方会再看它', ticked: true },
  { kind: 'unfinished', name: '上次没删完的', why: '接着删完', ticked: true },
  { kind: 'replaced_data', name: '恢复备份时换下来的数据', why: '放了 30 天以上。删了就回不到那次恢复之前', ticked: false },
];
const KEPT_WHY: Record<KeptOldFile['why'], string> = { changed: '和刚才看到的不一样了', gone: '已经不在了', busy: '没删成，可能被别的程序占着' };
const KEPT_SHOWN = 5;

const total = (files: readonly OldFile[]) => sizeText(files.reduce((sum, f) => sum + f.bytes, 0));

/** 正在看的清单：设置页有新消息就会重画，重画后接着用。 */
let showing: HTMLElement | null = null;

/** 清理旧文件（P6-04）：看了清单、点了、再确认一次才清；没有定时。cleared：清完了，「占多少」要重算。 */
export function oldFiles(cleared: () => void): HTMLElement {
  if (showing) return showing;
  const box = h('div', { class: 'old-files', 'data-e2e': 'old-files' });
  const said = h('p', { class: 'hint', role: 'status' });
  const intro = h('p', { class: 'hint' }, '更早的自动备份、结束了的进程的日志这些，先看清单，点了才清，不会自己清。');
  const start = h('button', { type: 'button', 'data-e2e': 'old-files-list' }, '看看能清什么') as HTMLButtonElement;
  const close = () => {
    showing = null;
    box.replaceChildren(intro, start, said);
  };
  /** after：刚清完，这句留着。 */
  const look = async (after = '') => {
    start.disabled = true;
    said.textContent = after || '在看…';
    showing = box;
    try {
      const { files, links } = await call('oldFiles.list', {});
      const skipped = links.length ? `没有看的（是连到别处的链接）：${links.join('、')}。` : '';
      if (files.length === 0) {
        said.textContent = `${after || '没有可以清的。'}${skipped}`;
        close();
      } else {
        said.textContent = `${after}${skipped}`;
        box.replaceChildren(picker(files, said, close, (result) => {
          cleared();
          return look(resultText(result));
        }), said);
      }
    } catch (error) {
      said.textContent = `没看成：${(error as Error).message}`;
      close();
    } finally {
      start.disabled = false;
    }
  };
  start.addEventListener('click', () => void look());
  close();
  return box;
}

function picker(files: readonly OldFile[], said: HTMLElement, close: () => void, done: (result: OldFilesRemoved) => Promise<void>): HTMLElement {
  const groups = KINDS.flatMap(({ kind, name, why, ticked }) => {
    const own = files.filter((f) => f.kind === kind);
    if (own.length === 0) return [];
    const tick = h('input', { type: 'checkbox', checked: ticked, 'aria-label': `清掉${name}` }) as HTMLInputElement;
    const each = h('ul', {}, ...own.map((f) => h('li', {}, `${f.label} · ${shortTime(f.at)} · ${sizeText(f.bytes)}`)));
    const row = h('li', { 'data-e2e': 'old-files-kind', 'data-kind': kind }, h('label', {}, tick, h('strong', {}, name), h('span', { class: 'hint' }, `${own.length} 份 · ${total(own)}`)), h('p', { class: 'hint' }, `${why}。`), h('details', {}, h('summary', {}, '看每一份'), each));
    return [{ name, own, tick, row }];
  });
  const picked = () => groups.filter(({ tick }) => tick.checked);
  const clear = h('button', { type: 'button', class: 'primary', 'data-e2e': 'old-files-clear' }) as HTMLButtonElement;
  const count = () => {
    const chosen = picked().flatMap(({ own }) => own);
    clear.textContent = chosen.length ? `清掉勾上的 ${chosen.length} 份（${total(chosen)}）…` : '没有勾上的';
    clear.disabled = chosen.length === 0;
  };
  for (const { tick } of groups) tick.addEventListener('change', count);
  count();
  clear.addEventListener('click', async () => {
    const chosen = picked();
    if (!window.confirm(`要清掉这些：\n\n${chosen.map(({ name, own }) => `· ${name}：${own.length} 份，${total(own)}`).join('\n')}\n\n删了找不回来。`)) return;
    clear.disabled = true;
    said.textContent = '在清…';
    try {
      await done(await call('oldFiles.remove', { files: chosen.flatMap(({ own }) => own.map(({ id, bytes, changedAt }) => ({ id, bytes, changedAt }))) }));
    } catch (error) {
      said.textContent = `没清成：${(error as Error).message}`;
      count();
    }
  });
  return h('div', {}, h('ul', { class: 'diag-list' }, ...groups.map(({ row }) => row)), h('div', { class: 'diag-actions' }, clear, h('button', { type: 'button', onclick: () => ((said.textContent = ''), close()) }, '收起')));
}

/** 清了几份、空出多少，哪几份没清和原因。 */
export function resultText({ removed, bytes, kept }: OldFilesRemoved): string {
  const did = removed ? `清了 ${removed} 份，空出 ${sizeText(bytes)}。` : '一份都没清。';
  if (kept.length === 0) return did;
  const named = kept.slice(0, KEPT_SHOWN).map((k) => `${k.label}（${KEPT_WHY[k.why]}）`);
  return `${did}有 ${kept.length} 份没清：${named.join('、')}${kept.length > KEPT_SHOWN ? '等' : ''}。`;
}
