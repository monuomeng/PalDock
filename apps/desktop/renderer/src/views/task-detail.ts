import type { DispatchKind, DispatchOrigin, KickoffStatus, RunDetail, RunStatus, SubtaskRecord, TaskDetail, TaskRecord, TodoOfTask } from '@paldock/contracts';
import { call } from '../api.js';
import { codeBlock, h, mark, maskSecrets, richBlocks, type Child } from '../dom.js';
import { CHECK_LABEL, RUN_LABEL, SUBTASK_LABEL, bindingText, isUnmetClosed, outsideWritesText, checkCommandText, duration, executorText, kickoffTaskLabel, runNoText, time, taskLabel, statusClass, waitingText } from '../format.js';
import { liveText } from '../live-output.js';
import type { Act } from './plan-view.js';
import { oldRunsPanel } from './old-runs.js';
import { groupSide } from './task-side.js';
import { reasonView } from './reason.js';
import { taskGroupMain } from './task-group.js';
import { continueLink, navigate, taskLink } from '../router.js';


/**
 * 任务页右边（AU-02 方向 C）：中间是任务群（标题、描述、验收依据、发言流、输入框，见 task-group.ts），右栏是计划和运行记录（c 段换成成员、计划、关键节点）。
 * 等你处理的审批和决定都作为卡片出现在发言流里；取消、基于此任务继续在标题旁。
 */
export async function taskDetailView(taskId: string, focusRunId: string | undefined, refresh: () => void): Promise<RenderedDetail> {
  // 从哪条待办交办来的：只在桌面任务页给你看（个人待办的标题不进项目的群和时间线）
  const [detail, todos] = await Promise.all([call('task.get', { taskId }), call('todo.ofTask', { taskId }).catch(() => [])]);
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
  const { task, subtask, plan } = detail;
  const status = subtask
    ? h('span', { class: `status status-${subtask.status}`, 'data-e2e': 'task-status' }, SUBTASK_LABEL[subtask.status])
    : planTaskStatus(
        task.status,
        plan?.nodes.flatMap((n) => (n.subtask ? [n.subtask] : [])) ?? [],
        detail.kickoff?.kickoff.status,
        new Set(plan?.nodes.flatMap((n) => (n.judging ? [n.judging.mentionId] : []))).size,
        plan?.nodes.filter((n) => n.requirementReview?.marked).length ?? 0,
      );
  const main = taskGroupMain(detail, act, refresh, {
    status,
    headActions: headActions(detail, act, refresh),
    banner: h('div', { class: 'tg-banners' }, error, stopBanner(detail), detail.oldRuns ? oldRunsPanel(detail.oldRuns, act) : null),
    decide: subtask ? decidePanel(detail, subtask, act) : null,
  });
  const facts = [todoOrigin(todos), ...(subtask ? singleFacts(detail, subtask) : planFacts(detail))];
  const { side, overlay } = groupSide(detail, act, { runView, facts, focusRunId });
  const element = h('article', { class: 'task-detail task-group' }, main, side, overlay);
  return { element, ids: subtask ? scopeOf(detail, subtask) : planScope(detail) };
}

/** 右栏最上面：这个任务是从你哪条待办交办出来的，点了去待办页。 */
function todoOrigin(todos: readonly TodoOfTask[]): HTMLElement | null {
  if (!todos.length) return null;
  return h(
    'p',
    { class: 'todo-origin', 'data-e2e': 'todo-origin' },
    '来自你的待办：',
    ...todos.flatMap((t, i) => [i ? '、' : '', h('a', { href: '#/todos' }, `「${t.title}」`), `（${t.statusText}）`]),
  );
}

/** 右栏顶上（单个子任务）：在哪干活、检查命令。 */
function singleFacts(detail: TaskDetail, subtask: SubtaskRecord): Child[] {
  const last = detail.runs.at(-1)?.run.id;
  return [
    h('dl', { class: 'facts small' }, ...fact('分支', subtask.branch ?? '（尚未创建）'), ...fact('工作目录', subtask.worktreePath ?? '（尚未创建）'), ...fact('检查命令', checkCommandText(detail.task))),
    // 各次执行的完整记录（输出、改动、检查）在宽面板里
    last ? h('a', { class: 'small-btn side-runs', href: taskLink(detail.task.id, last), 'data-action': 'open-runs' }, `执行记录 ${detail.runs.length} 次 ›`) : null,
  ];
}

