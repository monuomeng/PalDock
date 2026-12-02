import type { ApprovalRecord, PlanDetail, PlanNodeView, RunDetail, SubtaskRecord, TaskDetail, TaskRecord } from '@paldock/contracts';
import { call } from '../api.js';
import { codeBlock, h, mark, maskSecrets, richBlocks, type Child } from '../dom.js';
import { APPROVAL_LABEL, CHECK_LABEL, RISK_LABEL, RUN_LABEL, SUBTASK_LABEL, bindingText, isUnmetClosed, outsideWritesText, checkCommandText, duration, time, taskLabel, statusClass, waitingText } from '../format.js';
import { liveText } from '../live-output.js';
import { approvalView } from './approval-card.js';
import { planView, type Act } from './plan-view.js';
import { singleTimelineView, timelineView } from './timeline.js';
import { reasonView } from './reason.js';
import { continueLink, navigate, taskLink } from '../router.js';


/**
 * 任务详情：目标与 worktree、按时间列出的各次 Run（执行器、原生会话、状态、用时）、
 * 当前 Run 的流式输出、审批卡片、证据，以及取消 / 继续 / 结束 / 恢复 / 基于此任务继续操作。
 */
export async function taskDetailView(taskId: string, focusRunId: string | undefined, refresh: () => void): Promise<RenderedDetail> {
  const detail = await call('task.get', { taskId });
  const error = h('p', { class: 'error', role: 'alert' });
  const act: Act = (action) => async () => {
    error.textContent = '';
    try {
      await action();
    } catch (e) {
      error.textContent = (e as Error).message;
    }
    refresh();
  };
  const { task, subtask, workspace } = detail;
  if (!subtask) return planTaskView(detail, error, act);
  const focus = focusRunId ?? detail.runs.at(-1)?.run.id;

  const element = h(
    'article',
    { class: 'task-detail', 'aria-labelledby': 'task-title' },
    h('h2', { id: 'task-title' }, task.title),
    h(
      'dl',
      { class: 'facts' },
      ...fact('状态', h('span', { class: `status status-${subtask.status}`, 'data-e2e': 'task-status' }, SUBTASK_LABEL[subtask.status])),
      ...fact('项目', workspace.rootPath),
      ...fact('分支', subtask.branch ?? '（尚未创建）'),
      ...fact('worktree', subtask.worktreePath ?? '（尚未创建）'),
      ...fact('检查命令', checkCommandText(task)),
      ...(task.continuedFromTaskId ? fact('接续自', h('a', { href: taskLink(task.continuedFromTaskId) }, '上一个任务')) : []),
      ...(subtask.reworkCount > 0 ? fact('继续次数', subtask.reworkCount) : []),
    ),
    h('details', {}, h('summary', {}, '目标'), h('pre', { class: 'goal' }, task.goal)),
    requirementView(detail),
    stopBanner(detail),
    error,
    actions(detail, subtask, act),
    singleTimelineView(detail),
    h('h3', {}, `执行记录（${detail.runs.length} 次）`),
    ...[...detail.runs].reverse().map((run) => runView(run, run.run.id === focus, act)),
  );
  return { element, ids: scopeOf(detail, subtask) };
}

const REQUIREMENT_SOURCE = { message: '对话里你说的话', task_form: '建任务时填写', none: '没有找到你的原话，按任务目标验收' } as const;

/** 验收依据（AU-00）：审阅和测试对照的就是这段；最多保留 8000 字，超出的截断并在末尾写明。 */
function requirementView({ requirement }: TaskDetail): HTMLElement | null {
  if (!requirement) return null;
  return h(
    'details',
    {},
    h('summary', {}, `验收依据 v${requirement.version}（${REQUIREMENT_SOURCE[requirement.source]}）`),
    h('pre', { class: 'goal' }, requirement.body),
    h('p', { class: 'hint' }, '审阅和测试以这段为准；子任务目标只是执行说明。最多保留 8000 字，超出的截断并在末尾写明。'),
  );
}

/**
 * 按计划拆分的任务：计划节点、依赖和各节点状态；计划待确认时可以确认或退回，确认后逐个验收待命中的节点。
 * 只列节点，不画图；各节点的执行记录随 P3-08。
 */
