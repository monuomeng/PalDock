import type { HostedProcessView, HostedStatus } from '@paldock/contracts';
import { call } from '../api.js';
import { codeBlock, h } from '../dom.js';
import { time } from '../format.js';
import { taskLink } from '../router.js';
import type { Act } from './approval-card.js';

/**
 * 托管进程卡（AU-14）：任务群里挂在发起它的成员发言下，项目页「常驻进程」列表也用它（compact 时带任务链接、不展开输出）。
 * 状态和退出码、运行多久、最近输出、日志大小、停止按钮；长任务另写最长运行时间、「费用不在用量页里」、等它结束时的标签。
 * 以后的定时巡检也用这张卡（plan AU-14「范围」）。
 */
const KIND = { service: '常驻进程', job: '长任务' } as const;

/** 日志超过多大标出来（和宿主提醒你的 200 MB 一致；值在这里各写一份，渲染进程只引类型）。 */
const LOG_WARN_BYTES = 200 * 1024 * 1024;

/** 能点停止的状态：在运行、启动中、没确认停掉的（再停一次）。 */
const STOPPABLE: readonly HostedStatus[] = ['starting', 'running', 'stopping'];

function statusText(p: HostedProcessView): { text: string; tone: 'ok' | 'warn' | 'bad' | 'quiet' } {
  switch (p.status) {
    case 'asking':
      return { text: '等你批准启动', tone: 'warn' };
    case 'denied':
      return { text: '没有启动', tone: 'quiet' };
    case 'starting':
      return { text: '启动中，正在核实', tone: 'quiet' };
    case 'running':
      if (p.kind === 'job') return { text: '在跑', tone: 'ok' };
      return p.outcome === 'unmet' ? { text: '在运行，就绪检查没通过', tone: 'warn' } : { text: '在运行', tone: 'ok' };
    case 'exited':
      if (p.kind === 'job' && p.outcome === 'met') return { text: '跑完了，退出码 0', tone: 'ok' };
      return { text: p.exitCode === null ? '已退出，退出码没记到' : `已退出，退出码 ${p.exitCode}`, tone: 'bad' };
    case 'stopping':
      return p.endedAt ? { text: '没能确认停掉', tone: 'bad' } : { text: '正在停', tone: 'quiet' };
    case 'stopped':
      return { text: '已停止', tone: 'quiet' };
  }
}

/** 运行了多久：常驻进程可能跑几天，按天、小时、分写。 */
function runFor(fromIso: string, toIso: string | null): string {
  const s = Math.max(0, Math.round(((toIso ? Date.parse(toIso) : Date.now()) - Date.parse(fromIso)) / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟`;
  const hours = Math.floor(m / 60);
  return hours < 24 ? `${hours} 小时 ${m % 60} 分钟` : `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

const sizeText = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(bytes < 100 * 1024 * 1024 ? 1 : 0)} MB`);
const minutesText = (m: number) => (m % 60 === 0 ? `${m / 60} 小时` : m > 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分钟` : `${m} 分钟`);

export function processCard(p: HostedProcessView, act: Act, options: { compact?: boolean } = {}): HTMLElement {
  const status = statusText(p);
  const job = p.kind === 'job';
  const waiting = job && p.outcome === null && (p.status === 'asking' || p.status === 'starting' || p.status === 'running');
  const command = [p.command.executable, ...p.command.args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  const facts = [
    p.launchedAt ? `${p.endedAt && p.status !== 'stopping' ? '运行了' : '已运行'} ${runFor(p.launchedAt, p.status === 'stopping' ? null : p.endedAt)}` : null,
    job && p.maxMinutes ? `最长 ${minutesText(p.maxMinutes)}` : null,
    p.logBytes !== null ? `日志 ${sizeText(p.logBytes)}` : null,
    p.launchedAt ? `启动于 ${time(p.launchedAt)}` : null,
  ].filter(Boolean);
  const bigLog = p.logBytes !== null && (p.logBytes >= LOG_WARN_BYTES || !!p.logWarnedAt);
  const stop = STOPPABLE.includes(p.status)
    ? h('button', { type: 'button', class: 'danger', 'data-action': 'process-stop', onclick: act(() => call('process.stop', { processId: p.id })) }, p.status === 'stopping' && p.endedAt ? '再停一次' : '停止')
    : null;
  return h(
    'section',
    { class: `process-card tone-${status.tone}${options.compact ? ' compact' : ''}`, 'aria-label': `${KIND[p.kind]}「${p.name}」`, 'data-process': p.id },
    h(
      'div',
      { class: 'process-head' },
      h('span', { class: 'kind' }, KIND[p.kind]),
      h('strong', { class: 'process-name' }, p.name),
      h('span', { class: `process-status tone-${status.tone}` }, status.text),
      waiting ? h('span', { class: 'tag warn-tag' }, '等长任务结束') : null,
      stop,
    ),
    p.purpose ? h('p', { class: 'hint' }, p.purpose) : null,
    options.compact && p.taskTitle ? h('p', { class: 'hint' }, '任务 ', h('a', { href: taskLink(p.taskId) }, p.taskTitle)) : null,
    h('p', { class: 'process-cmd' }, h('code', { class: 'inline' }, command), h('span', { class: 'hint' }, ` 目录 ${p.cwd}`)),
    facts.length ? h('p', { class: 'hint process-facts' }, facts.join(' · ')) : null,
    p.outcomeText && p.status !== 'running' ? h('p', { class: `process-outcome tone-${status.tone}` }, p.outcomeText.split('\n')[0] ?? '') : null,
    p.status === 'running' && p.outcome === 'unmet' && p.outcomeText ? h('p', { class: 'process-outcome tone-warn' }, p.outcomeText) : null,
    p.wrapperGone && STOPPABLE.includes(p.status) ? h('p', { class: 'hint' }, '启动包装不在了，命令还在：之后退出时记不到退出码，输出不再采集。') : null,
    job ? h('p', { class: 'hint' }, '脚本自己调用大模型的费用 PalDock 记不到，不在用量页里。') : null,
    bigLog ? h('p', { class: 'process-outcome tone-warn' }, `日志已经 ${sizeText(p.logBytes!)}，还在涨：PalDock 不会停它、也不截断，不需要了就停掉。`) : null,
    !options.compact && p.recentOutput
      ? h('details', { class: 'process-output', open: p.status === 'exited' && p.outcome !== 'met' }, h('summary', {}, '最近输出'), codeBlock(p.recentOutput))
      : null,
  );
}
