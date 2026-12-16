/**
 * 设置首页的「改动即预览」（AU-07）：把「谁替我批、什么事还会打扰我」的当前选项翻译成几句话，保存前就显示。
 * 每句话都由实际做判断的规则算出来（deriveScope + routeByGrant、canApproveRemotely、mayInterrupt），
 * 审批卡片上「为什么要你决定」也用同一个 routeReason，保证预览和实际行为说的是同一件事。纯函数。
 * 说的是开发助手在项目授权下的走法；只读角色、在项目页给角色单独设的审批严格度、按工作区方式的拒绝，单独写一句提醒。
 */
import type { FocusState, GrantException, GrantOp, GrantRuleView, ProjectGrant, RemoteApprovalLevel, RiskLevel, SettingsPreview, TaskGrantScope } from '@paldock/contracts';
import { canApproveRemotely } from './approval-policy.js';
import { focusActive, mayInterrupt } from './focus.js';
import { alwaysAsks, grantScope, OP_TEXT, routeByGrant, routeReason } from './task-grant.js';

export type { SettingsPreview } from '@paldock/contracts';
export type GrantChoice = Pick<ProjectGrant, 'access' | 'approver' | 'network'>;

export interface SettingsPreviewInput {
  grant: GrantChoice;
  remoteApprovalLevel: RemoteApprovalLevel;
  /** 现在的免打扰（可能已过期，按 nowMs 判断）。 */
  focus: FocusState | undefined;
  nowMs: number;
  /** 项目的工作区方式：共享当前分支时，助手自己跑的提交、推送、合并命令一律拒绝。 */
  workspaceMode?: 'current' | 'worktree' | undefined;
  /** 按哪个角色预览；默认开发助手。 */
  role?: string;
  /** 免打扰结束时间怎么写（应用层按你的时区给）；缺省写 UTC 的「时:分」。 */
  clock?: (iso: string) => string;
}

const RISKS: readonly RiskLevel[] = ['low', 'medium', 'high'];
const RISK_TEXT: Record<RiskLevel, string> = { low: '低风险', medium: '中风险', high: '高风险' };

export interface GrantRule extends GrantRuleView {
  /** 不管项目授权怎么设都问你（规则，不是你的设置）。 */
  fixed: boolean;
}

/** 一份授权范围里各类操作怎么走、为什么（按范围里的角色）。设置预览和成员资料（AU-05，按那次 Run 的授权快照）共用。 */
export function grantRules(scope: TaskGrantScope): GrantRule[] {
  return (Object.keys(scope.tiers) as GrantOp[]).map((op) => ({
    op,
    route: routeByGrant(scope, [], op, null),
    reason: routeReason(op, scope.tiers[op], scope.role),
    fixed: alwaysAsks(op, scope.role),
  }));
}

/** 按走法归成几句：助手直接做 / 协调助手判断 / 按你的设置问你 / 按规则总是问你。 */
export function grantLines(rules: readonly GrantRule[]): string[] {
  const line = (label: string, pick: (r: GrantRule) => boolean) => {
    const names = rules.filter(pick).map((r) => OP_TEXT[r.op]);
    return names.length > 0 ? [`${label}：${names.join('、')}。`] : [];
  };
  return [
    ...line('助手直接做', (r) => r.route === 'allow'),
    ...line('协调助手按授权判断，拿不准或它不在时直接问你', (r) => r.route === 'coordinator'),
    ...line('按你的设置会问你', (r) => r.route === 'user' && !r.fixed),
    ...line('按规则总是问你', (r) => r.route === 'user' && r.fixed),
  ];
}

/**
 * 设置首页保存「谁替我批」后写在底部的话（AU-07）。和实际行为对齐、由 p4-task-grant 的用例守住：
 * 授权在每一步（Run）开始时记一份快照，正在跑的那一步按快照做完；项目授权一改，按旧授权批过的同范围例外作废；
 * 外部渠道的审批等级在点按钮时按项目现在的等级判断。
 */
export const SAVED_GRANT_NOTE = '正在跑的那一步按它开始时的设置做完，之后开始的步骤按新的走；按旧设置批过的「同范围不再问」一并作废。';
export const SAVED_REMOTE_NOTE = '在飞书 / Telegram 上能批到哪一级马上按新的，已经发出去的审批也在点的时候按新的判断。';

/** 共享当前分支时多说的一句（这条拒绝不在授权档位里，宿主按命令拦）。 */
export const SHARED_BRANCH_LINE = '项目用共享当前分支：助手自己运行的提交、推送、合并命令一律拒绝，由你在对话里指挥。';