function planTaskView(detail: TaskDetail, error: HTMLElement, act: Act): RenderedDetail {
  const { task, workspace, plan } = detail;
  const cancel = detail.actions.cancel
    ? h('div', { class: 'actions' }, h('button', { type: 'button', class: 'danger', onclick: act(() => call('task.cancel', { taskId: task.id })) }, '取消任务'))
    : null;
  const element = h(
    'article',
    { class: 'task-detail', 'aria-labelledby': 'task-title' },
    h('h2', { id: 'task-title' }, task.title),
    h(
      'dl',
      { class: 'facts' },
      ...fact('状态', planTaskStatus(task.status, plan?.nodes.flatMap((n) => (n.subtask ? [n.subtask] : [])) ?? [])),
      ...fact('项目', workspace.rootPath),
      ...(task.integrationBranch ? fact('集成分支', task.integrationBranch) : []),
      ...(task.integrationWorktree ? fact('集成 worktree', task.integrationWorktree) : []),
    ),
    h('details', {}, h('summary', {}, '目标'), h('pre', { class: 'goal' }, task.goal)),
    requirementView(detail),
    stopBanner(detail),
    error,
    // 全部节点通过：合进你自己的分支由你用 git 做，PalDock 不碰它
    // 当前工作区方式：没有集成分支，改动就在你的工作区里，提交由你在对话里指挥
    task.status === 'succeeded' && !task.integrationBranch && plan
      ? h('section', { class: 'panel review', 'aria-label': '改动在你的工作区里' }, h('p', {}, h('strong', {}, '改动在你的工作区里，还没提交：'), '在 IDE 里看 diff；要提交、推送时在对话里告诉协调助手。'))
      : null,
    task.status === 'succeeded' && task.integrationBranch
      ? h(
          'section',
          { class: 'panel review', 'aria-label': '待合并' },
          h('p', {}, h('strong', {}, '待合并：'), `全部子任务已合进集成分支 ${task.integrationBranch}。请用 git 把它合进你自己的分支（PalDock 不推送、不改你的分支）。`),
        )
      : null,
    plan ? timelineView(plan) : null,
    plan ? planView(plan, act) : null,
    cancel,
  );
  // 节点的 Run 也算：叫停后的退出核实（run.exit_checked）要刷新「正在停止 / 待核实」
  // 节点的执行和审批都算：审批结果回来（approval.outcome，聚合是审批本身）时跟着重画
  const ids = new Set([task.id, ...(plan ? [plan.plan.id, ...plan.nodes.flatMap((n) => (n.subtask ? [n.subtask.id, ...n.runs.flatMap((r) => [r.run.id, ...r.approvals.map((a) => a.id)])] : []))] : [])]);
  return { element, ids };
}

/** 按计划拆分的任务的状态：有节点交给你时写在等你什么，有关掉的未达成节点时不写「已完成」（AU-00）。 */
function planTaskStatus(status: TaskRecord['status'], subtasks: SubtaskRecord[]): HTMLElement {
  const human = subtasks.filter((s) => s.status === 'review' && s.gateStage === 'human');
  const waiting = { unmet: human.filter((s) => s.outcome === 'unmet').length, stuck: human.filter((s) => s.outcome !== 'unmet').length };
  const closed = subtasks.filter(isUnmetClosed).length;
  const label = taskLabel(status, closed, waiting);
  const cls = waitingText(waiting.unmet, waiting.stuck) ? 'status status-review' : statusClass(status, status === 'succeeded' && closed > 0);
  return h('span', { class: cls, 'data-e2e': 'task-status' }, label);
}

export interface RenderedDetail {
  element: HTMLElement;
  /** 这个页面涉及的聚合 ID；只有这些对象的事件才需要重绘。 */
  ids: Set<string>;
}

/**
 * 叫停后的状态（P4-21）：停止意图只证明不再续做，「已停止」要等各 Run 核实退出。
 * 叫停时还活着的 Run 在等核实（pending）→「正在停止」；有核实不了的 →「停止已请求，退出状态待核实」；都退出了 →「已停止」。
 */
