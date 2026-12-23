import type {
  DispatchRecord,
  MemberStatus,
  StorePort,
  SubtaskRecord,
  TaskDetail,
  TaskMemberRecord,
  TaskMemberView,
  TimelineEntry,
  TimelineNodeState,
} from '@paldock/contracts';
import type { NameOf, TimelineUnit } from './team-timeline.js';

/**
 * 任务群成员（AU-04）：成员怎么分、显示名、状态。规则见 contracts/members.ts。
 * 状态不调模型：步骤成员从团队动态的节点状态和子任务状态推；审阅成员看有没有步骤在审阅；协调助手看有没有步骤在等它。
 */

export const COORDINATOR_ROLE = 'coordinator';
export const REVIEWER_ROLE = 'reviewer';
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** 计划的一步（单子任务的任务就一步，键是子任务 ID）。 */
export interface MemberStepInput {
  key: string;
  role: string;
  dependsOn: readonly string[];
}

/** 成员对应的步骤键：计划节点用节点键，单子任务用子任务 ID（和团队动态的节点键一致）。 */
export const memberNodeKey = (subtask: Pick<SubtaskRecord, 'id' | 'nodeKey'>): string => subtask.nodeKey ?? subtask.id;

/** 任务详情里的成员（单子任务在详情上，计划任务在计划上）；没有团队动态的为空。 */
export const membersOf = (detail: Pick<TaskDetail, 'members' | 'plan'>): TaskMemberView[] => detail.members ?? detail.plan?.members ?? [];

/** 按依赖排的顺序（同层保持计划里的顺序）：上游总在下游前面。 */
function ordered(steps: readonly MemberStepInput[]): MemberStepInput[] {
  const keys = new Set(steps.map((s) => s.key));
  const done = new Set<string>();
  const out: MemberStepInput[] = [];
  while (out.length < steps.length) {
    const next = steps.find((s) => !done.has(s.key) && s.dependsOn.every((d) => done.has(d) || !keys.has(d))) ?? steps.find((s) => !done.has(s.key))!;
    done.add(next.key);
    out.push(next);
  }
  return out;
}

/** 每一步的全部上游（沿依赖一直往上）。 */
function upstreamOf(steps: readonly MemberStepInput[]): Map<string, Set<string>> {
  const byKey = new Map(steps.map((s) => [s.key, s]));
  const memo = new Map<string, Set<string>>();
  const walk = (key: string): Set<string> => {
    const known = memo.get(key);
    if (known) return known;
    const set = new Set<string>();
    memo.set(key, set); // 有环时不死循环
    for (const d of byKey.get(key)?.dependsOn ?? []) {
      if (!byKey.has(d)) continue;
      set.add(d);
      for (const up of walk(d)) set.add(up);
    }
    return set;
  };
  for (const s of steps) walk(s.key);
  return memo;
}

interface Slot {
  id: string;
  role: string;
  seq: number;
}

/**
 * 给还没归属的步骤分成员（2026-12-02 监督线程定）：按依赖顺序逐个放，放进这个角色里第一个「名下最后一步是它的上游」的成员
 * （名下还没有步骤的成员也能放）；没有就新开一个。这样同一成员名下的步骤一定是一条先后链，可能同时进行的才会分到两个成员。
 * 已经归属的不动；assigned 原地补上新的归属，返回新分的步骤键。
 */
export function placeSteps(steps: readonly MemberStepInput[], assigned: Map<string, string>, slots: Slot[], create: (role: string) => Slot): string[] {
  const order = ordered(steps);
  const position = new Map(order.map((s, i) => [s.key, i]));
  const upstream = upstreamOf(steps);
  const lastOf = (memberId: string) => {
    let last: string | undefined;
    for (const [key, owner] of assigned) if (owner === memberId && position.has(key) && (last === undefined || position.get(key)! > position.get(last)!)) last = key;
    return last;
  };
  const placed: string[] = [];
  for (const step of order) {
    if (assigned.has(step.key)) continue;
    const candidates = slots.filter((s) => s.role === step.role).sort((a, b) => a.seq - b.seq);
    let slot = candidates.find((s) => {
      const last = lastOf(s.id);
      return last === undefined || upstream.get(step.key)!.has(last);
    });
    if (!slot) {
      slot = create(step.role);
      slots.push(slot);
    }
    assigned.set(step.key, slot.id);
    placed.push(step.key);
  }
  return placed;
}

