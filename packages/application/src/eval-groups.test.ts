import { createHash } from 'node:crypto';
import { EVAL_GROUPS, mcpToolsFor, PROTOTYPE_GROUPS, type EvalGroup, type EvalGroupsInput, type TaskGrantScope } from '@paldock/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { evalGroups, RELEASED_GROUPS, setCoordinatorEval, setEvalGroups } from './coordinator-eval.js';
import { mentionTail } from './mentions.js';
import { coordinatorInstructions, mainInstructions, personalSpaceInstructions, reviewPrompt, roleInstructions, workBrief } from './prompts.js';

/**
 * 评估开关按组拆开（2026-12-16 监督线程定，拆分方案 eval-switch-split/split-plan-2026-12-16.md）。钉三样：
 * 全关 = 开关出现之前（哈希在 coordinator-eval.test.ts，0.4.0-ux.5 / 92c7aef）；全开 = 评估开关补丁里 prompt-pins 的哈希；
 * 每组一条：只开这一组时，和全关相比只有这一组的那几处不同，其余逐字相同。
 */
afterEach(() => setEvalGroups([]));

const project = { name: 'demo', rootPath: '/repo/demo' };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const ROLES = ['coordinator', 'developer', 'tester', 'reviewer', 'docs', 'researcher'] as const;
const scope = (mode: 'worktree' | 'current', writeDirs: string[]): TaskGrantScope =>
  ({ workspaceMode: mode, cwd: '/data/worktrees/t1', projectRoot: '/repo/demo', writeDirs, readDirs: [], verify: null, tiers: {} }) as unknown as TaskGrantScope;
const node = { title: '写报告', goal: '写 docs/report.md', paths: [] };
const subject = { commitSha: 'b'.repeat(40), baseCommit: 'a'.repeat(40), diffStat: null, handoff: null };

/** 这些组开着时，所有跟开关有关的说明和工具。 */
function surface(groups: ReadonlySet<EvalGroup>): Record<string, string> {
  setEvalGroups(groups);
  const g: EvalGroupsInput = groups;
  const tools = Object.fromEntries(
    ROLES.map((r) => {
      const list = mcpToolsFor(r, g);
      const submit = list.find((t) => t.name === 'submit_result')?.inputSchema as { properties?: object } | undefined;
      return [`tools:${r}`, [...list.map((t) => t.name), ...['needsUser', 'unresolved'].filter((f) => submit && f in (submit.properties ?? {})).map((f) => `submit_result.${f}`)].join('\n')];
    }),
  );
  return {
    ...tools,
    coordinator: coordinatorInstructions(project),
    coordinatorClaude: coordinatorInstructions(project, null, 'claude'),
    personal: personalSpaceInstructions(project),
    soloDirect: mainInstructions(project, { mode: 'solo', soloIsolation: 'direct' }),
    soloWorktree: mainInstructions(project, { mode: 'solo', soloIsolation: 'worktree' }),
    soloReadonly: mainInstructions(project, { mode: 'solo', soloIsolation: 'readonly' }),
    roleDeveloper: roleInstructions({ name: 'developer', displayName: '开发助手' }, project),
    roleReviewer: roleInstructions({ name: 'reviewer', displayName: '审阅助手' }, project),
    briefWorktree: workBrief(scope('worktree', ['/data/worktrees/t1']), '（授权）', 'pd/t1'),
    briefCurrent: workBrief(scope('current', ['/repo/demo']), '（授权）', null),
    briefReadonly: workBrief(scope('worktree', []), '（授权）', 'pd/t1'),
    review: reviewPrompt(node, subject, '验收依据'),
    mentionWork: mentionTail('work'),
    mentionReply: mentionTail('reply'),
  };
}

