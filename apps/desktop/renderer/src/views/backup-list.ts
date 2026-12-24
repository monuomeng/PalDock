import { bridge, type BackupEntry } from '../api.js';
import { h } from '../dom.js';
import { time } from '../format.js';

const KIND: Record<BackupEntry['kind'], string> = { manual: '手动备份', upgrade: '升级前自动备份', replaced: '恢复之前的数据' };
const SHOWN = 8;

/**
 * 能选来恢复的备份（设置页、恢复页共用，P6-02）。确认框在主进程；换成了窗口会整页重新载入，没换成主进程会说。
 * supported：现在的程序认到数据库第几版，更新的灰掉；不知道时（服务没起来）由服务恢复之前查。
 */
export function backupList(backups: readonly BackupEntry[], supported: number | null): HTMLElement {
  const failed = h('p', { class: 'error', role: 'status' });
  const buttons: HTMLButtonElement[] = [];
  const restore = async (name: string) => {
    const usable = buttons.filter((b) => !b.disabled);
    for (const b of usable) b.disabled = true;
    failed.textContent = '';
    await bridge().restore(name).catch((error: Error) => (failed.textContent = `没做成：${error.message}`));
    for (const b of usable) b.disabled = false;
  };
  const row = (b: BackupEntry) => {
    const newer = supported !== null && b.database !== null && b.database > supported;
    const kind = b.lastGood ? '上次能正常打开的数据' : KIND[b.kind];
    const button = h('button', { type: 'button', class: b.lastGood ? 'primary' : undefined, 'data-e2e': 'backup-restore', 'aria-label': `恢复 ${time(b.at)} 的${kind}`, disabled: newer, onclick: () => void restore(b.name) }, '恢复…') as HTMLButtonElement;
    buttons.push(button);
    return h(
      'li',
      { 'data-e2e': 'backup-row', 'data-name': b.name },
      h('div', {}, h('strong', {}, time(b.at)), ` · ${kind} · ${sizeText(b.bytes)}`, h('p', { class: 'hint' }, newer ? `数据库是第 ${b.database} 版，现在的程序只认到第 ${supported} 版，恢复不了。` : contentsOf(b))),
      button,
    );
  };
  const more = backups.slice(SHOWN);
  return h(
    'div',
    { class: 'backup-list' },
    h('ul', {}, ...backups.slice(0, SHOWN).map(row)),
    more.length > 0 && h('details', {}, h('summary', {}, `更早的 ${more.length} 份`), h('ul', {}, ...more.map(row))),
    failed,
  );
}

function contentsOf(b: BackupEntry): string {
  const parts = [b.database === null ? '数据库' : `数据库（第 ${b.database} 版）`, b.artifacts && '任务的产出', b.memory > 0 && `${b.memory} 个项目的记忆`, b.desktopSettings && '桌面设置'].filter(Boolean);
  return `里面有${parts.join('、')}${b.memoryFailed > 0 ? `；有 ${b.memoryFailed} 个项目的记忆当时没备份成` : ''}${b.otherComputer ? `；是在另一台电脑（${b.otherComputer}）上做的` : ''}。`;
}

const sizeText = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(bytes < 100 * 1024 * 1024 ? 1 : 0)} MB`);
