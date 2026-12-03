import { PROFILE_MAX_CHARS, type PromptSettingsView, type StorePort } from '@paldock/contracts';
import { coordinatorInstructions, roleInstructions } from './prompts.js';

/** 设置页上原文里的项目名和目录：真正发给助手时按项目填。 */
const SAMPLE_PROJECT = { name: '〈项目名〉', rootPath: '〈项目目录〉' };

/**
 * 设置里「系统提示词」页（AU-20）：基础运行约定由运行时调同一组生成函数得出（不放静态副本，prompts.ts 改了页面跟着变），
 * 专业助手以开发助手为例（名字换成各自的），加上使用者档案。
 */
export function promptSettingsView(store: StorePort): PromptSettingsView {
  return {
    base: {
      coordinator: coordinatorInstructions(SAMPLE_PROJECT),
      specialist: roleInstructions({ name: 'developer', displayName: '开发助手' }, SAMPLE_PROJECT),
      reviewer: roleInstructions({ name: 'reviewer', displayName: '审阅助手' }, SAMPLE_PROJECT),
    },
    profile: store.userProfile.get(),
    profileMax: PROFILE_MAX_CHARS,
  };
}
