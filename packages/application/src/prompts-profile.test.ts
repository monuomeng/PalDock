import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PROFILE_HEADING, coordinatorInstructions, delegateInstructions, mainInstructions, roleInstructions } from './prompts.js';

const project = { name: 'PalDock', rootPath: 'D:\\PalDock' };
const ROLES = [
  ['developer', '开发助手'],
  ['tester', '测试助手'],
  ['reviewer', '审阅助手'],
  ['docs', '文档助手'],
  ['researcher', '调研助手'],
] as const;

/** 每个角色、团队和单人（三种改法）、代批席位拼出的说明，按固定顺序。 */
const all = (profile?: string | null) => [
  coordinatorInstructions(project, profile),
  delegateInstructions(project, profile),
  ...(['direct', 'worktree', 'readonly'] as const).map((soloIsolation) => mainInstructions(project, { mode: 'solo', soloIsolation }, profile)),
  mainInstructions(project, { mode: 'team', soloIsolation: 'worktree' }, profile),
  ...ROLES.map(([name, displayName]) => roleInstructions({ name, displayName }, project, profile)),
];
const digest = (parts: string[]) => createHash('sha256').update(parts.join('\u0000')).digest('hex');

describe('使用者档案拼进助手说明（AU-20）', () => {
  // 加档案之前（700e818 的 prompts.ts）这 11 份说明逐字拼起来的摘要：档案为空时必须和它相同
  const BEFORE = 'bdc202b65e51683480fe3e7cf0ef52161d349979ccb6cde5f92802cfacd9d92b';

  it('档案为空（没有、null、空串、只有空白）时，每个角色、单人 / 团队拼出的说明和加档案之前逐字相同', () => {
    for (const profile of [undefined, null, '', '  \n\t']) expect(digest(all(profile))).toBe(BEFORE);
  });

  it('档案非空时四处都只在末尾多一段档案，前面原文一字不改', () => {
    const body = '称呼：Willem\n汇报：三行以内';
    const plain = all();
    all(`\n${body}\n`).forEach((text, i) => expect(text).toBe(`${plain[i]}\n\n${PROFILE_HEADING}\n${body}`));
  });
});
