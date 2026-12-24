import { bridge, type RecoveryView } from './api.js';
import { h } from './dom.js';
import { backupList } from './views/backup-list.js';
import { diagnosticExport } from './views/diagnostic-export.js';

/**
 * 恢复页：打不开数据时占满窗口。原来的页面只是盖住、不拆：查完没事接着用时，没发出去的字还在。
 * 内容和按钮都由主进程给（apps/desktop/src/recovery.ts），服务没起来也能用。
 */
export function showRecovery(view: RecoveryView | undefined): void {
  const page = document.getElementById('recovery')!;
  page.hidden = !view;
  for (const other of document.querySelectorAll<HTMLElement>('body > .rail, body > .page')) other.inert = !!view;
  if (!view) return page.replaceChildren();
  const buttons = view.actions.map(({ id, label }, i) =>
    h('button', { type: 'button', class: i === 0 && !view.backups[0]?.lastGood ? 'primary' : undefined, 'data-e2e': `recovery-${id}`, onclick: () => void run(id) }, label),
  );
  const failed = h('p', { class: 'error', role: 'status' });
  const run = async (id: string) => {
    for (const button of buttons) button.disabled = true;
    failed.textContent = '';
    // 起服务的几种，页面会跟着新的状态换掉；取消了的、只是打开文件夹的留在这一页
    await bridge().recover(id).catch((error: Error) => (failed.textContent = `没做成：${error.message}`));
    for (const button of buttons) button.disabled = false;
  };
  page.replaceChildren(
    h(
      'div',
      { class: 'recovery-card' },
      view.notice !== undefined && h('p', { class: 'error', role: 'alert', 'data-e2e': 'recovery-notice' }, view.notice),
      h('h1', {}, view.title),
      ...view.lines.map((line) => h('p', {}, line)),
      view.backups.length > 0 && h('section', { 'aria-label': '从备份恢复' }, h('h2', {}, '从备份恢复'), backupList(view.backups, null)),
      view.steps.length > 0 && h('details', {}, h('summary', {}, '自己动手恢复的步骤'), h('ol', {}, ...view.steps.map((step) => h('li', {}, step)))),
      h('div', { class: 'recovery-actions' }, ...buttons),
      failed,
      diagnosticExport(),
    ),
  );
  page.focus();
}
