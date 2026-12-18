import { z } from 'zod';
import type { McpToolDefinition } from './ipc.js';

/**
 * 偏好工具（P5-04）：和第一片待办工具同一做法，单独一张表，不进 MCP_TOOLS 的角色表（六个角色的表对 92c7aef 逐字节相同）。
 * 网关只在主对话那一轮列出、放行：个人空间的协调助手三个都有，项目主对话的协调助手 / 单人助手只有 pref_save；
 * 成员、审阅、代批席位、协调代判、接着项目群的对话都没有。存成生效还是候选由宿主判（见 PreferenceService.toolSave）。
 */
const Text = z.string().trim().min(1).max(300);

export const PREFERENCE_TOOLS = {
  pref_save: {
    description: '他说了以后怎么做（称呼、汇报、格式、项目规矩、私事）时记一条；别打扰、静音这类也调，照返回的话回他。quote 抄原话，改口时 replaces 填顶掉的编号。生效与否 PalDock 判，照结果说；回执 PalDock 已发。',
    args: z
      .object({
        text: Text,
        quote: z.string().min(1).max(200),
        scope: z.enum(['session', 'project', 'long']).optional(),
        kind: z.enum(['style', 'project_rule', 'personal']).optional(),
        replaces: z.string().min(1).optional(),
      })
      .strict(),
  },
  pref_list: {
    description: '列出偏好（编号、版本、级别、种类、状态、文字）。',
    args: z.object({}).strict(),
  },
  pref_update: {
    description: '暂停、恢复、删一条偏好，或改字（新的一条顶掉旧的）。先用 pref_list 拿编号和版本；只有他这一轮亲口说了才改。',
    args: z
      .object({
        id: z.string().min(1),
        version: z.number().int().positive(),
        action: z.enum(['pause', 'resume', 'delete', 'edit']),
        text: Text.optional().describe('edit 时的新文字'),
      })
      .strict(),
  },
} as const;

export type PreferenceToolName = keyof typeof PREFERENCE_TOOLS;
export type PreferenceToolArgs<N extends PreferenceToolName> = z.infer<(typeof PREFERENCE_TOOLS)[N]['args']>;

export const isPreferenceTool = (name: string): name is PreferenceToolName => Object.hasOwn(PREFERENCE_TOOLS, name);

/** 项目主对话那一轮只有这一个。 */
export const PROJECT_PREFERENCE_TOOLS: readonly PreferenceToolName[] = ['pref_save'];

export function preferenceToolDefinitions(names: readonly PreferenceToolName[] = Object.keys(PREFERENCE_TOOLS) as PreferenceToolName[]): McpToolDefinition[] {
  return names.map((name) => ({ name, description: PREFERENCE_TOOLS[name].description, inputSchema: z.toJSONSchema(PREFERENCE_TOOLS[name].args, { io: 'input' }) as Record<string, unknown> }));
}
