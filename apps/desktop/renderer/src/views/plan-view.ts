import type { PlanDetail, PlanNodeView, PlanPreflightRecord, PlanRecord } from '@paldock/contracts';
import { call } from '../api.js';
import { autoCode, h, scrollTable } from '../dom.js';
import { APPROVAL_LABEL, CHECK_LABEL, PLAN_LABEL, PREFLIGHT_PROBLEM, RUN_LABEL, SHARED_OVERRIDE, VIA_LABEL, bindingText, isUnmetClosed, nodeLabel, statusClass, outsideWritesText, duration, agentText, executorText, runNoText, time, keepSig } from '../format.js';
import { approvalOutcomeText } from '../shared-approval-content.js';
import { taskLink } from '../router.js';
import { approvalView, type Act } from './approval-card.js';
import { orderByDeps as orderSteps } from '../shared-plan-order.js';
import { addsText, OLD_REVIEWER_PLAN, REDO_REVIEWER_NOTE } from '../shared-role-adds.js';
import { headline } from '../shared-reason-text.js';
import { reasonView } from './reason.js';

export type { Act } from './approval-card.js';

/** 自动确认的计划：确认时没有经过任何一端（decidedVia 为空），且排定过自动确认。 */
/** 确认后会加上的助手（AU-22）：你撤掉过的写成提醒色。 */
export const addsNote = (adds: PlanDetail['adds']) => {
  const text = addsText(adds);
  return text ? h('p', { class: `hint${adds.some((a) => a.removedByYou) ? ' warning' : ''}`, 'data-e2e': 'plan-adds' }, text) : null;
};
/** 老计划里有审阅助手当执行者的步骤（现在不允许）：这一版不能确认。 */
export const hasReviewerNode = (nodes: readonly PlanNodeView[]): boolean => nodes.some((n) => n.node.role === 'reviewer');

/** 上面那种计划：写清怎么办，给「退回重出」（带一句话的退回，会唤醒协调助手出新一版）。 */
export function reviewerRedo(plan: PlanRecord, act: Act): HTMLElement {
  return h(
    'p',
    { class: 'warning', 'data-e2e': 'plan-reviewer-node' },
    `${OLD_REVIEWER_PLAN}。`,
    h('button', { type: 'button', 'data-e2e': 'plan-redo', onclick: act(() => call('plan.reject', { planId: plan.id, expectedVersion: plan.version, note: REDO_REVIEWER_NOTE })) }, '退回重出'),
  );
}
const isAutoConfirmed = (plan: PlanRecord) => plan.status === 'confirmed' && plan.decidedVia === null && plan.autoConfirmAt !== null;

/** 简单计划排定了自动确认：显示时间和「撤回」（撤回后留在待确认，等你确认）。 */
function autoConfirmView(plan: PlanRecord, act: Act): HTMLElement | null {
  if (!plan.autoConfirmAt) return null;
  return h(
    'p',
    { class: 'hint' },
    `简单计划（只有 1 步、不带检查命令）：${time(plan.autoConfirmAt)} 自动确认。`,
    h('button', { type: 'button', onclick: act(() => call('plan.withdrawAuto', { planId: plan.id, expectedVersion: plan.version })) }, '撤回自动确认'),
  );
}

/** 开工预检（AU-00）你做过的选择：选了什么、在哪一端选的。 */
function preflightChoiceLine(preflight: PlanPreflightRecord | null): HTMLElement | null {
  if (!preflight?.choice) return null;
  const what = preflight.choice === 'shared' ? '这个任务改用共享当前分支' : '不需要这些文件，照常开工';
  return h('p', { class: 'hint' }, `开工预检：你选了「${what}」${preflight.chosenVia ? `（${VIA_LABEL[preflight.chosenVia] ?? preflight.chosenVia}）` : ''}。`);
}

