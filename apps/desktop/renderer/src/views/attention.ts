import type { ApprovalRecord, AttentionItem, HeldMessage, OldRunView, RecoveryItem, RecoveryKind, RestoreNotice, WaitingAccount, WorkspaceRecord } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';
import { ATTENTION_LABEL, CHANNEL_NAME, time } from '../format.js';
import { attentionLink, chatLink, navigate, taskLink } from '../router.js';
import { revealAndFlash } from '../scroll-anchor.js';
import { approvalGroupView, approvalView, type Act } from './approval-card.js';
import { cardOrder, countCards, dirOrder, filterCounts, filterOf, FILTER_LABEL, grouped, type AttentionFilter, type DirCounts } from './attention-counts.js';
import { nodeDecisions, preflightPanel } from './plan-view.js';
import { oldRunsPanel } from './old-runs.js';
import { reasonView } from './reason.js';
import { projectDir, workspaceRow } from './project-dir.js';

function badges({ wait, stuck, notices }: DirCounts): HTMLElement {
  if (!wait && !notices) return h('span', { class: 'hint dir-none' }, '没有要你处理的');
  return h(
    'span',
    { class: 'att-counts' },
    wait ? h('span', { class: 'cnt', 'data-e2e': 'cnt-wait' }, `等你 ${wait}`) : null,
    stuck ? h('span', { class: 'cnt stuck', 'data-e2e': 'cnt-stuck' }, `卡住 ${stuck}`) : null,
    notices ? h('span', { class: 'hint', 'data-e2e': 'cnt-notices' }, `${notices} 条通知`) : null,
  );
}

/**
 * 「待我处理」（AU-18，稿 待我处理v2-a）：左边项目目录（全部项目、每个项目等你几件 / 卡住几件，通知另写）；右边顶上按类别筛选
 * （只列有的类别，选中的记在地址里），下面每条一张整卡：类别、标题、「项目 · 助手 · 任务或步骤」、正文和能做的决定都在卡里。
 * 审批、交给你决定的步骤、开工预检直接在卡上处理；计划去对话里确认，其余去任务页或对话。
 * 点标题只记已读、不移除；处理完（审批决定、继续或结束、恢复、计划确认或退回）后由业务状态让条目消失。
 * focus = unconfirmed：从顶上「有执行器断线」那条点进来，滚到第一条执行状态待确认并闪一下。
 */
