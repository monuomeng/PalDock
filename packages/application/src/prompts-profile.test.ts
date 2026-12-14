import { createHash } from 'node:crypto';
import { CommandArgs, PROFILE_MAX_CHARS } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { EVAL_READONLY_CHECK_RULE, PROFILE_HEADING, ROLE_PROMPT_HEADING, coordinatorInstructions, delegateInstructions, mainInstructions, reviewPrompt, roleInstructions, withProfile, withRolePrompt, workBrief } from './prompts.js';

const project = { name: 'PalDock', rootPath: 'D:\\PalDock' };
const ROLES = [
  ['developer', '开发助手'],
  ['tester', '测试助手'],
  ['reviewer', '审阅助手'],
  ['docs', '文档助手'],
  ['researcher', '调研助手'],
] as const;

/** 拼档案的几处：协调助手、单人（三种改法）和团队的主对话、各专业助手和审阅，按固定顺序。 */
const withProfileAll = (profile?: string | null) => [
  coordinatorInstructions(project, profile),
  ...(['direct', 'worktree', 'readonly'] as const).map((soloIsolation) => mainInstructions(project, { mode: 'solo', soloIsolation }, profile)),
  mainInstructions(project, { mode: 'team', soloIsolation: 'worktree' }, profile),
  ...ROLES.map(([name, displayName]) => roleInstructions({ name, displayName }, project, profile)),
];
/** 加档案之前的 11 份说明（代批席位排第二）。 */
const all = (profile?: string | null) => {
  const [coordinator, ...rest] = withProfileAll(profile);
  return [coordinator!, delegateInstructions(project), ...rest];
};
const digest = (parts: string[]) => createHash('sha256').update(parts.join('\u0000')).digest('hex');

describe('使用者档案拼进助手说明（AU-20）', () => {
  // 加档案之前（700e818 的 prompts.ts）这 11 份说明逐字拼起来的摘要：档案为空时必须和它相同
  const BEFORE = 'bdc202b65e51683480fe3e7cf0ef52161d349979ccb6cde5f92802cfacd9d92b';

  it('档案为空（没有、null、空串、只有空白）时，每个角色、单人 / 团队拼出的说明和加档案之前逐字相同', () => {
    for (const profile of [undefined, null, '', '  \n\t']) expect(digest(all(profile))).toBe(BEFORE);
  });

  it('档案非空时协调助手、单人、专业助手和审阅的说明都只在末尾多一段档案，前面原文一字不改', () => {
    const body = '称呼：Willem\n汇报：三行以内';
    const plain = withProfileAll();
    withProfileAll(`\n${body}\n`).forEach((text, i) => expect(text).toBe(`${plain[i]}\n\n${PROFILE_HEADING}\n${body}`));
    expect(digest(all(body))).not.toBe(BEFORE);
  });

  it('档案最多 4000 字，服务端拒绝超出的', () => {
    expect(PROFILE_MAX_CHARS).toBe(4000);
    expect(CommandArgs['profile.set'].safeParse({ body: '字'.repeat(4000) }).success).toBe(true);
    expect(CommandArgs['profile.set'].safeParse({ body: '字'.repeat(4001) }).success).toBe(false);
  });

  it('代批席位不拼档案：它只判断审批放不放行，有没有档案说明都一样', () => {
    expect(delegateInstructions(project)).not.toContain('使用者档案');
    expect(all('称呼：Willem')[1]).toBe(all()[1]);
  });
});

describe('按项目、按助手的三段拼进说明（AU-21）', () => {
  const BEFORE = 'bdc202b65e51683480fe3e7cf0ef52161d349979ccb6cde5f92802cfacd9d92b';
  const empty = [undefined, null, { duty: '', habits: '', reporting: '' }, { duty: ' ', habits: '\n', reporting: '\t' }];

  it('三段都空（没有、空串、只有空白）时，每个角色、单人 / 团队拼出的说明和加档案之前逐字相同', () => {
    for (const parts of empty) {
      const [coordinator, ...rest] = withProfileAll().map((text) => withRolePrompt(text, parts));
      expect(digest([coordinator!, delegateInstructions(project), ...rest])).toBe(BEFORE);
    }
  });

  it('拼接顺序：基础运行约定 → 使用者档案 → 这个助手的三段；只拼写了的段', () => {
    const base = roleInstructions({ name: 'developer', displayName: '开发助手' }, project);
    const text = withRolePrompt(withProfile(base, '称呼：Willem'), { duty: '写代码', habits: '', reporting: '先说结果' });
    expect(text).toBe(`${base}\n\n${PROFILE_HEADING}\n称呼：Willem\n\n${ROLE_PROMPT_HEADING}\n职责：\n写代码\n\n汇报风格：\n先说结果`);
    expect(withRolePrompt(base, { duty: '', habits: ' 先读测试 ', reporting: '' })).toBe(`${base}\n\n${ROLE_PROMPT_HEADING}\n做事习惯：\n先读测试`);
  });
});