/** 计划待确认时的开工预检：还在查；查出问题等你选（问题和选项都在这张计划卡片上，「放弃」就是下面的「退回」）。 */
export function preflightPanel(plan: Pick<PlanRecord, 'id' | 'version'>, preflight: PlanPreflightRecord | null, canShare: boolean, note: HTMLTextAreaElement | null, act: Act): HTMLElement | null {
  if (!preflight || preflight.choice) return preflightChoiceLine(preflight);
  if (preflight.status === 'pending') return h('p', { class: 'hint' }, '正在做开工预检：看提到的文件在独立工作目录里拿不拿得到……');
  if (preflight.status !== 'issues') return null;
  // 照常开工 / 改用共享也会确认计划：下面写的意见一起交给协调助手
  const choose = (action: 'recheck' | 'ignore' | 'shared') =>
    act(() => {
      const text = action === 'recheck' || !note ? '' : note.value.trim();
      return call('plan.preflight', { planId: plan.id, expectedVersion: plan.version, action, ...(text ? { note: text } : {}) });
    });
  return h(
    'section',
    { class: 'panel warning', 'aria-label': '开工预检', 'data-e2e': 'preflight' },
    h('p', {}, h('strong', {}, '开工前要你选：'), '这个任务用独立工作目录（只有已提交的内容），下面这些提到的文件在工作目录里没有或是旧的。'),
    h('ul', {}, ...preflight.issues.map((i) => h('li', {}, h('code', {}, i.path), `：${PREFLIGHT_PROBLEM[i.problem]}`))),
    h(
      'div',
      { class: 'actions' },
      h('button', { type: 'button', class: 'primary', 'data-action': 'preflight-recheck', onclick: choose('recheck') }, '提交后重新检查'),
      h('button', { type: 'button', 'data-action': 'preflight-ignore', onclick: choose('ignore') }, '不需要这些文件，照常开工'),
      canShare ? h('button', { type: 'button', 'data-action': 'preflight-shared', onclick: choose('shared') }, '这个任务改用共享当前分支') : null,
    ),
    // 待我处理的卡片上没有意见框和「退回」：退回在对话的计划卡上
    h('p', { class: 'hint' }, `${canShare ? '改用共享当前分支：只对这个任务，助手会直接在你的项目目录里改文件，确认后不能再改回。' : ''}${note ? '不想做就点下面的「退回」。' : '不想做就到对话里把这一版计划退回。'}`),
  );
}

/**
 * 一版计划：节点、依赖、状态，待确认时的确认 / 退回（可带意见）、简单计划的自动确认与撤回。
 * 任务详情页和对话页的计划卡片共用；对话页（inChat）不在卡片里改节点，给「在任务页修改」的链接。
 * 任务群右栏（inGroup，AU-02 b 段）不放等你决定的按钮和待批的审批：它们作为卡片在发言流里。
 */
/** 「交给助手看看」那一轮提的计划（审 477e50d）：他回「好的」只拿到一句回执，这里写明要在卡片上点确认（和单聊卡片同一句）。 */
export const handOverNote = (fromHandOver: true | undefined) =>
  fromHandOver ? h('p', { class: 'hint warning', 'data-e2e': 'plan-handover' }, '这份计划是助手看了外面来的资料以后提的，只能在计划卡片上点确认，回话确认不算。') : null;

