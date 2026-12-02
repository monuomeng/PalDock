import { h } from '../dom.js';
import { splitReason } from '../shared-reason-text.js';

/** 两层原因（docs/phases/admin-ux/glossary.md）：第一句照常显示，细节（原文）默认收起。 */
export function reasonView(reason: string): HTMLElement {
  const { text, detail } = splitReason(reason);
  return h('span', { class: 'reason' }, text, detail ? h('details', { class: 'reason-detail' }, h('summary', {}, '展开看细节'), h('pre', {}, detail)) : null);
}