describe('成员在自己副本里干活的说明（评估开关打开时才有，监督线程 2026-12-10）', () => {
  const own = '这一轮的工作目录是你自己的副本，所有命令都在这里跑；项目主目录是用户自己的工作区，不要 cd 过去、不要用它的绝对路径。';
  const scope = (workspaceMode: 'worktree' | 'current') => ({ workspaceMode, cwd: '/data/worktrees/t1', writeDirs: ['/data/worktrees/t1'] }) as unknown as Parameters<typeof workBrief>[0];

  it('开关关着：会话说明照旧写项目路径，工作方式里没有这一句', () => {
    expect(roleInstructions({ name: 'developer', displayName: '开发助手' }, project, null, false).split('\n')[0]).toBe('你是 PalDock 的开发助手，在项目 PalDock（D:\\PalDock）里长期负责这一类工作。');
    expect(workBrief(scope('worktree'), '（授权）', 'pd/t1', false)).not.toContain(own);
  });

  it('开关打开：会话说明不写项目主目录的路径；独立 worktree 的工作方式紧跟这一句，共享当前工作区的没有', () => {
    expect(roleInstructions({ name: 'developer', displayName: '开发助手' }, project, null, true).split('\n')[0]).toBe('你是 PalDock 的开发助手，在项目 PalDock 里长期负责这一类工作。');
    expect(workBrief(scope('worktree'), '（授权）', 'pd/t1', true).split('\n').slice(0, 2)).toEqual(['工作方式：独立 worktree。工作目录是 /data/worktrees/t1（分支 pd/t1），只在这里改。', own]);
    expect(workBrief(scope('current'), '（授权）', null, true)).not.toContain(own);
  });

  it('开关打开：两种工作方式都在工作方式那几行后面加「命令和测试在前台跑完」一句；开关关着没有（第三次探针之后，监督线程 2026-12-10）', () => {
    const foreground = '命令和测试在前台跑完再看结果，不要放到后台再等输出。';
    expect(workBrief(scope('worktree'), '（授权）', 'pd/t1', true).split('\n')[2]).toBe(foreground);
    expect(workBrief(scope('current'), '（授权）', null, true).split('\n')[2]).toBe(foreground);
    for (const mode of ['worktree', 'current'] as const) expect(workBrief(scope(mode), '（授权）', 'pd/t1', false)).not.toContain(foreground);
  });
});

describe('只读的一轮核对时怎么跑命令（决定 84，评估开关打开时才有）', () => {
  const rule =
    '核对时先读文件、跑项目里现成的测试命令；要自己重算数字时，用一条只读的一行命令：node -e、python -c，或 awk、sort、uniq、cut、grep 这类，文件写相对路径，不要重定向到文件，不要用变量和 $( )。';
  const scope = (writeDirs: string[]) => ({ workspaceMode: 'worktree', cwd: '/data/worktrees/t1', writeDirs }) as unknown as Parameters<typeof workBrief>[0];
  const subject = { commitSha: null, baseCommit: 'HEAD', diffStat: null, handoff: null };
  const node = { title: '核对报表', goal: '核对', paths: [] };

  it('固定文字；审阅提示词紧跟「你是只读的审阅助手」那句，只读的工作方式紧跟「你只读」那句；可写的一轮没有', () => {
    expect(EVAL_READONLY_CHECK_RULE).toBe(rule);
    const review = reviewPrompt(node, subject, '验收依据', true).split('\n');
    expect(review[review.indexOf('你是只读的审阅助手：不要修改、提交或删除任何文件。') + 1]).toBe(rule);
    const brief = workBrief(scope([]), '（授权）', 'pd/t1', true).split('\n');
    expect(brief[brief.indexOf('你只读：不修改、不提交、不删除任何文件。') + 1]).toBe(rule);
    expect(workBrief(scope(['/data/worktrees/t1']), '（授权）', 'pd/t1', true)).not.toContain(rule);
  });

  it('开关关着：审阅提示词、工作方式都没有这一句', () => {
    expect(reviewPrompt(node, subject, '验收依据', false)).not.toContain(rule);
    expect(workBrief(scope([]), '（授权）', 'pd/t1', false)).not.toContain(rule);
  });
});
