import type { OldRunView } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';
import { time } from '../format.js';
import { taskLink } from '../router.js';
import type { Act } from './approval-card.js';

/**
 * 上次没有正常退出、或者叫停以后，执行器或它跑的命令没退干净（P6-03）：锁着哪个目录、还有哪些进程、谁在等。
 * 认得出是它的才给「结束它们」；说不清的不替他结束，他看过了再点。它自己退了这一块就收起来。
 */
export function oldRunsPanel(runs: readonly OldRunView[], act: Act): HTMLElement {
  return h(
    'section',
    { class: 'panel warning', 'data-e2e': 'old-runs', 'aria-label': '没退干净的执行器' },
    h('p', {}, h('strong', {}, runs.every((r) => r.stopped) ? '叫停以后没退干净，那个目录先不让别的任务写' : '上次没有正常退出，先不续做')),
    ...runs.map((r) => one(r, act)),
  );
}

function one(run: OldRunView, act: Act): HTMLElement {
  const alive = run.state === 'alive';
  const end = act(async () => {
    const { left } = await call('oldRun.end', { runId: run.runId });
    if (left) throw new Error(`没有全部结束。${left}`);
  });
  const say = alive
    ? `${run.stopped ? '叫停的' : '上次的'}执行器，或者它正在跑的命令，还${run.writes ? '在这个目录里' : '没退'}：`
    : run.why
      ? `${run.why}，不知道上次的执行器退了没有。`
      : '下面这些是那段时间里起来的，认不出是不是上次的执行器留下的，PalDock 不会替你结束。看一眼任务管理器，和这一步无关就点下面的按钮：';
  const next = run.resume ? '接着做' : '解开';
  return h(
    'div',
    { class: 'held', 'data-e2e': 'old-run', 'data-state': run.state },
    h('p', {}, h('a', { href: taskLink(run.taskId) }, run.title), h('span', { class: 'hint' }, ` · ${run.dir}`)),
    h('p', {}, say),
    run.processes.length > 0 ? h('ul', {}, ...run.processes.map((p) => h('li', {}, `${p.name}（PID ${p.pid}），${time(p.startedAt)} 起的`))) : null,
    run.waiting.length > 0 ? h('p', { class: 'hint' }, `${run.writes ? '在等这个目录的' : '在等它的'}：${run.waiting.join('、')}`) : null,
    h('p', { class: 'hint' }, alive ? `它自己退了，PalDock 半分钟内会看出来，${next}。` : `它们退了，PalDock 也会自己${next}。${run.talk ? '在这个对话里再发一句，也会接着做。' : ''}`),
    h(
      'div',
      { class: 'actions' },
      alive
        ? h('button', { type: 'button', 'data-e2e': 'old-run-end', onclick: end }, run.resume ? '结束它们再续做' : '结束它们')
        : h('button', { type: 'button', 'data-e2e': 'old-run-clear', onclick: act(() => call('oldRun.clear', { runId: run.runId })) }, '我看过了，没有在跑'),
    ),
  );
}
