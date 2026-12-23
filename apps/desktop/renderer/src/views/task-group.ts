import type { ApprovalRecord, MentionRecord, MessageRecord, PlanDetail, PlanNodeView, RunDetail, TaskDetail, TaskMessage, TimelineEntry } from '@paldock/contracts';
import { judgementText, mentionText } from '../shared-mention-status.js';
import { call } from '../api.js';
import { autoCode, h, revealButton, richBlocks, type Child } from '../dom.js';
import { clearSent, keepDraft } from '../drafts.js';
import { fromChannel, runNoText, PLAN_LABEL, streamTime, time, VIA_LABEL } from '../format.js';
import { atBottom } from '../scroll-anchor.js';
import { newMessagesHint } from '../new-messages.js';
import { chatLink, prefsLink, taskLink } from '../router.js';
import { approvalView, type Act } from './approval-card.js';
import { orderByDeps, planView } from './plan-view.js';
import { decideCard } from './decide-card.js';
import { kickoffCard } from './kickoff-card.js';
import { processCard } from './process-card.js';

/**
 * 任务群中栏（AU-02 b 段，v2.1 稿）：标题和标签、描述、验收依据卡片（点开看全文）、发言流、底部输入框。
 * 发言流按时间排：让协调助手提出这个任务的原话、任务群里说的话和协调助手的回答、团队动态（派单、请示、交付、审阅……）、
 * 审批卡、等你确认的计划、等你决定的步骤。你说的在右边，成员和 PalDock 在左边。
 */
export function taskGroupMain(detail: TaskDetail, act: Act, refresh: () => void, parts: { status: HTMLElement; headActions: HTMLElement | null; banner: HTMLElement | null; decide: HTMLElement | null }): HTMLElement {
  const dialog = requirementDialog(detail);
  return h(
    'section',
    { class: 'tg-main', 'aria-labelledby': 'task-title' },
    head(detail, parts.status, parts.headActions, dialog),
    parts.banner,
    streamView(detail, act, parts.decide, refresh),
    composer(detail, refresh),
    dialog,
  );
}

const REQUIREMENT_SOURCE = { message: '对话里你说的话', task_form: '建任务时填写', none: '没有找到你的原话，按任务目标验收' } as const;

function head(detail: TaskDetail, status: HTMLElement, headActions: HTMLElement | null, dialog: HTMLDialogElement | null): HTMLElement {
  const { task, workspace, talk } = detail;
  const desc = h('span', { class: 'clamp1' }, task.goal);
  const more = h('button', { type: 'button', class: 'link', 'aria-expanded': 'false' }, '展开');
  more.addEventListener('click', () => {
    const open = desc.classList.toggle('open');
    more.textContent = open ? '收起' : '展开';
    more.setAttribute('aria-expanded', String(open));
  });
  return h(
    'header',
    { class: 'tg-head' },
    h('div', { class: 'tg-title-row' }, h('h2', { id: 'task-title', class: 'tg-title' }, task.title), headActions),
    h(
      'div',
      { class: 'tags' },
      h('span', { class: 'tag' }, workspace.name),
      talk?.fromChat && talk.sessionId ? h('a', { class: 'tag quiet', href: chatLink({ sessionId: talk.sessionId }), title: '去发起这个任务的对话' }, `对话「${talk.sessionTitle ?? '对话'}」`) : null,
      talk?.channel ? h('span', { class: 'tag quiet' }, fromChannel(talk.channel)) : null,
      status,
      h('span', { class: 'hint' }, [task.workspaceMode === 'current' ? '共享当前分支' : task.workspaceMode === 'worktree' ? '独立工作目录' : '', `开始于 ${time(task.createdAt)}`].filter(Boolean).join(' · ')),
      task.continuedFromTaskId ? h('a', { class: 'hint', href: taskLink(task.continuedFromTaskId) }, '接续自上一个任务') : null,
    ),
    h('p', { class: 'desc' }, desc, more),
    requirementCard(detail, dialog),
  );
}

