/**
 * 免打扰与「一个事项只打断一次」（P4-09 / P4-02，规则见 docs/phases/p4-desktop-pet/plan.md「打扰与审批的统一规则」）。
 * 这里只有纯规则：免打扰是否生效、一个事项此刻能不能主动打断你、打断时写给你的原因、/dnd 的时长解析。
 * 投递记录、时间到期、发到哪一端由应用层做。
 */

import type { FocusException, FocusState, MatterClass } from '@paldock/contracts';

export type { FocusException, FocusMode, FocusState, MatterClass } from '@paldock/contracts';

export interface Matter {
  class: MatterClass;
  workspaceId: string;
  taskId: string | null;
  /** 关注规则「叫你」那一档（本地检查没过、Actions 失败、带要叫你标签的）：例外点到的项目里照样打断。 */
  watchCall?: boolean;
}

export const focusActive = (state: FocusState | undefined, nowMs: number): state is FocusState => !!state && Date.parse(state.until) > nowMs;

/** 命中的例外（没有命中返回 undefined）。 */
export function matchedException(state: FocusState, matter: Matter): FocusException | undefined {
  if (state.mode === 'silent' || (matter.class !== 'blocker' && !matter.watchCall)) return undefined;
  return state.exceptions.find((e) => (e.kind === 'all' ? true : e.kind === 'workspace' ? e.id === matter.workspaceId : e.id === matter.taskId));
}

export type InterruptDecision = { interrupt: true; why: string | null } | { interrupt: false; held: boolean };

/**
 * 这个事项此刻能不能主动打断你（不管走哪个出口）。
 * - 没开免打扰：要你决定的和阻塞可以打断；结果与进度由调用方按「对话页在不在前台」决定，这里只说可以；
 * - 免打扰（带例外）：只有点名的例外（或「所有项目」）里的阻塞、关注规则「叫你」那一档能打断，写明原因；没有例外时等于完全静音；
 * - 完全静音：都不打断。
 * held 表示这件事被免打扰压住了，要进结束摘要。
 */
export function mayInterrupt(state: FocusState | undefined, matter: Matter, nowMs: number): InterruptDecision {
  if (!focusActive(state, nowMs)) return { interrupt: true, why: null };
  const hit = matchedException(state, matter);
  if (hit) return { interrupt: true, why: `你设了免打扰，${hit.label}除外` };
  return { interrupt: false, held: true };
}

/** 一个事项最多打断一次；审批类可以因为无人处理再升级一次；已解决后真正复发算新的判断（由调用方换新的事项编号）。 */
export function interruptsLeft(interrupts: number, isApproval: boolean): boolean {
  return interrupts < (isApproval ? 2 : 1);
}

const UNIT_MS = { m: 60_000, h: 3_600_000 } as const;
/** 免打扰最长一天，免得忘了关。 */
export const MAX_FOCUS_MS = 24 * 3_600_000;

/** 解析 /dnd 的时长：「2h」「90m」「1.5h」「2小时」「30分钟」；off / 关 表示结束。不认识返回 undefined。 */
export function parseFocusDuration(text: string): number | 'off' | undefined {
  const t = text.trim().toLowerCase();
  if (t === 'off' || t === '关' || t === '结束' || t === '关闭') return 'off';
  const m = /^(\d+(?:\.\d+)?)\s*(h|m|小时|个小时|分钟|分)$/.exec(t);
  if (!m) return undefined;
  const unit = m[2] === 'm' || m[2] === '分钟' || m[2] === '分' ? UNIT_MS.m : UNIT_MS.h;
  const ms = Math.round(Number(m[1]) * unit);
  // 至少一分钟（按分钟存）；不到一分钟当没看懂，免得报「最长 24 小时」
  return ms >= UNIT_MS.m && ms <= MAX_FOCUS_MS ? ms : undefined;
}
