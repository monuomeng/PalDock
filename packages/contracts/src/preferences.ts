import type { PersistentEvent } from './events.js';
import type { Change } from './storage.js';

/**
 * 个人偏好（P5 第二片 P5-04，契约见 docs/phases/p5-personal-assistant/plan.md「P5-04 数据契约」，迁移 068）。
 * 五级优先级：本次要求 > 会话 > 项目 > 长期 > 默认风格；只有中间三级存在这张表里（scope）。
 * 审批、权限、命令判定、授权都不读这张表；通知规则只经 effectiveFocus 影响「打不打断」。
 */
export const PREFERENCE_SCOPES = ['session', 'project', 'long'] as const;
export type PreferenceScope = (typeof PREFERENCE_SCOPES)[number];

/** style：称呼、语气、汇报长短、格式；notify：通知规则；project_rule：项目规矩；personal：个人偏好、私事（只在个人空间用，一律 long）。 */
export const PREFERENCE_KINDS = ['style', 'notify', 'project_rule', 'personal'] as const;
export type PreferenceKind = (typeof PREFERENCE_KINDS)[number];

export const PREFERENCE_STATUSES = ['active', 'paused', 'candidate', 'superseded'] as const;
export type PreferenceStatus = (typeof PREFERENCE_STATUSES)[number];

/** own_words：你本人那一轮；settings：偏好页手写；inferred：推断（只能是候选）；confirmed：候选你确认过的。 */
export const PREFERENCE_SOURCES = ['own_words', 'settings', 'inferred', 'confirmed'] as const;
export type PreferenceSource = (typeof PREFERENCE_SOURCES)[number];

export type PreferenceChannel = 'desk' | 'feishu' | 'telegram';

/** 主题键：同一主题只留一条生效。这一片只有两个。 */
export const PREFERENCE_TOPICS = ['notify.quiet', 'notify.hold'] as const;
export type PreferenceTopic = (typeof PREFERENCE_TOPICS)[number];

/** 每天某时段按免打扰的一档：quiet = 设置首页「安静工作」（exceptions + 例外 all），silent = 完全静音。from / to 是本机 HH:MM，to 可以小于 from（跨午夜）。 */
export interface QuietRule {
  v: 1;
  from: string;
  to: string;
  days: 'every' | 'workday';
  tier: 'quiet' | 'silent';
  /**
   * 点名的例外（P5 第四片包 3，只跟安静工作那一档）：只有这几个项目卡住了能叫你，别的项目卡住了也先不叫。
   * 没有这一项 = 所有项目卡住了、或者盯着的事要叫你，照样叫你。label 是存的时候的说法（「项目「商城后台」」），免打扰的原因里用。
   */
  except?: { id: string; label: string }[];
}

/** 待办提醒和主动跟进先不打断，到期后和别的压住的一起告诉你。 */
export interface HoldRule {
  v: 1;
  what: 'reminders';
}

export type PreferenceRule = QuietRule | HoldRule;