/** 验收依据卡片：前三行，点开看全文（AU-00：审阅和测试以它为准）。还没有改过的任务只有全文。 */
function requirementCard({ requirement }: TaskDetail, dialog: HTMLDialogElement | null): HTMLElement {
  if (!requirement || !dialog) return h('p', { class: 'req-card empty hint' }, '还没有验收依据：计划确认时记下你的原话，审阅和测试以它为准。');
  return h(
    'section',
    { class: 'req-card', 'aria-label': '验收依据' },
    h(
      'div',
      { class: 'req-head' },
      h('strong', {}, `验收依据 v${requirement.version}`),
      h('span', { class: 'hint' }, `${REQUIREMENT_SOURCE[requirement.source]} · ${requirement.body.length.toLocaleString()} 字`),
      h('button', { type: 'button', class: 'link', 'data-action': 'requirement-open', onclick: () => dialog.showModal() }, '查看全文 →'),
    ),
    h('p', { class: 'clamp3' }, requirement.body),
  );
}

function requirementDialog({ requirement }: TaskDetail): HTMLDialogElement | null {
  if (!requirement) return null;
  const dialog = h(
    'dialog',
    { class: 'req-dialog', 'aria-labelledby': 'req-dialog-title' },
    h(
      'div',
      { class: 'd-head' },
      h('strong', { id: 'req-dialog-title' }, `验收依据 v${requirement.version}`),
      h('span', { class: 'hint' }, `${REQUIREMENT_SOURCE[requirement.source]} · ${time(requirement.createdAt)} · 审阅和测试以它为准`),
      h('button', { type: 'button', class: 'icon-button', 'aria-label': '关闭', onclick: () => dialog.close() }, '×'),
    ),
    h('pre', { class: 'd-body' }, requirement.body),
    h('p', { class: 'hint d-foot' }, '最多保留 8000 字，超出的截断并在末尾写明。'),
  );
  return dialog;
}

interface Item {
  at: string;
  el: HTMLElement;
}