/**
 * 右栏顶上（按计划拆分）：任务分支，和全部步骤通过后的说明。每一步在下面的计划摘要和宽的计划面板里；
 * 等你决定的按钮和待批的审批在发言流里，这里不重复。
 */
function planFacts({ task, plan }: TaskDetail): Child[] {
  return [
    task.integrationBranch ? h('dl', { class: 'facts small' }, ...fact('任务分支', task.integrationBranch), ...(task.integrationWorktree ? fact('任务的工作目录', task.integrationWorktree) : [])) : null,
    // 全部步骤通过：合进你自己的分支由你用 git 做，PalDock 不碰它
    // 当前工作区方式：没有集成分支，改动就在你的工作区里，提交由你在对话里指挥
    task.status === 'succeeded' && !task.integrationBranch && plan
      ? h('section', { class: 'panel review', 'aria-label': '改动在你的工作区里' }, h('p', {}, h('strong', {}, '改动在你的工作区里，还没提交：'), '在 IDE 里看 diff；要提交、推送时在对话里告诉协调助手。'))
      : null,
    task.status === 'succeeded' && task.integrationBranch
      ? h(
          'section',
          { class: 'panel review', 'aria-label': '待合并' },
          h('p', {}, h('strong', {}, '待合并：'), `全部步骤已合进任务分支 ${task.integrationBranch}。请用 git 把它合进你自己的分支（PalDock 不推送、不改你的分支）。`),
        )
      : null,
  ];
}

/** 节点的 Run 也算：叫停后的退出核实（run.exit_checked）要刷新「正在停止 / 待核实」；节点的执行和审批结果回来时跟着重画。 */
function planScope({ task, plan }: TaskDetail): Set<string> {
  return new Set([task.id, ...(plan ? [plan.plan.id, ...plan.nodes.flatMap((n) => (n.subtask ? [n.subtask.id, ...n.runs.flatMap((r) => [r.run.id, ...r.approvals.map((a) => a.id)])] : []))] : [])]);
}

/**
 * 按计划拆分的任务的状态：有节点交给你时写在等你什么，有关掉的未达成节点时不写「已完成」（AU-00）；开工会还开着时写在开工会里（AU-13）；
 * 有等你判定的 @ 时也写进「等你决定」（AU-10）；进行中、有要求更正后待复核的步骤时后面加「N 步待复核」（决定 86，等协调助手判，不是等你）。
 */
