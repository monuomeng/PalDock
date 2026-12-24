import { bridge, type DiagnosticEntry } from '../api.js';
import { h } from '../dom.js';
import { sizeText } from '../format.js';

/** 正在看的那份清单：设置页有新消息就会重画，重画后接着用，勾过的、展开的不丢。收起就丢掉。 */
let showing: HTMLElement | null = null;

/**
 * 导出诊断（P6-06）：点了才收集，先把每一份的全文给他看，去掉不想带的，再存到他选的地方。不上传。
 * 设置页「诊断」和恢复页共用；服务没起来时也能用，只是少几份。日志原文默认不勾。
 */
export function diagnosticExport(): HTMLElement {
  if (showing) return showing;
  const box = h('div', { class: 'diag-export', 'data-e2e': 'diag-export' });
  const said = h('p', { class: 'hint', role: 'status' });
  const start = h('button', { type: 'button', 'data-e2e': 'diag-collect' }, '导出诊断…') as HTMLButtonElement;
  const intro = h('p', { class: 'hint' }, '收集版本、设置开关、启动和出错的记录，存成一个文件。不上传；对话、待办、记忆、项目名都不在里面，日志原文默认不带。');
  start.addEventListener('click', async () => {
    start.disabled = true;
    said.textContent = '在收集…';
    showing = box;
    try {
      const entries = await bridge().diagnostics();
      said.textContent = '';
      const close = () => {
        showing = null;
        said.textContent = '';
        box.replaceChildren(intro, start, said);
      };
      box.replaceChildren(picker(entries, said, close), said);
    } catch (error) {
      showing = null;
      said.textContent = `没收集成：${(error as Error).message}`;
    } finally {
      start.disabled = false;
    }
  });
  box.append(intro, start, said);
  return box;
}

function picker(entries: readonly DiagnosticEntry[], said: HTMLElement, close: () => void): HTMLElement {
  const rows = entries.map((entry) => {
    const tick = h('input', { type: 'checkbox', checked: !entry.log, 'aria-label': `带上 ${entry.name}` }) as HTMLInputElement;
    const body = h('pre', { class: 'diag-text', tabindex: '0' });
    // 日志可以有几兆，点开才画
    const full = h('details', { ontoggle: () => (body.textContent ||= entry.text) }, h('summary', {}, '看全文'), body);
    return { entry, tick, row: h('li', { 'data-e2e': 'diag-entry', 'data-name': entry.name }, h('label', {}, tick, h('strong', {}, entry.name), h('span', { class: 'hint' }, ` ${sizeText(new Blob([entry.text]).size)} · ${entry.about}`)), full) };
  });
  const save = h('button', { type: 'button', class: 'primary', 'data-e2e': 'diag-save' }) as HTMLButtonElement;
  const picked = () => rows.filter(({ tick }) => tick.checked).map(({ entry }) => entry.name);
  const count = () => {
    const n = picked().length;
    save.textContent = `保存勾上的 ${n} 份…`;
    save.disabled = n === 0;
  };
  for (const { tick } of rows) tick.addEventListener('change', count);
  count();
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      const result = await bridge().saveDiagnostics(picked());
      said.textContent = result.saved ? `已存到 ${result.path}` : result.error ? `没存成：${result.error}` : '';
    } catch (error) {
      said.textContent = `没存成：${(error as Error).message}`;
    }
    count();
  });
  return h('div', {}, h('ul', { class: 'diag-list' }, ...rows.map(({ row }) => row)), h('div', { class: 'diag-actions' }, save, h('button', { type: 'button', onclick: close }, '收起')));
}
