/**
 * 任务在等你时的说法（AU-00）：「等你决定：1 个未达成、1 个卡住」；不在等你时 undefined。
 * 桌面页面和渠道卡片共用（构建时复制给页面，见 scripts/copy-shared.mjs），所以这个文件不能有 import。
 */
export function waitingText(unmet: number, stuck: number): string | undefined {
  const parts = [unmet > 0 ? `${unmet} 个未达成` : '', stuck > 0 ? `${stuck} 个卡住` : ''].filter(Boolean);
  return parts.length > 0 ? `等你决定：${parts.join('、')}` : undefined;
}

/** 步骤在等前面的步骤（团队动态、桌宠状态句共用一处写法，按词表叫「步骤」）。 */
export const WAITING_EARLIER = '前面的步骤';