function streamView(detail: TaskDetail, act: Act, decide: HTMLElement | null, refresh: () => void): HTMLElement {
  const { task, talk, plan } = detail;
  const stepNo = new Map(orderByDeps(plan?.nodes ?? []).map(({ view }, i) => [view.node.key, i + 1]));
  const approvals = approvalsOf(detail, stepNo);
  const carded = new Set(approvals.map(({ approval }) => approval.id));
  const members = new Map((detail.members ?? []).map((m) => [m.role, m.name]));
  const memberNames = new Map((detail.members ?? []).map((m) => [m.id, m.name]));
  const items: Item[] = [
    ...(talk?.origin ?? []).map((m) => ({ at: m.createdAt, el: messageView(m, false, null, quoteOf(task.id, m, refresh)) })),
    ...(talk?.messages ?? []).map((m) => ({ at: m.createdAt, el: messageView(m, true, mentionLine(talk?.mentions ?? [], m.id, refresh), quoteOf(task.id, m, refresh), speakerOf(m, memberNames)) })),
    ...entriesOf(detail, carded),
    ...approvals.map(({ approval, who, step }) => ({ at: approval.requestedAt, el: approvalCard(approval, who, step, act) })),
    ...(plan ? [planItem(plan, act)] : []),
    // 开工会（AU-13）放在开的那一刻：派发前的事，后面才是派单
    ...(detail.kickoff ? [{ at: detail.kickoff.kickoff.createdAt, el: kickoffCard(detail.kickoff, refresh) }] : []),
    ...(plan?.nodes ?? []).flatMap((view) => decideItem(view, stepNo.get(view.node.key) ?? 0, act)),
    // 托管进程卡（AU-14）：挂在发起它的成员发言下（它调 start_service / start_job 的那一刻）
    ...(detail.processes ?? []).map((p) => ({ at: p.createdAt, el: speech(members.get(p.role) ?? '助手', false, [h('span', { class: 'kind' }, p.kind === 'job' ? '长任务' : '常驻进程')], [processCard(p, act)], p.createdAt) })),
  ];
  // 046 之前建的任务：开工后你在对话里说的话没有记到任务上（排在建任务那一刻，原话之后）
  if (talk?.since && task.createdAt < talk.since) {
    const href = talk.sessionId ? chatLink({ sessionId: talk.sessionId }) : chatLink({ workspaceId: task.workspaceId });
    items.push({ at: task.createdAt, el: sysLine('开工后你在对话里说的话没有记到任务上，', h('a', { href }, '去对话里看')) });
  }
  // 同一时刻的按放进来的顺序（sort 是稳定的）
  items.sort((a, b) => a.at.localeCompare(b.at));
  // 运行记录的关键节点按时间跳到发言流里当时那一句（task-side.ts）
  for (const i of items) i.el.dataset.at = i.at;
  const stream = h(
    'div',
    { class: 'tg-stream', 'data-task': task.id, 'aria-label': '任务群发言' },
    items.length === 0 && !decide ? h('p', { class: 'empty' }, '还没有发言。派工、请示、交付、验收和要你决定的事都会出现在这里。') : null,
    ...items.map((i) => i.el),
    decide ? h('div', { class: 's-card decide' }, decide) : null,
  );
  // 打开时停在最新；本来就在底部的重绘后跟到最新，往上翻着的留在原处（scroll-anchor.ts）；点审批进来的由 main.ts 滚到那张卡
  const old = document.querySelector<HTMLElement>(`.tg-stream[data-task="${CSS.escape(task.id)}"]`);
  // 往上翻着时来了新发言：不跳，底部出「有 N 条新消息」（AU-01）
  newMessagesHint(stream, `task:${task.id}`, old);
  if (location.hash.includes('approval=')) return stream;
  if (!old || atBottom(old)) requestAnimationFrame(() => document.querySelector('.tg-stream')?.scrollTo({ top: Number.MAX_SAFE_INTEGER }));
  return stream;
}

/** PalDock 说的一行（居中、灰色）。 */
export function sysLine(...children: Child[]): HTMLElement {
  return h('p', { class: 'sys-line' }, ...children);
}

/**
 * PalDock 写的一句话：命令和路径切成行内代码；「已存：路径（大小）」后面给「在文件夹中显示」（3.6）；
 * 这一轮记了候选的那句（以「到偏好页确认。」收尾）后面给偏好页链接。
 */
export function sysText(body: string): Child[] {
  const saved = /^已存：(.+)（[^（）]+）$/.exec(body);
  if (saved) return [...autoCode(body), ' ', revealButton(saved[1]!)];
  if (body.endsWith('到偏好页确认。')) return [...autoCode(body), ' ', h('a', { href: prefsLink(), 'data-e2e': 'prefs-link' }, '去偏好页')];
  return autoCode(body);
}

/** 成员头像：名字的第一个字；你、PalDock 和各个助手各一个颜色。 */
export function avatar(name: string): HTMLElement {
  const tone = name === '你' ? 'you' : String([...name].reduce((n, c) => n + c.charCodeAt(0), 0) % 5);
  return h('span', { class: `avatar av-${tone}`, 'aria-hidden': 'true' }, [...name][0] ?? '?');
}

/** note：悬停在时间上时多说的一句（这条用的执行器和模型）。 */
export function speech(who: string, mine: boolean, meta: Child[], body: Child[], at: string, extra: Child = null, note?: string): HTMLElement {
  return h(
    'article',
    { class: mine ? 'msg mine' : 'msg' },
    avatar(who),
    h('div', { class: 'msg-body' }, h('div', { class: 'msg-meta' }, mine ? null : h('strong', {}, who), ...meta, h('span', { class: 'hint msg-time', title: note ? `${time(at)} · ${note}` : time(at) }, streamTime(at))), h('div', { class: 'bubble' }, ...body), extra),
  );
}

