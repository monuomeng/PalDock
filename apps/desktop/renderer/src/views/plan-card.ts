import type { PlanDetail } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';
import { streamTime, time } from '../format.js';
import { taskLink } from '../router.js';
import { addsNote, handOverNote, hasReviewerNode, orderByDeps, reviewerRedo, type Act } from './plan-view.js';

/** 点了「改一下」、还没发出去的计划：意见框开着，写了一半的字留着（事件重绘不丢）。 */
const editing = new Map<string, string>();
/** 点了「不做了」、等你再确认一次的计划。 */
const quitting = new Set<string>();

/**
 * 对话里等你确认的计划（AU-17，稿 a3）：一张轻卡。标题行写等你确认、第几版、几步、任务名；下面每一步一行「谁 + 做什么」，
 * 要等别的步骤的写在行尾。按钮「确认，开工」「改一下」（点了才出意见框，发出去就是退回给协调助手）「不做了」（草稿任务才有，
 * 再确认一次后取消任务）；已经在跑的任务提新一版时第三个按钮是「不换，按第 N 版继续」。
 * 有检查命令时写明「确认计划也就确认了这 N 条检查命令」，能展开看原文：你确认的是什么，在点确认的地方就看得到。
 * 开工预检有问题、要你选的计划不用这张卡，仍是完整的计划卡（chat.ts）。
 */
export function chatPlanCard(detail: PlanDetail, title: string, act: Act): HTMLElement {
  const { plan, nodes, confirmedRevision } = detail;
  const running = confirmedRevision !== null && confirmedRevision !== plan.revision ? confirmedRevision : null;
  const order = orderByDeps(nodes);
  const stepNo = new Map(order.map(({ view }, i) => [view.node.key, i + 1]));
  const checks = order.filter(({ view }) => view.node.checkCommand).map(({ view }) => ({ no: stepNo.get(view.node.key)!, title: view.node.title, command: [view.node.checkCommand!.executable, ...view.node.checkCommand!.args].join(' ') }));
  const steps = h(
    'ol',
    { class: 'plan-list' },
    ...order.map(({ view }) =>
      h(
        'li',
        {},
        h('strong', {}, view.roleName),
        h('span', { class: 'plan-step' }, view.node.title),
        view.node.dependsOn.length ? h('span', { class: 'hint plan-dep' }, `要等第 ${view.node.dependsOn.map((k) => stepNo.get(k) ?? k).join('、')} 步`) : null,
      ),
    ),
  );
  const safety = checks.length
    ? h(
        'details',
        { class: 'plan-checks', 'data-e2e': 'plan-checks' },
        h('summary', {}, `确认计划也就确认了这 ${checks.length} 条检查命令（以你的账户权限运行、可以联网）`),
        h('ul', {}, ...checks.map((c) => h('li', {}, `第 ${c.no} 步「${c.title}」：`, h('code', {}, c.command)))),
      )
    : null;
  const auto = plan.autoConfirmAt
    ? h(
        'p',
        { class: 'hint' },
        `简单计划：${time(plan.autoConfirmAt)} 自动确认。`,
        h('button', { type: 'button', onclick: act(() => call('plan.withdrawAuto', { planId: plan.id, expectedVersion: plan.version })) }, '撤回自动确认'),
      )
    : null;
  return h(
    'section',
    { class: 's-card plan plan-light message message-plan', 'aria-label': '等你确认的计划', 'data-e2e': 'plan-light' },
    h(
      'div',
      { class: 's-card-head' },
      h('span', { class: 'pill waiting' }, '等你确认'),
      h('strong', {}, `计划第 ${plan.revision} 版 · ${nodes.length} 步`),
      title ? h('span', { class: 'hint plan-task' }, title) : null,
      h('span', { class: 'hint time' }, streamTime(plan.createdAt)),
    ),
    running !== null ? h('p', { class: 'hint' }, `正在执行的是第 ${running} 版。换成这一版后，没变的步骤沿用原结论，改了的步骤重新执行，删掉的步骤取消。`) : null,
    steps,
    addsNote(detail.adds),
    handOverNote(detail.fromHandOver),
    readOnlyNote(detail, act),
    hasReviewerNode(nodes) ? reviewerRedo(plan, act) : null,
    safety,
    auto,
    decideRow(detail, running, act),
    h('p', { class: 'hint' }, '也可以直接在下面的输入框里说要改哪一步，协调助手会提新一版。', h('a', { href: taskLink(plan.taskId), class: 'plan-edit-link' }, '在任务页修改')),
  );
}

