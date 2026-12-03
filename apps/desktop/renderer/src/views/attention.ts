import type { ApprovalRecord, AttentionItem, RecoveryItem, RecoveryKind, WorkspaceRecord } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';
import { ATTENTION_LABEL, time } from '../format.js';
import { attentionLink, chatLink, navigate, taskLink } from '../router.js';
import { revealAndFlash } from '../scroll-anchor.js';
import { approvalGroupView, approvalView, type Act } from './approval-card.js';
import { countCards, dirOrder, grouped, type DirCounts } from './attention-counts.js';
import { projectDir, workspaceRow } from './project-dir.js';
import { headline } from '../shared-reason-text.js';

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
 * 「待我处理」（AU-18）：左边项目目录（全部项目、每个项目等你几件 / 卡住几件，通知另写），右边是选中项目的卡片：
 * 审批、阻塞和交给你决定的步骤、执行状态待确认、等你确认的计划、协调助手的通知，按时间排序。
 * 点开只记已读、不移除；处理完（审批决定、继续或结束、恢复、计划确认或退回）后由业务状态让条目消失。
 * focus = unconfirmed：从顶上「有执行器断线」那条点进来，滚到第一条执行状态待确认并闪一下。
 */
export async function attentionView(route: { workspaceId: string | undefined; focus?: string | undefined }, refresh: () => void): Promise<HTMLElement> {
  const [items, recovered, workspaces] = await Promise.all([call('attention.list', {}), call('recovery.report', {}).catch(() => [] as RecoveryItem[]), call('workspace.list', {})]);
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
  const cards = grouped(items);
  const selected = workspaces.find((w) => w.id === route.workspaceId) ?? null;
  const shown = selected ? cards.filter(([i]) => i.workspaceId === selected.id) : cards;
  const names = new Map(workspaces.map((w) => [w.id, w.name]));
  const rows = workspaces
    .map((w) => ({ w, counts: countCards(cards.filter(([i]) => i.workspaceId === w.id)) }))
    .sort((a, b) => dirOrder(a.counts, b.counts));
  const dir = projectDir(
    { id: null, name: '全部项目', href: attentionLink(), badges: badges(countCards(cards)) },
    rows.map(({ w, counts }) => workspaceRow(w, attentionLink(w.id), badges(counts), !counts.wait && !counts.notices)),
    selected?.id ?? null,
    refresh,
  );
  const list = h('ul', { class: 'attention-list' }, ...shown.map(([item, group]) => row(item, act, group, selected ? null : names.get(item.workspaceId) ?? null)));
  if (route.focus === 'unconfirmed') requestAnimationFrame(() => {
    const first = list.querySelector('[data-kind="unconfirmed_run"]');
    if (first) revealAndFlash(first);
  });
  return h(
    'div',
    { class: 'att-page' },
    dir,
    h(
      'section',
      { class: 'att-main', 'aria-labelledby': 'attention-title' },
      h('header', { class: 'att-top' }, h('h2', { id: 'attention-title' }, `待我处理（${shown.length}）`), h('span', { class: 'hint' }, selected ? selected.name : '全部项目')),
      error,
      recovered.length > 0 ? recoveryPanel(recovered) : null,
      shown.length === 0 ? emptyState(selected) : list,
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

const RECOVERY_LABEL: Record<RecoveryKind, string> = { run: '执行', queued: '排队', review: '审阅', merge: '合并', wake: '协调助手', notice: '通知', schedule: '调度', stop: '叫停' };

/** 这次启动时恢复了什么（P3 的计划节点、审阅、合并、唤醒）；单子任务的恢复仍在下面的条目里由你选。 */
function recoveryPanel(items: RecoveryItem[]): HTMLElement {
  return h(
    'details',
    { class: 'panel' },
    h('summary', {}, `本次启动自动恢复了 ${items.length} 项`),
    ...items.map((i) => h('p', { class: 'hint' }, `${time(i.at)} · ${RECOVERY_LABEL[i.kind]} · ${i.outcome}${i.detail ? `：${i.detail}` : ''}`)),
  );
}

function row(item: AttentionItem, act: Act, group: readonly ApprovalRecord[] = [], project: string | null = null): HTMLElement {
  const target = item.kind === 'notice' ? chatLink({ taskId: item.taskId }) : item.kind === 'plan' ? planLink(item) : taskLink(item.taskId, item.runId, item.approval?.id);
  const open = async () => {
    if (!item.read) await call('attention.markRead', { itemKind: item.kind, itemId: item.itemId }).catch(() => {});
    // 协调助手的通知、等你确认的计划在对话页看；其余打开对应任务（和那次 Run）
    navigate(target);
  };
  const reason = item.kind === 'plan' ? planLine(item) : item.reason ? headline(item.reason) : null;
  return h(
    'li',
    { class: item.read ? 'read' : 'unread', 'data-e2e': 'attention-item', 'data-kind': item.kind, 'data-read': String(item.read), 'data-ws': item.workspaceId },
    h(
      'button',
      { type: 'button', class: 'attention-item', onclick: open },
      // 交给你决定的步骤（AU-00 的未达成、卡住）写「等你决定」，和任务群里的说法一致
      h('span', { class: `kind kind-${item.kind}` }, item.kind === 'review' && item.stuck ? '等你决定' : ATTENTION_LABEL[item.kind]),
      h('span', { class: 'title' }, item.title),
      reason ? h('span', { class: 'reason' }, reason) : null,
      project ? h('span', { class: 'proj-tag' }, project) : null,
      h('span', { class: 'meta' }, time(item.since), item.read ? '' : ' · 未读'),
    ),
    // 审批直接在这里处理：P3 计划任务的详情页以前没有审批卡片，点进去找不到按钮（0.3.1 实测）
    group.length > 1 ? approvalGroupView(group, act) : item.approval ? approvalView(item.approval, act) : null,
    // 计划不在这里确认：确认要看得到步骤和检查命令，那些在对话的计划卡上
    item.kind === 'plan' ? h('p', { class: 'att-actions' }, h('button', { type: 'button', class: 'primary', 'data-e2e': 'plan-go', onclick: open }, item.plan?.sessionId ? '去对话里确认' : '去任务页确认')) : null,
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