/**
 * 群里 @ 成员那句话现在投到哪了（AU-09）：和回执同一组词。同一句「再发一次」过的看最新那次，写明第几次发；
 * 送达未知给「再发一次」「不发了」，未送达（不是叫停的）给「再发一次」。
 */
function mentionLine(mentions: readonly MentionRecord[], messageId: number, refresh: () => void): HTMLElement | null {
  const tries = mentions.filter((m) => m.messageId === messageId);
  const last = tries.at(-1);
  if (!last) return null;
  const error = h('span', { class: 'error', role: 'alert' });
  const run = (action: () => Promise<unknown>) => async (e: Event) => {
    (e.currentTarget as HTMLButtonElement).disabled = true;
    try {
      await action();
      refresh();
    } catch (err) {
      error.textContent = (err as Error).message;
    }
  };
  const resend = h('button', { type: 'button', class: 'link', 'data-action': 'mention-resend', onclick: run(() => call('mention.resend', { mentionId: last.id, idempotencyKey: `resend-${crypto.randomUUID()}` })) }, '再发一次');
  const drop = h('button', { type: 'button', class: 'link', 'data-action': 'mention-drop', onclick: run(() => call('mention.drop', { mentionId: last.id })) }, '不发了');
  const buttons = last.status === 'unknown' ? [resend, drop] : last.status === 'undelivered' && last.reason !== '任务已叫停' ? [resend] : [];
  // 追问还是改要求（AU-10）：投出去了还在等判定的，你可以替它判；判为改要求的可以更正成只是问问
  const judge = (judgement: 'question' | 'change', label: string) =>
    h('button', { type: 'button', class: 'link', 'data-action': `mention-judge-${judgement}`, onclick: run(() => call('mention.judge', { mentionId: last.id, judgement })) }, label);
  const sent = last.status !== 'queued' && last.status !== 'sending';
  const judging = last.judgement === 'pending' && sent ? [judge('question', '只是问问'), judge('change', '按改要求处理')] : last.judgement === 'change' ? [judge('question', '其实只是问问')] : [];
  const verdict = judgementText(last);
  // 送到了、没在群里答（它在那一轮的回复里答的）：去执行记录看
  const record = last.status === 'delivered' && last.replyMessageId === null && last.targetRunId ? h('a', { href: taskLink(last.taskId, last.targetRunId), 'data-action': 'mention-run' }, '去执行记录看') : null;
  return h(
    'p',
    { class: `hint mention-state ${last.status}`, 'data-mention': last.id, role: 'status' },
    mentionText(last),
    tries.length > 1 ? `（第 ${tries.length} 次发）` : null,
    ...[...(record ? [record] : []), ...buttons].flatMap((b) => [' · ', b]),
    verdict ? h('span', { class: 'mention-judgement', 'data-judgement': last.judgement ?? '' }, h('br'), verdict, ...judging.flatMap((b) => [' · ', b])) : null,
    error,
  );
}

/** 要引用的那条消息（AU-09：@ 成员时可以引用一条）：按任务记着，重绘后还在，发出去或点 × 后清掉。 */
const quoting = new Map<string, { id: number; head: string }>();

const quoteOf = (taskId: string, m: MessageRecord | TaskMessage, refresh: () => void) => () => {
  quoting.set(taskId, { id: m.id, head: Array.from(m.body.replace(/\s+/g, ' ')).slice(0, 60).join('') });
  refresh();
  document.getElementById('task-say')?.focus();
};

/** 成员在任务群里的答复（AU-09 3b，speaker 是 member:成员编号）署成员的名字。 */
const speakerOf = (m: MessageRecord, names: ReadonlyMap<string, string>): string | undefined =>
  m.speaker?.startsWith('member:') ? (names.get(m.speaker.slice('member:'.length)) ?? '成员') : undefined;