function planTaskStatus(status: TaskRecord['status'], subtasks: SubtaskRecord[], kickoff: KickoffStatus | undefined, judging: number, reviewing: number): HTMLElement {
  const human = subtasks.filter((s) => s.status === 'review' && s.gateStage === 'human');
  const waiting = { unmet: human.filter((s) => s.outcome === 'unmet').length, stuck: human.filter((s) => s.outcome !== 'unmet').length, judging };
  const closed = subtasks.filter(isUnmetClosed).length;
  const opening = kickoffTaskLabel(kickoff, waiting);
  const label = opening ?? taskLabel(status, closed, waiting);
  const cls = waitingText(waiting.unmet, waiting.stuck, judging) || kickoff === 'waiting_user' ? 'status status-review' : opening ? 'status status-running' : statusClass(status, status === 'succeeded' && closed > 0);
  return h('span', { class: cls, 'data-e2e': 'task-status' }, status === 'running' && reviewing > 0 ? `${label} · ${reviewing} 步待复核` : label);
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

/** 还没结束的执行：取消任务会把它们停下。断线待确认的也算，执行器可能还在跑。 */
const LIVE_RUN: ReadonlySet<RunStatus> = new Set<RunStatus>(['starting', 'running', 'waiting_approval', 'unconfirmed']);
const runningCount = ({ runs, plan }: TaskDetail) => [...runs, ...(plan?.nodes.flatMap((n) => n.runs) ?? [])].filter((r) => LIVE_RUN.has(r.run.status)).length;

/** 有执行在跑时点「取消任务」先问一次（和删除对话同一种弹窗）；光标先停在不取消上，免得顺手按了回车。 */
function confirmCancel(task: TaskRecord, running: number, refresh: () => void): void {
  const message = h('p', { class: 'error', role: 'alert' });
  const keep = h('button', { type: 'button', onclick: () => dialog.close() }, '先不取消');
  const cancel = h('button', { type: 'button', class: 'primary danger-fill' }, '取消任务') as HTMLButtonElement;
  const dialog = h(
    'dialog',
    { class: 'confirm', 'aria-labelledby': 'confirm-title', 'data-e2e': 'cancel-dialog' },
    h('h2', { id: 'confirm-title' }, `取消「${task.title}」？`),
    h('p', {}, `正在跑的 ${running} 个执行会停下，没做完的步骤不再做，取消后不能恢复。`),
    h('p', { class: 'hint' }, '已经改的文件和执行记录都留着。'),
    message,
    h('div', { class: 'actions' }, keep, cancel),
  ) as HTMLDialogElement;
  cancel.addEventListener('click', async () => {
    cancel.disabled = true;
    try {
      await call('task.cancel', { taskId: task.id });
      dialog.close();
      refresh();
    } catch (e) {
      // 没取消成（例如刚好做完了）：原因写在弹窗里
      message.textContent = (e as Error).message;
      cancel.disabled = false;
    }
  });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  keep.focus();
}

/** 标题旁的操作：取消任务、基于此任务继续。按钮只按服务端给出的可用操作显示，规则不在界面里重复。 */
function headActions(detail: TaskDetail, act: Act, refresh: () => void): HTMLElement | null {
  const { task, actions: allowed } = detail;
  const running = runningCount(detail);
  const cancel = allowed.cancel ? h('button', { type: 'button', class: 'danger', onclick: () => (running > 0 ? confirmCancel(task, running, refresh) : void act(() => call('task.cancel', { taskId: task.id }))()) }, '取消任务') : null;
  const next = allowed.continueFrom ? h('button', { type: 'button', class: 'primary', onclick: () => navigate(continueLink(task.id)) }, '基于此任务继续') : null;
  return cancel || next ? h('div', { class: 'actions tg-head-actions' }, next, cancel) : null;
}

/** 单个子任务等你决定的事（发言流最后一张卡）：待命中时继续 / 结束，阻塞时继续 / 重新开始 / 放弃。 */
function decidePanel({ actions: allowed }: TaskDetail, subtask: SubtaskRecord, act: Act): HTMLElement | null {
  if (allowed.review) return reviewActions(subtask, act);
  if (!allowed.restart) return null;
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
        ? '「继续」在同一个执行器会话里接着做；「重新开始」开一个新会话从头做；两者都会保留这次的记录。'
        : '这次执行无法续做，可以重新开始（新会话），或放弃这个任务。',
    ),
    h(
      'div',
      { class: 'actions' },
      allowed.resume ? h('button', { type: 'button', class: 'primary', 'data-action': 'resume', onclick: recover('resume') }, '继续') : null,
      h('button', { type: 'button', onclick: recover('restart') }, '重新开始'),
      allowed.abandon ? h('button', { type: 'button', class: 'danger', onclick: recover('abandon') }, '放弃') : null,
    ),
  );
}

/** 待命中：写下一步指令继续（同一 worktree、同一执行器会话），或结束任务（提交到任务分支）。 */
function reviewActions(subtask: SubtaskRecord, act: Act): HTMLElement {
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
    ),
  );
}

function runView(detail: RunDetail, open: boolean): HTMLElement {
  return detail.folded ? foldedRunView(detail, open) : fullRunView(detail, open);
}

