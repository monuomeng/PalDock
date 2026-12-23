import type { BriefJump, BriefLinkTarget, BriefSection, BriefView } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';
import { streamTime } from '../format.js';
import { attentionLink, chatLink, navigate, taskLink, todosLink } from '../router.js';
import { fromGithub, githubLink, HAND_OVER_LABEL } from './steward.js';

/**
 * 简报卡片（P5-07 / P5-08，契约第 2 节）：当天的简报、回到电脑、免打扰结束三种共用；「今天先到这」那张卡也借它（P5-10）。
 * 插在个人空间的对话里，排在出的那一刻。
 * 字都是宿主按编号现查好的；按钮只跳转，不在卡片上做事。巡检那一节的 GitHub 标题只在这张卡片上显示。
 * 每条 GitHub 来的另有「交给助手看看 · 要叫一次模型」（第三片那条路），点了跳到助手回复的那个对话。
 */

/** 跳转按钮去哪（只跳，到了那页再做事）。 */
export const JUMP_LINK: Record<BriefJump, string> = {
  approvals: attentionLink(undefined, 'approval'),
  confirm_plans: attentionLink(undefined, 'plan'),
  confirm_todos: '#/todos',
  stuck: attentionLink(undefined, 'stuck'),
  today: '#/todos',
};

/** 「交给助手看看」的结果写在那一条下面（重画后还在）；键是命中编号。 */
const handed = new Map<string, { text: string; error: boolean }>();

/** 一条能点的去哪：待办所在的对话、待办页、任务页。 */
const linkHref = (to: BriefLinkTarget) => (to.kind === 'chat' ? chatLink({ workspaceId: to.workspaceId, sessionId: to.sessionId }) : to.kind === 'task' ? taskLink(to.taskId) : todosLink());

const jumpLink = (jump: { label: string; to: BriefJump }) => h('a', { class: 'small-btn', href: JUMP_LINK[jump.to], 'data-e2e': 'brief-jump', 'data-to': jump.to }, `${jump.label} ›`);

export function briefCard(brief: BriefView, refresh: () => void): HTMLElement {
  return h(
    'div',
    { class: 's-card message message-plan brief-card', 'data-e2e': 'brief-card', 'data-kind': brief.kind, id: `brief-${brief.id}` },
    h('div', { class: 'brief-head' }, h('strong', {}, brief.title), h('span', { class: 'hint' }, ` · ${streamTime(brief.at)} · 只在桌面`)),
    h('p', { class: 'brief-counts', 'data-e2e': 'brief-counts' }, brief.countsLine),
    brief.quietText ? h('p', { class: 'hint', 'data-e2e': 'brief-quiet' }, brief.quietText) : null,
    ...brief.sections.map((s) => section(s, refresh)),
    brief.jump ? h('div', { class: 'todo-actions brief-actions' }, jumpLink(brief.jump)) : null,
  );
}

function section(s: BriefSection, refresh: () => void): HTMLElement {
  return h(
    'section',
    { class: 'brief-section', 'data-e2e': 'brief-section', 'data-key': s.key },
    h('h4', { class: 'brief-section-head' }, s.head),
    s.lines.length ? h('ul', { class: 'brief-lines' }, ...s.lines.map((line) => h('li', {}, line))) : null,
    s.links?.length ? h('ul', { class: 'brief-lines brief-links' }, ...s.links.map((l) => h('li', {}, h('a', { href: linkHref(l.to), 'data-e2e': 'brief-link' }, l.text)))) : null,
    s.hits?.length ? h('ul', { class: 'brief-hits' }, ...s.hits.map((hit) => hitRow(hit, refresh))) : null,
    s.jump ? h('div', { class: 'todo-actions brief-actions' }, jumpLink(s.jump)) : null,
  );
}

function hitRow(hit: NonNullable<BriefSection['hits']>[number], refresh: () => void): HTMLElement {
  const note = handed.get(hit.hitId);
  const handOver = async () => {
    try {
      const r = await call('steward.handOver', { hitId: hit.hitId });
      handed.set(hit.hitId, { text: r.text, error: !r.ok });
      if (r.sessionId) return navigate(chatLink({ workspaceId: hit.workspaceId, sessionId: r.sessionId }));
    } catch (e) {
      handed.set(hit.hitId, { text: (e as Error).message, error: true });
    }
    refresh();
  };
  return h(
    'li',
    { class: 'brief-hit', 'data-e2e': 'brief-hit' },
    h('span', { class: 'brief-hit-text' }, hit.text, ' ', fromGithub()),
    h(
      'span',
      { class: 'steward-actions' },
      h('button', { type: 'button', class: 'small-btn', 'data-e2e': 'brief-hand-over', title: '开一轮协调助手看这一条，要叫一次模型', onclick: () => void handOver() }, HAND_OVER_LABEL),
      hit.url ? githubLink(hit.url) : null,
    ),
    note ? h('p', { class: note.error ? 'error' : 'hint', role: note.error ? 'alert' : 'status', 'data-e2e': 'brief-hand-over-note' }, note.text) : null,
  );
}
