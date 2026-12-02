import { CodedError, type MemberProfile, type ProfileGap, type ProfileItem, type RunRecord, type StorePort, type TaskDetail, type TaskMemberView } from '@paldock/contracts';
import { enforcementGaps, grantLines, grantRules, SHARED_BRANCH_LINE } from '@paldock/domain';
import { COORDINATOR_ROLE, memberNodeKey, membersOf, REVIEWER_ROLE } from './members.js';

/**
 * 成员资料面板的数据（AU-05）：把成员（AU-04）、那次 Run 的运行快照（AU-03）和授权快照合起来。只读，只走桌面。
 * 点成员给现在的资料（名下最近一次 Run）；点历史发言给那次 Run 的资料。不拿现在的设置去补旧 Run：
 * 改版前没记的逐项写「当时未记录」，Run 所在的对话删了写「随对话删除」。
 */

/** 一次 Run 和它所在的步骤（协调助手的回合不在步骤里，为 null）。 */
type StepRun = { run: RunRecord; nodeKey: string | null };

/** 任务里各步骤的 Run（单子任务按一步算，步骤键是子任务 ID，和成员的步骤一致）。 */
function runsOfTask(detail: TaskDetail): StepRun[] {
  if (detail.subtask) return detail.runs.map((d) => ({ run: d.run, nodeKey: detail.subtask!.id }));
  return (detail.plan?.nodes ?? []).flatMap((n) => n.runs.map((d) => ({ run: d.run, nodeKey: n.node.key })));
}

/** 这次 Run 是不是这个成员跑的：派工记下了成员的按记录；改版前的按归属推断（审阅成员跑审阅 Run，步骤成员跑名下步骤的工作 Run）。 */
function owns(member: TaskMemberView, { run, nodeKey }: StepRun): boolean {
  if (run.memberId !== null) return run.memberId === member.id;
  if (member.role === REVIEWER_ROLE) return run.purpose === 'review';
  return run.purpose === 'work' && nodeKey !== null && member.steps.includes(nodeKey);
}

/** 记了成员的 Run 和它的步骤（协调助手的回合不在步骤里）。 */
function stepRun(store: StorePort, member: TaskMemberView, run: RunRecord): StepRun {
  const subtask = member.role === COORDINATOR_ROLE ? undefined : store.tasks.getSubtask(run.subtaskId);
  return { run, nodeKey: subtask ? memberNodeKey(subtask) : null };
}

/**
 * 成员名下的 Run：协调助手是提出当前计划和已确认计划的对话回合；其余是任务现在各步骤里它跑的。
 * 再加上挂在它名下最近的一次（代批回合、计划改版前的步骤都不在上面）。
 */
function runsOf(store: StorePort, detail: TaskDetail, member: TaskMemberView): StepRun[] {
  const listed =
    member.role === COORDINATOR_ROLE
      ? [detail.plan?.plan, store.plans.confirmedPlan(detail.task.id)].flatMap((p) => {
          const run = p?.proposedByRunId ? store.runs.getRun(p.proposedByRunId) : undefined;
          return run ? [{ run, nodeKey: null }] : [];
        })
      : runsOfTask(detail).filter((r) => owns(member, r));
  const latest = store.runs.latestOfMember(member.id);
  return latest && !listed.some((r) => r.run.id === latest.id) ? [...listed, stepRun(store, member, latest)] : listed;
}

/** 点的那条发言的 Run 是不是这个成员的：在名下列表里，或者记着这个成员（较早的代批回合、计划改版前的步骤）。 */
function askedRun(store: StorePort, member: TaskMemberView, mine: readonly StepRun[], runId: string): StepRun | undefined {
  const listed = mine.find((r) => r.run.id === runId);
  if (listed) return listed;
  const run = store.runs.getRun(runId);
  return run?.memberId === member.id ? stepRun(store, member, run) : undefined;
}

/** 没有运行快照的原因：对话删了（只有协调助手的对话回合会这样）；还在启动；改版后的 Run 没下发就结束了；其余是改版前没记。 */
function launchGap(store: StorePort, run: RunRecord): ProfileGap {
  if (run.sessionId && store.coordinator.sessionDeleted(run.sessionId)) return '随对话删除';
  if (run.status === 'starting') return '还在启动';
  return run.memberId !== null ? '没下发就结束了' : '当时未记录';
}

/** 有就给值，没有就写原因。 */
const item = <T, V>(source: T | undefined, gap: ProfileGap, pick: (source: T) => V): ProfileItem<V> => (source ? { value: pick(source) } : { missing: gap });

export function memberProfile(store: StorePort, detail: TaskDetail, memberId: string, runId?: string | null): MemberProfile {
  const member = membersOf(detail).find((m) => m.id === memberId);
  if (!member) throw new CodedError('not_found', '这个任务里没有这个成员');
  const coordinator = member.role === COORDINATOR_ROLE;
  const mine = runsOf(store, detail, member);
  const asked = runId ? askedRun(store, member, mine, runId) : undefined;
  const picked = asked ?? mine.sort((a, b) => a.run.startedAt.localeCompare(b.run.startedAt)).at(-1);
  const head = { member, basis: asked ? ('run' as const) : ('current' as const), note: runId && !asked ? '这条发言不在这个成员自己的某次运行里，下面是它现在的资料' : null };
  if (!picked) {
    const gap = { missing: '还没开工' as const };
    return { ...head, run: null, work: member.statusText, runtime: gap, workplace: gap, requirementVersion: gap, segments: gap, permissions: gap };
  }
  const { run, nodeKey } = picked;
  const step = nodeKey === null ? null : (detail.plan?.nodes.find((n) => n.node.key === nodeKey)?.node.title ?? detail.task.title);
  const launch = store.launches.get(run.id);
  const gap = launch ? '当时未记录' : launchGap(store, run);
  const grant = store.grants.ofRun(run.id);
  return {
    ...head,
    run: { id: run.id, purpose: run.purpose, status: run.status, attempt: run.attempt, nodeKey, startedAt: run.startedAt, endedAt: run.endedAt },
    work: asked ? (step ?? member.duty) : member.statusText,
    // Run 自己记着执行器和配置的模型（P4-11），没有快照也照实给
    runtime: { value: { runtime: launch?.runtime ?? run.runtime, modelConfigured: launch ? launch.modelConfigured : run.model, modelReported: launch?.modelReported ?? null } },
    workplace: item(launch, gap, (l) => ({ cwd: l.cwd, branch: l.branch, head: l.head })),
    requirementVersion: item(launch, gap, (l) => l.requirementVersion),
    segments: item(launch, gap, (l) => l.segments),
    // 授权快照和运行快照都在开工时写，没有时原因相同（P4-13 之后、AU-03 之前的 Run 只有授权快照）
    permissions: item(grant, coordinator ? '协调助手不领任务授权' : gap, (g) => {
      const rules = grantRules(g.scope);
      return {
        workspaceMode: g.workspaceMode,
        readDirs: g.scope.readDirs,
        writeDirs: g.scope.writeDirs,
        network: g.scope.network,
        rules: rules.map(({ op, route, reason }) => ({ op, route, reason })),
        lines: [...grantLines(rules), ...(g.workspaceMode === 'current' ? [SHARED_BRANCH_LINE] : [])],
        limits: enforcementGaps(g.executor, g.platform, g.scope, (op) => g.enforcement[op] ?? 'unverified'),
      };
    }),
  };
}
