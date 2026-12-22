/**
 * P5 第三片项目管家：阶段和巡检（迁移 070）。规则在 domain/inspection.ts，定时和联网在 application 的 InspectionService。
 * 外部文字（标题、标签、分支名、工作流名）进库前已经清过、截到 120 字；凭据不进库，只存凭据库里那一项的名字。
 */
export type ProjectStageValue = 'iterating' | 'pre_release' | 'released';

export interface ProjectStatusRecord {
  workspaceId: string;
  stage: ProjectStageValue;
  /** 他最后一次改阶段的时刻；没改过为空。 */
  stageChangedAt: string | null;
  milestoneTitle: string | null;
  /** 本机日期 YYYY-MM-DD。 */
  milestoneOn: string | null;
  updatedAt: string;
}

export interface InspectionWatch {
  issues: boolean;
  prs: boolean;
  assigned: boolean;
  actions: boolean;
  urgentLabels: string[];
}

/**
 * 上次查的结果：not_found 读不到（巡检已停）、limited 限了次数、budget 这一小时的次数用完了（不算故障）、
 * unauthorized 令牌不能用（停到他换令牌）、token_missing 凭据库里读不到令牌（不发请求）、failed 别的失败。
 */
export type InspectionResult = 'ok' | 'not_found' | 'limited' | 'budget' | 'unauthorized' | 'token_missing' | 'failed';

export interface InspectionSourceRecord {
  workspaceId: string;
  kind: 'github';
  owner: string;
  repo: string;
  enabled: boolean;
  /** 打开时取一次存下（X5）。 */
  defaultBranch: string | null;
  /** 默认分支以外他选的分支（合起来最多三个）。 */
  branches: string[];
  watch: InspectionWatch;
  onHit: 'notify' | 'task';
  /** 系统凭据库里令牌那一项的名字；不带令牌为空。 */
  credential: string | null;
  /** 他的 GitHub 用户名（「指派给我」用，X12）。 */
  login: string | null;
  /** issue 打底的时刻（GitHub 的钟）；为空 = 下一次 issue 是底子（X8）。改了用户名或「指派给我」也清空（Y12）。 */
  baselineAt: string | null;
  /** 已经打过底的分支；不在里面的分支下一次读当这个分支的底子（Y2）。 */
  baselinedBranches: string[];
  issuesSince: string | null;
  issuesEtag: string | null;
  lastCheckedAt: string | null;
  lastResult: InspectionResult | null;
  lastReason: string | null;
  /** 连续查失败从什么时候起：第一次和恢复各说一次。 */
  failingSince: string | null;
  limitedUntil: string | null;
  /** 跟过一次 301：仓库地址可能变了。 */
  moved: boolean;
  createdAt: string;
  updatedAt: string;
}

export type InspectionSourcePatch = Partial<Omit<InspectionSourceRecord, 'workspaceId' | 'kind' | 'createdAt' | 'updatedAt'>>;

export interface InspectionLineRecord {
  workspaceId: string;
  branch: string;
  workflowId: number;
  workflowName: string;
  state: 'green' | 'red';
  lastRunId: number;
  acknowledged: boolean;
  runUrl: string | null;
  /** 这次状态从什么时候起（那次运行建立的时刻）。 */
  changedAt: string;
  /** 上一个状态和它起的时刻：健康要看出「恢复了」。 */
  prevState: 'green' | 'red' | null;
  prevChangedAt: string | null;
}

export type InspectionHitKind = 'new_issue' | 'new_pr' | 'assigned' | 'check_failed' | 'check_recovered';

export interface NewInspectionHit {
  kind: InspectionHitKind;
  /** 同一个问题的稳定编号：issue:57、check:main:3。 */
  stableKey: string;
  number: number | null;
  title: string;
  labels: string[];
  branch: string | null;
  workflow: string | null;
  /** 只存核对过是这个仓库的网址，别的为空。 */
  url: string | null;
  urgent: boolean;
  assignedToMe: boolean;
}

export interface InspectionHitRecord extends NewInspectionHit {
  id: string;
  workspaceId: string;
  roundAt: string;
  acknowledgedAt: string | null;
  createdAt: string;
}

export interface InspectionStorePort {
  status(workspaceId: string): ProjectStatusRecord | null;
  setStage(workspaceId: string, stage: ProjectStageValue): ProjectStatusRecord;
  setMilestone(workspaceId: string, title: string | null, on: string | null): ProjectStatusRecord;

  source(workspaceId: string): InspectionSourceRecord | null;
  enabledSources(): InspectionSourceRecord[];
  /** 没有就建（关着），有就照 patch 改；返回改后的。 */
  saveSource(workspaceId: string, repo: { owner: string; repo: string }, patch: InspectionSourcePatch): InspectionSourceRecord;

  seen(workspaceId: string): Map<number, { number: number; assignedToMe: boolean }>;
  saveSeen(workspaceId: string, items: readonly { number: number; assignedToMe: boolean }[]): void;
  lines(workspaceId: string): InspectionLineRecord[];
  saveLine(line: InspectionLineRecord): void;
  addHits(workspaceId: string, roundAt: string, hits: readonly NewInspectionHit[]): InspectionHitRecord[];
  hits(workspaceId: string, limit: number): InspectionHitRecord[];
  /** 换了仓库：清掉这个项目见过的编号和检查线（Y7）。 */
  clearRepoState(workspaceId: string): void;
  /** 项目本地的几样证据（监督定的读法 4）。 */
  localEvidence(workspaceId: string): LocalEvidence;
  /** 点「知道了」：检查失败那条线还红着就不再说。 */
  acknowledgeHit(id: string): InspectionHitRecord | null;

  /** 记这次发了几个请求（预算按滑动一小时算）。 */
  recordRequests(workspaceId: string, authed: boolean, count: number): void;
  /** 从 since 起不带令牌一共发了几个请求。 */
  unauthRequestsSince(since: string): number;
  pruneRequests(before: string): void;
}

/**
 * 项目本地的证据：最近一次有检查退出码的运行（run_results.check_exit_code，0 好、非 0 坏）、
 * 现在处在 blocked 的子任务（各一条线，离开 blocked 就没有）、最近一个做成的任务（只算有动静）。
 */
export interface LocalEvidence {
  lastCheck: { runId: string; exitCode: number; at: string } | null;
  blocked: { subtaskId: string; at: string }[];
  lastDoneTask: { taskId: string; at: string } | null;
}
