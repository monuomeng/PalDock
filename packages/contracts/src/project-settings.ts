import { z } from 'zod';
import type { AgentProfileRecord, CapabilityCheck, WorkspaceRecord } from './records.js';
import type { Executor } from './states.js';
import type { Change } from './storage.js';
import type { GrantOp, GrantRuleView, ProjectGrant } from './grants.js';

/**
 * 项目级助手设置（2026-11-26 已定，0.3.4）：全局「设置 → 助手」只当默认值，每个项目可以覆盖工作模式、
 * 启用的角色、隔离方式和审批严格度（执行器仍用 agent_overrides）。没有设置行时按默认，旧数据行为不变。
 */
export const WORK_MODES = ['team', 'solo'] as const;
export const WorkMode = z.enum(WORK_MODES);
export type WorkMode = z.infer<typeof WorkMode>;

/** worktree：独立 worktree（可写角色默认）；direct：直接在项目目录里改（要确认，同一时刻一个写入者）；readonly：只读。 */
export const ROLE_ISOLATIONS = ['worktree', 'direct', 'readonly'] as const;
export const RoleIsolation = z.enum(ROLE_ISOLATIONS);
export type RoleIsolation = z.infer<typeof RoleIsolation>;

/** worktree_auto：工作目录内的文件改动和普通命令由宿主批准（现行规则）；all：每条都审批；high_only：只审批高风险。 */
export const APPROVAL_STRICTNESS = ['worktree_auto', 'all', 'high_only'] as const;
export const ApprovalStrictness = z.enum(APPROVAL_STRICTNESS);
export type ApprovalStrictness = z.infer<typeof ApprovalStrictness>;

export interface ProjectAgentSettings {
  workspaceId: string;
  mode: WorkMode;
  /** 单人模式的执行器；为空时用协调助手在这个项目里的执行器。 */
  soloExecutor: Executor | null;
  soloIsolation: RoleIsolation;
  soloApproval: ApprovalStrictness;
  /** 单人模式每轮改完让审阅助手看一遍。 */
  soloReview: boolean;
  /** 开工前先开会（AU-13）：确认计划后每个有节点的角色先问一轮，默认开。 */
  kickoff: boolean;
  /** 还没保存过为 0。 */
  version: number;
}

/**
 * 助手是怎么到这个项目里的（AU-22）：original 升级前就有；default 新建项目时默认（协调、审阅）；
 * task 你确认某个任务的计划时按计划加的；manual 你在项目页手动加或撤。
 */
export const ROLE_SOURCES = ['original', 'default', 'task', 'manual'] as const;
export type RoleSource = (typeof ROLE_SOURCES)[number];

/** 新项目默认启用的角色（AU-22）；审阅助手判定完成要用，和协调助手一样不能撤。 */
export const DEFAULT_PROJECT_ROLES: readonly string[] = ['coordinator', 'reviewer'];

export interface ProjectRoleSetting {
  workspaceId: string;
  role: string;
  enabled: boolean;
  isolation: RoleIsolation;
  approval: ApprovalStrictness;
  version: number;
  source: RoleSource;
  /** source 为 task 时是哪个任务。 */
  sourceTaskId: string | null;
  /** 记下这个来源的时间；默认和升级前就有的为 null。 */
  sourceAt: string | null;
}

export type ProjectSettingsPatch = Partial<Pick<ProjectAgentSettings, 'mode' | 'soloExecutor' | 'soloIsolation' | 'soloApproval' | 'soloReview' | 'kickoff'>>;
export type ProjectRolePatch = Partial<Pick<ProjectRoleSetting, 'enabled' | 'isolation' | 'approval'>>;

export interface ProjectSettingsStorePort {
  get(workspaceId: string): ProjectAgentSettings;
  set(workspaceId: string, expectedVersion: number, patch: ProjectSettingsPatch): Change<ProjectAgentSettings>;
  /** 角色在项目里的设置；没有行时按角色默认（只读角色为只读，其余独立 worktree）。 */
  role(workspaceId: string, role: string): ProjectRoleSetting;
  roles(workspaceId: string): ProjectRoleSetting[];
  /** 启用或撤掉时来源记成手动（AU-22）；只改隔离、审批时来源不变。 */
  setRole(workspaceId: string, role: string, expectedVersion: number, patch: ProjectRolePatch): Change<ProjectRoleSetting>;
  /** 确认计划时按计划加上没启用的角色（AU-22），来源记这个任务；已启用的不动（返回 null）。 */
  enableForTask(workspaceId: string, role: string, taskId: string): Change<ProjectRoleSetting> | null;
  /** 这个项目里各角色排队或在跑的步骤数（撤掉前要做完）。 */
  activeSteps(workspaceId: string): Record<string, number>;
}