export function planView({ plan, nodes, actions: allowed, confirmedRevision, preflight, canShare, sharedOverride, adds, fromHandOver }: PlanDetail, act: Act, options: { inChat?: boolean; inGroup?: boolean } = {}): HTMLElement {
  const waitingChoice = preflight?.status === 'issues' && !preflight.choice;
  const oldReviewer = hasReviewerNode(nodes);
  const noteId = `plan-note-${plan.id}`;
  const note = h('textarea', { id: noteId, rows: 2, 'data-keep': `plan-${plan.id}`, placeholder: '可选：给协调助手的意见（确认或退回都会交给它）' }) as HTMLTextAreaElement;
  const running = confirmedRevision !== null && confirmedRevision !== plan.revision;
  const decide = allowed.confirm
    ? h(
        'section',
        { class: 'panel review', 'aria-label': '计划待确认' },
        h(
          'p',
          {},
          h('strong', {}, '计划待确认：'),
          running
            ? `正在执行的是第 ${confirmedRevision} 版。确认这一版后，没变的步骤沿用原结论，改了的步骤（和它后面要等它的）重新执行，删掉的步骤取消。`
            : '确认后按下面的步骤开始派工；不用等别的步骤的先开始。确认前可以改每一步的执行器和检查命令，或删掉某一步。',
        ),
        h('p', { class: 'hint' }, '检查命令以你的账户权限运行、可以联网；确认计划即确认这些命令。'),
        preflightPanel(plan, preflight, canShare, note, act),
        autoConfirmView(plan, act),
        oldReviewer ? reviewerRedo(plan, act) : null,
        h('label', { for: noteId }, '意见'),
        note,
        h(
          'div',
          { class: 'actions' },
          waitingChoice || oldReviewer
            ? null
            : h(
                'button',
                {
                  type: 'button',
                  class: 'primary',
                  'data-action': 'plan-confirm',
                  onclick: act(() => {
                    const text = note.value.trim();
                    return call('plan.confirm', { planId: plan.id, expectedVersion: plan.version, ...(text ? { note: text } : {}) });
                  }),
                },
                '确认计划',
              ),
          h(
            'button',
            {
              type: 'button',
              onclick: act(() => {
                const text = note.value.trim();
                return call('plan.reject', { planId: plan.id, expectedVersion: plan.version, ...(text ? { note: text } : {}) });
              }),
            },
            '退回',
          ),
          options.inChat ? h('a', { href: taskLink(plan.taskId) }, '在任务页修改') : null,
        ),
      )
    : null;
  const titles = new Map(nodes.map((n) => [n.node.key, n.node.title]));
  const order = orderByDeps(nodes);
  const stepNo = new Map(order.map(({ view }, i) => [view.node.key, i + 1]));
  // 等哪一步：表里写标题，没有写「—」；任务群的计划面板和对话里的计划卡每步一块，写「要等第 N 步」，没有依赖就不写
  const deps = (node: PlanNodeView['node']) =>
    options.inGroup || options.inChat
      ? node.dependsOn.length ? `要等第 ${node.dependsOn.map((k) => stepNo.get(k) ?? k).join('、')} 步` : ''
      : node.dependsOn.map((k) => titles.get(k) ?? k).join('、') || '—';
  return h(
    'section',
    { class: 'plan', 'aria-label': '计划' },
    h('h3', {}, `计划第 ${plan.revision} 版 · `, h('span', { class: `status plan-${plan.status}` }, PLAN_LABEL[plan.status])),
    plan.decisionNote ? h('p', { class: 'hint' }, `说明：${plan.decisionNote}`) : null,
    plan.decidedVia && plan.decidedVia !== 'desktop' ? h('p', { class: 'hint' }, `${VIA_LABEL[plan.decidedVia] ?? plan.decidedVia}${plan.status === 'rejected' ? '退回' : '确认'}`) : null,
    isAutoConfirmed(plan) ? h('p', { class: 'hint' }, `简单计划，已自动确认（${time(plan.decidedAt)}）`) : null,
    sharedOverride ? h('p', { class: 'hint warning' }, SHARED_OVERRIDE) : null,
    addsNote(adds),
    handOverNote(fromHandOver),
    allowed.confirm ? null : preflightChoiceLine(preflight),
    decide,
    scrollTable(
      h(
        'table',
        { class: 'tasks plan-nodes' },
        h('thead', {}, h('tr', {}, h('th', {}, '步骤'), h('th', {}, '谁做'), h('th', {}, '等哪一步'), h('th', {}, '状态'), h('th', {}, ''))),
        h('tbody', {}, ...order.flatMap(({ view, depth }) => [nodeRow(view, deps, act, depth, allowed.edit && !options.inChat ? plan : null, options.inGroup), runsRow(view, act, options.inGroup)])),
      ),
    ),
  );
}