export interface PreferenceRecord {
  id: string;
  scope: PreferenceScope;
  /** project 必填；session 填那个对话所在的工作区；long 为空。 */
  workspaceId: string | null;
  /** 只 session 填（sessions 表的对话）。 */
  sessionId: string | null;
  kind: PreferenceKind;
  topic: PreferenceTopic | null;
  rule: PreferenceRule | null;
  /** 给人看、也是注入的那句话：一行，1 到 300 字。 */
  text: string;
  status: PreferenceStatus;
  supersededBy: string | null;
  source: PreferenceSource;
  channel: PreferenceChannel | null;
  /** 原话（推断的写依据那一句），最多 200 字。 */
  sourceQuote: string | null;
  sourceMessageId: number | null;
  /** 推断出候选的那一轮（合并问话用）。 */
  sourceRunId: string | null;
  /** 到期时刻（ISO），空 = 一直有效。 */
  validUntil: string | null;
  /** 只 notify.quiet 用：「这次先关掉」到这个时刻为止这条不算。 */
  skipUntil: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export type NewPreference = Pick<PreferenceRecord, 'scope' | 'kind' | 'text' | 'status' | 'source'> &
  Partial<Pick<PreferenceRecord, 'workspaceId' | 'sessionId' | 'topic' | 'rule' | 'channel' | 'sourceQuote' | 'sourceMessageId' | 'sourceRunId' | 'validUntil'>>;

/** 能改的字段。改字不走这里（新的一条顶掉旧的，见 supersede）。 */
export type PreferencePatch = Partial<Pick<PreferenceRecord, 'status' | 'validUntil' | 'skipUntil' | 'scope' | 'workspaceId' | 'source'>>;

export interface PreferenceStorePort {
  create(input: NewPreference): Change<PreferenceRecord>;
  get(id: string): PreferenceRecord | undefined;
  /** 生效中的全部（status = active，含已过期的，过期由调用方按时间判）。 */
  active(): PreferenceRecord[];
  /** 全部（偏好页用），新的在前。 */
  all(): PreferenceRecord[];
  /** 这一轮攒下的候选（合并问话用）。 */
  candidatesOf(runIds: readonly string[]): PreferenceRecord[];
  /** 带版本改（先到者为准）。 */
  update(id: string, expectedVersion: number, patch: PreferencePatch): Change<PreferenceRecord>;
  /** 新的一条顶掉旧的（可以一次顶掉几条，比如时段重叠的几条通知规则）：旧的改 superseded、superseded_by 指新的，同一个事务；哪条版本不对整个不做。 */
  supersede(olds: readonly Pick<PreferenceRecord, 'id' | 'version'>[], input: NewPreference): Change<PreferenceRecord>;
  /** 「这次先关掉」：几条各写自己的 skip_until，同一个事务。 */
  skip(entries: readonly { id: string; until: string }[]): PersistentEvent[];
  /** 真删。 */
  remove(id: string): Change<PreferenceRecord>;
  /** 清掉 before 以前建的、还没回的候选：删了几条，和每条一个删除事件（调用方发出去、记审计）。 */
  pruneCandidates(before: string): { count: number; events: PersistentEvent[] };
  /** 清除个人数据：全部偏好真删，同上。 */
  /** 删对话时一起删它的会话级偏好（各种状态），每条一个删除事件（监督审 f35801d J5）。 */
  removeOfSession(sessionId: string): { count: number; events: PersistentEvent[] };
  removeAll(): { count: number; events: PersistentEvent[] };
}

// ---- 偏好页（设置里一页，P5-04；版式监督 12-18 G1–G8）----

/** 偏好页的筛选：全部、个人空间、某个项目（工作区编号）。 */
export type PreferencePageFilter = 'all' | 'personal' | string;

export interface PreferencePageItem {
  id: string;
  version: number;
  scope: PreferenceScope;
  kind: PreferenceKind;
  status: PreferenceStatus;
  /** 「会话」「项目」「长期」。 */
  scopeText: string;
  /** 「说话风格」「通知规则」「项目规矩」「私事」。 */
  kindText: string;
  text: string;
  /** 用在哪：「所有项目和个人空间」「只在个人空间」「项目「R」」「对话「…」」。 */
  where: string;
  /** 来源一行：原话（推断的写依据）、谁记的、渠道、时间；能跳回那个对话时带对话编号。 */
  source: { quote: string | null; how: string; channelText: string | null; at: string; sessionId: string | null; messageId: number | null };
  /** 「一直有效」「到 12 月 18 日（周五）为止」「12 月 17 日 24:00 到期」。 */
  validity: string;
  /** 通知规则：字段和宿主写的时段说法。 */
  topic: PreferenceTopic | null;
  rule: QuietRule | HoldRule | null;
  ruleText: string | null;
  /** 这一条在所选的地方（选「全部」时按它自己的归属）因为合起来超过上限没发给助手。 */
  notSent: boolean;
  /** 已替换的：被哪条顶掉。 */
  replacedBy: string | null;
  /** 候选：确认后记成什么范围、还剩几天。 */
  candidate: { becomes: string; daysLeft: number } | null;
  /** 能不能「所有项目也用」（私事）。 */
  canAllProjects: boolean;
  /** 能不能改字（有主题的走「改时段」）。 */
  canEditText: boolean;
  /** 有效期已过（页面按它放进「已过期」、只给删，不靠那句话的结尾判）。 */
  expired: boolean;
}

export interface PreferencePage {
  filter: PreferencePageFilter;
  /** 筛选的选项：个人空间和各项目。 */
  places: { id: string; name: string }[];
  /** 生效的（选了某个地方时只列那里主对话实际拿到的，顺序照注入的顺序）。 */
  active: PreferencePageItem[];
  /** 选了某个地方时，生效但在那里不用的（私事、别的项目、别的对话）。 */
  notHere: PreferencePageItem[];
  paused: PreferencePageItem[];
  candidates: PreferencePageItem[];
  superseded: PreferencePageItem[];
  expired: PreferencePageItem[];
}

export const PREFERENCE_PAGE_ACTIONS = ['pause', 'resume', 'delete', 'confirm', 'reject', 'all_projects'] as const;
export type PreferencePageAction = (typeof PREFERENCE_PAGE_ACTIONS)[number];