/** 批过的例外里还算数、本来又要问的，归成一句「这个任务里批过、同范围不再问」（成员资料用，AU-05）。 */
export function exceptionLines(exceptions: readonly (Pick<GrantException, 'op' | 'label' | 'decidedBy'> & { applies: boolean })[], tiers: TaskGrantScope['tiers']): string[] {
  const kept = new Set(exceptions.filter((e) => e.applies && tiers[e.op] !== 'allowed').map((e) => `${OP_TEXT[e.op]}「${e.label}」（${e.decidedBy === 'you' ? '你' : '协调助手'}批的）`));
  return kept.size > 0 ? [`这个任务里批过、同范围不再问：${[...kept].join('、')}。`] : [];
}

/**
 * 预览末尾那句（0.4.0 挡发布 #6）：项目页按角色设审批严格度的入口 P4 就去掉了，不再说「以那里为准」；
 * 库里留着的 high_only 按默认算，all 照旧每条都问，没有入口改回。桌面设置首页「每类操作现在怎么走」下面是同一句。
 */
export const ROLES_NOTE = '以上按开发助手说；审阅、调研助手只读，改文件一律问你。0.3.x 时在项目页给某个助手设过「每条都审批」的，那个助手仍然每条都问你（现在没有入口改回）。';

/** 当前选项翻译成的几句话。 */
export function settingsPreview(input: SettingsPreviewInput): SettingsPreview {
  const rules = grantRules(grantScope(input.grant, input.role ?? 'developer'));
  const approve = [
    ...grantLines(rules),
    ...(input.workspaceMode === 'current' ? [SHARED_BRANCH_LINE] : []),
    ROLES_NOTE,
  ];
  return {
    rules: rules.map(({ op, route, reason, fixed }) => ({ op, route, reason, name: OP_TEXT[op], fixed })),
    approve,
    saved: { grant: SAVED_GRANT_NOTE, remote: SAVED_REMOTE_NOTE },
    remote: remoteSentence(input.remoteApprovalLevel),
    disturb: disturbSentences(input.focus, input.nowMs, input.clock ?? ((iso) => `${iso.slice(11, 16)} UTC`)),
  };
}

/** 外部渠道能批到哪一级：按 canApproveRemotely 逐级试出来。批不了的只发提醒、不带按钮（notifier 的做法）。 */
function remoteSentence(level: RemoteApprovalLevel): string {
  const ok = RISKS.filter((riskLevel) => canApproveRemotely(level, { riskLevel, kind: 'command' }));
  const rest = RISKS.filter((r) => !ok.includes(r)).map((r) => RISK_TEXT[r]);
  const head =
    ok.length === 0
      ? '在飞书 / Telegram 上只发提醒，审批都到电脑上处理'
      : `在飞书 / Telegram 上可以批准或拒绝${ok.map((r) => RISK_TEXT[r]).join('、')}的审批${rest.length > 0 ? `；${rest.join('、')}的只发提醒，到电脑上处理` : ''}`;
  return `${head}；碰到敏感路径（凭据、密钥之类）的一律到电脑上批。`;
}

/** 带例外的免打扰却没点名任何例外（托盘、桌宠、/dnd 开的就是这样）：效果和完全静音一样。 */
export const NO_EXCEPTION_LINE = '没有选例外：等于完全静音，什么都不打断。';

/** 三类事项（要你决定、结果与进度、阻塞）在例外内外此刻会不会打断你：按 mayInterrupt 试出来。 */
function disturbSentences(focus: FocusState | undefined, nowMs: number, clock: (iso: string) => string): string[] {
  if (!focusActive(focus, nowMs)) {
    return ['要你决定的事和阻塞会提醒你；结果和进度在你没看着对话页时提醒。', '同一件事最多打断一次，没人处理的审批再提醒一次。'];
  }
  const nextDay = Date.parse(focus.until) - nowMs > 12 * 3_600_000;
  const lines = [`免打扰到${nextDay ? '明天' : ''} ${clock(focus.until)}：要你决定的事、进度和阻塞先攒着，结束时给你一份摘要；审批照常按时过期。`];
  const through = focus.exceptions.filter((e) => mayInterrupt(focus, { class: 'blocker', workspaceId: e.kind === 'workspace' ? e.id : '', taskId: e.kind === 'task' ? e.id : null }, nowMs).interrupt);
  if (through.length > 0) lines.push(`例外：${through.map((e) => e.label).join('、')}里阻塞的事项仍然立即提醒你（要你决定的事、进度不打断）。`);
  else if (focus.mode === 'silent') lines.push('完全静音：例外也不打断。');
  else lines.push(NO_EXCEPTION_LINE);
  return lines;
}