export async function attentionView(route: { workspaceId: string | undefined; filter?: string | undefined; focus?: string | undefined }, refresh: () => void): Promise<HTMLElement> {
  const [items, recovered, workspaces, restored, held, oldRuns] = await Promise.all([
    call('attention.list', {}),
    call('recovery.report', {}).catch(() => [] as RecoveryItem[]),
    call('workspace.list', {}),
    call('restore.notice', {}).catch(() => null),
    call('restore.held', {}).catch(() => [] as HeldMessage[]),
    call('oldRun.list', {}).catch(() => [] as OldRunView[]),
  ]);
  const error = h('p', { class: 'error', role: 'alert' });
  // 处理完由事件重绘（审批决定后条目消失）；失败时把原因留在页面上
  const act: Act = (action) => async () => {
    error.textContent = '';
    try {
      await action();
    } catch (e) {
      error.textContent = (e as Error).message;
    }
  };
  const cards = grouped(items).sort(cardOrder);
  const selected = workspaces.find((w) => w.id === route.workspaceId) ?? null;
  const inProject = selected ? cards.filter(([i]) => i.workspaceId === selected.id) : cards;
  const filters = filterCounts(inProject);
  // 选的类别在这个项目里没有了（处理完了、换了项目）就看全部
  const filter = filters.find(([f]) => f === route.filter)?.[0] ?? null;
  const shown = filter ? inProject.filter(([i]) => filterOf(i) === filter) : inProject;
  const names = new Map(workspaces.map((w) => [w.id, w.name]));
  const rows = workspaces
    .map((w) => ({ w, counts: countCards(cards.filter(([i]) => i.workspaceId === w.id)) }))
    .sort((a, b) => dirOrder(a.counts, b.counts));
  // 换项目时筛选跟着走
  const dir = projectDir(
    { id: null, name: '全部项目', href: attentionLink(undefined, filter ?? undefined), badges: badges(countCards(cards)) },
    rows.map(({ w, counts }) => workspaceRow(w, attentionLink(w.id, filter ?? undefined), badges(counts), !counts.wait && !counts.notices)),
    selected?.id ?? null,
    refresh,
  );
  const list = h('ul', { class: 'attention-list' }, ...shown.map(([item, group]) => card(item, act, group, selected ? null : names.get(item.workspaceId) ?? null)));
  if (route.focus === 'unconfirmed') requestAnimationFrame(() => {
    const first = list.querySelector('[data-kind="unconfirmed_run"]');
    if (first) revealAndFlash(first);
  });
  const chip = (f: AttentionFilter | null, label: string, n: number) =>
    h('a', { class: 'chip', role: 'button', href: attentionLink(selected?.id, f ?? undefined), 'aria-pressed': String(f === filter), 'data-e2e': 'att-filter', 'data-filter': f ?? '' }, `${label} ${n}`);
  return h(
    'div',
    { class: 'att-page' },
    dir,
    h(
      'section',
      { class: 'att-main', 'aria-labelledby': 'attention-title' },
      h('header', { class: 'att-top' }, h('h2', { id: 'attention-title' }, '待我处理'), h('span', { class: 'hint' }, selected ? selected.name : '全部项目')),
      inProject.length > 0 ? h('nav', { class: 'chips att-filters', 'aria-label': '按类别筛选' }, chip(null, '全部', inProject.length), ...filters.map(([f, n]) => chip(f, FILTER_LABEL[f], n))) : null,
      error,
      restored ? restoreCard(restored, act) : null,
      oldRuns.length > 0 ? oldRunsPanel(oldRuns, act) : null,
      held.length > 0 ? heldPanel(held, act) : null,
      recovered.length > 0 ? recoveryPanel(recovered) : null,
      inProject.length === 0 ? emptyState(selected) : list,
    ),
  );
}

function emptyState(selected: WorkspaceRecord | null): HTMLElement {
  return h(
    'div',
    { class: 'att-empty' },
    h('p', {}, h('strong', {}, selected ? `「${selected.name}」没有要你处理的事` : '没有要你处理的事')),
    h('p', { class: 'hint' }, '审批、未达成和卡住的步骤、等你确认的计划、执行状态待确认都会出现在这里；免打扰期间也会先攒在这里。左边的项目目录会标出哪个项目有事。'),
  );
}

/** 数据换成了另一份（从备份恢复，P6-02）：没有自动接着做、没有补发的都写在这里，一直留到他点「知道了」、手机账号都确认过。 */
function restoreCard(notice: RestoreNotice, act: Act): HTMLElement {
  return h(
    'section',
    { class: 'panel review', 'data-e2e': 'restore-card', 'aria-label': '数据换成了另一份' },
    h('p', {}, h('strong', {}, '数据换成了另一份'), h('span', { class: 'hint' }, ` · ${time(notice.at)}`)),
    notice.accounts.length ? waitingAccounts(notice.accounts, act) : null,
    ...(notice.lines.length
      ? [
          h('ul', {}, ...notice.lines.map((line) => h('li', {}, line))),
          h('div', { class: 'actions' }, h('button', { type: 'button', 'data-e2e': 'restore-ack', onclick: act(() => call('restore.acknowledge', { seq: notice.seq })) }, '知道了')),
        ]
      : []),
  );
}

