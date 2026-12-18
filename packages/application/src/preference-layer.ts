import type { StorePort } from '@paldock/contracts';
import { effectivePreferences, MEMBER_RULES_TITLE, preferenceLayer, REVIEW_RULES_TITLE } from '@paldock/domain';

/**
 * 项目里的专业助手、审阅那一轮的偏好（P5-04「谁拿到哪些」）：只有项目规矩（这个项目的和长期的）。
 * 两边标题不同：专业助手照着做，审阅只作参考、按验收依据判。每一轮的任务包都是新写的，有就放进去，没有为 undefined（提示词逐字不变）。
 */
export function memberPreferenceBlock(store: Pick<StorePort, 'preferences'>, workspaceId: string, reader: 'member' | 'review' = 'member', now = new Date()): string | undefined {
  const effective = effectivePreferences(store.preferences.active(), { audience: 'member', workspaceId, sessionId: null }, now);
  return preferenceLayer(effective, reader === 'review' ? REVIEW_RULES_TITLE : MEMBER_RULES_TITLE) || undefined;
}
