import type { GrantException, GrantNetwork, GrantRuleView } from './grants.js';
import type { LaunchSegment } from './run-launches.js';
import type { RunPurpose, RunStatus } from './states.js';
import type { Change } from './storage.js';
/**
 * 任务群的成员（AU-04）：每个任务里谁在干活。成员有稳定 ID，派工、Run、团队动态的发言都挂它；改名只改显示名，@ 认 ID。
 * 成员怎么分（2026-12-02 监督线程定，见 decisions.md）：成员是任务里的一个角色位，默认每个角色一个，负责这个角色的所有步骤；
 * 同一角色只有两步可能同时进行（互不为上下游）时才分成两个，出现第二个时显示名加 A / B。步骤归谁定下就存库不再重算。
 * 审阅助手、协调助手每个任务各一个；代批席位的回合挂在协调助手上；单子任务的任务按只有一步算。
 */

/** 成员怎么跑：这轮只有本地执行器；以后接外部会话（自己来领任务）、API 助手时加。 */
export type MemberRunMode = 'local';

export interface TaskMemberRecord {
  id: string;
  taskId: string;
  role: string;
  /** 同一任务里同角色的第几个（从 1 起），显示名的 A / B 按它排。 */
  seq: number;
  /** 你改过的显示名；没改过为 null（按角色名和序号生成）。 */
  customName: string | null;
  runMode: MemberRunMode;
  createdAt: string;
}

/** 一步归哪个成员；键是计划节点键，单子任务是子任务 ID。 */
export interface MemberStep {
  nodeKey: string;
  memberId: string;
}

export interface MemberStorePort {
  /** 给这个角色新开一个成员（序号接着排）。 */
  create(taskId: string, role: string): TaskMemberRecord;
  /** 这个角色的第一个成员，没有就建（审阅、协调助手这类每个任务一个的）。 */
  ensureRole(taskId: string, role: string): TaskMemberRecord;
  get(memberId: string): TaskMemberRecord | undefined;
  ofTask(taskId: string): TaskMemberRecord[];
  /** 记下一步归谁；已经定下的不改。 */
  assign(taskId: string, nodeKey: string, memberId: string): void;
  steps(taskId: string): MemberStep[];
  /** 改显示名；null 恢复成按角色生成。 */
  rename(memberId: string, name: string | null): Change<TaskMemberRecord> | undefined;
}

/**
 * 成员现在的状态（不调模型，从团队动态和子任务状态推出来）：在做、等谁、排队、完成、被拦、停了、没事做；
 * claimable（等待领取）给以后自己来领任务的外部成员预留，这轮不会出现。
 */
export type MemberStatus = 'working' | 'waiting' | 'queued' | 'done' | 'blocked' | 'stopped' | 'idle' | 'claimable';

export interface TaskMemberView {
  /** 推断出来的旧任务成员没有记录，ID 形如 inferred:角色:序号，不能 @、不能改名。 */
  id: string;
  role: string;
  name: string;
  /** 本任务职责：正在做或下一步要做的那一步的标题；审阅、协调助手按角色写。 */
  duty: string;
  /** 它负责的全部步骤（节点键，按计划顺序）；审阅、协调助手为空。 */
  steps: string[];
  runMode: MemberRunMode;
  status: MemberStatus;
  /** 状态的一句话（等谁、做什么、为什么被拦）。 */
  statusText: string;
  /** 改版前的任务没有成员记录，按派工记录和 Run 推出来的。 */
  inferred: boolean;
}

/**
 * 成员资料里一项没有值的原因（AU-05）：改版前的 Run 没记；Run 所在的对话删了，快照随对话删除；成员还没开过工；
 * Run 还在启动、快照还没写；Run 没下发就结束了（例如执行器没装好、建工作目录失败）；协调助手不按任务授权干活（它的回合没有授权快照）。
 */
export type ProfileGap = '当时未记录' | '随对话删除' | '还没开工' | '还在启动' | '没下发就结束了' | '协调助手不领任务授权';

/** 资料的一项：有值，或者写明为什么没有。 */
export type ProfileItem<T> = { value: T } | { missing: ProfileGap };

/** 授权快照翻成的话（按那次 Run 记下的范围，不拿现在的设置去补）。 */
export interface ProfilePermissions {
  workspaceMode: 'current' | 'worktree';
  readDirs: string[];
  writeDirs: string[];
  network: GrantNetwork;
  /** 各类操作怎么走、为什么（和审批卡片「为什么要你决定」同一套话）。 */
  rules: GrantRuleView[];
  /** 按走法归成的几句（助手直接做 / 协调助手判断 / 问你）。 */
  lines: string[];
  /** 要问人的操作里，这个执行器在这个平台上不能确定事前挡住的。 */
  limits: string[];
  /**
   * 这个任务里批过的例外（「本任务内允许同范围」：范围一样就不再问）；看某次 Run 时只列那次结束前批的。
   * applies：在这次的授权下还算不算数（协调助手批的，授权收紧成「问你」后不再算）。
   */
  exceptions: (Omit<GrantException, 'fingerprint'> & { applies: boolean })[];
}

/** 成员的产出交给谁：成员（memberId）或你、PalDock（memberId 为 null），和一句为什么。 */
export interface ProfileDelivery {
  memberId: string | null;
  name: string;
  why: string;
}

/**
 * 成员资料面板（AU-05）：点成员看它现在的资料（名下最近一次 Run），点历史发言看那次 Run 的资料。
 * 成员本身（名字、职责、步骤、状态）总是现在的；其余各项取自那次 Run 的运行快照（AU-03）和授权快照，没有的逐项写原因。
 * 只走桌面（下发内容、目录可能含敏感信息）。
 */
export interface MemberProfile {
  member: TaskMemberView;
  /** current：成员现在的资料；run：指定那次 Run 的资料。 */
  basis: 'current' | 'run';
  /** 给人看的一句说明（例如指定的那次 Run 不是这个成员跑的，改给它现在的资料）；没有为 null。 */
  note: string | null;
  /** 资料对应的那次 Run；成员还没开过工为 null。 */
  run: { id: string; purpose: RunPurpose; status: RunStatus; attempt: number; nodeKey: string | null; startedAt: string; endedAt: string | null } | null;
  /** 交付给谁：按计划依赖和项目的免审阅设置算（现在的计划）。 */
  deliversTo: ProfileDelivery[];
  /** 角色现在的默认说明（脱敏规则同下发内容），界面用来和那次实际下发的对照。 */
  roleTemplate: string;
  /** 在做的事：现在的资料是成员状态那句话；那次 Run 的资料写那一步的标题（Run 的状态看 run.status）。 */
  work: string;
  /** 执行器和模型：Run 自己记着执行器和配置的模型，没有快照也有；实际模型只有快照里有，没回报为 null（界面写「未上报」）。 */
  runtime: ProfileItem<{ runtime: string; modelConfigured: string | null; modelReported: string | null }>;
  /** 在哪干活。 */
  workplace: ProfileItem<{ cwd: string | null; branch: string | null; head: string | null }>;
  /** 按哪版任务要求；没有任务要求的回合为 null。 */
  requirementVersion: ProfileItem<number | null>;
  /** 实际下发的各段（已脱敏）。 */
  segments: ProfileItem<LaunchSegment[]>;
  permissions: ProfileItem<ProfilePermissions>;
}
