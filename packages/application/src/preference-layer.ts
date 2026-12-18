import type { StorePort } from '@paldock/contracts';
import { effectivePreferences, preferenceLayer } from '@paldock/domain';

/**
 * 项目里的专业助手、审阅那一轮的偏好（P5-04「谁拿到哪些」）：只有项目规矩（这个项目的和长期的）。
 * 每一轮的任务包都是新写的，有就放进去，没有为 undefined（提示词逐字不变）。
 */
export function memberPreferenceBlock(store: Pick<StorePort, 'preferences'>, workspaceId: string, now = new Date()): string | undefined {
  return preferenceLayer(effectivePreferences(store.preferences.active(), { audience: 'member', workspaceId, sessionId: null }, now)) || undefined;
}