/** 按依赖缩进：根节点在前，每个节点排在它最后一个依赖之后，缩进层数是最长依赖链的长度。 */
export function orderByDeps(nodes: PlanNodeView[]): { view: PlanNodeView; depth: number }[] {
  return orderSteps(nodes, (n) => n.node).map(({ item, depth }) => ({ view: item, depth }));
}

/** 节点的各次 Run：工作 / 审阅、执行器、状态、用时、检查结果。 */
function runsRow({ node, runs }: PlanNodeView, act: Act, inGroup = false): HTMLElement {
  // 等待审批的那次 Run：直接显示审批内容和「允许一次 / 拒绝」，不用再找别的页面（任务群里审批卡在发言流里）
  const pending = inGroup ? [] : runs.flatMap((r) => r.approvals.filter((a) => a.status === 'pending'));
  return h(
    'tr',
    { class: 'node-runs' },
    h(
      'td',
      { colspan: 5 },
      ...pending.map((a) => approvalView(a, act)),
      runs.length === 0
        ? null
        : h(
            'details',
            {},
            h('summary', {}, `「${node.title}」的执行记录（${runs.length} 次）`),
            // 每次执行一块，团队动态里的「派单 / 批准 / 停止 / 交付」点过来就落在这里（P4-16）
            ...runs.map(({ run, result, approvals, binding, folded }) =>
              h(
                'div',
                { class: 'plan-run', id: `plan-run-${run.id}` },
                h(
                  'p',
                  { class: 'hint' },
                  `${runNoText(run)}${run.purpose === 'kickoff' || run.purpose === 'reply' ? '' : ` · ${run.purpose === 'review' ? '审阅' : '工作'}`} · ${executorText(run.runtime, run.model)} · `,
                  h('span', { class: `status status-${run.status}` }, RUN_LABEL[run.status]),
                  ` · ${time(run.startedAt)} · 用时 ${duration(run.startedAt, run.endedAt)}`,
                  result ? ` · 检查 ${CHECK_LABEL[result.checkStatus]}` : '',
                  run.failureReason ? ` · ${headline(run.failureReason)}` : '',
                ),
                // 这次执行绑定在哪份代码上（P4-20）
                bindingText(binding) ? h('p', { class: 'hint binding' }, `在哪干活：${bindingText(binding)}`) : null,
                result ? h('p', { class: 'hint' }, `交付：${result.diffStat ? result.diffStat.split('\n')[0] : '没有文件改动'}${result.commitSha ? ` · 提交 ${result.commitSha.slice(0, 10)}` : ''}`) : null,
                ...outsideWritesText(result?.outsideWrites, binding).map((l) => h('p', { class: l.warn ? 'warning' : 'hint' }, l.text)),
                // 较早的一次只带概要（任务详情只带最近 20 次的全部内容）
                folded ? h('p', { class: 'hint' }, '较早的一次：审批记录和输出在执行记录里点开看。') : null,
                approvals.length === 0
                  ? null
                  : h(
                      'ul',
                      { class: 'plan-run-approvals' },
                      ...approvals.map((a) =>
                        h(
                          'li',
                          { id: `plan-approval-${a.id}` },
                          `#${a.id} · `,
                          ...autoCode(a.summary),
                          ` · ${APPROVAL_LABEL[a.status]}${approvalOutcomeText(a) ? `，${approvalOutcomeText(a)}` : ''}${a.decidedAt ? ` · ${time(a.decidedAt)}` : ''}${a.decisionNote ? ` · 依据：${a.decisionNote}` : ''}`,
                        ),
                      ),
                    ),
              ),
            ),
          ),
    ),
  );
}

