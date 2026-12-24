import type { AgentRole, ApprovalStatus, AttentionKind, CheckStatus, Executor, FocusView, GateStage, KickoffStatus, PlanStatus, PreflightProblem, ProjectRoleSetting, RiskLevel, RunBinding, RunStatus, SubtaskRecord, SubtaskStatus, TaskRecord } from '@paldock/contracts';
import { waitingText } from './shared-waiting-text.js';

/** 状态与类别的中文名。颜色不是唯一提示：界面上同时显示文字。 */
export const SUBTASK_LABEL: Record<SubtaskStatus, string> = {
  draft: '草稿',
  queued: '排队中',
  running: '执行中',
  waiting_approval: '等待审批',
  waiting_dependency: '等待依赖',
  blocked: '阻塞',
  review: '待命中',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

export const GATE_LABEL: Record<GateStage, string> = { review: '审阅中', human: '等你处理' };

/** 你接受了没达成的节点：任务和节点都不写「已完成」（AU-00）。 */
export const UNMET_CLOSED = '未达成，已由你关闭';

/** 你接受了没达成的节点：成功了但仍标未达成。 */
export const isUnmetClosed = (subtask: Pick<SubtaskRecord, 'status' | 'outcome'>) => subtask.status === 'succeeded' && subtask.outcome === 'unmet';

/** 节点状态：交给你的分「未达成」「卡住」两种；关掉的未达成单独写（AU-00）。 */
export function nodeLabel(subtask: Pick<SubtaskRecord, 'status' | 'gateStage' | 'outcome'>): string {
  if (subtask.status === 'review' && subtask.gateStage === 'human') return subtask.outcome === 'unmet' ? '未达成，等你决定' : '卡住，等你处理';
  if (isUnmetClosed(subtask)) return UNMET_CLOSED;
  return `${SUBTASK_LABEL[subtask.status]}${subtask.gateStage ? `（${GATE_LABEL[subtask.gateStage]}）` : ''}`;
}

/** 开工预检（AU-00）：提到的文件为什么在独立工作目录里拿不到。 */
export const PREFLIGHT_PROBLEM: Record<PreflightProblem, string> = {
  untracked: '没有提交进仓库',
  ignored: '被 .gitignore 忽略',
  uncommitted: '有还没提交的改动（工作目录里是旧内容）',
};

/** 在哪一端做的决定。 */
export const VIA_LABEL: Record<string, string> = { desktop: '在桌面上', feishu: '在飞书上', telegram: '在 Telegram 上' };

/** 任务改用了共享当前分支（AU-00），和把项目切成共享时的提醒一样。 */
export const SHARED_OVERRIDE = '这个任务用共享当前分支（项目默认是独立工作目录）：助手会直接在你的项目目录里改文件。';

/** 任务里交给你的节点数（AU-00）：未达成的、卡住的；等你判定的 @ 条数（AU-10）。 */
export type TaskWaiting = { unmet: number; stuck: number; judging?: number };
export { waitingText };

/**
 * 任务状态：有节点交给你时写在等你什么（不写「待命中」）；成功但有「未达成、已由你关闭」的节点时不写「已完成」。
 */
export const taskLabel = (status: SubtaskStatus, unmetClosed: number, waiting: TaskWaiting = { unmet: 0, stuck: 0 }): string =>
  waitingText(waiting.unmet, waiting.stuck, waiting.judging) ?? (status === 'succeeded' && unmetClosed > 0 ? UNMET_CLOSED : SUBTASK_LABEL[status]);

/** 还开着的开工会（AU-13）：任务状态写在开工会里；有节点交给你时先写那个（taskLabel）。 */
export const kickoffTaskLabel = (kickoff: KickoffStatus | null | undefined, waiting: TaskWaiting): string | null =>
  !kickoff || waitingText(waiting.unmet, waiting.stuck, waiting.judging) ? null : kickoff === 'waiting_user' ? '开工会等你答' : kickoff === 'asking' || kickoff === 'answering' ? '开工会中' : null;

/** 开工会那一轮（AU-13）：库里按负数记次数（-1、-2……），界面上不写负数。 */
const kickoffRunText = (attempt: number) => `开工会${attempt < -1 ? `第 ${-attempt} 轮` : ''}`;
/** 第几次执行：开工会那一轮写「开工会」，答复轮写「答复轮」（都不占尝试次数），别的写「第 N 次」。 */
export const runNoText = (run: { purpose: string; attempt: number }) =>
  run.purpose === 'kickoff' ? kickoffRunText(run.attempt) : run.purpose === 'reply' ? '答复轮' : `第 ${run.attempt} 次`;

/** 状态文字的样式：「未达成，已由你关闭」用中性色（不是绿色的做成了，也不再要你处理）。 */
export const statusClass = (status: SubtaskStatus, closed: boolean): string => `status ${closed ? 'status-closed' : `status-${status}`}`;

export const PLAN_LABEL: Record<PlanStatus, string> = { proposed: '待确认', confirmed: '已确认', rejected: '已退回', superseded: '已被新一版取代' };

export const RUN_LABEL: Record<RunStatus, string> = {
  starting: '启动中',
  running: '执行中',
  waiting_approval: '等待审批',
  unconfirmed: '执行状态待确认',
  interrupted: '已中断',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

export const APPROVAL_LABEL: Record<ApprovalStatus, string> = {
  pending: '待审批',
  approved: '已允许',
  denied: '已拒绝',
  expired: '已过期（自动拒绝）',
  cancelled: '已取消',
};

/** 外部聊天在界面上的名字（「来自飞书」）。 */
export const CHANNEL_NAME = { feishu: '飞书', telegram: 'Telegram' } as const;
/** 「来自飞书」「来自 Telegram」：中文和英文之间留一个空格，各处都用这一个。 */
export const fromChannel = (channel: keyof typeof CHANNEL_NAME) => `来自${/^[A-Za-z]/.test(CHANNEL_NAME[channel]) ? ' ' : ''}${CHANNEL_NAME[channel]}`;

/** 执行器在界面上的名字（不显示内部代号）。 */
export const EXECUTOR_LABEL: Record<Executor, string> = { codex: 'Codex', claude: 'Claude Code' };
export const executorText = (runtime: string, model?: string | null) => `${EXECUTOR_LABEL[runtime as Executor] ?? runtime}${model ? ` · ${model}` : ''}`;
/** 写「谁在用什么」（2026-12-04）：执行器加模型，跟随执行器默认的写「默认模型」。 */
export const agentText = (runtime: string, model: string | null | undefined) => executorText(runtime, model || '默认模型');

export const RISK_LABEL: Record<RiskLevel, string> = { low: '低风险', medium: '中风险', high: '高风险' };

export const ATTENTION_LABEL: Record<AttentionKind, string> = {
  approval: '审批',
  review: '待命中',
  blocked: '阻塞',
  unconfirmed_run: '执行状态待确认',
  notice: '协调助手',
  plan: '计划待确认',
  kickoff: '开工会等你答',
  user_action: '需要你做',
  judgement: '等你判定',
};

export const CHECK_LABEL: Record<CheckStatus, string> = {
  not_configured: '未设置检查命令',
  not_confirmed: '检查命令未确认，未运行',
  passed: '通过',
  failed: '未通过',
  timed_out: '超时',
  cancelled: '已取消',
  error: '无法运行',
};

/** 任务详情里显示的检查命令（参数按空格拼接，仅供阅读）。 */
export function checkCommandText({ checkCommand, checkConfirmedAt }: TaskRecord): string {
  if (!checkCommand) return '未设置';
  const text = [checkCommand.executable, ...checkCommand.args].join(' ');
  return checkConfirmedAt ? text : `${text}（未确认，不会运行）`;
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

const MB = 1024 * 1024;

/** 文件多大：不到 100 MB 带一位小数，到了 1 GB 换单位。 */
export function sizeText(bytes: number): string {
  if (bytes < MB) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return bytes < 1024 * MB ? `${(bytes / MB).toFixed(bytes < 100 * MB ? 1 : 0)} MB` : `${(bytes / 1024 / MB).toFixed(1)} GB`;
}

export const time = (iso: string | null | undefined) => (iso ? timeFormat.format(new Date(iso)) : '—');

const clockFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
/** 只写时分（14:05）。 */
export const clockTime = (iso: string) => clockFormat.format(new Date(iso));
/** 来源一行里的时间：月-日 时:分（7-3 09:05），偏好页和项目记忆共用。 */
export function dayMinute(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const dayFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });

/** 列表里的短时间：今天的只写时分，更早的只写月日。 */
export function shortTime(iso: string): string {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString() ? clockFormat.format(d) : dayFormat.format(d);
}

/** 发言流里的时间：今天的只写时分，更早的写月日和时分（看得出先后）。 */
export function streamTime(iso: string): string {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString() ? clockFormat.format(d) : `${dayFormat.format(d)} ${clockFormat.format(d)}`;
}

export function duration(fromIso: string, toIso: string | null): string {
  const ms = (toIso ? new Date(toIso).getTime() : Date.now()) - new Date(fromIso).getTime();
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
}

/** 通知编号（和 contracts 的 noticeRef 一致）。渲染进程没有打包器，只能引用 @paldock/* 的类型，值要在这里各写一份。 */
export const noticeRef = (id: number) => `Q${id}`;

/** 截断长文本（气泡、卡片里用）。 */
export function clip(text: string, max = 140): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** 免打扰状态一句话：到几点、完全静音或哪些除外（页头和桌宠共用）。 */
export function focusText(view: Pick<FocusView, 'until' | 'mode' | 'exceptions'>, clock: (iso: string) => string = shortTime): string {
  const until = view.until ? `免打扰到 ${clock(view.until)}` : '免打扰中';
  if (view.mode === 'silent') return `${until}（完全静音）`;
  return view.exceptions.length ? `${until}，${view.exceptions.map((e) => e.label).join('、')}除外` : until;
}

/**
 * 这次执行实际在哪干活（P4-20）：工作方式 · 目录 · 分支 · 开工时 HEAD；写到目录以外的能不能核实。
 * 没有授权记录的老执行返回 null。
 */
export function bindingText(binding: RunBinding | undefined): string | null {
  if (!binding) return null;
  const mode = binding.workspaceMode === 'current' ? '共享当前工作区' : '独立工作目录';
  const branch = binding.branch ? `分支 ${binding.branch}` : '分离 HEAD 或分支未知';
  const head = binding.head ? ` · 开工时 ${binding.head.slice(0, 7)}` : '';
  return `${mode} · ${binding.cwd} · ${branch}${head}`;
}

/**
 * 有没有写到工作目录以外（P4-20）：观察到的写明实际位置；这个执行器在这台机器上看不到脚本内部的写入时明说「无法核实」，
 * 不说「没有写到别处」。两者都没有时返回空。
 */
export function outsideWritesText(outsideWrites: string[] | null | undefined, binding: RunBinding | undefined): { text: string; warn: boolean }[] {
  const lines: { text: string; warn: boolean }[] = [];
  if (outsideWrites?.length) lines.push({ text: `实际还写到了工作目录以外：${outsideWrites.join('，')}`, warn: true });
  if (binding?.writeCheck === 'unverifiable') lines.push({ text: '脚本内部有没有写到工作目录以外：这个执行器在这台机器上挡不住也看不到，无法核实', warn: false });
  return lines;
}

/**
 * 项目页助手表「负责」一列（AU-19 稿 v2）：只给人看的一句话。agent_profiles.description 也会作为职责发给助手（MCP 网关的 role.duty），
 * 改它会改助手看到的内容，所以界面上的说法单独放这里。
 */
export const ROLE_DUTY: Record<AgentRole, string> = {
  coordinator: '和你对话、拆计划、派工、汇总',
  developer: '写代码、跑命令',
  tester: '按你的原话验收',
  reviewer: '对照原话审交付',
  docs: '写说明和变更记录',
  researcher: '只读查代码和资料，给出结论',
};

/** 月/日，例如 12/3。 */
export const monthDay = (iso: string) => new Date(iso).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });

