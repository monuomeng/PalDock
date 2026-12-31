import { createHash } from 'node:crypto';
import { mcpToolsFor, personalToolDefinitions, projectTodoToolDefinitions, quietToolDefinitions, watchToolDefinitions } from '@paldock/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { setCoordinatorEval } from './coordinator-eval.js';
import { coordinatorInstructions, mainInstructions, personalSpaceInstructions } from './prompts.js';

const project = { name: 'demo', rootPath: '/repo/demo' };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const texts = () => ({
  coordinator: coordinatorInstructions(project),
  direct: mainInstructions(project, { mode: 'solo', soloIsolation: 'direct' }),
  worktree: mainInstructions(project, { mode: 'solo', soloIsolation: 'worktree' }),
  readonly: mainInstructions(project, { mode: 'solo', soloIsolation: 'readonly' }),
  personal: personalSpaceInstructions(project),
});

afterEach(() => setCoordinatorEval(false));

describe('评估开关（research-task-analysis.md 2.5）', () => {
  // 个人空间那一条的哈希在 P5 第一片换过一次：「现在还记不下来」换成用待办工具的两条（这是 P5 的功能本身，不跟开关走）；0.6.0-p6.2 末尾又加两条（直接用工具办、没返回成功不说办好）；其余四个仍是 0.4.0-ux.5 的
  it('关着（默认）：协调助手、单人助手的说明和开关出现之前逐字相同（0.4.0-ux.5 的哈希），个人空间是 P5 第一片的，工具里没有 save_output', () => {
    expect(Object.fromEntries(Object.entries(texts()).map(([k, v]) => [k, sha(v)]))).toEqual({
      coordinator: 'a2a816c23a19a19ebfa793f98a9585547a7a11c0b47597cf59d0823280dacecb',
      direct: 'f8ab9c3d012eb4baf7534ae584ee23ab54c3ecab3d13e61a221a79d6d39ef266',
      worktree: 'd81fb5ed5fd039c83c2531c0ffa46c7f7c4dec02b6f5c835819a165be65efda5',
      readonly: '1eb454a596007b0e2c24af98f426b0b6d22510253c453d50ada1959f4f7850cb',
      personal: '8f0e17781b0b2b938b73f3ced7e42fc9eb4cf713852609f326cfeb5edc66d6c3',
    });
    expect(mcpToolsFor('coordinator').map((t) => t.name)).not.toContain('save_output');
  });

  it('待办工具（P5 第一片）：个人空间的和项目主对话的各一张表钉住；只在个人空间的说明里提到，项目里的协调助手和单人助手的说明、六个角色的工具表都没有', () => {
    expect(sha(JSON.stringify(personalToolDefinitions()))).toBe('f68677a8a9e1dd0127ef296859931eef769db2889a6a20f6f19843a9360d7f47');
    expect(sha(JSON.stringify(projectTodoToolDefinitions()))).toBe('7f840b3a8077b6b312451dfdd4c3e0d9fda4c4d54b2a1a3fcdc1b1ae559a433c');
    const { personal, ...others } = texts();
    expect(personal).toContain('todo_add');
    for (const text of Object.values(others)) expect(text).not.toContain('todo_');
    const roles = ['coordinator', 'developer', 'tester', 'reviewer', 'docs', 'researcher'] as const;
    for (const role of roles) for (const on of [false, true]) expect(mcpToolsFor(role, on).map((t) => t.name).filter((n) => n.startsWith('todo_'))).toEqual([]);
  });

  it('盯着项目的工具（0.6.0-p6.2）：单独一张表钉住；六个角色的工具表都没有，由网关只在主对话那一轮列出', () => {
    expect(sha(JSON.stringify(watchToolDefinitions()))).toBe('76bb27f282677cd620d1af375888856820c3c3bf7a969eccd3f846fc3312debd');
    expect(texts().personal).toContain('project_watch');
    const roles = ['coordinator', 'developer', 'tester', 'reviewer', 'docs', 'researcher'] as const;
    for (const role of roles) for (const on of [false, true]) expect(mcpToolsFor(role, on).map((t) => t.name)).not.toContain('project_watch');
  });

  it('固定安静时段的工具（0.6.0-p6.2）：单独一张表钉住；六个角色的工具表和说明里都没有，由网关只在主对话那一轮列出', () => {
    expect(sha(JSON.stringify(quietToolDefinitions()))).toBe('594e434e40f92e73e0e468ebcacd686f868e8a390d6f04fc2fc7411ff047fe03');
    for (const text of Object.values(texts())) expect(text).not.toContain('quiet_hours');
    const roles = ['coordinator', 'developer', 'tester', 'reviewer', 'docs', 'researcher'] as const;
    for (const role of roles) for (const on of [false, true]) expect(mcpToolsFor(role, on).map((t) => t.name)).not.toContain('quiet_hours');
  });

  it('关着：六个角色的工具表和 92c7aef 逐字节相同（reply_in_group 不列出）；开着专业助手多一个 reply_in_group', () => {
    const roles = ['coordinator', 'developer', 'tester', 'reviewer', 'docs', 'researcher'] as const;
    const table = (on: boolean) => JSON.stringify(roles.map((r) => [r, mcpToolsFor(r, on)]));
    expect(sha(table(false))).toBe('db6d5c7b92b4cccaca23780c1579bdf8daadb461d3f50c1de215ac22acea037f');
    expect(mcpToolsFor('developer', true).map((t) => t.name)).toContain('reply_in_group');
    expect(mcpToolsFor('coordinator', true).map((t) => t.name)).not.toContain('reply_in_group');
  });

  it('开着：协调助手按「改不改文件」分、提到 save_output，规则末尾加一条 request_user_action，其余各条不变；单人助手的说明不变；工具列出 save_output 和 request_user_action', () => {
    const off = texts();
    setCoordinatorEval(true);
    const on = texts();
    expect(on.coordinator).toContain('只读的事你自己做完直接回答，不出计划');
    expect(on.coordinator).toContain('save_output');
    expect(on.coordinator).not.toContain('简单的问题直接回答');
    // 规则末尾（项目那一行之前）多一条 E1；去掉它，只换了第 1、2 条的开头，其余行一字不差
    const added = on.coordinator.split('\n').filter((line) => line.includes('request_user_action'));
    expect(added).toEqual(['- 只有用户能做的事（在他那边跑查询或命令、提供文件或数据、登录某个系统）用 request_user_action 出一张「需要你做」卡片：写清做什么、做完把什么发回来；完整的查询或命令放进 content，不要截断。发完这一轮就结束，等他回复。']);
    expect(on.coordinator.split('\n').at(-2)).toBe(added[0]);
    const diff = (a: string, b: string) => a.split('\n').filter((line, i) => line !== b.split('\n')[i]).length;
    expect(diff(on.coordinator.replace(`${added[0]}\n`, ''), off.coordinator)).toBe(2);
    expect(off.coordinator).not.toContain('request_user_action');
    expect([on.direct, on.worktree, on.readonly]).toEqual([off.direct, off.worktree, off.readonly]);
    expect(mcpToolsFor('coordinator', true).map((t) => t.name)).toEqual(expect.arrayContaining(['save_output', 'request_user_action']));
  });

  it('协调助手用 Claude 且开关开着：「你只读」那条后面多一条命令写法；Codex 不加；开关关着时用哪个执行器都逐字不变', () => {
    const off = coordinatorInstructions(project);
    expect(coordinatorInstructions(project, null, 'claude')).toBe(off);
    expect(mainInstructions(project, { mode: 'team', soloIsolation: 'direct' }, null, 'claude')).toBe(off);
    setCoordinatorEval(true);
    const plain = coordinatorInstructions(project);
    const codex = coordinatorInstructions(project, null, 'codex');
    const claude = coordinatorInstructions(project, null, 'claude');
    expect(codex).toBe(plain);
    const rule = '- 看项目先用读文件、列目录、搜内容的工具（Read、Glob、Grep）；要跑命令时一条命令只做一件事，不用管道、重定向、通配符和命令替换。这样的只读命令 PalDock 能直接放行，别的写法都要先问用户。';
    const lines = claude.split('\n');
    expect(lines[2]).toBe(rule);
    expect(lines[1]).toContain('你只读');
    expect(claude.replace(`${rule}\n`, '')).toBe(plain);
    // 单人模式不是协调助手：不加
    expect(mainInstructions(project, { mode: 'solo', soloIsolation: 'direct' }, null, 'claude')).not.toContain(rule);
  });
});