/** 确认前修改：执行器、检查命令（可执行文件 + 每行一个参数）、删节点。 */
function editControls(view: PlanNodeView, plan: PlanDetail['plan'], act: Act): HTMLElement[] {
  const { node } = view;
  const edit = (change: Parameters<typeof call<'plan.editNode'>>[1]['edit']) => act(() => call('plan.editNode', { planId: plan.id, expectedVersion: plan.version, edit: change }));
  const executor = h(
    'select',
    { 'aria-label': `${node.title} 的执行器` },
    h('option', { value: '', selected: node.executor === null }, `按助手设置（${executorText(view.executor)}）`),
    ...(['codex', 'claude'] as const).map((e) => h('option', { value: e, selected: node.executor === e }, executorText(e))),
  ) as HTMLSelectElement;
  executor.addEventListener('change', () => void edit({ kind: 'executor', nodeKey: node.key, executor: (executor.value || null) as 'codex' | 'claude' | null })());
  // 写了一半时事件重画不丢；键里带现在存着的命令，存好了就按存好的显示
  const keep = `plan-check-${plan.id}-${node.key}-${keepSig(JSON.stringify(node.checkCommand ?? null))}`;
  const exe = h('input', { type: 'text', 'data-keep': `${keep}-exe`, value: node.checkCommand?.executable ?? '', placeholder: '检查命令，例如 pnpm', 'aria-label': `${node.title} 的检查命令` }) as HTMLInputElement;
  const args = h('textarea', { rows: 2, 'data-keep': `${keep}-args`, placeholder: '参数，每行一个', 'aria-label': `${node.title} 的检查命令参数` }, (node.checkCommand?.args ?? []).join('\n')) as HTMLTextAreaElement;
  const saveCheck = () => {
    const executable = exe.value.trim();
    return edit({ kind: 'check', nodeKey: node.key, check: executable ? { executable, args: args.value.split(/\r?\n/).filter((l) => l !== '') } : null })();
  };
  return [
    h('div', {}, executor),
    h('div', {}, exe, args, h('button', { type: 'button', onclick: () => void saveCheck() }, '保存检查命令')),
    h('button', { type: 'button', class: 'danger', onclick: edit({ kind: 'remove', nodeKey: node.key }) }, '删掉这一步'),
  ];
}

/** 点了「退回」、还没发出去的步骤：理由框开着，写了一半的字留着（事件重绘不丢）。 */
const reworking = new Map<string, string>();

/** 「退回」默认只是一个按钮，点了才展开理由框（和计划卡的「改一下」同一种做法）；理由必填，发出去就退回重做。 */
function reworkControl(subtaskId: string, title: string, send: (note: string) => Promise<void>, act: Act): HTMLElement {
  const box = h('span', { class: 'rework' });
  const draw = (): void => {
    const draft = reworking.get(subtaskId);
    if (draft === undefined) {
      box.replaceChildren(h('button', { type: 'button', 'data-e2e': 'rework', onclick: () => (reworking.set(subtaskId, ''), draw(), box.querySelector('input')?.focus()) }, '退回'));
      return;
    }
    const input = h('input', { type: 'text', 'data-keep': `rework-${subtaskId}`, placeholder: '退回理由（交给助手照着重做）', 'aria-label': `${title} 的退回理由` }) as HTMLInputElement;
    input.value = draft;
    input.addEventListener('input', () => reworking.set(subtaskId, input.value));
    const go = act(async () => {
      await send(input.value.trim());
      reworking.delete(subtaskId);
    });
    box.replaceChildren(
      input,
      h('button', { type: 'button', 'data-e2e': 'rework-send', onclick: () => void (input.value.trim() ? go() : input.focus()) }, '退回重做'),
      h('button', { type: 'button', onclick: () => (reworking.delete(subtaskId), draw()) }, '算了'),
    );
  };
  draw();
  return box;
}

/**
 * 交给你的这一步能做的决定：通过 / 退回（带理由），合并失败时交回重做 / 重试合并，放弃这一步，重新开始。
 * 计划表、任务群发言流里「等你决定」的卡片和待我处理的卡片共用（AU-02 b 段、AU-18）。
 * 结论是未达成时不把放行做成最顺手的一下（P4-08 没过验收就是失败被放行）：接受写「接受并关闭」、不做实心；
 * 有「重新开始」时它是实心的主按钮，没有就不放主按钮。
 * 停在半路、会话还在的，主按钮是「继续」；审阅没做成的，主按钮是「再审一次」，放行写「不审了，直接通过」、不做实心（0.6.0-p6.2）。
 */