function stopBanner({ task, runs, plan }: TaskDetail): HTMLElement | null {
  if (!task.stopRequestedAt) return null;
  const all = [...runs, ...(plan?.nodes.flatMap((n) => n.runs) ?? [])].map((r) => r.run);
  const since = `${time(task.stopRequestedAt)} 叫停`;
  if (all.some((r) => r.exitState === 'pending')) return h('section', { class: 'panel warning', role: 'status' }, h('p', {}, h('strong', {}, '正在停止：'), `${since}，不再派工、不再续做；正在等执行器进程退出。`));
  const unverified = all.filter((r) => r.exitState === 'unverified');
  if (unverified.length > 0) {
    return h(
      'section',
      { class: 'panel warning', role: 'status' },
      h('p', {}, h('strong', {}, '停止已请求，退出状态待核实：'), `${since}，不会再续做；有 ${unverified.length} 个执行没能确认进程已退出。`),
      ...unverified.map((r) => h('p', { class: 'hint' }, r.exitNote ?? '原因未知')),
    );
  }
  return h('section', { class: 'panel', role: 'status' }, h('p', {}, h('strong', {}, '已停止：'), `${since}，所有执行都已退出。`));
}

function scopeOf({ task, runs }: TaskDetail, subtask: SubtaskRecord): Set<string> {
  return new Set([task.id, subtask.id, ...runs.flatMap((r) => [r.run.id, ...r.approvals.map((a) => a.id)])]);
}

function fact(label: string, value: Child): [HTMLElement, HTMLElement] {
  return [h('dt', {}, label), h('dd', {}, value)];
}

/** 按钮只按服务端给出的可用操作显示，规则不在界面里重复。 */
function actions({ task, actions: allowed }: TaskDetail, subtask: SubtaskRecord, act: Act): HTMLElement | null {
  const cancel = allowed.cancel
    ? h('button', { type: 'button', class: 'danger', onclick: act(() => call('task.cancel', { taskId: task.id })) }, '取消任务')
    : null;
  if (allowed.review) return reviewActions(subtask, act, cancel);
  if (allowed.continueFrom) {
    return h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', onclick: () => navigate(continueLink(task.id)) }, '基于此任务继续'));
  }
  if (!allowed.restart) return cancel && h('div', { class: 'actions' }, cancel);
  const recover = (action: 'resume' | 'restart' | 'abandon') =>
    act(() => call('run.recover', { subtaskId: subtask.id, expectedVersion: subtask.version, action }));
  return h(
    'section',
    { class: 'panel blocked', 'aria-label': '阻塞处理', 'data-e2e': 'blocked-panel' },
    h('p', {}, h('strong', {}, '已阻塞：'), subtask.statusReason ? reasonView(subtask.statusReason) : '原因未知'),
    h(
      'p',
      { class: 'hint' },
      allowed.resume
        ? '「恢复」在同一个执行器会话里继续；「重新开始」开一个新会话从头做；两者都会保留这次的记录。'
        : '这次执行无法续做，可以重新开始（新会话），或放弃这个任务。',
    ),
    h(
      'div',
      { class: 'actions' },
      allowed.resume ? h('button', { type: 'button', class: 'primary', 'data-action': 'resume', onclick: recover('resume') }, '恢复') : null,
      h('button', { type: 'button', onclick: recover('restart') }, '重新开始'),
      allowed.abandon ? h('button', { type: 'button', class: 'danger', onclick: recover('abandon') }, '放弃') : null,
    ),
  );
}

/** 待命中：写下一步指令继续（同一 worktree、同一执行器会话），或结束任务（提交到任务分支）。 */
function reviewActions(subtask: SubtaskRecord, act: Act, cancel: HTMLElement | null): HTMLElement {
  const note = h('textarea', { id: 'review-note', rows: 3, 'data-keep': `review-${subtask.id}`, placeholder: '继续时必填：下一步要做什么' });
  // 指令只随「继续」发出；「结束任务」不带它，避免写了指令却点错按钮被当成备注
  const decide = (decision: 'accept' | 'rework') =>
    act(() => {
      const text = decision === 'rework' ? note.value.trim() : '';
      return call('review.decide', { subtaskId: subtask.id, expectedVersion: subtask.version, decision, ...(text ? { note: text } : {}) });
    });
  return h(
    'section',
    { class: 'panel review', 'aria-label': '待命中', 'data-e2e': 'review-panel' },
    h(
      'p',
      {},
      h('strong', {}, '待命中：'),
      '这一轮做完了，请查看下方最新一次执行的证据。「继续」在同一个工作目录里按你的指令接着做，旧证据保留；「结束任务」把改动提交到任务分支（不合并）。',
    ),
    h('label', { for: 'review-note' }, '下一步指令'),
    note,
    h(
      'div',
      { class: 'actions' },
      h('button', { type: 'button', class: 'primary', 'data-action': 'continue', onclick: decide('rework') }, '继续'),
      h('button', { type: 'button', 'data-action': 'finish', onclick: decide('accept') }, '结束任务'),
      cancel,
    ),
  );
}

