import type { UserActionRecord } from '@paldock/contracts';
import { call } from '../api.js';
import { codeBlock, h, revealButton } from '../dom.js';
import { time } from '../format.js';
import type { Act } from './approval-card.js';

const sizeText = (bytes: number) => (bytes < 1024 ? `${bytes} 字节` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const STATUS: Record<UserActionRecord['status'], string> = { open: '等你', answered: '你发回来了', declined: '你不做了', void: '已作废' };

/**
 * 「需要你做」卡片（E1）：做什么（步骤）、内容（代码块，可展开、可复制；太长的写另存的文件）、做完发回什么、谁在等。
 * 等你时两个按钮：「我发回来了」展开输入框（也可以直接在对话里回），「不做了」写一句原因。处理过的写结果。
 */
export function userActionCard(action: UserActionRecord, act: Act): HTMLElement {
  const open = action.status === 'open';
  const content = action.contentPath
    ? h('p', { class: 'hint', 'data-e2e': 'action-file' }, `内容太长，另存成了文件：${action.contentPath}（${sizeText(action.contentBytes)}） `, revealButton(action.contentPath))
    : action.content
      ? codeBlock(action.content, { label: '内容' })
      : null;
  const form = h('div', { class: 'action-reply', hidden: true });
  const startForm = (declined: boolean) => () => {
    const box = h('textarea', { rows: declined ? 2 : 4, 'data-e2e': 'action-text', placeholder: declined ? '为什么不做（一句话）' : '把结果粘贴进来，或写一句已经做了什么' }) as HTMLTextAreaElement;
    const send = act(async () => {
      const text = box.value.trim();
      if (!text) return;
      await call('userAction.answer', { actionId: action.id, expectedVersion: action.version, text, declined, idempotencyKey: `act-${crypto.randomUUID()}` });
    });
    form.replaceChildren(box, h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', 'data-e2e': 'action-send', onclick: send }, declined ? '不做了' : '发出去'), h('button', { type: 'button', onclick: () => (form.hidden = true) }, '取消')));
    form.hidden = false;
    box.focus();
  };
  return h(
    'section',
    { id: `action-${action.id}`, class: `s-card user-action${open ? ' pending' : ''}`, 'data-e2e': 'user-action', 'data-status': action.status, 'aria-label': `需要你做：${action.title}` },
    h('div', { class: 's-card-head' }, h('span', { class: `pill ${open ? 'waiting' : ''}` }, STATUS[action.status]), h('b', {}, `需要你做：${action.title}`)),
    h('ol', { class: 'action-steps' }, ...action.steps.map((step) => h('li', {}, step))),
    content,
    h('p', {}, h('strong', {}, '做完发回：'), action.sendBack),
    h('p', { class: 'hint' }, `${action.source === 'node' ? '计划里的这一步' : '协调助手'}在等你 · ${time(action.createdAt)}`),
    open
      ? h(
          'div',
          { class: 'actions' },
          h('button', { type: 'button', class: 'primary', 'data-e2e': 'action-answer', onclick: startForm(false) }, '我发回来了'),
          h('button', { type: 'button', 'data-e2e': 'action-decline', onclick: startForm(true) }, '不做了'),
        )
      : h('p', { class: 'hint' }, `${STATUS[action.status]}${action.reply ? `：${action.reply.split('\n')[0]!.slice(0, 80)}` : ''}${action.closedAt ? ` · ${time(action.closedAt)}` : ''}`),
    open ? form : null,
    open ? h('p', { class: 'hint' }, '也可以直接在下面的输入框里回；这个对话里只有这一张在等你时，你的下一句话就算它的回复。') : null,
  );
}
