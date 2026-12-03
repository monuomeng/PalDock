import { CodedError, type GrantExceptionRecord, type MemberProfile, type ProfileDelivery, type ProfileGap, type ProfilePermissions, type ProfileItem, type RunRecord, type StorePort, type TaskDetail, type TaskGrantScope, type TaskMemberView } from '@paldock/contracts';
import { enforcementGaps, exceptionHonored, exceptionLines, grantLines, grantRules, redact, SHARED_BRANCH_LINE } from '@paldock/domain';
import { COORDINATOR_ROLE, memberNodeKey, membersOf, REVIEWER_ROLE } from './members.js';
import { mainInstructions, roleInstructions } from './prompts.js';
import { skipsReview, writableRole } from './review-gate.js';
import type { NameOf } from './team-timeline.js';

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

/**
 * 交付给谁（按现在的计划）：步骤成员的交付先送审阅（只读角色、项目设了免审阅的角色不送，同 review-gate），再给依赖它的下一步的成员
 * （还没分成员的按步骤各列一条）；没有下一步的合入任务分支后由你验收。名下步骤都不在现在的计划里的，没有要交的。
 * 单子任务的任务直接交给你。审阅助手的结论交 PalDock 验收，协调助手的结论在对话里交给你。
 */
function deliveriesOf(store: StorePort, detail: TaskDetail, member: TaskMemberView, nameOf: NameOf): ProfileDelivery[] {
  const you = (why: string): ProfileDelivery => ({ memberId: null, name: '你', why });
  if (member.role === COORDINATOR_ROLE) return [you('计划、派工和请示的结论在对话里交给你')];
  if (member.role === REVIEWER_ROLE) return [{ memberId: null, name: 'PalDock', why: '审阅结论交给验收：通过就合入任务分支，退回就交回那一步的成员重做' }];
  if (!detail.plan) return [you('交付由你验收')];
  const nodes = detail.plan.nodes.map((n) => n.node);
  const mine = new Set(member.steps);
  if (!nodes.some((n) => mine.has(n.key))) return [];
  const members = membersOf(detail);
  const out: ProfileDelivery[] = [];
  if (writableRole(store, detail.workspace.id, member.role) && !skipsReview(store, detail.workspace.id, member.role)) {
    const reviewer = members.find((m) => m.role === REVIEWER_ROLE);
    out.push({ memberId: reviewer?.id ?? null, name: reviewer?.name ?? nameOf(REVIEWER_ROLE), why: '交付先送审阅' });
  }
  const next = new Map<string, { memberId: string | null; name: string; steps: string[] }>();
  for (const node of nodes) {
    if (mine.has(node.key) || !node.dependsOn.some((d) => mine.has(d))) continue;
    const owner = members.find((m) => m.steps.includes(node.key));
    const key = owner?.id ?? node.key;
    const entry = next.get(key) ?? { memberId: owner?.id ?? null, name: owner?.name ?? nameOf(node.role), steps: [] };
    entry.steps.push(`「${node.title}」`);
    next.set(key, entry);
  }
  for (const { memberId, name, steps } of next.values()) out.push({ memberId, name, why: `接着做${steps.join('、')}${memberId ? '' : '（还没分到成员）'}` });
  return next.size > 0 ? out : [...out, you('没有下一步：合入任务分支后由你验收')];
}

/** 角色现在的默认说明：协调助手按项目的工作模式（单人 / 团队），其余按角色。脱敏后给。 */
function roleTemplate(store: StorePort, detail: TaskDetail, member: TaskMemberView, nameOf: NameOf): string {
  const project = detail.workspace;
  const profile = store.userProfile.get()?.body;
  if (member.role !== COORDINATOR_ROLE) return redact(roleInstructions({ name: member.role, displayName: nameOf(member.role) }, project, profile));
  return redact(mainInstructions(project, store.projectSettings.get(project.id), profile));
}

/**
 * 批过的例外，在那次 Run 结束时（还没结束的按现在）生效的：那时已经批了、还没撤销。
 * 在那次的授权下算不算数：本来就直接做的算；其余同 routeByGrant（exceptionHonored）。
 */
function exceptionsOf(all: readonly GrantExceptionRecord[], tiers: TaskGrantScope['tiers'], until: string | null): ProfilePermissions['exceptions'] {
  return all
    .filter((e) => (until === null ? e.revokedAt === null : e.at <= until && (e.revokedAt === null || e.revokedAt > until)))
    .map(({ fingerprint: _, revokedAt: __, ...e }) => ({ ...e, applies: tiers[e.op] === 'allowed' || exceptionHonored(tiers[e.op], e) }));
}

/** 有就给值，没有就写原因。 */
const item = <T, V>(source: T | undefined, gap: ProfileGap, pick: (source: T) => V): ProfileItem<V> => (source ? { value: pick(source) } : { missing: gap });

export function memberProfile(store: StorePort, detail: TaskDetail, nameOf: NameOf, memberId: string, runId?: string | null): MemberProfile {
  const member = membersOf(detail).find((m) => m.id === memberId);
  if (!member) throw new CodedError('not_found', '这个任务里没有这个成员');
  const coordinator = member.role === COORDINATOR_ROLE;
  const mine = runsOf(store, detail, member);
  const asked = runId ? askedRun(store, member, mine, runId) : undefined;
  const picked = asked ?? mine.sort((a, b) => a.run.startedAt.localeCompare(b.run.startedAt)).at(-1);
  const head = {
    member,
    deliversTo: deliveriesOf(store, detail, member, nameOf),
    roleTemplate: roleTemplate(store, detail, member, nameOf),
    basis: asked ? ('run' as const) : ('current' as const),
    note: runId && !asked ? '这条发言不在这个成员自己的某次运行里，下面是它现在的资料' : null,
  };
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
      const exceptions = exceptionsOf(store.grants.exceptionHistory(detail.task.id), g.scope.tiers, run.endedAt);
      return {
        workspaceMode: g.workspaceMode,
        readDirs: g.scope.readDirs,
        writeDirs: g.scope.writeDirs,
        network: g.scope.network,
        rules: rules.map(({ op, route, reason }) => ({ op, route, reason })),
        lines: [...grantLines(rules), ...exceptionLines(exceptions, g.scope.tiers), ...(g.workspaceMode === 'current' ? [SHARED_BRANCH_LINE] : [])],
        limits: enforcementGaps(g.executor, g.platform, g.scope, (op) => g.enforcement[op] ?? 'unverified'),
        exceptions,
      };
    }),
  };
}