/** 项目页助手表名字下面的一行（AU-22）：这个助手是怎么到这个项目里的；没启用的写计划再用到时会怎样。 */
export function roleSourceText({ enabled, source, sourceAt }: Pick<ProjectRoleSetting, 'enabled' | 'source' | 'sourceAt'>, taskTitle: string | null): string {
  const at = sourceAt ? ` · ${monthDay(sourceAt)}` : '';
  if (!enabled) return source === 'default' ? '还没加：计划用到时，你确认计划就会加上' : `你撤掉了${source === 'manual' ? at : ''}；计划再用到时要你点确认`;
  if (source === 'task') return taskTitle ? `因为「${clip(taskTitle, 24)}」加的${at}` : `因为一个已删除的任务加的${at}`;
  return { default: '新建项目时默认加的', original: '升级前就有', manual: `你手动加的${at}` }[source];
}


/**
 * data-keep 键里的「内容记号」：几段文字算成一小段，内容变了记号就变。用在选择要跟着具体内容走的地方（卡片的条目、存着的命令）：
 * 内容换了，旧的选择就对不上新的控件，不会落到别的条目上。只用来认同不同，不防碰撞攻击。
 */
export function keepSig(...parts: readonly string[]): string {
  let hash = 5381;
  for (const ch of JSON.stringify(parts)) hash = (Math.imul(hash, 33) ^ ch.codePointAt(0)!) >>> 0;
  return hash.toString(36);
}