export function nodeDecisions(view: Pick<PlanNodeView, 'subtask' | 'actions' | 'merge'> & { node: { title: string } }, act: Act): HTMLElement[] {
  const { node, subtask, actions: allowed, merge } = view;
  if (!subtask || !allowed) return [];
  const unmet = subtask.outcome === 'unmet';
  const decide = (decision: 'accept' | 'rework', note?: string) => call('review.decide', { subtaskId: subtask.id, expectedVersion: subtask.version, decision, ...(note ? { note } : {}) });
  // 合进集成分支失败（冲突或集成检查没过）：交回开发助手在集成分支最新提交上重做，或你自己改好后重试合并
  const mergeFailed = allowed.review && merge && (merge.phase === 'conflict' || merge.phase === 'check_failed');
  // 停在半路、会话还在的（退出 PalDock、额度用完）：接着原来的会话做，比从头来顺手
  const resume = allowed.resume
    ? h('button', { type: 'button', class: 'primary', 'data-e2e': 'resume', title: '接着原来的会话做，已经改的都在', onclick: act(() => call('run.recover', { subtaskId: subtask.id, expectedVersion: subtask.version, action: 'resume' })) }, '继续')
    : null;
  const restart = allowed.restart
    ? h('button', { type: 'button', title: '开一个新会话，这一步从头做', class: unmet && !resume ? 'primary' : undefined, 'data-e2e': 'restart', onclick: act(() => call('run.recover', { subtaskId: subtask.id, expectedVersion: subtask.version, action: 'restart' })) }, '重新开始')
    : null;
  // 审阅那一轮没做成（额度、报错、退出）：没人审过，「通过」不是最顺手的一下；再审用同一次交付，做完的不重做
  const again = allowed.reviewAgain
    ? h('button', { type: 'button', class: 'primary', 'data-e2e': 'review-again', title: '用同一次交付重新审，这一步做完的不重做', onclick: act(() => call('run.recover', { subtaskId: subtask.id, expectedVersion: subtask.version, action: 'review' })) }, '再审一次')
    : null;
  const review = mergeFailed
    ? [
        h('button', { type: 'button', class: 'primary', onclick: act(() => call('merge.redo', { subtaskId: subtask.id, expectedVersion: subtask.version })) }, '交回开发助手重做'),
        h('button', { type: 'button', onclick: act(() => decide('accept')) }, '我已处理，重试合并'),
        h('div', { class: 'hint' }, `这一步的工作目录：${subtask.worktreePath ?? '—'}`),
      ]
    : allowed.review
      ? [
          h('button', { type: 'button', class: unmet || again ? undefined : 'primary', 'data-e2e': 'accept', onclick: act(() => decide('accept')) }, unmet ? '接受并关闭' : again ? '不审了，直接通过' : '通过'),
          reworkControl(subtask.id, node.title, async (note) => void (await decide('rework', note)), act),
        ]
      : [];
  // 交给你的节点也可以放弃（AU-00）：按失败处理，下游随之阻塞
  const abandon = allowed.abandon && subtask.status === 'review' ? h('button', { type: 'button', class: 'danger', onclick: act(() => call('run.recover', { subtaskId: subtask.id, expectedVersion: subtask.version, action: 'abandon' })) }, '放弃这一步') : null;
  // 未达成时「重新开始」排最前（主按钮）
  return [...(unmet && restart ? [restart] : []), ...(resume ? [resume] : []), ...(again ? [again] : []), ...review, ...(abandon ? [abandon] : []), ...(!unmet && restart ? [restart] : [])];
}

