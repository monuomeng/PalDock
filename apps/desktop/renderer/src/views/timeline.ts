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
};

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
        h('li', {}, h('strong', {}, title.get(s.nodeKey) ?? s.nodeKey), `：${s.owner}负责`, s.waitingOn ? `，在等${s.waitingOn}` : '', `。下一步：${s.next}`),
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
          // 还在等的审批：跳到下面节点里的审批卡，在那里直接处理
          e.ref && e.kind === 'request' && waiting.has(e.ref)
            ? h('a', { href: '#', class: 'ref', onclick: (ev: Event) => jump(ev, `approval-${e.ref}`) }, `#${e.ref} 去处理`)
            : e.ref?.startsWith('appr')
              ? h('span', { class: 'hint ref' }, `#${e.ref}`)
              : null,
        ),
      ),
    ),
  );
}

function lines(text: string): (string | HTMLElement)[] {
  const [first, ...rest] = text.split('\n');
  return rest.length === 0 ? [first ?? ''] : [first ?? '', h('details', {}, h('summary', {}, '说明'), ...rest.map((l) => h('p', {}, l)))];
}

function jump(event: Event, id: string): void {
  event.preventDefault();
  const el = document.getElementById(id);
  el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el?.classList.add('flash');
  setTimeout(() => el?.classList.remove('flash'), 1500);
}