function messageView(m: MessageRecord | TaskMessage, recorded: boolean, mention: HTMLElement | null = null, quote?: () => void, who?: string): HTMLElement {
  if (m.role === 'system') {
    // 专业助手问你的编号问题：任务群的输入框交给协调助手，答问题要在对话里点「回复这个问题」
    const ref = /^Q(\d+)\s/.exec(m.body);
    const reply = ref ? [' · ', h('a', { href: chatLink({ sessionId: m.sessionId, reply: Number(ref[1]) }) }, '去对话里回复')] : [];
    return sysLine(...sysText(m.body), ` · ${streamTime(m.createdAt)}`, ...reply);
  }
  const mine = m.role === 'user';
  const meta: Child[] = [
    m.channel ? h('span', { class: 'from-tag' }, fromChannel(m.channel)) : null,
    // 让协调助手提出这个任务的那几句：在对话里说的，标一下
    !recorded ? h('span', { class: 'kind' }, '在对话里说的') : null,
    quote ? h('button', { type: 'button', class: 'link msg-quote', 'data-action': 'quote', onclick: quote }, '引用') : null,
  ];
  const elsewhere =
    'replyElsewhere' in m && m.replyElsewhere ? h('p', { class: 'hint' }, '协调助手在对话里一起回复了，', h('a', { href: chatLink({ sessionId: m.sessionId }) }, '去看')) : null;
  return speech(mine ? '你' : (who ?? '协调助手'), mine, meta, mine ? [m.body] : richBlocks(m.body), m.createdAt, mention ?? elsewhere);
}

/** 团队动态各条的种类。 */
const KIND_LABEL: Record<TimelineEntry['kind'], string> = {
  dispatch: '派单',
  request: '申请',
  decision: '决定',
  route: '转交',
  auto: '放行',
  delivery: '交付',
  review: '审阅',
  gate: '验收',
  stop: '停止',
  ask: '请示',
  reply: '回复',
};

/**
 * 团队动态里的各条（派单、请示、交付……）。已经作为审批卡出现的申请不再说一遍；
 * 带审批编号的那条记成 timeline-编号，「待我处理」点进来能定位（main.ts）。
 */
function entriesOf(detail: TaskDetail, carded: ReadonlySet<string>): Item[] {
  const entries = (detail.timeline ?? detail.plan?.timeline)?.entries ?? [];
  const named = new Set<string>();
  return entries
    .filter((e) => !(e.kind === 'request' && e.ref && carded.has(e.ref)))
    .map((e) => {
      const el = entryView(e);
      if (e.ref && (e.kind === 'request' || e.kind === 'decision' || e.kind === 'route') && !named.has(e.ref)) {
        named.add(e.ref);
        el.id = `timeline-${e.ref}`;
      }
      return { at: e.at, el };
    });
}

/** 一条团队动态：谁说的、对谁、原话。PalDock 自动放行的写成一行。 */
function entryView(e: TimelineEntry): HTMLElement {
  if (e.from === 'PalDock') return sysLine(...autoCode(e.text.split('\n')[0] ?? ''), ` · ${streamTime(e.at)}`);
  const mine = e.from === '你';
  const kind = h('span', { class: 'kind' }, `${KIND_LABEL[e.kind]}${e.to ? ` → ${e.to}` : ''}`);
  const [first = '', ...rest] = e.text.split('\n');
  // 展开后的内容按 markdown 显示（2026-12-04：交接里的 SQL 以前按原文拆成一行一段）
  const body: Child[] = [first, ...(rest.length ? [h('details', { class: 'fold' }, h('summary', {}, '展开'), h('div', { class: 'rich-text' }, ...richBlocks(rest.join('\n'))))] : [])];
  return speech(e.from, mine, [kind], body, e.at);
}

