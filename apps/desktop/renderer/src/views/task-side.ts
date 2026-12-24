import type { KeyNode, LaunchSegmentKind, MemberProfile, PlanDetail, RunDetail, TaskDetail, TaskMemberView } from '@paldock/contracts';
import { call } from '../api.js';
import { codeBlock, h, type Child } from '../dom.js';
import { executorText, nodeLabel, runNoText, PLAN_LABEL, RUN_LABEL, streamTime, time } from '../format.js';
import { chatLink, navigate, taskLink } from '../router.js';
import { atBottom, revealAndFlash } from '../scroll-anchor.js';
import { orderByDeps, planView, type Act } from './plan-view.js';
import { avatar } from './task-group.js';

/**
 * 任务页右栏（AU-02 c 段，稿 v2.1）：成员（点了资料面板盖住右栏）、计划第几版几步和每步状态（点了宽的计划面板）、
 * 运行记录 = 关键节点时间线（从早到晚，最新的在最下面；点一行就地展开要紧的几项，中间聊天跳到当时那一句并闪一下）。
 * 打开了哪个面板、展开了哪一行记在模块里：事件重绘不收起；这些开关只重画右栏和面板，不重取任务。
 * 宽的执行记录跟着地址（?run=），能直接链接过来。
 */
interface SideState {
  taskId: string;
  plan: boolean;
  /** 资料面板开着的成员。 */
  profile: string | null;
  /** 展开的关键节点（rowKey，重绘后列表变长也找得到）。 */
  open: string | null;
}
let state: SideState = { taskId: '', plan: false, profile: null, open: null };
/** 上次取到的成员资料；fresh = 这次整页重绘以后取的，开关重画时不再取。 */
let profileCache: { memberId: string; profile: MemberProfile; fresh: boolean } | null = null;
/** 上次整页重绘拿到的数据：开关只用它重画右栏。 */
let last: { detail: TaskDetail; act: Act; parts: SideParts } | null = null;
/** 正在取资料的成员：取到前的重画不再发第二次。 */
let loadingProfile: string | null = null;

export interface SideParts {
  /** 宽的执行记录（?run=）：这一步的各次执行，看的那次和最新一次展开。 */
  runView: (run: RunDetail, open: boolean) => HTMLElement;
  /** 单个任务的分支、工作目录、检查命令；集成分支和「待合并」这些说明。 */
  facts: Child[];
  focusRunId: string | undefined;
}

export function groupSide(detail: TaskDetail, act: Act, parts: SideParts): { side: HTMLElement; overlay: HTMLElement | null } {
  if (state.taskId !== detail.task.id) {
    state = { taskId: detail.task.id, plan: false, profile: null, open: null };
    profileCache = null;
  }
  if (profileCache) profileCache.fresh = false;
  last = { detail, act, parts };
  return build(detail, act, parts);
}

/** 开关：只换右栏和面板。 */
function redraw(): void {
  const old = document.querySelector('.tg-side');
  if (!last || !old) return;
  const { side, overlay } = build(last.detail, last.act, last.parts);
  if (old.nextElementSibling?.classList.contains('tg-panel')) old.nextElementSibling.remove();
  old.replaceWith(side);
  if (overlay) side.after(overlay);
}

function build(detail: TaskDetail, act: Act, parts: SideParts): { side: HTMLElement; overlay: HTMLElement | null } {
  const { task } = detail;
  const members = detail.members ?? detail.plan?.members ?? [];
  // 运行记录自己滚动：打开时停在最新一条（最下面）；重绘时本来在底部的跟到底部，往上翻着的留在原处
  const old = document.querySelector<HTMLElement>(`.tg-side[data-task="${CSS.escape(task.id)}"] .r-runs`);
  const keep = old && !atBottom(old) ? old.scrollTop : null;
  const side = h(
    'aside',
    { class: 'tg-side', 'data-task': task.id, 'aria-label': '成员、计划和运行记录' },
    ...parts.facts,
    membersView(members),
    detail.plan ? planSummary(detail.plan) : null,
    keyNodesView(detail),
    state.profile ? profilePanel(task.id, members, state.profile) : null,
  );
  requestAnimationFrame(() => {
    const runs = side.querySelector<HTMLElement>('.r-runs');
    if (runs) runs.scrollTop = keep ?? runs.scrollHeight;
    side.querySelector('.tl.open')?.scrollIntoView({ block: 'nearest' });
  });
  const overlay = parts.focusRunId ? runPanel(detail, parts) : state.plan && detail.plan ? planPanel(detail.plan, act) : null;
  return { side, overlay };
}