/** 这份数据里绑定着的手机账号：后来解绑过没有，这份数据不知道，先停用，等他说。 */
function waitingAccounts(accounts: readonly WaitingAccount[], act: Act): HTMLElement {
  return h(
    'div',
    { 'data-e2e': 'restore-accounts' },
    h('p', {}, h('strong', {}, '这几个手机账号先停用了，等你确认')),
    h('p', { class: 'hint' }, '这份数据里它们是绑定的，后来解绑过没有，这份数据不知道。确认之前，它们发来的话不处理，也不往那边发东西。'),
    ...accounts.map((a) =>
      h(
        'p',
        { class: 'waiting-account' },
        h('span', {}, `${CHANNEL_NAME[a.provider]} · ${a.displayName || '没有名字'}${a.told ? '，停用以后来过消息，没有处理' : ''}`),
        h('button', { type: 'button', class: 'danger', 'data-e2e': 'restore-unbind', onclick: act(() => call('channel.setAccountStatus', { accountId: a.id, expectedVersion: a.version, status: 'revoked' })) }, '解绑'),
      ),
    ),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', 'data-e2e': 'restore-keep', onclick: act(() => call('restore.keepAccounts', { accountIds: accounts.map((a) => a.id) })) }, '都还是我的，继续用')),
  );
}

/** 恢复数据以前从手机发的话，平台又投来一次：不知道做过没有，没有照做。手机的卡片上是同一个按钮，点了哪边都算。 */
function heldPanel(held: readonly HeldMessage[], act: Act): HTMLElement {
  const settle = (token: string, forward: boolean) => act(() => call('restore.settleHeld', { token, forward }));
  return h(
    'section',
    { class: 'panel review', 'data-e2e': 'held-card', 'aria-label': '恢复数据以前发的话' },
    h('p', {}, h('strong', {}, `${held.length} 句恢复数据以前从手机发的话，没有照做`)),
    h('p', { class: 'hint' }, '平台又投来了一次，不知道当时做过没有。还要做的，再交给协调助手。'),
    ...held.map((m) =>
      h(
        'div',
        { class: 'held', 'data-e2e': 'held-item' },
        h('p', {}, `「${m.text}」`, h('span', { class: 'hint' }, ` · ${CHANNEL_NAME[m.provider]} · ${time(m.at)}`)),
        h(
          'div',
          { class: 'actions' },
          h('button', { type: 'button', 'data-e2e': 'held-forward', onclick: settle(m.token, true) }, '再交给协调助手'),
          h('button', { type: 'button', 'data-e2e': 'held-drop', onclick: settle(m.token, false) }, '不用了'),
        ),
      ),
    ),
  );
}

const RECOVERY_LABEL: Record<RecoveryKind, string> = { run: '执行', queued: '排队', review: '审阅', merge: '合并', wake: '协调助手', notice: '通知', schedule: '调度', stop: '叫停', kickoff: '开工会' };

/** 这次启动时恢复了什么（P3 的计划节点、审阅、合并、唤醒）；单子任务的恢复仍在下面的条目里由你选。 */
function recoveryPanel(items: RecoveryItem[]): HTMLElement {
  return h(
    'details',
    { class: 'panel' },
    h('summary', {}, `本次启动自动恢复了 ${items.length} 项`),
    ...items.map((i) => h('p', { class: 'hint' }, `${time(i.at)} · ${RECOVERY_LABEL[i.kind]} · ${i.outcome}${i.detail ? `：${i.detail}` : ''}`)),
  );
}

/** 卡片头上的类别：交给你决定的步骤（AU-00 的未达成、卡住）写「等你决定」，和任务群里的说法一致。 */
function tagOf(item: AttentionItem, filter: AttentionFilter): string {
  if (filter === 'preflight') return FILTER_LABEL.preflight;
  return item.kind === 'review' && item.stuck ? '等你决定' : ATTENTION_LABEL[item.kind];
}

/** 不在卡上处理的去哪看：通知、计划和「需要你做」去对话，其余去任务页。 */
const GO_LABEL: Record<AttentionFilter, string> = {
  approval: '去任务页看',
  user_action: '去对话里看卡片',
  judgement: '去任务群判定',
  stuck: '去任务页处理',
  review: '去任务页验收',
  preflight: '去对话里看计划',
  plan: '去对话里确认',
  kickoff: '去任务页回答',
  unconfirmed: '去任务页确认',
  notice: '去对话里看',
};

/**
 * 一张卡：头上类别、标题（审批写它要做的事，其余写任务名）、时间；下面「项目 · 助手 · 任务或步骤」；
 * 正文和按钮按类别：审批用审批卡（v2.1）的内容和按钮；交给你决定的计划步骤用任务群「等你决定」卡的同一套按钮；
 * 开工预检查出问题的计划直接在卡上选；其余写原因，按钮去任务页或对话。
 */