/** 较早的一次（任务详情只带最近 20 次的全部内容）：先只有概要，点开时取这一次的输出和证据，换成完整的一块。 */
function foldedRunView({ run, launch, binding }: RunDetail, open: boolean): HTMLElement {
  const note = h('p', { class: 'hint', 'data-e2e': 'run-folded' }, '较早的一次：输出和证据点开时载入。');
  const el = h(
    'details',
    { class: `run run-${run.status}`, id: `run-${run.id}`, 'data-e2e': 'run', 'data-status': run.status, 'data-folded': '' },
    h('summary', {}, `${runNoText(run)} · `, h('span', { class: `status status-${run.status}` }, RUN_LABEL[run.status]), ` · ${time(run.startedAt)} · 用时 ${duration(run.startedAt, run.endedAt)}`),
    h('dl', { class: 'facts small' }, ...runFacts(run, launch)),
    bindingText(binding) ? h('p', { class: 'hint binding' }, `在哪干活：${bindingText(binding)}`) : null,
    note,
  );
  let loading = false;
  const load = () => {
    if (loading) return;
    loading = true;
    call('run.get', { runId: run.id }).then(
      (full) => el.replaceWith(fullRunView(full, true)),
      (e: Error) => {
        loading = false;
        note.textContent = `没载入：${e.message}`;
      },
    );
  };
  el.addEventListener('toggle', () => el.open && load());
  // 从关键节点「看完整记录」点过来的就是这一次：直接载入
  if (open) {
    el.open = true;
    load();
  }
  return el;
}

function fullRunView({ run, launch, result, reviews, messages, binding }: RunDetail, open: boolean): HTMLElement {
  const output = messages.map((m) => m.body).join('') + liveText(run.id);
  return h(
    'details',
    { class: `run run-${run.status}`, open, id: `run-${run.id}`, 'data-e2e': 'run', 'data-status': run.status },
    h(
      'summary',
      {},
      `${runNoText(run)} · `,
      h('span', { class: `status status-${run.status}` }, RUN_LABEL[run.status]),
      ` · ${time(run.startedAt)} · 用时 ${duration(run.startedAt, run.endedAt)}`,
    ),
    h('dl', { class: 'facts small' }, ...runFacts(run, launch)),
    bindingText(binding) ? h('p', { class: 'hint binding' }, `在哪干活：${bindingText(binding)}`) : null,
    ...outsideWritesText(result?.outsideWrites, binding).map((l) => h('p', { class: l.warn ? 'warning' : 'hint' }, l.text)),
    run.status === 'unconfirmed' ? h('p', { class: 'warning', role: 'status' }, '与执行器的连接断开，正在核对这一轮的结果，暂不判定成功或失败。') : null,
    h('h4', {}, '输出'),
    // 执行输出：统一代码块，框内滚动；流式输出按 data-live-run 继续往里追加
    mark(codeBlock(output || '（暂无输出）', { scroll: true, live: run.id, empty: output === '' }), 'run-output'),
    result ? evidenceView(run.id, result) : null,
    ...reviews.map((r) => h('p', { class: `review-note review-${r.decision}` }, r.decision === 'accept' ? '结束任务' : '继续', ` · ${time(r.decidedAt)}`, r.note ? `：${r.note}` : '')),
  );
}

/** 派工的来由：谁派的、派来做什么。 */
const DISPATCHED_BY: Record<DispatchOrigin, string> = { coordinator: '协调助手按计划派的', you: '你让它做的', gate: 'PalDock 验收时安排的', restart: 'PalDock 重启后接上的' };
const DISPATCHED_FOR: Record<DispatchKind, string> = { work: '开工', rework: '退回重做', resume: '接着做', review: '审阅' };
const NOT_KEPT = '没记下';

/** 一次执行的要点；以前的执行没有记版本和原因代码，写「没记下」。 */
function runFacts(run: RunDetail['run'], { dispatch, modelReported, runtimeVersion, appVersion }: RunDetail['launch']): HTMLElement[] {
  const stopped = run.endedAt !== null && run.status !== 'succeeded';
  return [
    ...(dispatch ? fact('为什么开这一轮', `${DISPATCHED_BY[dispatch.origin]}，${DISPATCHED_FOR[dispatch.kind]}`) : []),
    ...fact('执行器', executorText(run.runtime, run.model)),
    ...fact('实际模型', modelReported ?? (appVersion ? '执行器没报' : NOT_KEPT)),
    ...fact('版本', appVersion ? `${executorText(run.runtime)} ${runtimeVersion ?? NOT_KEPT} · PalDock ${appVersion}` : NOT_KEPT),
    ...(run.resumesRunId ? fact('续做自', '上一次的会话，接着做') : []),
    ...(run.failureReason ? fact('原因', reasonView(run.failureReason)) : []),
    ...(stopped ? fact('原因代码', run.endCode ?? NOT_KEPT) : []),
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
