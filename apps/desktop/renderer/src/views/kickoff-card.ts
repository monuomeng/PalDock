import type { KickoffMemberStatus, KickoffStatus, KickoffView } from '@paldock/contracts';
import { call } from '../api.js';
import { h, type Child } from '../dom.js';
import { streamTime, time } from '../format.js';

/** 开工会（AU-13）在哪一步：卡片头上和任务状态旁用同一套说法。 */
const KICKOFF_LABEL: Record<KickoffStatus, string> = {
  asking: '成员在看计划、提问题',
  answering: '协调助手在作答',
  waiting_user: '等你回答',
  started: '已开工',
  stopped: '已停掉',
};

const MEMBER_LABEL: Record<KickoffMemberStatus, string> = {
  pending: '还没开始',
  running: '在看计划',
  asked: '提了问题',
  clear: '没有疑问',
  silent: '没交问题就结束了',
  failed: '没问上',
  stopped: '停了',
  timeout: '超时没交',
};

const OPEN: readonly KickoffStatus[] = ['asking', 'answering', 'waiting_user'];

/**
 * 任务群里的开工会卡：这版计划新加或改了的步骤先不派，每个成员先看计划提问题，协调助手作答，拿不准的合成一张问题问你。
 * 成员和各自的状态、每条问题和回答、协调助手写的开工说明；等你回答时卡上直接答（和对话里回复那张编号问题是同一件事）。
 */
export function kickoffCard({ kickoff, members, questions }: KickoffView, refresh: () => void): HTMLElement {
  const open = OPEN.includes(kickoff.status);
  const waiting = kickoff.status === 'waiting_user';
  return h(
    'section',
    { class: `s-card kickoff${waiting ? ' waiting' : ''}`, 'aria-label': '开工会', 'data-e2e': 'kickoff-card', 'data-status': kickoff.status },
    h(
      'div',
      { class: 's-card-head' },
      h('span', { class: `status ${waiting ? 'status-review' : open ? 'status-running' : 'status-succeeded'}` }, `开工会 · ${KICKOFF_LABEL[kickoff.status]}`),
      h('span', { class: 'hint time', title: time(kickoff.createdAt) }, streamTime(kickoff.createdAt)),
    ),
    open ? h('p', { class: 'hint' }, `这版计划里 ${kickoff.held.length} 步先不派：成员问清楚、${waiting ? '你答完' : '答完'}再开工。`) : null,
    h('ul', { class: 'kickoff-members' }, ...members.map((m) => h('li', {}, h('strong', {}, m.name), h('span', { class: `hint m-${m.status}` }, memberText(m.status, questions.filter((q) => q.role === m.role).length))))),
    // 问你的那几条、你的回答（记下的或回答框）紧跟在下面，其余的问题在后
    ...questionLists(questions, kickoff.status, [userReply(questions), waiting && kickoff.noticeId ? replyBox(kickoff.noticeId, refresh) : null]),
    kickoff.brief ? h('details', { class: 'fold' }, h('summary', {}, '开工说明（协调助手写的，原样发给成员）'), h('div', { class: 'kickoff-brief' }, ...kickoff.brief.split('\n').filter(Boolean).map((line) => h('p', {}, line)))) : null,
    // 谁没问上和原因、协调助手没答的几条：开工时写的一句（AU-13 ⑦）
    kickoff.note ? h('p', { class: 'hint' }, kickoff.note) : null,
  );
}

/**
 * 问题分两组：问你的那几条在前、编号和那张编号问题（对话、飞书、Telegram）一致，你按 1、2 答的就是这几条；
 * 其余的（成员问、协调助手答的）另起一组，不编号，不占那套编号。你的回答（回答框或记下的回答）夹在两组中间。
 */