/** 「项目 → 助手」页的数据。 */
export interface ProjectAssistantsView {
  workspace: WorkspaceRecord;
  settings: ProjectAgentSettings;
  /** 项目授权（P4-14，整个项目只配置一次）和它的一句话规则。 */
  grant: ProjectGrant;
  grantRule: string;
  /** 单人模式实际会用的执行器。 */
  soloExecutor: Executor;
  roles: {
    profile: AgentProfileRecord;
    setting: ProjectRoleSetting;
    /** 实际会用的执行器和项目覆盖（没有覆盖为 null）。 */
    executor: Executor;
    override: Executor | null;
    /** 实际会用的模型（P4-11）；null 为执行器默认。 */
    model: string | null;
    skipReview: boolean;
    /** 这个项目里给这个助手写过补充提示词（AU-21；三段都空不算）。 */
    promptEdited: boolean;
    /** source 为 task 时那个任务的标题（任务删了为 null）。 */
    sourceTaskTitle: string | null;
    /** 不能撤的原因（协调、审阅一直在；有步骤排队或在跑）；能撤或没启用为 null。 */
    lockReason: string | null;
    /** 按项目实际的隔离方式算的能力检查。 */
    check: CapabilityCheck;
    /** 这个执行器在这个平台上挡不住、只能按命令文本拦或只能事后核对的限制（派单前告诉你）。 */
    gaps: string[];
  }[];
}

/**
 * 添加项目（AU-16）：选的文件夹现在是什么样、要做什么。repo 可以直接添加；no_commit / folder 要你确认 steps 后再初始化。
 */
export interface ProjectSetupView {
  /** 真实路径（解开链接、短名后的）。 */
  path: string;
  state: 'repo' | 'no_commit' | 'folder';
  /** 要做的事，一步一句；可以直接添加的为空。 */
  steps: string[];
  /** 第一层看起来像密钥、会被提交进去的文件（只提醒，不自动忽略）。 */
  secrets: string[];
  /** 会写进 .gitignore 的规则（已有 .gitignore 时只有要补的密钥规则）。 */
  ignore: string[];
  /** 要提交的文件数（数到 5000 为止）。 */
  fileCount: number;
}

/**
 * 设置首页的「改动即预览」（AU-07）：当前选项翻译成的几句话，由实际做判断的规则算出来（domain settings-preview.ts）。
 * rules：每类操作实际怎么走（allow 助手直接做 / coordinator 协调助手判断 / user 问你）和原因。
 */
export interface SettingsPreview {
  /** name：操作的说法；fixed：规则定的总是问你（项目设置改不了）。 */
  rules: (GrantRuleView & { name: string; fixed: boolean })[];
  approve: string[];
  remote: string;
  disturb: string[];
  /** 保存后写在底部的话（和实际行为对齐，见 domain SAVED_GRANT_NOTE / SAVED_REMOTE_NOTE）。 */
  saved: { grant: string; remote: string };
}

/** 设置首页「高级 → 诊断」（AU-07）：数据目录、日志目录、升级前和手动的备份有几份。只读，读文件夹不存库。 */
export interface ServiceDiagnostics {
  dataRoot: string;
  logDir: string;
  logRetentionDays: number;
  backups: number;
  backupDir: string;
}

/** 版本号的样子：三段数字，后面可以带 -p5.8 这类。诊断包里不像的不写。 */
export const APP_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z.+-]{1,20})?$/;

/** 诊断包里要问本地服务的几份（P6-06），键是中文、给人看的；内容只有数字、开关、已知取值、时间和版本号。 */
export type DiagnosticFacts = Record<'data' | 'settings' | 'executors' | 'runs', unknown>;

/** 数据目录里分开算的几项（P6-04）；other 是没归进前面几项的。 */
export type DiskUsePart = 'database' | 'backups' | 'worktrees' | 'artifacts' | 'logs' | 'memory' | 'personal' | 'other';

/** 数据目录各项占多少字节。unread 是没权限看、没算进去的有几处；free 是这个盘还空着多少，问不出来为 null。 */
export interface DiskUse {
  bytes: Record<DiskUsePart, number>;
  unread: number;
  free: number | null;
  at: string;
}
