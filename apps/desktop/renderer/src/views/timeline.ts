import type { PlanDetail, TimelineEntry } from '@paldock/contracts';
import { h } from '../dom.js';
import { time } from '../format.js';

const KIND_LABEL: Record<TimelineEntry['kind'], string> = {
  dispatch: '派单',
  request: '申请',
  decision: '决定',
  auto: '放行',
  delivery: '交付',
  review: '审阅',
  stop: '停止',
  ask: '请示',
  reply: '回复',
};

const DELIVERY_LABEL = { not_delivered: '还没问到你', waiting_you: '等你回答', failed: '外发失败' } as const;

/**
 * 团队动态（P4-16）：先列每个节点现在谁负责、在等谁、下一步；再按时间列「谁 → 谁：做了什么」。
 * 申请和决定带审批编号，点一下跳到下面节点执行记录里的那张审批卡。
 */
export function timelineView(plan: PlanDetail): HTMLElement | null {
  const timeline = plan.timeline;
  if (!timeline || timeline.entries.length === 0) return null;
  const title = new Map(plan.nodes.map((n) => [n.node.key, n.node.title]));
  const waiting = new Set(plan.nodes.flatMap((n) => n.runs.flatMap((r) => r.approvals.filter((a) => a.status === 'pending').map((a) => a.id))));
  return h(
    'section',
    { class: 'panel timeline', 'aria-label': '团队动态' },
    h('h3', {}, '团队动态'),
    h(
      'ul',
      { class: 'timeline-states' },
      ...timeline.states.map((s) =>
        h(
          'li',
          { class: s.delivery ? `delivery-${s.delivery}` : undefined },
          h('strong', {}, title.get(s.nodeKey) ?? s.nodeKey),
          `：${s.owner}负责`,
          s.waitingOn ? `，在等${s.waitingOn}` : '',
          s.delivery ? h('span', { class: 'badge' }, DELIVERY_LABEL[s.delivery]) : null,
          `。下一步：${s.next}`,
        ),
      ),
    ),
    h(
      'ol',
      { class: 'timeline-entries' },
      ...timeline.entries.map((e) =>
        h(
          'li',
          { class: `timeline-${e.kind}`, id: e.ref && (e.kind === 'request' || e.kind === 'dispatch') ? `timeline-${e.ref}` : undefined },
          h('span', { class: 'hint' }, `${time(e.at)} · ${KIND_LABEL[e.kind]} · ${title.get(e.nodeKey) ?? e.nodeKey}`),
          h('p', {}, h('strong', {}, e.to ? `${e.from} → ${e.to}` : e.from), '：', ...lines(e.text)),
          link(e, waiting),
        ),
      ),
    ),
  );
}

/**
 * 每条记录都能点到对应的东西：还在等的审批跳到审批卡（直接处理）；申请和决定跳到那次执行里的审批记录；
 * 派单跳到节点；放行、交付、审阅、停止跳到那次执行。
 */
function link(e: TimelineEntry, waiting: ReadonlySet<string>): HTMLElement | null {
  const approval = e.ref && (e.kind === 'request' || e.kind === 'decision') && e.ref.startsWith('appr') ? e.ref : null;
  if (approval && e.kind === 'request' && waiting.has(approval)) return h('a', { href: '#', class: 'ref', onclick: (ev: Event) => jump(ev, `approval-${approval}`) }, `#${approval} 去处理`);
  const [target, label] = approval
    ? [`plan-approval-${approval}`, `#${approval}`]
    : e.kind === 'dispatch'
      ? [`plan-node-${e.nodeKey}`, '看节点']
      : e.runId
        ? [`plan-run-${e.runId}`, '看这次执行']
        : [null, null];
  return target ? h('a', { href: '#', class: 'ref', onclick: (ev: Event) => jump(ev, target) }, label) : null;
}

function lines(text: string): (string | HTMLElement)[] {
  const [first, ...rest] = text.split('\n');
  return rest.length === 0 ? [first ?? ''] : [first ?? '', h('details', {}, h('summary', {}, '详情'), ...rest.map((l) => h('p', {}, l)))];
}

function jump(event: Event, id: string): void {
  event.preventDefault();
  const el = document.getElementById(id);
  // 目标在收起的执行记录里：先展开
  for (let p = el?.parentElement; p; p = p.parentElement) if (p instanceof HTMLDetailsElement) p.open = true;
  el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el?.classList.add('flash');
  setTimeout(() => el?.classList.remove('flash'), 1500);
}