function runView({ run, result, reviews, approvals, messages, binding }: RunDetail, open: boolean, act: Act): HTMLElement {
  const output = messages.map((m) => m.body).join('') + liveText(run.id);
  return h(
    'details',
    { class: `run run-${run.status}`, open, id: `run-${run.id}`, 'data-e2e': 'run', 'data-status': run.status },
    h(
      'summary',
      {},
      `第 ${run.attempt} 次 · `,
      h('span', { class: `status status-${run.status}` }, RUN_LABEL[run.status]),
      ` · ${time(run.startedAt)} · 用时 ${duration(run.startedAt, run.endedAt)}`,
    ),
    h('dl', { class: 'facts small' }, ...runFacts(run)),
    bindingText(binding) ? h('p', { class: 'hint binding' }, `在哪干活：${bindingText(binding)}`) : null,
    ...outsideWritesText(result?.outsideWrites, binding).map((l) => h('p', { class: l.warn ? 'warning' : 'hint' }, l.text)),
    run.status === 'unconfirmed' ? h('p', { class: 'warning', role: 'status' }, '与执行器的连接断开，正在核对这一轮的结果，暂不判定成功或失败。') : null,
    ...approvals.map((a) => approvalView(a, act)),
    h('h4', {}, '输出'),
    // 执行输出：统一代码块，框内滚动；流式输出按 data-live-run 继续往里追加
    mark(codeBlock(output || '（暂无输出）', { scroll: true, live: run.id, empty: output === '' }), 'run-output'),
    result ? evidenceView(run.id, result) : null,
    ...reviews.map((r) => h('p', { class: `review-note review-${r.decision}` }, r.decision === 'accept' ? '结束任务' : '继续', ` · ${time(r.decidedAt)}`, r.note ? `：${r.note}` : '')),
  );
}

function runFacts(run: RunDetail['run']): HTMLElement[] {
  return [
    ...fact('执行器', run.model ? `${run.runtime}（${run.model}）` : run.runtime),
    ...fact('原生会话', run.nativeThreadId ?? '—'),
    ...fact('turn', run.nativeTurnId ?? '—'),
    ...(run.resumesRunId ? fact('续做自', run.resumesRunId) : []),
    ...(run.failureReason ? fact('原因', reasonView(run.failureReason)) : []),
  ];
}

function evidenceView(runId: string, result: NonNullable<RunDetail['result']>): HTMLElement {
  // 检查输出点开才加载：统一代码块（框内滚动，可复制），先遮住凭据
  const checkOutput = mark(codeBlock('', { label: '检查输出', scroll: true }), 'check-output');
  checkOutput.hidden = true;
  const checkText = checkOutput.querySelector('pre')!;
  const showOutput = async () => {
    checkOutput.hidden = !checkOutput.hidden;
    if (!checkOutput.hidden && checkText.textContent === '') {
      checkText.textContent = maskSecrets(await call('run.checkOutput', { runId }).catch((e: Error) => e.message));
    }
  };
  return h(
    'section',
    { class: 'evidence', 'aria-label': '证据' },
    h('h4', {}, '证据'),
    h('p', {}, h('strong', {}, '最终回复：')),
    h('div', { class: 'rich-text' }, ...(result.finalMessage ? richBlocks(result.finalMessage) : ['（无）'])),
    mark(codeBlock(result.diffStat || '（没有改动）', { label: '改动' }), 'run-diffstat'),
    h(
      'p',
      {},
      h('strong', {}, '检查：'),
      h('span', { class: `check check-${result.checkStatus}`, 'data-e2e': 'check-status', 'data-status': result.checkStatus }, CHECK_LABEL[result.checkStatus]),
      result.checkExitCode !== null ? ` · 退出码 ${result.checkExitCode}` : '',
      result.checkDurationMs !== null ? ` · ${Math.round(result.checkDurationMs / 100) / 10} 秒` : '',
      ' ',
      result.checkOutputRef ? h('button', { type: 'button', class: 'link', 'data-action': 'show-check-output', onclick: showOutput }, '查看输出（已脱敏）') : null,
    ),
    checkOutput,
  );
}