/** 任务现在的步骤：单子任务就一步；计划任务取已确认的最新一版计划。 */
function stepsOfTask(store: StorePort, taskId: string): MemberStepInput[] {
  const single = store.tasks.getSubtaskOfTask(taskId);
  if (single) return [{ key: single.id, role: single.role, dependsOn: [] }];
  const plan = store.plans.confirmedPlan(taskId);
  return plan ? store.plans.nodes(plan.id).map((n) => ({ key: n.key, role: n.role, dependsOn: n.dependsOn })) : [];
}

/** 把任务现在还没归属的步骤分给成员并存库（派工时调用；已经定下的不重算）。返回步骤键 → 成员 ID。 */
export function assignSteps(store: StorePort, taskId: string, steps: readonly MemberStepInput[]): Map<string, string> {
  return store.transaction(() => {
    const assigned = new Map(store.members.steps(taskId).map((s) => [s.nodeKey, s.memberId]));
    if (steps.every((s) => assigned.has(s.key))) return assigned;
    const placed = placeSteps(steps, assigned, store.members.ofTask(taskId), (role) => store.members.create(taskId, role));
    for (const key of placed) store.members.assign(taskId, key, assigned.get(key)!);
    return assigned;
  });
}

/**
 * 这次派工派给哪个成员：审阅派给审阅成员；其余按步骤归属。不管派给谁，先把任务现在的步骤都分好存库——
 * 否则改版前的任务一旦有了审阅、协调助手的记录，就不再走推断，步骤成员会丢。
 * 不在计划里的步骤（不该有，兜底）记到这个角色的第一个成员名下。
 */
export function memberOfDispatch(store: StorePort, taskId: string, subtask: SubtaskRecord, review: boolean): string {
  return store.transaction(() => {
    const assigned = assignSteps(store, taskId, stepsOfTask(store, taskId));
    if (review) return store.members.ensureRole(taskId, REVIEWER_ROLE).id;
    const key = memberNodeKey(subtask);
    const owner = assigned.get(key);
    if (owner) return owner;
    const fallback = store.members.ensureRole(taskId, subtask.role).id;
    store.members.assign(taskId, key, fallback);
    return fallback;
  });
}

/** 协调助手成员（派工来自它、代批席位的回合挂它）；同样先把步骤分好存库。 */
export function coordinatorMember(store: StorePort, taskId: string): string {
  return store.transaction(() => {
    assignSteps(store, taskId, stepsOfTask(store, taskId));
    return store.members.ensureRole(taskId, COORDINATOR_ROLE).id;
  });
}

/** 同一任务里同角色只有一个时就叫角色名；有两个以上按序号加 A / B（第一个在有 B 时补成 A）。你改过名的用你的。 */
export function memberName(member: Pick<TaskMemberRecord, 'role' | 'seq' | 'customName'>, sameRole: number, nameOf: NameOf): string {
  if (member.customName) return member.customName;
  const base = nameOf(member.role);
  return sameRole > 1 ? `${base} ${LETTERS[member.seq - 1] ?? member.seq}` : base;
}

/** 执行器在跑或在等长任务时这一步的进展句（4.7 第 2 条，由任务服务按 RunSupervisor.progress 算好传进来）；waiting 是在等人或等长任务。 */
export interface LiveStatus {
  text: string;
  waiting: boolean;
}

type Unit = TimelineUnit & { node: TimelineUnit['node'] & { dependsOn?: readonly string[] }; live?: LiveStatus | undefined };
type Row = Pick<TaskMemberRecord, 'id' | 'role' | 'seq' | 'customName'> & { inferred: boolean };