function membersView(members: readonly TaskMemberView[]): HTMLElement {
  return h(
    'section',
    { class: 'r-sec', 'aria-label': '成员' },
    h('h3', {}, `成员 ${members.length}`),
    members.length === 0
      ? h('p', { class: 'hint' }, '开工后这里列出成员和各自在做什么。')
      : h(
          'ul',
          { class: 'r-list r-members' },
          ...members.map((m) =>
            h(
              'li',
              {},
              h(
                'button',
                {
                  type: 'button',
                  class: `r-member${state.profile === m.id ? ' sel' : ''}`,
                  'data-member': m.id,
                  onclick: () => {
                    state.profile = state.profile === m.id ? null : m.id;
                    redraw();
                  },
                },
                avatar(m.name),
                h('span', { class: 'r-member-text' }, h('b', {}, m.name), h('span', { class: `mstatus ms-${m.status}` }, m.statusText)),
              ),
            ),
          ),
        ),
  );
}

/** 计划摘要：第几版几步、每步一行（谁做 · 状态短词）；点了打开宽的计划面板。 */
function planSummary(view: PlanDetail): HTMLElement {
  const steps = orderByDeps(view.nodes).map(({ view: n }, i) =>
    h(
      'li',
      { class: 'r-step', 'data-e2e': 'plan-node', 'data-node-key': n.node.key },
      h('span', { class: 'num' }, String(i + 1)),
      h(
        'span',
        { class: 'r-step-text' },
        h('span', { class: 'r-step-title' }, n.node.title),
        h(
          'span',
          { class: 'hint' },
          `${n.roleName} · `,
          n.asking || n.judging
            ? h('span', { 'data-e2e': 'node-status', class: 'warn' }, '等你')
            : h('span', { 'data-e2e': 'node-status', class: n.subtask?.gateStage === 'human' ? 'warn' : '' }, n.standing?.text ?? (n.subtask ? nodeLabel(n.subtask) : '没开始')),
        ),
        // 等你做事（E1）：直接到对话里那张卡片（不展开计划面板）
        n.asking
          ? h('a', { class: 'r-step-ask', 'data-e2e': 'node-ask', href: chatLink({ sessionId: n.asking.sessionId, action: n.asking.actionId }), onclick: (e: Event) => e.stopPropagation() }, `需要你做：${n.asking.title}`)
          : null,
        // 等你判定群里的 @（AU-10）：原因写在步骤下面，判定按钮在任务群那条 @ 上
        n.judging && !n.asking ? h('span', { class: 'r-step-ask', 'data-e2e': 'node-judging' }, n.judging.text) : null,
        // 要求更正后按旧要求验收的（决定 86）：说明和「重新核对」在计划面板里
        n.requirementReview?.marked ? h('span', { class: 'r-step-ask', 'data-e2e': 'node-requirement-review' }, '要求已变化，待复核') : null,
      ),
    ),
  );
  // 整块都能点（稿上是这样）；里面有列表，用 role=button 而不是 <button>
  const toggle = () => showPlan(!state.plan);
  return h(
    'div',
    {
      role: 'button',
      tabindex: '0',
      class: `r-sec r-plan${state.plan ? ' sel' : ''}`,
      'aria-expanded': String(state.plan),
      'data-action': 'open-plan',
      onclick: toggle,
      onkeydown: (e: Event) => {
        if (!(e instanceof KeyboardEvent) || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        toggle();
      },
    },
    h('span', { class: 'r-head' }, h('b', {}, planTitle(view)), h('span', { class: 'hint' }, state.plan ? '收起 ›' : '点开看每一步 ›')),
    h('ol', { class: 'r-steps' }, ...steps),
  );
}

/** 运行记录：关键节点，最新的在最下面并稍微突出；打开时停在最新一条。 */
function keyNodesView(detail: TaskDetail): HTMLElement {
  const nodes = detail.keyNodes ?? [];
  const last = nodes.length - 1;
  const list = h(
    'ol',
    { class: 'r-list r-runs' },
    ...nodes.map((n, i) => {
      const key = rowKey(n);
      const open = state.open === key;
      return h(
        'li',
        { class: `tl${open ? ' open' : ''}${i === last ? ' latest' : ''}`, 'data-e2e': 'key-node' },
        h(
          'button',
          {
            type: 'button',
            class: 'tl-row',
            'aria-expanded': String(open),
            onclick: () => {
              state.open = open ? null : key;
              redraw();
              if (!open) requestAnimationFrame(() => jumpTo(n));
            },
          },
          avatar(n.who.name),
          h('span', { class: 'tl-line' }, h('b', {}, n.who.name), ' ', h('span', { class: n.tone === 'decide' ? 'warn' : '' }, n.text), n.why ? h('span', { class: 'hint' }, `：${n.why}`) : null),
          h('span', { class: 'hint tl-at', title: time(n.at) }, streamTime(n.at)),
        ),
        open ? nodeDetail(detail, n) : null,
      );
    }),
  );
  return h(
    'section',
    { class: 'r-sec r-runs-sec', 'aria-label': '运行记录' },
    h('h3', {}, '运行记录'),
    nodes.length === 0 ? h('p', { class: 'hint' }, '验收依据、计划、每一步开始和结束、审批和你的决定会按时间列在这里。') : list,
  );
}

/** 一行就地展开：只放要紧的几项；一步结束的给「看完整记录」，要求的给「看全文」，计划的给「看计划详情」。 */
const rowKey = (n: KeyNode) => `${n.kind}|${n.runId ?? ''}|${n.approvalId ?? ''}|${n.at}|${n.text}`;
const planTitle = (view: PlanDetail) => `计划第 ${view.plan.revision} 版 · ${view.nodes.length} 步 · ${PLAN_LABEL[view.plan.status]}`;

function nodeDetail(detail: TaskDetail, n: KeyNode): HTMLElement {
  const run = n.runId ? runsOf(detail).find((r) => r.run.id === n.runId) : undefined;
  const items: Child[] = [];
  const dt = (label: string, value: Child) => items.push(h('dt', {}, label), h('dd', {}, value));
  if (run) {
    dt('执行器和模型', executorText(run.run.runtime, run.run.model));
    dt('状态', `${RUN_LABEL[run.run.status]} · ${time(run.run.startedAt)}${run.run.endedAt ? ` → ${time(run.run.endedAt)}` : ''}`);
    if (run.result?.diffStat) dt('改了哪些文件', codeBlock(run.result.diffStat, { maxLines: 6 }));
    if (run.run.failureReason) dt('原因', run.run.failureReason);
  }
  const approval = n.approvalId ? run?.approvals.find((a) => a.id === n.approvalId) : undefined;
  if (approval?.detail) dt('命令', codeBlock(approval.detail, { maxLines: 6 }));
  const more =
    n.kind === 'requirement'
      ? h('button', { type: 'button', class: 'small-btn', onclick: () => document.querySelector<HTMLButtonElement>('[data-action="requirement-open"]')?.click() }, '看全文')
      : n.kind === 'plan' && detail.plan
        ? h('button', { type: 'button', class: 'small-btn', onclick: () => showPlan(true) }, '看计划详情')
        : run
          ? h('a', { class: 'small-btn', href: taskLink(detail.task.id, run.run.id), 'data-action': 'open-run' }, '看完整记录')
          : null;
  return h('div', { class: 'tl-detail' }, items.length ? h('dl', { class: 'run-detail' }, ...items) : null, more);
}

/** 中间聊天跳到当时那一句：审批有自己的卡；别的找这个时刻以前的最后一句。 */
function jumpTo(n: KeyNode): void {
  const stream = document.querySelector('.tg-stream');
  if (!stream) return;
  const card = n.approvalId ? document.getElementById(`approval-${n.approvalId}`)?.closest<HTMLElement>('[data-at]') : null;
  const items = [...stream.querySelectorAll<HTMLElement>(':scope > [data-at]')];
  const target = card ?? items.filter((el) => (el.dataset.at ?? '') <= n.at).at(-1) ?? items[0];
  if (target) revealAndFlash(target);
}

function runsOf(detail: TaskDetail): RunDetail[] {
  return detail.plan ? detail.plan.nodes.flatMap((n) => n.runs) : detail.runs;
}

/** 宽的计划面板：盖住任务列表和中间栏，内容是原来的计划表（每一步谁做、目标、状态、原因和你的结论）。 */
function planPanel(view: PlanDetail, act: Act): HTMLElement {
  return widePanel(planTitle(view), () => showPlan(false), planView(view, act, { inGroup: true }));
}

/** 开关计划面板；执行记录面板开着（地址里有 ?run=）时先关掉它，后点的那个显示出来。 */
function showPlan(on: boolean): void {
  state.plan = on;
  if (on && last?.parts.focusRunId) navigate(taskLink(state.taskId));
  else redraw();
}

/** 宽的执行记录：这一步的各次执行（新的在上），看的那次和最新一次展开。 */
function runPanel(detail: TaskDetail, parts: SideParts): HTMLElement | null {
  const has = (runs: RunDetail[]) => runs.some((r) => r.run.id === parts.focusRunId);
  const node = detail.plan?.nodes.find((n) => has(n.runs));
  const runs = node ? node.runs : detail.runs;
  if (!has(runs)) return null;
  const latest = runs.at(-1)?.run.id;
  const title = node ? `${node.node.title} · 执行记录 ${runs.length} 次` : `执行记录 ${runs.length} 次`;
  return widePanel(title, () => navigate(taskLink(detail.task.id)), ...[...runs].reverse().map((r) => parts.runView(r, r.run.id === parts.focusRunId || r.run.id === latest)));
}

function widePanel(title: string, close: () => void, ...body: Child[]): HTMLElement {
  const panel = h(
    'section',
    { class: 'tg-panel', role: 'dialog', 'aria-label': title },
    h('div', { class: 'tg-panel-head' }, h('b', {}, title), h('button', { type: 'button', class: 'icon-button', 'aria-label': '关闭', 'data-action': 'close-panel', onclick: close }, '×')),
    h('div', { class: 'tg-panel-body' }, ...body),
  );
  panel.addEventListener('keydown', (e) => e.key === 'Escape' && close());
  return panel;
}

/** 成员资料面板：盖住右栏。内容按需取（只走桌面）：打开或整页重绘后取一次，开关重画用上次的；取到前写「正在读取」。 */
function profilePanel(taskId: string, members: readonly TaskMemberView[], memberId: string): HTMLElement {
  const member = members.find((m) => m.id === memberId);
  const cached = profileCache?.memberId === memberId ? profileCache : null;
  const body = h('div', { class: 'p-body' }, ...(cached ? profileBody(cached.profile, taskId) : [h('p', { class: 'hint' }, '正在读取……')]));
  if (!cached?.fresh && loadingProfile !== memberId) {
    loadingProfile = memberId;
    // 取到后换当时页面上的那块（期间可能重画过）；换了人或关了面板就丢掉
    const current = () => (state.taskId === taskId && state.profile === memberId ? document.querySelector('.tg-side .profile .p-body') : null);
    call('member.profile', { taskId, memberId })
      .then((profile) => {
        profileCache = { memberId, profile, fresh: true };
        current()?.replaceWith(h('div', { class: 'p-body' }, ...profileBody(profile, taskId)));
      })
      .catch((e: Error) => current()?.replaceChildren(h('p', { class: 'error' }, e.message)))
      .finally(() => {
        if (loadingProfile === memberId) loadingProfile = null;
      });
  }
  return h(
    'section',
    { class: 'profile', role: 'dialog', 'aria-label': `${member?.name ?? '成员'}的资料` },
    h(
      'div',
      { class: 'p-head' },
      avatar(member?.name ?? '?'),
      h('span', { class: 'r-member-text' }, h('b', {}, member?.name ?? '成员'), member ? h('span', { class: 'mstatus' }, member.statusText) : null),
      h('button', { type: 'button', class: 'icon-button', 'aria-label': '关闭', 'data-action': 'close-profile', onclick: () => ((state.profile = null), redraw()) }, '×'),
    ),
    body,
  );
}

const PURPOSE: Record<string, string> = { work: '干活', review: '审阅' };
const SEGMENT: Record<LaunchSegmentKind, string> = { wake: '这次为什么开工', role: '角色说明', background: '项目背景', task: '任务说明', brief: '派工说明', grant: '权限', handoff: '交接', sent: '实际发出的全文' };

function profileBody(p: MemberProfile, taskId: string): Child[] {
  const kv: Child[] = [];
  const row = (label: string, value: Child) => kv.push(h('dt', {}, label), h('dd', {}, value));
  const item = <T>(i: { value: T } | { missing: string }, show: (v: T) => Child): Child => ('value' in i ? show(i.value) : h('span', { class: 'hint' }, i.missing));
  row('在这个任务里', p.member.duty || '—');
  row('在做什么', p.work);
  row('这一轮实际用的执行器', item(p.runtime, (r) => `${executorText(r.runtime, r.modelConfigured)}${r.modelReported ? `（实际：${r.modelReported}）` : ''}`));
  row('在哪里干活', item(p.workplace, (w) => [w.cwd ?? '—', w.branch ? ` · 分支 ${w.branch}` : ''].join('')));
  row('按哪版要求', item(p.requirementVersion, (v) => (v === null ? '这一轮没有任务要求' : `验收依据 v${v}`)));
  row('交给谁', p.deliversTo.length ? p.deliversTo.map((d) => `${d.name}（${d.why}）`).join('；') : '—');
  const permissions = 'value' in p.permissions ? p.permissions.value.lines : [];
  return [
    p.note ? h('p', { class: 'hint' }, p.note) : null,
    p.run ? h('p', { class: 'hint' }, `看的是：${runNoText(p.run)}${PURPOSE[p.run.purpose] ?? ''} · ${RUN_LABEL[p.run.status]} · ${time(p.run.startedAt)}`) : null,
    h('dl', { class: 'p-kv' }, ...kv),
    permissions.length ? h('div', { class: 'p-sec' }, h('span', { class: 'sec-label' }, '能做什么'), h('ul', {}, ...permissions.map((l) => h('li', {}, l)))) : null,
    'value' in p.segments
      ? h(
          'details',
          { class: 'p-sec' },
          h('summary', {}, '它拿到的说明'),
          ...p.segments.value.flatMap((s) =>
            s.body === null
              ? [h('p', { class: 'hint' }, `${SEGMENT[s.kind]}：${s.note ?? '这一轮没有下发'}`)]
              : [codeBlock(s.body, { label: SEGMENT[s.kind], maxLines: 8 }), ...(s.note ? [h('p', { class: 'hint' }, s.note)] : [])],
          ),
        )
      : h('p', { class: 'hint' }, `它拿到的说明：${p.segments.missing}`),
    p.run ? h('a', { class: 'small-btn', href: taskLink(taskId, p.run.id) }, '看这次的完整记录') : null,
  ];
}