function card(item: AttentionItem, act: Act, group: readonly ApprovalRecord[] = [], project: string | null = null): HTMLElement {
  const filter = filterOf(item);
  const target =
    item.kind === 'notice'
      ? chatLink({ taskId: item.taskId })
      : item.kind === 'plan'
        ? planLink(item)
        : item.kind === 'user_action' && item.sessionId
          ? chatLink({ sessionId: item.sessionId, action: item.itemId })
          : taskLink(item.taskId, item.runId, item.approval?.id);
  const open = async () => {
    if (!item.read) await call('attention.markRead', { itemKind: item.kind, itemId: item.itemId }).catch(() => {});
    navigate(target);
  };
  const approval = group.length > 1 ? null : (item.approval ?? null);
  const step = item.step;
  // 计划步骤的标题和任务名不同时才写；审批的标题是它要做的事，任务名写在这一行
  const where = [step?.roleName, approval || group.length > 1 ? item.title : null, step && step.title !== item.title ? step.title : null].filter((x): x is string => !!x);
  const decisions = step?.subtask.planId && (item.kind === 'blocked' || item.kind === 'review') ? nodeDecisions({ ...step, node: { title: step.title } }, act) : [];
  const preflight = filter === 'preflight' && item.plan ? preflightPanel({ id: item.itemId, version: item.plan.version }, item.plan.preflight, item.plan.canShare, null, act) : null;
  const body =
    group.length > 1
      ? [approvalGroupView(group, act)]
      : approval
        ? [approvalView(approval, act, { bare: true })]
        : [
            item.kind === 'plan' ? h('p', {}, planLine(item)) : item.reason ? h('div', { class: item.kind === 'notice' ? 'att-body' : 'why' }, reasonView(item.reason)) : null,
            preflight,
            decisions.length ? h('div', { class: 'actions' }, ...decisions) : null,
          ];
  // 卡上处理不了的（或开工预检之外还要看计划）给一个去处
  const go = approval || group.length > 1 || decisions.length ? null : h('div', { class: 'actions' }, h('button', { type: 'button', class: filter === 'plan' ? 'primary' : undefined, 'data-e2e': item.kind === 'plan' ? 'plan-go' : 'att-go', onclick: open }, item.kind === 'plan' && !item.plan?.sessionId ? '去任务页确认' : GO_LABEL[filter]));
  return h(
    'li',
    { class: `att-card ${item.read ? 'read' : 'unread'}${item.kind === 'notice' ? ' light' : ''}`, 'data-e2e': 'attention-item', 'data-kind': item.kind, 'data-filter': filter, 'data-read': String(item.read), 'data-ws': item.workspaceId },
    h(
      'button',
      { type: 'button', class: 'attention-item', onclick: open, title: '打开' },
      h('span', { class: `att-tag tag-${filter}` }, tagOf(item, filter)),
      h('span', { class: 'title' }, approval ? approval.summary : item.title),
      h('span', { class: 'meta hint' }, time(item.since), item.read ? '' : ' · 未读'),
      project || where.length ? h('span', { class: 'att-where hint' }, project ? h('span', { class: 'proj-tag' }, project) : null, [...(project ? [''] : []), ...where].join(' · ')) : null,
    ),
    ...body,
    go,
  );
}

/** 等你确认的计划：有发起对话的去那个对话，没有的去任务页。 */
const planLink = (item: AttentionItem) => (item.plan?.sessionId ? chatLink({ sessionId: item.plan.sessionId }) : taskLink(item.taskId));

/** 「计划第 2 版 · 3 步 · 协调助手在对话「P4 开发」里提的」 */
function planLine(item: AttentionItem): string {
  const p = item.plan;
  if (!p) return '';
  return [`计划第 ${p.revision} 版`, `${p.steps} 步`, p.conversation ? `协调助手在对话「${p.conversation}」里提的` : '协调助手提的'].join(' · ');
}
