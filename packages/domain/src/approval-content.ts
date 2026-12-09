import type { ApprovalContentFields, ApprovalKind, ApprovalRecord, GitOpRecord, RevertKept, RiskLevel } from '@paldock/contracts';

/**
 * 审批内容结构（AU-06）：一条审批、两处显示（主对话的提醒、任务群里的详情）都从这里取同一份内容；
 * 外部卡片、系统通知按渠道先裁剪再生成。纯函数，界面和渠道都用它。
 *
 * 段落：消息头（谁、哪一步、现在的状态）→ 背景与目标 → 改动内容（对象和操作；命令和执行器原话收在可展开的详情里）
 * → 影响（审批前写影响和预期结果，有了结果改成实际结果）→ 按钮上方一句：为什么要你决定、建议。
 */

/** 宿主写的那几段（不经过协调助手、执行器自己的审批）：背景取任务目标 + 执行器原话，对象和操作按请求类型，影响按类型；建议不写，不编。 */
export function requestContent(input: {
  kind: ApprovalKind;
  summary: string;
  paths?: readonly string[] | undefined;
  goal: string;
  who: string;
  reason?: string | null | undefined;
  /** 项目外只读：outside 普通、sensitive 敏感路径。 */
  read?: 'outside' | 'sensitive' | undefined;
  risk: RiskLevel;
}): Pick<ApprovalContentFields, 'background' | 'change' | 'impact' | 'askWhy'> {
  const objects = input.paths && input.paths.length > 0 ? listOf(input.paths) : input.summary;
  const background = `为了：${input.goal}。${input.reason ? `\n${input.who}说：${input.reason}` : ''}`;
  if (input.read) {
    return {
      background,
      change: `${input.who}要读项目外的文件：${objects}`,
      impact: input.read === 'sensitive' ? '助手会看到凭据或密钥。' : '助手会看到这些文件的内容，不会改。',
      askWhy: input.read === 'sensitive' ? '敏感路径（凭据、密钥之类）只能由你批。' : '读项目外的文件要你同意。',
    };
  }
  const change = {
    command: `${input.who}要运行命令：${input.summary}`,
    file_change: `${input.who}要改文件：${objects}`,
    permissions: `${input.who}要扩展这一轮的权限：${input.summary}`,
    other: `${input.who}要：${input.summary}`,
  }[input.kind];
  const impact = {
    command: input.risk === 'high' ? '高风险：命令可能改动项目外的文件、联网或改写历史。' : '命令在任务的工作目录里运行。',
    file_change: '这些文件会被改写。',
    permissions: '这一轮里执行器会拿到更大的读写或联网权限。',
    other: input.risk === 'high' ? '高风险操作，影响可能超出这个任务。' : '影响限于这个任务。',
  }[input.kind];
  const askWhy = input.risk === 'high' ? '高风险操作按规则要你决定。' : '这个项目的审批设置要你确认这类操作。';
  return { background, change, impact, askWhy };
}

/** 一串文件或对象：最多列 5 个，多了写「等 N 个」。 */
export const listOf = (items: readonly string[]): string => (items.length > 5 ? `${items.slice(0, 5).join('、')} 等 ${items.length} 个` : items.join('、'));

const VIA_WHO: Record<string, string> = { desktop: '你', feishu: '你（飞书）', telegram: '你（Telegram）', coordinator: '协调助手', policy: 'PalDock' };

/**
 * 审批现在的状态（决定和结果分两层）：先「已批准，等待执行」，收到结果再改成成功 / 失败（原因）/ 执行器没有回报。
 * 不把「已批准」写成「已完成」。改版前批准的审批没有结果记录，只写「已批准」。
 */
export function approvalStatusText(a: Pick<ApprovalRecord, 'status' | 'decidedVia' | 'routedTo' | 'outcome' | 'outcomeText'>): string {
  const who = VIA_WHO[a.decidedVia ?? ''] ?? '';
  switch (a.status) {
    case 'pending':
      return a.routedTo === 'coordinator' ? '协调助手在判断' : '等你决定';
    case 'denied':
      return `${who}已拒绝`;
    case 'expired':
      return '已过期（自动拒绝）';
    case 'cancelled':
      return '已取消（任务已叫停或执行器收回了请求）';
    case 'approved': {
      const outcome = approvalOutcomeText(a);
      return outcome ? `${who}已批准，${outcome}` : `${who}已批准`;
    }
  }
}