/** 和全关相比：每处多了哪些行、少了哪些行。 */
function diff(on: Record<string, string>, off: Record<string, string>): Record<string, { added: string[]; removed: string[] }> {
  const out: Record<string, { added: string[]; removed: string[] }> = {};
  for (const key of Object.keys(off)) {
    if (on[key] === off[key]) continue;
    const a = on[key]!.split('\n');
    const b = off[key]!.split('\n');
    out[key] = { added: a.filter((l) => !b.includes(l)), removed: b.filter((l) => !a.includes(l)) };
  }
  return out;
}

/** 只开一组时和全关的差别：每处多了、少了的行（写行首，够认出是哪一句）。没列出的地方必须逐字相同。 */
const COORDINATOR_D0 = { added: ['- 你只读：可以看项目里的代码和文档、运行不改文件的命令', '- 只读的事你自己做完直接回答，不出计划'], removed: ['- 你只读：可以看项目里的代码和文档，不修改、不提交任何文件。', '- 要动手的事用 propose_plan 拆成子任务'] };
const USER_ACTION_LINE = { added: ['- 只有用户能做的事（在他那边跑查询或命令、提供文件或数据、登录某个系统）用 request_user_action'], removed: [] };
const LIGHTEST = { added: ['- 选能做成这件事的最轻的做法'], removed: [] };
const OWN_COPY = '这一轮的工作目录是你自己的副本，所有命令都在这里跑';
const FOREGROUND = '命令和测试在前台跑完再看结果，不要放到后台再等输出。';
const CHECK_RULE = { added: ['核对时先读文件、跑项目里现成的测试命令'], removed: [] };
const tool = (name: string) => ({ added: [name], removed: [] });
const SPECIALISTS = ['developer', 'tester', 'reviewer', 'docs', 'researcher'] as const;
const forSpecialists = (name: string) => Object.fromEntries(SPECIALISTS.map((r) => [`tools:${r}`, tool(name)]));
const WORK_TAIL_OFF = '在这一轮的回复里答复用户（会出现在执行记录里），答完接着做你这一步。不要因为这句话自己改这一步的要求';
const REPLY_TAIL_OFF = '你这一轮最后的回复会署你的名记进任务群，直接写给用户。不要因为这句话自己改这一步的要求';
const JUDGE = '先判断这句话是只是问问，还是在改这一步的要求：改要求就调用 record_requirement_change 登记';

const EXPECTED: Record<EvalGroup, Record<string, { added: string[]; removed: string[] }>> = {
  self_research: {
    'tools:coordinator': tool('save_output'),
    coordinator: COORDINATOR_D0,
    coordinatorClaude: { added: [COORDINATOR_D0.added[0]!, '- 看项目先用读文件、列目录、搜内容的工具（Read、Glob、Grep）', COORDINATOR_D0.added[1]!], removed: COORDINATOR_D0.removed },
    personal: COORDINATOR_D0,
  },
  user_action: { 'tools:coordinator': tool('request_user_action'), coordinator: USER_ACTION_LINE, coordinatorClaude: USER_ACTION_LINE, personal: USER_ACTION_LINE },
  group_reply: { ...forSpecialists('reply_in_group'), mentionWork: { added: ['用 reply_in_group 在任务群里答复用户（一条 @ 答一次），答完接着做你这一步。不要因为这句话自己改这一步的要求'], removed: [WORK_TAIL_OFF] } },
  team_finish: {
    ...forSpecialists('submit_result.needsUser'),
    roleDeveloper: { added: ['你是 PalDock 的开发助手，在项目 demo 里长期负责这一类工作。'], removed: ['你是 PalDock 的开发助手，在项目 demo（/repo/demo）里'] },
    roleReviewer: { added: ['你是 PalDock 的审阅助手，在项目 demo 里长期负责这一类工作。'], removed: ['你是 PalDock 的审阅助手，在项目 demo（/repo/demo）里'] },
    briefWorktree: { added: [OWN_COPY, FOREGROUND], removed: [] },
    briefCurrent: { added: [FOREGROUND], removed: [] },
    briefReadonly: { added: [OWN_COPY, FOREGROUND], removed: [] },
  },
  requirement_change: {
    'tools:coordinator': tool('review_requirement_change'),
    ...forSpecialists('record_requirement_change'),
    mentionWork: { added: [`${JUDGE}`], removed: [WORK_TAIL_OFF] },
    mentionReply: { added: [`${JUDGE}`], removed: [REPLY_TAIL_OFF] },
  },
  readonly_judge: { briefReadonly: CHECK_RULE, review: CHECK_RULE },
  revert: { 'tools:coordinator': tool('propose_revert') },
  review_copy: { review: { added: ['你在这次交付的一份副本里审阅：可以运行测试和核对命令，需要构建就在副本里构建', '不要改已跟踪的文件，要临时文件就用命令在副本里建'], removed: ['你是只读的审阅助手：不要修改、提交或删除任何文件。'] } },
  // 只改宿主什么时候开轮、开轮时带什么，说明和工具表一个字都不变
  host_progress: {},
  // 只改主对话什么时候换新会话、换新时带什么
  context_budget: {},
  // 只改宿主什么时候停、停了怎么说
  run_limits: {},
  lean_rounds: { coordinator: LIGHTEST, coordinatorClaude: LIGHTEST },
  handoff_card: Object.fromEntries([
    ['tools:coordinator', tool('read_evidence')],
    ...SPECIALISTS.map((r) => [`tools:${r}`, { added: ['read_evidence', 'submit_result.unresolved'], removed: [] }]),
  ]),
};

