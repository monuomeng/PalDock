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
  /** 还没保存过为 0。 */
  version: number;
}

export interface ProjectRoleSetting {
  workspaceId: string;
  role: string;
  enabled: boolean;
  isolation: RoleIsolation;
  approval: ApprovalStrictness;
  version: number;
}

export type ProjectSettingsPatch = Partial<Pick<ProjectAgentSettings, 'mode' | 'soloExecutor' | 'soloIsolation' | 'soloApproval' | 'soloReview'>>;
export type ProjectRolePatch = Partial<Pick<ProjectRoleSetting, 'enabled' | 'isolation' | 'approval'>>;

export interface ProjectSettingsStorePort {
  get(workspaceId: string): ProjectAgentSettings;
  set(workspaceId: string, expectedVersion: number, patch: ProjectSettingsPatch): Change<ProjectAgentSettings>;
  /** 角色在项目里的设置；没有行时按角色默认（只读角色为只读，其余独立 worktree）。 */
  role(workspaceId: string, role: string): ProjectRoleSetting;
  roles(workspaceId: string): ProjectRoleSetting[];
  setRole(workspaceId: string, role: string, expectedVersion: number, patch: ProjectRolePatch): Change<ProjectRoleSetting>;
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
  rules: GrantRuleView[];
  approve: string[];
  remote: string;
  disturb: string[];
}
