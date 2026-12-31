import type { CheckStatus, ReviewDecision } from '@paldock/contracts';
import { REASON } from './reason-text.js';

/**
 * 计划节点的验收闸门：交付范围核对、检查结果与审阅结论的判定。都是纯函数，执行（git、检查命令、审阅 Run）在应用层。
 */

const normalize = (path: string) => path.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');

/** glob 转正则：`**` 跨目录、`*` 和 `?` 不跨 `/`；不带通配符的路径当作文件或目录前缀。 */
function matcher(pattern: string): (file: string) => boolean {
  const p = normalize(pattern);
  if (!/[*?]/.test(p)) return (file) => file === p || file.startsWith(`${p}/`);
  let source = '';
  for (let i = 0; i < p.length; i++) {
    const ch = p[i]!;
    if (ch === '*' && p[i + 1] === '*') {
      // `**/` 匹配零到多级目录，单独的 `**` 匹配任意内容
      if (p[i + 2] === '/') {
        source += '(?:.*/)?';
        i += 2;
      } else {
        source += '.*';
        i += 1;
      }
    } else if (ch === '*') source += '[^/]*';
    else if (ch === '?') source += '[^/]';
    else source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const re = new RegExp(`^${source}$`);
  return (file) => re.test(file);
}

/**
 * 越出交付范围的文件。范围 = 角色的交付范围 ∪ 节点的相关路径；两者都为空表示整个 worktree，不核对。
 * 文件路径是相对 worktree 的 git 路径（`/` 分隔）。
 */
export function outOfScope(files: readonly string[], scope: readonly string[]): string[] {
  if (scope.length === 0) return [];
  const matchers = scope.map(matcher);
  return files.map(normalize).filter((file) => !matchers.some((m) => m(file)));
}

const CHECK_TEXT: Partial<Record<CheckStatus, string>> = { failed: '没通过', timed_out: '超时', error: '没能运行', cancelled: '被中止' };

/** 交给人的两种结局（AU-00）：unmet 如实报告没做到；stuck 卡住（检查没过、被拒、冲突、没报结果等）。 */
export type HumanKind = 'unmet' | 'stuck';

/** 你接受了没达成的节点（AU-00）：节点成功了但仍标「未达成，已由你关闭」，任务不算「已完成」。 */
export const isUnmetClosed = (subtask: { status: string; outcome: string | null }) => subtask.status === 'succeeded' && subtask.outcome === 'unmet';

export type WorkGateOutcome = { outcome: 'human'; reason: string; kind: HumanKind } | { outcome: 'review' } | { outcome: 'passed' } | { outcome: 'rework'; reason: string };

/** 检查命令没过的说法（带退出码）。 */
export const checkFailedText = (exitCode: number | null | undefined) => `检查没过${exitCode === null || exitCode === undefined ? '' : `（退出码 ${exitCode}）`}`;

/** 自动退回到上限交给你时列出每一轮（4.7 第 1 条）：「第 1 轮：检查没过（退出码 1）；第 2 轮：审阅退回：…」。 */
export const roundsText = (rounds: readonly string[]) => rounds.map((r, i) => `第 ${i + 1} 轮：${r}`).join('；');

/**
 * 工作 Run 交付后的第一道关：越界、准备命令失败、检查超时或没能运行就交给人；只有检查没过（退出码不是 0）时先自动退回给同一成员，
 * 和审阅打回合计最多 maxAutoReworks 次（4.7 第 1 条，监督线程 2026-12-04 定：超时、没能运行、被中止照旧交给你）；
 * 否则可写角色交给审阅助手，只读角色（没有改动可审）直接通过。未配置检查命令不算失败。
 */
/** 被 PalDock 拒绝后可以怎么做（2026-12-02 第 2 组实测：缺的文件没提交进仓库，任务工作树里没有，只能去动主仓库）。 */
export const DENIED_OPTIONS = '可以把需要的文件提交进仓库后让它重试、把项目改成共享当前分支，或者放弃这一步';

/** 没报目标达成没有：不能靠助手不说就放行（AU-00）。 */
export const GOAL_MISSING = REASON.goalMissing;

/**
 * 目标达成情况：宿主核实到这一轮起的常驻进程没达成（AU-14，优先于助手自报）、开发助手说没达成，都是「未达成」；
 * 没说是「卡住」；都不是时 undefined。
 */
function goalGate(input: { goalUnmet?: string | undefined; goalMissing?: boolean | undefined; hostUnmet?: string | undefined }): { outcome: 'human'; reason: string; kind: HumanKind } | undefined {
  if (input.hostUnmet !== undefined) return { outcome: 'human', reason: `PalDock 核实这一轮要它启动的进程没有达成：${input.hostUnmet}`, kind: 'unmet' };
  if (input.goalUnmet !== undefined) return { outcome: 'human', reason: `开发助手说这一步的目标没有达成：${input.goalUnmet}`, kind: 'unmet' };
  return input.goalMissing ? { outcome: 'human', reason: GOAL_MISSING, kind: 'stuck' } : undefined;
}

export function gateAfterWork(input: {
  outOfScope: readonly string[];
  checkStatus: CheckStatus;
  prepareStatus?: CheckStatus | null;
  writable: boolean;
  /** 这一轮被 PalDock 拒绝的操作（受保护路径等），最后一条的原因。 */
  deniedByHost?: string | undefined;
  /** 这一轮有没有产出：有改动或写了交接说明。 */
  produced?: boolean;
  /** 开发助手交接时说目标没达成（submit_result goalMet=false），这里带它的交接摘要。 */
  goalUnmet?: string | undefined;
  /** 这一轮没交 submit_result，或交了但没说目标达成没有（AU-00：必填，缺了不算通过）。 */
  goalMissing?: boolean;
  /** 宿主核实这一轮经 start_service 起的进程没达成（AU-14），带原因。 */
  hostUnmet?: string | undefined;
  checkExitCode?: number | null;
  /** 检查命令跑了多久（秒）：超时时写进原因。 */
  checkSeconds?: number | null;
  /** 之前已经自动退回的次数（检查退回加审阅退回，你点的不算）和上限；不给上限就不自动退回。 */
  previousReworks?: number;
  maxAutoReworks?: number;
  /** 之前每一轮自动退回的原因（按先后），到上限时列出来。 */
  rounds?: readonly string[];
}): WorkGateOutcome {
  // 如实报告了失败不等于完成：不送审、不算成功，交给人（2026-12-02 飞书复测：脚本缺失也被验收通过、任务记成功）
  const goal = goalGate(input);
  if (goal?.kind === 'unmet') return goal;
  // 被拒了又什么都没交：审了也只能退回重做，重做还是被拒（实测空转 5 次），直接交给人
  if (input.deniedByHost && input.produced === false) {
    return { outcome: 'human', reason: `这一步被 PalDock 拒绝了，没有产出：${input.deniedByHost}。${DENIED_OPTIONS}`, kind: 'stuck' };
  }
  // 没说目标达成没有：和越界、检查失败一起列出来，你一次看全
  const problems: string[] = goal ? [goal.reason] : [];
  if (input.outOfScope.length > 0) {
    const shown = input.outOfScope.slice(0, 5).join('、');
    problems.push(`越出交付范围：${shown}${input.outOfScope.length > 5 ? ` 等 ${input.outOfScope.length} 个文件` : ''}`);
  }
  // 准备命令失败时检查命令没有跑，只报准备命令
  const prepare = input.prepareStatus ? CHECK_TEXT[input.prepareStatus] : undefined;
  const check = CHECK_TEXT[input.checkStatus];
  // 只有检查没过：先退回同一成员重做（自动退回没用完时），不送审
  if (problems.length === 0 && !prepare && input.checkStatus === 'failed' && input.maxAutoReworks !== undefined) {
    const reason = checkFailedText(input.checkExitCode);
    const previous = input.previousReworks ?? 0;
    if (previous < input.maxAutoReworks) return { outcome: 'rework', reason };
    return { outcome: 'human', reason: `自动退回已经 ${previous} 次，这次检查仍没过。${roundsText([...(input.rounds ?? []), reason])}`, kind: 'stuck' };
  }
  if (prepare) problems.push('准备命令失败');
  else if (input.checkStatus === 'timed_out' && input.checkSeconds) problems.push(`检查命令超时（跑了 ${input.checkSeconds} 秒没结束）`);
  else if (check) problems.push(`检查命令${check}`);
  if (problems.length > 0) return { outcome: 'human', reason: problems.join('；'), kind: 'stuck' };
  return input.writable ? { outcome: 'review' } : { outcome: 'passed' };
}

/** 审阅意见里「要你来定」的说法：权限、授权、审批、工作目录或写入范围的配置、用户决定、不得绕过拒绝。 */
const NEEDS_USER = /(权限|授权|审批|需要用户|用户决定|由用户|你来决定|工作目录.{0,6}配置|写入范围|不得绕过|不能绕过)/;

/** 审阅那一轮没做成（额度、报错、退出 PalDock）、做完了却没交结论：交付本身没有被审过，不是审出了问题。 */
const REVIEW_FAILED = '审阅没有完成：';
const NO_VERDICT = '审阅助手没有给出结论';
export const reviewFailed = (why: string): string => `${REVIEW_FAILED}${why}`;
/** 等你决定的这一步是不是卡在审阅没出结论上（按原因判断，和 isResumeFailure 同一种做法）：是的话可以「再审一次」，不用重做。 */
export const reviewUnfinished = (reason: string | null | undefined): boolean => !!reason && (reason.startsWith(REVIEW_FAILED) || reason === NO_VERDICT);

/** 审阅助手明确说对照原话没做到（交 blocked 或说没做到）：未达成；没说的算卡住。 */
const unmetIf = (verdict: { requirementMet?: boolean | null }): HumanKind => (verdict.requirementMet === false ? 'unmet' : 'stuck');

export type ReviewGateOutcome = { outcome: 'passed' } | { outcome: 'rework'; reason: string } | { outcome: 'human'; reason: string; kind: HumanKind };

/**
 * 审阅 Run 结束后：通过放行；退回且自动轮数没用完就回到开发助手的会话重做；
 * 审阅失败、没交结论、或自动退回已满 maxAutoReworks 轮，交给人。previousReworks 是这次之前审阅助手已退回的次数。
 */
export function gateAfterReview(input: {
  /** requirementMet：审阅助手对照你的原话判的做到了没有；只有 true 才可能通过（AU-00）。 */
  verdict: { decision: ReviewDecision; note: string | null; requirementMet?: boolean | null } | undefined;
  failure: string | undefined;
  previousReworks: number;
  maxAutoReworks: number;
  /** 这一轮工作被 PalDock 拒绝过的操作（受保护路径等）：退回重做也过不去，直接交给人（2026-12-02 实测空转 5 次）。 */
  deniedByHost?: string | undefined;
  /** 这一轮工作有没有产出（改动或交接说明）；连着两轮都没有产出就不再重做。 */
  produced?: boolean;
  /** 开发助手说目标没达成：审阅就算给了通过也不算，交给人。 */
  goalUnmet?: string | undefined;
  /** 开发助手没说目标达成没有：审阅通过也不算。 */
  goalMissing?: boolean;
  /** 宿主核实这一轮经 start_service 起的进程没达成（AU-14）：审阅通过也不算。 */
  hostUnmet?: string | undefined;
  /** 之前每一轮自动退回的原因（按先后），到上限时列出来。 */
  rounds?: readonly string[];
}): ReviewGateOutcome {
  const { verdict, failure, previousReworks, maxAutoReworks, deniedByHost, produced } = input;
  if (failure) return { outcome: 'human', reason: reviewFailed(failure), kind: 'stuck' };
  if (!verdict) return { outcome: 'human', reason: NO_VERDICT, kind: 'stuck' };
  if (verdict.decision === 'accept') {
    const goal = goalGate(input);
    if (goal) return goal;
    // 审阅必须对照你的原话明确说做到了：没说或说没做到，通过也不算
    if (verdict.requirementMet !== true) {
      return { outcome: 'human', reason: `审阅助手没有确认对照你的原话已经做到，不能算完成：${verdict.note ?? '（没有写理由）'}`, kind: unmetIf(verdict) };
    }
    return { outcome: 'passed' };
  }
  const note = verdict.note ?? '（没有写理由）';
  if (deniedByHost) {
    return { outcome: 'human', reason: `这一步被 PalDock 拒绝了，重做也过不去，需要你决定：${deniedByHost}。${DENIED_OPTIONS}。审阅意见：${note}`, kind: 'stuck' };
  }
  // 审阅意见本身说要权限、要改配置或要你决定：重做解决不了，交给人
  if (NEEDS_USER.test(note)) return { outcome: 'human', reason: `审阅助手说这一步要你来定：${note}`, kind: unmetIf(verdict) };
  // 已经退回过一次、这一轮还是什么都没交：不再循环
  if (produced === false && previousReworks >= 1) return { outcome: 'human', reason: `退回重做后这一轮仍然没有产出，不再自动重做：${note}`, kind: 'stuck' };
  if (previousReworks >= maxAutoReworks) {
    const rounds = input.rounds?.length ? `${roundsText([...input.rounds, `审阅退回：${note}`])}` : '';
    return { outcome: 'human', reason: `自动退回已经 ${previousReworks} 次，这次审阅仍退回：${note}${rounds ? `。${rounds}` : ''}`, kind: 'stuck' };
  }
  return { outcome: 'rework', reason: note };
}
