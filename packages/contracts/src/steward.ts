import type { InspectionWatch, ProjectStageValue, WatchRuleKind } from './inspection.js';

/**
 * P5 第三片项目管家：看板、项目页「近况」「等跟进」「关注规则」给界面的数据（宿主拼好，界面照着画）。
 * 外部文字（标题、分支、工作流、提交标题）都已清过、截到 120 字；来自 GitHub 的条目都带 fromGithub。
 */
export type StewardHealth = 'ok' | 'risk' | 'blocked' | 'unknown' | 'stale';

/** 健康的依据：哪一条证据（ref 点开看是哪一条）。 */
export interface StewardBasis {
  kind: 'commit' | 'test' | 'task' | 'stage' | 'check' | 'repo';
  at: string;
  /** 「12-22 13:55」或今天的「13:55」。 */
  atText: string;
  text: string;
  ref: string;
}

/**
 * 看板巡检那一列：none 没接、off 关着、stopped 读不到已停、pending 第一次查排在后面、token_missing 令牌读不到、
 * unauthorized 令牌不能用、limited 限了次数、failed 上次没查成、hits 最近一轮有命中、recovered 恢复了（24 小时内）、quiet 无新。
 */
export type InspectColumnState = 'none' | 'off' | 'stopped' | 'pending' | 'token_missing' | 'unauthorized' | 'limited' | 'failed' | 'hits' | 'recovered' | 'quiet';

export interface InspectColumn {
  state: InspectColumnState;
  text: string;
}

export interface MilestoneView {
  title: string;
  on: string;
  /** 「12-28 支付改版」，过了加「（已过 N 天）」。 */
  text: string;
  daysPast: number;
}

/** 看板和项目页共用的那一截：阶段、健康和依据、里程碑。 */
export interface StewardHead {
  workspaceId: string;
  name: string;
  stage: ProjectStageValue;
  /** 「迭代」「待上线」「待确认上线」…… */
  stageText: string;
  /** 「已上线」没有发布证据时写「没有发布证据」。 */
  stageNote: string | null;
  health: StewardHealth;
  healthText: string;
  basis: StewardBasis | null;
  /** 依据是「恢复了」那一条（24 小时内）。 */
  recovered: boolean;
  milestone: MilestoneView | null;
}

export interface BoardRow extends StewardHead {
  /** 等跟进三类之和。 */
  waiting: number;
  inspect: InspectColumn;
}

export interface StewardBoard {
  rows: BoardRow[];
  /** 左列「全部项目」那一行：「4 个项目 · 1 个有风险」。 */
  summary: string;
  /** 一个项目都没有时那句话；有项目为空。 */
  empty: string | null;
}

/** 等跟进的一条：等你确认 / 等别人的待办（只有「去待办 ›」），指派给你的命中（「知道了」「去 GitHub ›」）。 */
export type WaitingItem =
  | {
      kind: 'todo_confirm' | 'todo_others';
      todoId: string;
      /** 「等你确认」「等别人」。 */
      label: string;
      since: string;
      sinceText: string;
      text: string;
      waitingOn: string | null;
      /** 「记成待办」来的：text 是外部标题（来自 GitHub）。 */
      fromGithub: boolean;
    }
  | {
      kind: 'assigned';
      hitId: string;
      label: string;
      since: string;
      sinceText: string;
      text: string;
      /** 核对过是这个仓库的网址；没有就没有「去 GitHub ›」。 */
      url: string | null;
      fromGithub: true;
      /** 这个项目的巡检现在没在查（关着、读不到已停、令牌读不到或不能用、上次没查成）：这条可能已经变了。 */
      notChecking: boolean;
    };

export type RecentSource = 'github' | 'task' | 'git' | 'local_check' | 'you';

export interface RecentItem {
  at: string;
  /** 宿主给的键（来源 + 编号），同一时刻的几条靠它分先后、翻页。 */
  key: string;
  atText: string;
  text: string;
  source: RecentSource;
  /** 「来自 GitHub」「任务事件」「Git」「本地检查」「你改的」。 */
  sourceText: string;
  /** 点开看是哪一条：命中编号、任务编号、运行编号、提交号；阶段和里程碑改动为空。 */
  ref: string | null;
  /** 来自 GitHub、能点「知道了」「记成待办」「交给助手看看」的那几类命中（恢复了那条没有）。url 核对过是这个仓库的。 */
  hit?: { url: string | null; acknowledged: boolean; todo: boolean };
}

export interface RecentPage {
  items: RecentItem[];
  /** 30 天里还有更早的。 */
  more: boolean;
  /** 「更早的」翻页记号：下一页把它当 before 传回来；没有更早的为空。 */
  next: string | null;
  /** 「只列最近 30 天」。 */
  note: string;
}

export interface RuleView {
  id: string;
  kind: WatchRuleKind;
  label: string | null;
  /** 「替我盯着：Actions 失败就叫你」。 */
  text: string;
  /** 「你在桌面说的 · 12-22」「你在这里加的 · 12-22」。 */
  sourceText: string;
  /** GitHub 那几类看巡检的勾；本地那一类看规则自己的。 */
  paused: boolean;
}

export interface ProjectSteward extends StewardHead {
  waiting: WaitingItem[];
  recent: RecentPage;
  rules: RuleView[];
}

/** 项目页「巡检」块的设置（P5 第三片接线）：令牌只说有没有，名字和令牌都不给。 */
export interface InspectionSettingsView {
  workspaceId: string;
  /** 接过巡检（打开过，成没成都算）。 */
  connected: boolean;
  enabled: boolean;
  /** owner/repo；没接过为空。 */
  repo: string | null;
  defaultBranch: string | null;
  branches: string[];
  watch: InspectionWatch;
  login: string | null;
  hasToken: boolean;
  /** 现在多久查一次（分钟）；没打开为空。 */
  intervalMinutes: number | null;
  /** 状态那一行：和看板巡检那一列同一个说法。 */
  status: InspectColumn;
}

/** 「交给助手看看」的回执：唤醒的是哪个对话（点了跳过去）。 */
export interface HandOverResult {
  ok: boolean;
  text: string;
  sessionId: string | null;
}