/** 退回时交给协调助手的话：只读的事它自己在对话里查（2026-12-04 Willem 选「协调助手自己查」）。 */
export const ASK_DIRECTLY = '这份计划不会改任何文件，不用派给助手：请你在这个对话里直接查，查完把结论告诉我。';

/** 计划里没有一个步骤会改文件：提示可以让协调助手直接查，给一个按钮（就是带上面这句话的退回）。 */
function readOnlyNote({ plan, readOnlyPlan }: PlanDetail, act: Act): HTMLElement | null {
  if (!readOnlyPlan) return null;
  return h(
    'p',
    { class: 'hint', 'data-e2e': 'plan-readonly' },
    '这份计划不会改任何文件，可以直接让协调助手在对话里查，不用派工、开会和验收。不会自动开始。',
    h('button', { type: 'button', 'data-e2e': 'plan-ask-directly', onclick: act(() => call('plan.reject', { planId: plan.id, expectedVersion: plan.version, note: ASK_DIRECTLY })) }, '改成直接查'),
  );
}

/** 按钮一行，加上点了「改一下」后的意见框、点了「不做了」后的再确认。 */
function decideRow({ plan, nodes }: PlanDetail, running: number | null, act: Act): HTMLElement {
  const row = h('div', { class: 'plan-decide' });
  const draw = () => row.replaceChildren(...parts());
  const parts = (): HTMLElement[] => {
    if (quitting.has(plan.id)) {
      return [
        h('p', { class: 'warning' }, '不做这个任务了？任务会取消，这一版计划一起退回。'),
        h(
          'div',
          { class: 'actions' },
          h('button', { type: 'button', class: 'danger', 'data-e2e': 'plan-quit-confirm', onclick: act(() => (quitting.delete(plan.id), call('task.cancel', { taskId: plan.taskId }))) }, '确定不做了'),
          h('button', { type: 'button', onclick: () => (quitting.delete(plan.id), draw()) }, '算了'),
        ),
      ];
    }
    const draft = editing.get(plan.id);
    const note = draft === undefined ? null : (h('textarea', { rows: 3, 'data-keep': `plan-edit-${plan.id}`, placeholder: '说说要改哪里，会交给协调助手改出新一版', 'aria-label': '要改哪里' }, draft) as HTMLTextAreaElement);
    note?.addEventListener('input', () => editing.set(plan.id, note.value));
    const confirm = h('button', { type: 'button', class: 'primary', 'data-action': 'plan-confirm', onclick: act(() => call('plan.confirm', { planId: plan.id, expectedVersion: plan.version })) }, running !== null ? '确认，换成这一版' : '确认，开工');
    if (note) {
      const send = act(async () => {
        const text = note.value.trim();
        await call('plan.reject', { planId: plan.id, expectedVersion: plan.version, ...(text ? { note: text } : {}) });
        editing.delete(plan.id);
      });
      return [note, h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', 'data-e2e': 'plan-edit-send', onclick: send }, '发给协调助手'), h('button', { type: 'button', onclick: () => (editing.delete(plan.id), draw()) }, '算了'))];
    }
    const third =
      running !== null
        ? h('button', { type: 'button', onclick: act(() => call('plan.reject', { planId: plan.id, expectedVersion: plan.version })) }, `不换，按第 ${running} 版继续`)
        : h('button', { type: 'button', 'data-e2e': 'plan-quit', onclick: () => (quitting.add(plan.id), draw()) }, '不做了');
    // 老计划里有审阅助手当执行者的步骤：不能确认，上面给了「退回重出」
    return [h('div', { class: 'actions' }, hasReviewerNode(nodes) ? null : confirm, h('button', { type: 'button', 'data-e2e': 'plan-edit', onclick: () => (editing.set(plan.id, ''), draw(), row.querySelector('textarea')?.focus()) }, '改一下'), third)];
  };
  draw();
  return row;
}