/** 批准后的结果那一层：等待执行 / 执行成功 / 执行失败（原因）/ 执行器没有回报；没有结果记录（拒绝、改版前的）为 null。 */
export function approvalOutcomeText(a: Pick<ApprovalRecord, 'outcome' | 'outcomeText'>): string | null {
  switch (a.outcome) {
    case 'pending':
      return '等待执行';
    case 'succeeded':
      return `执行成功${a.outcomeText ? `：${a.outcomeText}` : ''}`;
    case 'failed':
      return `执行失败：${a.outcomeText ?? '没有给出原因'}`;
    case 'unreported':
      return `执行器没有回报结果${a.outcomeText ? `（${a.outcomeText}）` : ''}`;
    default:
      return null;
  }
}

/** 敏感路径审批的结果在外部只写到哪一层，细节（可能带路径）到桌面看。 */
const TRIMMED_OUTCOME: Record<string, string> = { pending: '等待执行', succeeded: '执行成功（详情需到桌面查看）', failed: '执行失败（原因需到桌面查看）', unreported: '执行器没有回报结果' };

export const GIT_DOING: Record<GitOpRecord['kind'], string> = { commit: '提交', push: '推送', merge: '合并', index: '恢复暂存区', revert: '撤回' };

/** 撤回卡片的基线（AU-10）：桌面卡片和问题里写同一句。 */
export const REVERT_BASELINE =
  '基线：工作区相对暂存区。只撤还没暂存的；每一行都和助手的写入记录核对上的默认勾上，这一轮期间变的、来源不确定的单列一组、默认不勾；你已经暂存或提交的不撤';

/** 撤回卡片上「不撤」的那一句（没有不撤的为空串）。 */
export function revertKeptText(kept: RevertKept): string {
  const parts = [
    kept.staged > 0 ? `${kept.staged} 块已暂存` : null,
    kept.committed > 0 ? `${kept.committed} 个文件已提交` : null,
    kept.unattributed > 0 ? `${kept.unattributed} 块混了不是这一轮的改动（你在别的时候改的或别的任务的）或没法逐行核对（含二进制）` : null,
    (kept.untrackedDeleted ?? 0) > 0 ? `${kept.untrackedDeleted} 个运行前没进 git 的文件被删了，PalDock 恢复不了` : null,
  ].filter((p): p is string => p !== null);
  return parts.length > 0 ? `不撤：${parts.join('，')}。` : '';
}

/** 撤回卡片里「来源不确定」那组的块数：外部渠道和用话确认不撤这组，只在桌面上勾。 */
export const revertUncertainCount = (hunks: readonly { uncertain?: boolean }[]): number => hunks.filter((h) => h.uncertain).length;

/** Git 卡片现在的状态（同样两层）：确认后先「已批准，正在推送」，结束后「已推送」或「已批准，推送失败：原因」。 */
export function gitOpStatusText(op: Pick<GitOpRecord, 'kind' | 'status' | 'result' | 'confirmedAt'>): string {
  const doing = GIT_DOING[op.kind];
  switch (op.status) {
    case 'proposed':
      return op.confirmedAt ? `已批准，正在${doing}` : '等你确认';
    case 'done':
      return `已${doing}${op.result ? `：${op.result}` : ''}`;
    case 'failed':
      return `已批准，${doing}失败：${op.result ?? '没有给出原因'}`;
    case 'cancelled':
      return op.kind === 'index' ? `已保留现在的暂存区` : '已取消';
    case 'stale':
      return `已作废${op.result ? `：${op.result}` : ''}`;
  }
}

/** 外部聊天卡片里「原文」一节（命令原文、检查命令、目录）最多显示多少字，超出截短。 */
export const REMOTE_RAW_MAX = 600;
/** 命令被截短时外部渠道上不能批准（AU-14 审，监督线程替 Willem 定）：只能拒绝，要批到电脑上看完整命令。 */
export const COMMAND_CLIPPED_TEXT = '命令较长，完整内容在电脑上；这里只能拒绝，要批请到电脑上看完整命令。';

/** 命令类审批在外部卡片上会被截短（看不到完整命令和检查命令）：这时外部渠道只能拒绝。 */
export function commandClippedForRemote(a: ApprovalRecord): boolean {
  return a.kind === 'command' && (approvalView(a, 'external').raw?.trim().length ?? 0) > REMOTE_RAW_MAX;
}