/** 一步的状态：按团队动态的节点状态（等谁、下一步）和子任务状态。 */
function stepStatus(unit: Unit, state: TimelineNodeState | undefined): { status: MemberStatus; statusText: string } {
  const next = state?.next ?? '';
  if (unit.stopping) return { status: 'stopped', statusText: next };
  const pendingApproval = unit.runs.some((r) => r.approvals.some((a) => a.status === 'pending'));
  if (pendingApproval || unit.asking || (state?.waitingOn && state.waitingOn !== state.owner && unit.subtask?.status === 'running')) {
    const who = state?.waitingOn ?? '你';
    // 下一步多半已经以等的那一方开头（「你决定…」），不再重复
    return { status: 'waiting', statusText: next.startsWith(who) ? `等${next}` : `等${who}：${next}` };
  }
  // 执行器在跑、在等长任务：和协调助手的回执同一句（最近在做什么、在等什么、多久没动静）
  if (unit.live && (unit.live.waiting || unit.subtask?.status === 'running')) return { status: unit.live.waiting ? 'waiting' : 'working', statusText: unit.live.text };
  switch (unit.subtask?.status) {
    case 'running':
      return { status: 'working', statusText: next };
    case 'review':
      // 交给了你的写「等你处理」「等你决定」（next 以「你」开头），真在审的才写等审阅
      return { status: 'waiting', statusText: state?.waitingOn === '你' ? `等${next}` : `等审阅：${next}` };
    case 'waiting_approval':
      return { status: 'waiting', statusText: next };
    case 'blocked':
      return { status: 'blocked', statusText: next };
    case 'succeeded':
      return { status: 'done', statusText: next };
    case 'failed':
    case 'cancelled':
      return { status: 'stopped', statusText: next };
    case undefined:
      return { status: 'queued', statusText: '还没开始' };
    default:
      return { status: 'queued', statusText: next };
  }
}

/** 成员有几步时，挑哪一步代表它现在：在做的最要紧，其次等人、被拦、排队；全做完了是完成。 */
const PRIORITY: readonly MemberStatus[] = ['working', 'waiting', 'blocked', 'queued', 'stopped', 'idle', 'done'];

export interface MemberSources {
  nameOf: NameOf;
  dispatchesOf: (subtaskId: string) => DispatchRecord[];
}

/**
 * 任务群的成员和各自现在的状态。records / assigned 是库里的成员和步骤归属；没有成员记录的旧任务按同一规则在内存里推断（标「按记录推断」）。
 * units 是团队动态用的同一组节点（按计划顺序），states 是团队动态算出的节点状态。
 */
