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
  /** 那次运行的提交：只存 40 位小写十六进制，别的为空。 */
  headSha: string | null;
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
  /** 检查那类的提交：只存 40 位小写十六进制，别的为空。 */
  headSha: string | null;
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

  seen(workspaceId: string): Map<number, SeenRecord>;
  saveSeen(workspaceId: string, items: readonly SeenRecord[]): void;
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
  /** 从 since 起（到 until 为止）不带令牌一共发了几个请求。 */
  unauthRequestsSince(since: string, until?: string | null): number;
  pruneRequests(before: string): void;

  // ---- 项目管家其余部分（监督审清单 2026-12-22） ----

  hit(id: string): InspectionHitRecord | null;
  /** 从 since 起的命中（近况用），新的在前。 */
  hitsSince(workspaceId: string, since: string, limit: number): InspectionHitRecord[];
  /** 等跟进里「指派给你」那类：没点知道了、条目还开着、还指派给他；同一个编号只给最新那条。 */
  waitingHits(workspaceId: string): InspectionHitRecord[];
  /** 这个编号所有没点知道了的「指派给你」命中都点上（同一个条目可能被指派过两次）。 */
  acknowledgeAssigned(workspaceId: string, number: number): number;

  /** 从 since 起做成和没做成的任务（近况用）。 */
  endedTasksSince(workspaceId: string, since: string, limit: number): { taskId: string; title: string; status: 'succeeded' | 'failed'; at: string }[];
  /** 从 since 起有检查退出码的运行结果（近况用），新的在前。 */
  checksSince(workspaceId: string, since: string, limit: number): { runId: string; taskId: string; exitCode: number; at: string }[];

  rules(workspaceId: string): WatchRuleRecord[];
  rule(id: string): WatchRuleRecord | null;
  /** 同一个项目同一类（标签按小写）已经有了就返回那一条，不新建（created 为 false）。 */
  addRule(input: NewWatchRule): { rule: WatchRuleRecord; created: boolean };
  updateRule(id: string, patch: Partial<Pick<WatchRuleRecord, 'paused' | 'armed'>>): WatchRuleRecord | null;
  removeRule(id: string): WatchRuleRecord | null;
  /** 这个项目本地那一类没暂停的规则。 */
  localRules(workspaceId: string): WatchRuleRecord[];

  todoOrigin(todoId: string): TodoOriginRecord | null;
  originOfHit(hitId: string): TodoOriginRecord | null;
  addTodoOrigin(input: Omit<TodoOriginRecord, 'createdAt'>): TodoOriginRecord;

  /** 「交给助手看看」开了一次唤醒。 */
  addHandOver(wakeId: number, hitId: string): void;
  /** 这条命中还在排队或在跑的那次交接在哪个对话；没有为 null。 */
  handOverInFlight(hitId: string): string | null;
  /** 这次唤醒是不是交接开的。 */
  isHandOverWake(wakeId: number): boolean;
  /** 交接那次唤醒开出了这次 Run（重排后换的新 Run 也记）。 */
  addHandOverRun(runId: string, wakeId: number): void;
  /** 这次 Run 是不是交接那一轮（只能看和汇报，提的计划不自动确认）。 */
  isHandOverRun(runId: string): boolean;
  /**
   * 这个主会话（按子任务）里交接的轮次，和最早那次交接之后用户消息开的、真的开起来了的轮次；runId：只看到这一轮为止（它自己不用等 turn）。
   * attempt 是同一个主会话里第几次 Run。
   */
  handOverRounds(subtaskId: string, runId: string | null): { handOvers: { runId: string; attempt: number }[]; rounds: { messageId: number; attempt: number }[] };
  /** 主会话最近一次不是交接的 Run（续用哪个原生会话看它）；那个原生会话交接用过（老版本）就标出来。 */
  latestRunOutsideHandOver(subtaskId: string): { runId: string; threadUsedByHandOver: boolean } | null;
  /** 交接那一轮对用户说过的话：回复和通知的原文，按先后。 */
  saidInRun(runId: string): string[];
  /** 任务是交接那一轮的计划建的，而且哪一版都没确认过（被退回、叫停的也算）。 */
  isUnconfirmedHandOverTask(taskId: string): boolean;
}

/** 见过的条目：编号、那时是否指派给他、还开没开着。不存外部文字。 */
export interface SeenRecord {
  number: number;
  assignedToMe: boolean;
  open: boolean;
}

/**
 * 关注规则的几类：local_check 本地检查再失败就叫我（规则独有，上膛 / 卸掉）；
 * actions、new_issue、assigned、label 和巡检「看什么」的勾是同一个开关（label = 加进要叫我的标签）。
 */
export type WatchRuleKind = 'local_check' | 'actions' | 'new_issue' | 'assigned' | 'label';
/** 在哪说的：desk 桌面对话、feishu、telegram、page 项目页「加一条」。 */
export type WatchRuleSource = 'desk' | 'feishu' | 'telegram' | 'page';

export interface WatchRuleRecord {
  id: string;
  workspaceId: string;
  kind: WatchRuleKind;
  /** kind = label 时的标签（外部文字，清过、截到 120 字）；别的为空。 */
  label: string | null;
  source: WatchRuleSource;
  sourceMessageId: number | null;
  /** 只对 local_check 有意义；GitHub 那几类暂不暂停看勾。 */
  paused: boolean;
  /** 只对 local_check 有意义：上着膛，下一次没过的检查叫他。 */
  armed: boolean;
  createdAt: string;
  updatedAt: string;
}

export type NewWatchRule = Pick<WatchRuleRecord, 'workspaceId' | 'kind' | 'label' | 'source' | 'sourceMessageId'>;

/** 「记成待办」的来源：外部标题只放这里（清过、截到 120 字），给模型的地方不读。 */
export interface TodoOriginRecord {
  todoId: string;
  hitId: string;
  kind: 'issue' | 'pr' | 'check';
  number: number | null;
  /** 只存核对过是这个仓库的网址。 */
  url: string | null;
  title: string;
  createdAt: string;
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
