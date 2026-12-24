import type { PersistentEvent } from './events.js';
import type { Change } from './storage.js';

/**
 * 免打扰与提醒投递（P4-09 / P4-02）。规则见 docs/phases/p4-desktop-pet/plan.md「打扰与审批的统一规则」，纯规则在 @paldock/domain 的 focus.ts。
 */

/**
 * 免打扰的例外：设免打扰时点名的项目或任务，只有它们里的阻塞能打断你。
 * all：所有项目里的阻塞（AU-07 设置首页「安静工作」新增的一档，id 为空），只是存在例外列表里，不加存储。
 */
export interface FocusException {
  kind: 'workspace' | 'task' | 'all';
  id: string;
  /** 给人看的名字（项目名、任务标题）。 */
  label: string;
}

/** exceptions：带例外的免打扰；silent：完全静音，例外也不打断，只有结束摘要。 */
export type FocusMode = 'exceptions' | 'silent';

export interface FocusState {
  mode: FocusMode;
  until: string;
  exceptions: FocusException[];
  setAt: string;
}

/** 事项的类别：要你决定、结果与进度、阻塞。 */
export type MatterClass = 'decision' | 'result' | 'blocker';

/**
 * 一个事项的投递记录：编号稳定（审批、问题、计划、任务事件），后续变化更新这一条。
 * 打断次数、最后一次从哪里打断、为什么；被免打扰压住的进结束摘要；「我知道了」和「已解决」分开记。
 */
export interface DeliveryRecord {
  matterKey: string;
  class: MatterClass;
  workspaceId: string;
  taskId: string | null;
  sessionId: string | null;
  title: string;
  interrupts: number;
  lastVia: 'desktop' | 'channel' | null;
  why: string | null;
  /** 最近一次主动打断的时间。 */
  lastInterruptAt: string | null;
  /** 被免打扰压住、还没进过摘要。 */
  held: boolean;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FocusStorePort {
  /** 当前的免打扰（可能已过期，由调用方按时间判断）；没设过为 undefined。 */
  current(): FocusState | undefined;
  set(state: Omit<FocusState, 'setAt'>): Change<FocusState>;
  /** 免打扰的显示变了但手动的没动（通知时段开始、结束，规则改了）：记一个 focus.changed 让桌面重查（P5-04 K4）。 */
  announce(active: boolean, until: string | null): PersistentEvent;
  /** 结束免打扰（到点或手动），返回结束前的状态。 */
  clear(): Change<FocusState | undefined>;
  delivery(matterKey: string): DeliveryRecord | undefined;
  /** 第一次见到事项时登记；已有的只更新标题；已解决的又出现算真正复发，重新计数。 */
  track(input: Pick<DeliveryRecord, 'matterKey' | 'class' | 'workspaceId' | 'taskId' | 'sessionId' | 'title'>): DeliveryRecord;
  /** 记一次打断。 */
  recordInterrupt(matterKey: string, via: 'desktop' | 'channel', why: string | null): DeliveryRecord;
  /** 交给手机的那次确定没发出去、撤回来了：不算打断过。 */
  takeBack(matterKey: string): DeliveryRecord | undefined;
  markHeld(matterKey: string): void;
  acknowledge(matterKey: string): void;
  resolve(matterKey: string): void;
  /** 这段时间里有变化的事项（免打扰结束摘要用）。 */
  touchedSince(iso: string): DeliveryRecord[];
  /** 被压住、还没告诉过你的事项（按时间）。 */
  held(): DeliveryRecord[];
  /** 删掉编号以这些开头的事项（workspaceId 给了只删那个工作区的）：清除个人数据时连提醒原文一起删（P5 L3）。返回删了几条。 */
  forget(prefixes: readonly string[], workspaceId?: string | null): number;
  /** 编号以这些开头、还没解决的事项标成已解决（待办做完、取消时它还压着的提醒不再进摘要，L3）。 */
  resolveMatching(prefixes: readonly string[]): void;
  /** 这几条已经在摘要里告诉过你了：清掉 held（P5-04 K1：只清告诉过的，别的照旧压着）。 */
  release(matterKeys: readonly string[]): void;
  /** 普通消息被压着（忙时攒着、过了当天上限；P5 第四片）：只记 held_by，不动 held（免打扰的摘要不收它们）。 */
  holdOrdinary(matterKey: string, by: 'busy' | 'cap'): void;
  /** 忙时攒着、还没了结的（先来的在前）。 */
  heldBusy(): DeliveryRecord[];
  /** 攒着的放了：清掉 held_by。 */
  releaseOrdinary(matterKeys: readonly string[]): void;
  /** 这一件作为普通消息主动弹出了（记时刻，每日上限数它）。 */
  markOrdinary(matterKey: string): void;
  /** since 以后作为普通消息弹出的几件。 */
  ordinarySince(since: string): number;
  /** [from, to) 之间记下、过了上限没弹的几件。 */
  cappedBetween(from: string, to: string): number;
}

/** 给桌面和渠道看的免打扰状态。lastSummary：上一次免打扰结束时的摘要（服务重启后为 null）。 */
export interface FocusView {
  active: boolean;
  mode: FocusMode | null;
  until: string | null;
  exceptions: FocusException[];
  /** 免打扰来自偏好里的通知规则时写明来由（「按你的规则 09:00–12:00 安静工作」，一条一行）；手动的或没有为空（P5-04）。 */
  rules: string[];
  lastSummary: string | null;
}