/** 各次执行里的审批，带上是谁（审阅那次是审阅助手）、哪一步提的。步骤号和右栏计划的顺序一致。 */
function approvalsOf({ subtask, runs, plan, members }: TaskDetail, stepNo: ReadonlyMap<string, number>): { approval: ApprovalRecord; who: string; step: string }[] {
  const reviewer = members?.find((m) => m.role === 'reviewer')?.name ?? '审阅助手';
  const who = (run: RunDetail['run'], worker: string) => (run.purpose === 'review' ? reviewer : worker);
  if (subtask) {
    const worker = members?.find((m) => m.role === subtask.role)?.name ?? '助手';
    return runs.flatMap((r) => r.approvals.map((approval) => ({ approval, who: who(r.run, worker), step: `${runNoText(r.run)}运行` })));
  }
  return (plan?.nodes ?? []).flatMap((n) => n.runs.flatMap((r) => r.approvals.map((approval) => ({ approval, who: who(r.run, n.roleName), step: `第 ${stepNo.get(n.node.key)} 步` }))));
}

export function approvalCard(approval: ApprovalRecord, who: string, step: string, act: Act): HTMLElement {
  const card = approvalView(approval, act, { card: true });
  return speech(who, false, [h('span', { class: 'kind' }, `审批 · ${step}`)], [card], approval.requestedAt);
}

/** 计划：等你确认时整张计划卡（可以改每一步、确认或退回）；确认过、退回、被取代的收成一行，每一步在右栏。 */
function planItem(plan: PlanDetail, act: Act): Item {
  const { plan: record, nodes, actions } = plan;
  // 已有的步骤等你决定的按钮和待批的审批在发言流里各有一张卡，计划卡里不再放
  if (actions.confirm) return { at: record.createdAt, el: h('div', { class: 's-card plan-card' }, planView(plan, act, { inGroup: true })) };
  const by = record.decidedVia && record.decidedVia !== 'desktop' ? `（${VIA_LABEL[record.decidedVia] ?? record.decidedVia}）` : '';
  return { at: record.decidedAt ?? record.createdAt, el: sysLine(`计划第 ${record.revision} 版 · ${nodes.length} 步 · ${PLAN_LABEL[record.status]}${by} · ${time(record.decidedAt ?? record.createdAt)}`) };
}

/** 交给你、等你决定的一步：状态、原因和能做的决定；放在它最后一次变化的时刻。 */
function decideItem(view: PlanNodeView, step: number, act: Act): Item[] {
  const card = decideCard(view, act, `第 ${step} 步 · ${view.roleName}`);
  return card && view.subtask ? [{ at: view.subtask.updatedAt, el: card }] : [];
}

/** 输入框上面那条「引用：…」：点 × 不引用了；交给协调助手时不带引用，写明。 */
function quoteChip(taskId: string, refresh: () => void): HTMLElement | null {
  const q = quoting.get(taskId);
  if (!q) return null;
  const clear = h('button', { type: 'button', class: 'link', 'data-action': 'quote-clear', 'aria-label': '不引用了', onclick: () => (quoting.delete(taskId), refresh()) }, '×');
  return h('p', { class: 'hint quote-chip', 'data-quote': String(q.id) }, h('span', { class: 'quote-head' }, `引用：${q.head}`), ' （只随 @ 成员一起发）', clear);
}

/** 发出去的话交给了哪个对话：发完后在输入框下面说一句（按任务记着，重绘后还在）。 */
const sentTo = new Map<string, { sessionId: string }>();