/** 行首对得上就算这一行（EXPECTED 里写的是行首）。 */
const startsMatch = (lines: string[], heads: string[]) => lines.length === heads.length && heads.every((h, i) => lines[i]!.startsWith(h));

describe('评估开关按组拆开', () => {
  it('安装包里开的组现在是空的：默认的开关状态就是全关（放出一组要单独提交、监督线程点头，到时改这一条和安装包那份哈希）', () => {
    expect([...RELEASED_GROUPS]).toEqual([]);
    setEvalGroups([]);
    expect([...evalGroups()]).toEqual([]);
  });

  it('全关：工具表和 92c7aef 逐字节相同，说明和 0.4.0-ux.5 相同（说明的哈希钉在 coordinator-eval.test.ts）', () => {
    const off = surface(new Set());
    expect(sha(JSON.stringify(ROLES.map((r) => [r, mcpToolsFor(r, new Set())])))).toBe('db6d5c7b92b4cccaca23780c1579bdf8daadb461d3f50c1de215ac22acea037f');
    expect(sha(off.coordinator)).toBe('a2a816c23a19a19ebfa793f98a9585547a7a11c0b47597cf59d0823280dacecb');
    expect(sha(off.personal)).toBe('b9b34fbf0a189c1448aa7840bb6d61ad5ea683ea9c4138155175343cbce9156b');
    expect(off.mentionWork).toBe('在这一轮的回复里答复用户（会出现在执行记录里），答完接着做你这一步。不要因为这句话自己改这一步的要求：要改的话说清楚你理解的改动，由协调助手安排。');
  });

  it('全开（PALDOCK_COORDINATOR_EVAL=1）：说明和工具表和评估开关补丁里 prompt-pins 钉的一样；@ 的两句和拆之前开关开着时一样', () => {
    setCoordinatorEval(true);
    // 全开不含原型组（review_copy、host_progress、handoff_card、context_budget、lean_rounds 只能按名字开）
    expect([...evalGroups()]).toEqual(EVAL_GROUPS.filter((g) => !PROTOTYPE_GROUPS.has(g)));
    const hashes = {
      coordinator: sha(coordinatorInstructions(project)),
      direct: sha(mainInstructions(project, { mode: 'solo', soloIsolation: 'direct' })),
      worktree: sha(mainInstructions(project, { mode: 'solo', soloIsolation: 'worktree' })),
      readonly: sha(mainInstructions(project, { mode: 'solo', soloIsolation: 'readonly' })),
      personal: sha(personalSpaceInstructions(project)),
    };
    expect(hashes).toEqual({
      coordinator: 'f72018c7eef6b9116345dcd2f8e4a5491226c82b834f48803bbc10de69cb47f3',
      direct: 'f8ab9c3d012eb4baf7534ae584ee23ab54c3ecab3d13e61a221a79d6d39ef266',
      worktree: 'd81fb5ed5fd039c83c2531c0ffa46c7f7c4dec02b6f5c835819a165be65efda5',
      readonly: '1eb454a596007b0e2c24af98f426b0b6d22510253c453d50ada1959f4f7850cb',
      personal: '0f1fb542984d4d56bc52780058c50fd3fc03747de1171882cbb583dfc18b0595',
    });
    expect(sha(JSON.stringify(ROLES.map((r) => [r, mcpToolsFor(r, evalGroups())])))).toBe('e90d76993b350605643df21b428660fd31d2052ce2d5ba83f4f72d6335ea14cb');
    expect(mentionTail('work')).toBe(`${JUDGE}（PalDock 按用户的原话记成新版本，你不用转述）；两种理解做法不同、上下文又确实分不清时，先追问一句。用 reply_in_group 在任务群里答复用户（一条 @ 答一次）；登记了改要求的按新要求接着做，否则答完接着做你这一步。`);
    expect(mentionTail('reply')).toBe(`${JUDGE}（PalDock 按用户的原话记成新版本，你不用转述）；两种理解做法不同、上下文又确实分不清时，先追问一句。你这一轮最后的回复会署你的名记进任务群，直接写给用户。这一轮只读，登记了改要求的，PalDock 会安排按新要求重做。`);
  });

  for (const group of EVAL_GROUPS) {
    it(`只开 ${group}：和全关相比只差这一组的那几处，其余逐字相同`, () => {
      const off = surface(new Set());
      const got = diff(surface(new Set([group])), off);
      const expected = EXPECTED[group];
      expect(Object.keys(got).sort()).toEqual(Object.keys(expected).sort());
      for (const [key, { added, removed }] of Object.entries(expected)) {
        expect(startsMatch(got[key]!.added, added), `${key} 多出来的：${JSON.stringify(got[key]!.added)}`).toBe(true);
        expect(startsMatch(got[key]!.removed, removed), `${key} 少掉的：${JSON.stringify(got[key]!.removed)}`).toBe(true);
      }
    });
  }

  it('review_copy 和 readonly_judge 都开：审阅说明里没有核对写法那句（副本里的命令按自己目录里的规则走）；当前工作区方式看改动的说法换成副本里的', () => {
    const both = new Set<EvalGroup>(['review_copy', 'readonly_judge']);
    expect(reviewPrompt(node, subject, '验收依据', both)).not.toContain('核对时先读文件');
    expect(reviewPrompt(node, subject, '验收依据', new Set(['readonly_judge']))).toContain('核对时先读文件');
    const current = { ...subject, commitSha: null };
    expect(reviewPrompt(node, current, '验收依据', new Set(['review_copy']))).toContain('副本的 HEAD 是开工时的状态');
    expect(reviewPrompt(node, current, '验收依据', new Set())).toContain('开始前就有的改动不算这次的交付');
  });

  it('@ 的两句：只开 requirement_change 时干活那一轮在回复里答（没有 reply_in_group 这个工具），只开 group_reply 时改要求照旧交协调助手', () => {
    expect(mentionTail('work', new Set(['requirement_change']))).toContain('在这一轮的回复里答复用户（会出现在执行记录里）；登记了改要求的按新要求接着做');
    expect(mentionTail('work', new Set(['requirement_change']))).not.toContain('reply_in_group');
    expect(mentionTail('work', new Set(['group_reply']))).toContain('由协调助手安排');
    expect(mentionTail('work', new Set(['group_reply']))).not.toContain('record_requirement_change');
    expect(mentionTail('reply', new Set(['group_reply']))).toBe(mentionTail('reply', new Set()));
  });
});