/** 节点的一行：目标、路径、检查命令、依赖、状态与闸门（检查结果、越界文件、审阅结论），以及人工通过 / 退回 / 重新开始（任务群里在发言流，不在这里）。 */
function nodeRow(view: PlanNodeView, depsOf: (node: PlanNodeView['node']) => string, act: Act, depth: number, editable: PlanDetail['plan'] | null, inGroup = false): HTMLElement {
  const { node, subtask, gate, merge } = view;
  const status = h('span', { class: subtask ? statusClass(subtask.status, isUnmetClosed(subtask)) : undefined, 'data-e2e': 'node-status' }, subtask ? nodeLabel(subtask) : '未开始');
  return h(
    'tr',
    { id: `plan-node-${node.key}`, 'data-e2e': 'plan-node', 'data-node-key': node.key },
    h(
      'td',
      // 缩进层数交给样式表（CSP 不允许 style 属性），超过 4 层按 4 层
      { class: 'grow', 'data-depth': Math.min(depth, 4) },
      depth > 0 ? h('span', { class: 'hint', 'aria-hidden': 'true' }, '└ ') : null,
      h('strong', {}, node.title),
      h('div', { class: 'hint' }, node.goal),
      node.paths.length ? h('div', { class: 'hint' }, `路径：${node.paths.join('，')}`) : null,
      node.checkCommand ? h('div', { class: 'hint' }, `检查：${[node.checkCommand.executable, ...node.checkCommand.args].join(' ')}`) : null,
    ),
    h('td', { class: 'mid' }, view.roleName, h('div', { class: 'hint' }, `派工用 ${agentText(view.executor, view.model)}${node.executor ? '（这一步单独指定）' : ''}`), view.gaps?.length ? h('div', { class: 'hint gaps' }, `注意：${view.gaps.join('；')}`) : null, ...(editable ? editControls(view, editable, act) : [])),
    h('td', { class: 'mid' }, depsOf(node)),
    h(
      'td',
      { class: 'mid node-status' },
      status,
      subtask?.statusReason ? h('div', { class: 'hint' }, reasonView(subtask.statusReason)) : null,
      gate ? gateView(gate) : null,
      merge?.phase === 'done' && merge.candidateSha ? h('div', { class: 'hint' }, `已合进集成分支：${merge.candidateSha.slice(0, 10)}`) : null,
      requirementReviewView(view, act),
    ),
    h('td', {}, ...(inGroup ? [] : nodeDecisions(view, act))),
  );
}

/** 要求更正后的复核（决定 86）：待复核或判过仍有效的说明，和「重新核对」（你点的不受自动上限）。 */
function requirementReviewView({ requirementReview: review, subtask }: PlanNodeView, act: Act): HTMLElement | null {
  if (!review || !subtask) return null;
  const recheck = review.canRecheck
    ? h('button', { type: 'button', 'data-e2e': 'requirement-recheck', onclick: act(() => call('requirement.recheck', { subtaskId: subtask.id, expectedVersion: subtask.version })) }, '重新核对')
    : null;
  return h('div', { class: review.marked ? 'hint warn' : 'hint', 'data-e2e': 'node-requirement-review' }, review.text, recheck ? ' ' : null, recheck);
}

/** 最近一次交付的闸门：提交、检查、越界文件，以及审阅助手和你的结论。 */
function gateView({ result, reviews }: NonNullable<PlanNodeView['gate']>): HTMLElement {
  return h(
    'div',
    { class: 'hint gate' },
    result?.commitSha ? h('div', {}, `提交 ${result.commitSha.slice(0, 10)} · 检查 `, h('span', { class: `check check-${result.checkStatus}` }, CHECK_LABEL[result.checkStatus])) : null,
    result?.outOfScope?.length ? h('div', { class: 'error' }, `越出交付范围：${result.outOfScope.join('，')}`) : null,
    ...reviews.map((r) =>
      h('div', { class: `review-note review-${r.decision}` }, `${r.reviewerRunId ? '审阅助手' : '你'}${r.decision === 'accept' ? '通过' : '退回'}`, r.note ? `：${r.note}` : ''),
    ),
  );
}