/** 给谁看：桌面（全部）、外部聊天卡片、系统通知（锁屏时另由桌面只写一句，不露正文）。 */
export type ApprovalAudience = 'desktop' | 'external' | 'notification';

export interface ApprovalView {
  status: string;
  /** 批准后的结果那一层（没有为 null）。 */
  outcome: string | null;
  background: string | null;
  change: string;
  /** 可展开的详情：命令原文、文件列表、目录。 */
  raw: string | null;
  impact: string | null;
  /** 执行器自己说的理由；背景里已经带了就为 null（不重复）。 */
  reason: string | null;
  askWhy: string | null;
  suggestion: string | null;
  /** 按渠道裁掉了内容（敏感路径只在桌面显示）。 */
  trimmed: boolean;
}

/** 碰到敏感路径（凭据、密钥之类）的审批：对象、理由和路径只在桌面显示。grantOp 那条兼顾 040 之前按授权判成读敏感、sensitive 没标上的审批。 */
const isSensitiveApproval = (a: Pick<ApprovalRecord, 'sensitive' | 'grantOp'>): boolean => !!a.sensitive || a.grantOp === 'read_sensitive';

/** 裁剪后的一句话按读、改文件、命令分开说（不带路径）。 */
const TRIMMED_CHANGE: Record<'read' | ApprovalRecord['kind'], { change: string; impact: string }> = {
  read: { change: '读取敏感路径（凭据、密钥之类）：需到桌面确认', impact: '助手会看到凭据或密钥。' },
  file_change: { change: '修改敏感路径里的文件（凭据、密钥之类）：需到桌面确认', impact: '助手会改动凭据或密钥文件。' },
  command: { change: '运行一条碰到敏感路径（凭据、密钥之类）的命令：需到桌面确认', impact: '命令会读或改凭据、密钥。' },
  permissions: { change: '扩展权限，涉及敏感路径（凭据、密钥之类）：需到桌面确认', impact: '助手会能碰到凭据或密钥。' },
  other: { change: '一项涉及敏感路径（凭据、密钥之类）的请求：需到桌面确认', impact: '可能碰到凭据或密钥。' },
};

/**
 * 一条审批按渠道该显示的内容。先裁剪再生成：敏感路径的审批在外部卡片和系统通知里只写「需到桌面确认」，
 * 正文、详情、执行器原话、目录、结果里都不带路径。改版前的审批（结构化字段为空）背景用 purpose，改动用摘要。
 */
export function approvalView(a: ApprovalRecord, audience: ApprovalAudience): ApprovalView {
  if (audience !== 'desktop' && isSensitiveApproval(a)) {
    const outcome = a.outcome ? TRIMMED_OUTCOME[a.outcome]! : null;
    const trimmed = TRIMMED_CHANGE[a.access === 'read' || a.grantOp === 'read_sensitive' ? 'read' : a.kind];
    return {
      status: outcome ? `${VIA_WHO[a.decidedVia ?? ''] ?? ''}已批准，${outcome}` : approvalStatusText(a),
      outcome,
      background: null,
      change: trimmed.change,
      raw: null,
      impact: trimmed.impact,
      reason: null,
      askWhy: '涉及敏感路径，详情只在电脑上显示。',
      suggestion: null,
      trimmed: true,
    };
  }
  const raw = [a.detail, a.cwd ? `目录：${a.cwd}` : null].filter(Boolean).join('\n') || null;
  const background = a.change !== null ? a.background : a.purpose;
  const view: ApprovalView = {
    status: approvalStatusText(a),
    outcome: approvalOutcomeText(a),
    background,
    change: a.change ?? a.summary,
    raw,
    impact: a.impact,
    reason: a.reason && !background?.includes(a.reason) ? a.reason : null,
    // 协调助手转过来的：为什么要你决定就是转交原因
    askWhy: a.routedAt ? a.routeReason : a.askWhy,
    suggestion: a.suggestion,
    trimmed: false,
  };
  // 系统通知只要一眼看懂：改动和状态，详情留在桌面
  return audience === 'notification' ? { ...view, background: null, raw: null, impact: null, reason: null, trimmed: true } : view;
}