function questionLists(questions: KickoffView['questions'], status: KickoffStatus, reply: (HTMLElement | null)[]): (HTMLElement | null)[] {
  const item = (q: KickoffView['questions'][number]) => h('li', { 'data-ask-user': String(q.askUser) }, h('p', {}, h('strong', {}, `${q.name}：`), q.body), ...answerLines(q, status));
  const asked = questions.filter((q) => q.askUser);
  const rest = questions.filter((q) => !q.askUser);
  return [
    ...(asked.length ? [h('p', { class: 'kickoff-group' }, '问你的（编号和发给你的那张问题一致）'), h('ol', { class: 'kickoff-questions', 'data-e2e': 'kickoff-asked' }, ...asked.map(item))] : []),
    ...reply,
    ...(rest.length ? [h('p', { class: 'kickoff-group' }, asked.length ? '其余的问题' : '成员的问题'), h('ul', { class: 'kickoff-questions plain', 'data-e2e': 'kickoff-rest' }, ...rest.map(item))] : []),
  ];
}

/** 你在开工会上的回答：PalDock 原样记成验收依据的新一版，这里照原样显示一次。 */
function userReply(questions: KickoffView['questions']): HTMLElement | null {
  const text = questions.find((q) => q.answeredBy === 'user')?.answer;
  if (!text) return null;
  return h('div', { class: 'kickoff-recorded', 'data-e2e': 'kickoff-recorded' }, h('strong', {}, '记下的回答（原样记进验收依据的新一版）'), ...text.split('\n').map((line) => h('p', {}, line)));
}

function memberText(status: KickoffMemberStatus, asked: number): string {
  return status === 'asked' ? `提了 ${asked} 个问题` : MEMBER_LABEL[status];
}

/** 问题下面的一行：谁答的、答了什么；问你的那几条写协调助手的建议和「等你答」。 */
function answerLines(q: KickoffView['questions'][number], status: KickoffStatus): Child[] {
  // 「以后也适用」先只记标记（AU-13 ⑨）：卡上写明现在还存不了
  const later = q.later ? [' ', h('span', { class: 'kind', title: '协调助手觉得以后也适用；记忆功能做好后才能存' }, '以后也适用 · 记忆功能做好后才能存')] : [];
  const line = (kind: string | null, text: string, hint = false) => h('p', { class: `kickoff-answer${hint ? ' hint' : ''}` }, kind ? h('span', { class: 'kind' }, kind) : null, text, ...later);
  // 你答的是一整段（对那张问题的回复），在卡上「记下的回答」里显示一次
  if (q.answeredBy === 'user') return [line(null, '你答了，见下面「记下的回答」', true)];
  if (q.answeredBy === 'coordinator' && q.answer) return [line('协调助手答', q.answer)];
  if (q.askUser) return [q.answer ? line('协调助手的建议', q.answer) : null, h('p', { class: 'kickoff-answer hint' }, status === 'waiting_user' ? '等你答' : '问了你，没有答')];
  return status === 'asking' || status === 'answering' ? [] : [line(null, '没有作答', true)];
}

/** 等你回答：一次答完各条，记进验收依据后开工。 */
function replyBox(noticeId: number, refresh: () => void): HTMLElement {
  const error = h('p', { class: 'error', role: 'alert' });
  const input = h('textarea', { rows: 3, 'data-keep': `kickoff-reply-${noticeId}`, placeholder: '一次答完上面标「等你答」的各条，可以按编号写', 'data-e2e': 'kickoff-reply' }) as HTMLTextAreaElement;
  const button = h('button', { type: 'button', class: 'primary', 'data-e2e': 'kickoff-send' }, '回答并开工') as HTMLButtonElement;
  button.addEventListener('click', async () => {
    const text = input.value.trim();
    if (!text) return input.focus();
    button.disabled = true;
    error.textContent = '';
    try {
      const r = await call('chat.reply', { noticeId, text, idempotencyKey: `kickoff-${crypto.randomUUID()}` });
      if (r.status !== 'delivered') return void (error.textContent = '这个问题已经答过或关掉了，刷新看看。');
      input.value = '';
      refresh();
    } catch (e) {
      error.textContent = (e as Error).message;
    } finally {
      button.disabled = false;
    }
  });
  return h('div', { class: 'kickoff-reply' }, input, h('div', { class: 'actions' }, button), error);
}