export function memberViews(
  records: readonly TaskMemberRecord[],
  assignedSteps: ReadonlyMap<string, string>,
  units: readonly Unit[],
  states: readonly TimelineNodeState[],
  sources: MemberSources,
): TaskMemberView[] {
  const { nameOf } = sources;
  let rows: Row[];
  let assigned: ReadonlyMap<string, string>;
  if (records.length > 0) {
    rows = records.map((r) => ({ ...r, inferred: false }));
    assigned = assignedSteps;
  } else {
    // 改版前的任务：按派工记录和 Run 推断，用同一套分法
    const slots: Slot[] = [];
    const create = (role: string): Slot => ({ id: `inferred:${role}:${slots.filter((s) => s.role === role).length + 1}`, role, seq: slots.filter((s) => s.role === role).length + 1 });
    const map = new Map<string, string>();
    const started = units.filter((u) => u.subtask);
    placeSteps(started.map((u) => ({ key: u.node.key, role: u.node.role, dependsOn: u.node.dependsOn ?? [] })), map, slots, create);
    const extra = (role: string) => slots.some((s) => s.role === role) || slots.push(create(role));
    if (started.some((u) => u.subtask!.planId || sources.dispatchesOf(u.subtask!.id).some((d) => d.origin === 'coordinator'))) extra(COORDINATOR_ROLE);
    if (started.some((u) => u.runs.some((r) => r.run.purpose === 'review') || sources.dispatchesOf(u.subtask!.id).some((d) => d.kind === 'review'))) extra(REVIEWER_ROLE);
    rows = slots.map((s) => ({ ...s, customName: null, inferred: true }));
    assigned = map;
  }
  const stateOf = new Map(states.map((s) => [s.nodeKey, s]));
  const coordinatorName = nameOf(COORDINATOR_ROLE);
  return rows.map((row): TaskMemberView => {
    const name = memberName(row, rows.filter((r) => r.role === row.role).length, nameOf);
    const mine = units.filter((u) => assigned.get(u.node.key) === row.id);
    const base = { id: row.id, role: row.role, name, steps: mine.map((u) => u.node.key), runMode: 'local' as const, inferred: row.inferred };
    if (mine.length > 0) {
      const each = mine.map((u) => ({ unit: u, ...stepStatus(u, stateOf.get(u.node.key)) }));
      const current = PRIORITY.map((p) => each.find((e) => e.status === p)).find(Boolean)!;
      const shown = current.status === 'done' ? each.at(-1)! : current;
      return { ...base, duty: shown.unit.node.title, status: current.status, statusText: shown.statusText };
    }
    if (row.role === REVIEWER_ROLE) {
      const reviewing = units.filter((u) => u.subtask?.status === 'review' && stateOf.get(u.node.key)?.waitingOn !== '你');
      const reviewed = units.some((u) => u.runs.some((r) => r.run.purpose === 'review'));
      if (reviewing.length > 0) return { ...base, duty: '审阅各步的交付', status: 'working', statusText: `审阅：${reviewing.map((u) => u.node.title).join('、')}` };
      return { ...base, duty: '审阅各步的交付', status: reviewed ? 'done' : 'idle', statusText: reviewed ? '交付都审过了' : '还没有要审的交付' };
    }
    if (row.role === COORDINATOR_ROLE) {
      const waiting = states.filter((s) => s.waitingOn === coordinatorName);
      if (waiting.length > 0) return { ...base, duty: '拆分任务、派工、回答请示', status: 'working', statusText: waiting.map((s) => s.next).join('；') };
      return { ...base, duty: '拆分任务、派工、回答请示', status: 'idle', statusText: '没有等它处理的事' };
    }
    // 名下的步骤都不在最新一版计划里了（改过计划），成员保留
    return { ...base, duty: nameOf(row.role), status: 'idle', statusText: '名下的步骤不在当前计划里了' };
  });
}

/**
 * 团队动态的发言挂成员 ID（AU-04）：条目里的 from / to 是称呼（角色显示名、协调助手、你、PalDock），按所在步骤换成成员。
 * 这一步的角色名对应这一步归属的成员；其余角色名（协调助手、审阅助手）对应这个角色的第一个成员；你和 PalDock 不是成员。
 */
export function withMembers(entries: readonly TimelineEntry[], members: readonly TaskMemberView[], units: readonly Unit[], nameOf: NameOf): TimelineEntry[] {
  const roleOf = new Map(units.map((u) => [u.node.key, nameOf(u.node.role)]));
  const stepOwner = new Map(members.flatMap((m) => m.steps.map((k) => [k, m.id] as const)));
  const firstOfRole = new Map<string, string>();
  for (const m of members) if (!firstOfRole.has(nameOf(m.role))) firstOfRole.set(nameOf(m.role), m.id);
  const idOf = (label: string | null, nodeKey: string) => (label === null ? undefined : label === roleOf.get(nodeKey) ? stepOwner.get(nodeKey) : firstOfRole.get(label));
  return entries.map((entry) => {
    const fromMember = idOf(entry.from, entry.nodeKey);
    const toMember = idOf(entry.to, entry.nodeKey);
    return { ...entry, ...(fromMember ? { fromMember } : {}), ...(toMember ? { toMember } : {}) };
  });
}