function composer({ task, talk, members }: TaskDetail, refresh: () => void): HTMLElement {
  const error = h('p', { class: 'error', role: 'alert' });
  // @ 谁（AU-09）：不选交给协调助手；选了成员，原话直接交给它。推断出来的旧成员没有记录，不能 @
  const targets = (members ?? []).filter((m) => m.role !== 'coordinator' && !m.id.startsWith('inferred:'));
  const to = h(
    'select',
    { id: 'task-say-to', 'aria-label': '交给谁', 'data-keep': `task-say-to-${task.id}` },
    h('option', { value: '' }, '交给协调助手'),
    ...targets.map((m) => h('option', { value: m.id }, `@${m.name}`)),
  ) as HTMLSelectElement;
  const draftKey = `task-say-${task.id}`;
  const box = h('textarea', {
    id: 'task-say',
    rows: 3,
    'data-keep': draftKey,
    placeholder: '在群里说点什么…（Enter 发送，Shift+Enter 换行）',
  }) as HTMLTextAreaElement;
  const input = keepDraft(box, draftKey);
  // 发送中不再发：连按两次 Enter 不会说两遍
  let sending = false;
  // interrupt：打断并纠偏（AU-09 第 6 条），停它正在干活的这一轮，这句话就是纠偏说明
  const send = async (interrupt = false) => {
    const text = input.value.trim();
    if (interrupt && !text) {
      error.textContent = '打断要写纠偏说明：告诉它哪里不对、接下来怎么做';
      return input.focus();
    }
    if (!text) return input.focus();
    if (sending) return;
    sending = true;
    error.textContent = '';
    try {
      if (to.value) {
        await call('task.mention', { taskId: task.id, memberId: to.value, text, quotedMessageId: quoting.get(task.id)?.id ?? null, idempotencyKey: `mention-${crypto.randomUUID()}`, ...(interrupt ? { interrupt: true } : {}) });
        sentTo.delete(task.id);
        quoting.delete(task.id);
        // 发完回到「交给协调助手」：下一句要 @ 谁重新选（发送途中重画过的话，屏幕上的已经是另一个下拉框）
        for (const el of [to, document.querySelector<HTMLSelectElement>('#task-say-to')]) if (el) el.value = '';
      } else {
        const { sessionId } = await call('task.say', { taskId: task.id, text, idempotencyKey: `say-${crypto.randomUUID()}` });
        sentTo.set(task.id, { sessionId });
      }
      clearSent(draftKey, input, text);
    } catch (e) {
      error.textContent = (e as Error).message;
      return;
    } finally {
      sending = false;
    }
    refresh();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void send();
    }
  });
  // 选中的成员正在干活时才给「打断并纠偏」
  const working = new Set(targets.filter((m) => m.status === 'working').map((m) => m.id));
  const interrupt = h(
    'button',
    { type: 'button', 'data-action': 'task-interrupt', title: '停它这一轮，确认停下后按你写的纠偏在原会话里接着做', hidden: !working.has(to.value), onclick: () => void send(true) },
    '打断并纠偏',
  ) as HTMLButtonElement;
  for (const type of ['change', 'kept']) to.addEventListener(type, () => (interrupt.hidden = !working.has(to.value)));
  const sent = sentTo.get(task.id);
  const target = talk?.sessionId ? h('a', { href: chatLink({ sessionId: talk.sessionId }) }, `对话「${talk.sessionTitle ?? '对话'}」`) : '项目最近用过的对话';
  const where = talk?.fromChat
    ? ['你说的话交给协调助手，它在', target, '里回答，也会出现在这里。']
    : ['这个任务不是从对话里发起的：你说的话交给', target, '里的协调助手。'];
  return h(
    'footer',
    { class: 'tg-composer' },
    h('label', { for: 'task-say', class: 'visually-hidden' }, '在任务群里说'),
    quoteChip(task.id, refresh),
    input,
    error,
    h(
      'div',
      { class: 'composer-foot' },
      targets.length > 0 ? to : null,
      h('span', { class: 'hint', role: 'status' }, ...(sent ? ['已交给', h('a', { href: chatLink({ sessionId: sent.sessionId }) }, '这个对话'), '里的协调助手。'] : where)),
      interrupt,
      h('button', { type: 'button', class: 'primary', 'data-action': 'task-say', onclick: () => void send() }, '发送'),
    ),
  );
}
