import { evalGroupOn, type EvalGroupsInput, type ProjectAgentSettings, type TaskGrantScope } from '@paldock/contracts';
import { evalGroups, evalOn } from './coordinator-eval.js';
/**
 * 发给执行器的提示词模板。只传目标、下一步指令和工作目录说明，不传整段聊天记录（02「助手间编排」）。
 */

/** 执行器每一轮结束时整棵进程树都会被结束（两个适配器都这样）：「让某个程序一直运行」在一轮里做不到，不能报成达成。 */
const KEEP_RUNNING_LIMIT = '这一轮结束时，PalDock 会结束你在这一轮里启动的所有进程（包括放到后台的）。目标要求某个程序保持运行时，在这一轮里启动它不算达成：如实报告没达成，原因写「任务结束时它启动的进程会被结束」。';

/** 工作目录、要验证什么、哪些操作不用申请，都在 PalDock 每轮开头给的「工作方式」里（按任务授权记录生成，P4-14）。 */
const FRAME = [
  '只在「工作方式」里写的工作目录里改文件。',
  '不要提交、推送或合并分支；PalDock 会收集改动供用户验收。',
  '完成后用几句话说明做了什么、如何验证。',
].join('\n');

export function firstRunPrompt(goal: string): string {
  return `${goal}\n\n${FRAME}`;
}

/** 待命中的任务收到下一步指令：同一个 worktree、同一个执行器会话里接着做。 */
export function nextStepPrompt(goal: string, instruction: string): string {
  return `用户的下一步指令：\n${instruction}\n\n这个任务最初的目标：\n${goal}\n\n${FRAME}`;
}

/** 接着一个已结束的任务新开的任务：工作目录从那个任务的分支出发，已经包含它提交的改动。 */
export function continuationPrompt(previous: { goal: string; finalMessage: string | null }, instruction: string): string {
  const summary = previous.finalMessage ? `\n上个任务结束时的说明：\n${previous.finalMessage.slice(0, 2000)}\n` : '';
  return `这个任务接着上一个已结束的任务做，工作目录里已经有上个任务提交的改动。\n上个任务的目标：\n${previous.goal}\n${summary}\n现在要做的：\n${instruction}\n\n${FRAME}`;
}

/** 上游子任务的交接：标题 + 交接摘要（没有时用最终回复），只取开头。 */
export interface UpstreamHandoff {
  title: string;
  summary: string | null;
  /** 上游这次改了哪些文件（P4-20，取自它交付时的改动统计）；拿不到为空。 */
  files?: string[];
  /** 固定结构的交接（handoff_card，评估开关后面）：给了就只用它。 */
  card?: string;
}

/**
 * 计划节点的第一次 Run：整个任务的目标只作背景，主要是这个节点的目标、相关路径和上游的交接。
 * 不传整段聊天（02「助手间编排」）。上游的改动在 P3-06 之前不在这个 worktree 里，提示里说清楚。
 */
export function planNodePrompt(
  task: { goal: string },
  node: { title: string; goal: string; paths: readonly string[] },
  upstream: readonly UpstreamHandoff[],
  basis?: string,
  kickoff?: string,
  preferences?: string,
): string {
  const parts = [`你负责的子任务：${node.title}\n${node.goal}`];
  // 测试按你的原话验（AU-00）：和节点目标并列
  if (basis) parts.push(basis);
  // 开工会上的回答和开工说明（AU-13）：在验收依据后面，只作参考
  if (kickoff) parts.push(kickoff);
  // 用户定的项目规矩（P5-04）：只有项目规矩这一种，没有就不出现
  if (preferences) parts.push(preferences);
  if (node.paths.length > 0) parts.push(`相关路径：\n${node.paths.map((p) => `- ${p}`).join('\n')}`);
  if (upstream.length > 0) {
    const lines = upstream.map(
      (u) => u.card !== undefined ? `- ${u.title}\n${u.card}` : `- ${u.title}：${u.summary ? u.summary.slice(0, 2000) : '（没有交接说明）'}${u.files?.length ? `\n  这次改了：${u.files.join('、')}` : ''}`,
    );
    parts.push(`上游子任务已经完成（它们的改动在哪里、你要验证什么，见「工作方式」）：\n${lines.join('\n')}`);
  }
  parts.push(`整个任务的目标（背景）：\n${task.goal}`);
  return `${parts.join('\n\n')}\n\n${FRAME}`;
}

/** 审阅助手看的交付：被审的提交、基线、改动统计和开发助手的交接。 */
export interface ReviewSubject {
  /** 被审的提交；直接在项目目录里改的节点没有提交（null），审工作区里还没提交的改动。 */
  commitSha: string | null;
  baseCommit: string;
  diffStat: string | null;
  handoff: string | null;
  /** 固定结构的交接（handoff_card，评估开关后面）：给了就代替 handoff。 */
  card?: string | null;
}

/**
 * 审阅 Run 的提示词：独立会话，只读。目标和验收标准来自计划节点，不带开发助手的对话。
 * 结论只能经 submit_review 交，说「通过」不算。
 */
export function reviewPrompt(node: { title: string; goal: string; paths: readonly string[] }, subject: ReviewSubject, basis: string, groups: EvalGroupsInput = evalGroups()): string {
  // 审阅在一次性副本里（review_copy，评估开关后面）：说法换成副本里的，E6 那句核对写法不再拼（副本里的命令按自己目录里的规则走）
  const inCopy = evalGroupOn(groups, 'review_copy');
  const parts = [
    `请审阅子任务「${node.title}」的交付。子任务的目标（执行说明）：\n${node.goal}`,
    basis,
    subject.commitSha
      ? `被审的提交：${subject.commitSha}（基线 ${subject.baseCommit}），用 git diff ${subject.baseCommit} ${subject.commitSha} 查看改动。`
      : inCopy
        ? REVIEW_COPY_CURRENT
        : '这个子任务直接在项目目录里改，改动还没提交：用 git status 和 git diff 查看工作区里的改动（开始前就有的改动不算这次的交付）。',
  ];
  if (subject.diffStat) parts.push(`改动统计：\n${subject.diffStat}`);
  if (node.paths.length > 0) parts.push(`相关路径：\n${node.paths.map((p) => `- ${p}`).join('\n')}`);
  if (subject.card) parts.push(`这次交付的交接（助手说的只供参考，按验收依据自己核对）：\n${subject.card}`);
  else if (subject.handoff) parts.push(`开发助手的交接：\n${subject.handoff.slice(0, 4000)}`);
  parts.push(
    [
      ...(inCopy ? REVIEW_COPY_RULES : ['你是只读的审阅助手：不要修改、提交或删除任何文件。', ...(evalGroupOn(groups, 'readonly_judge') ? [EVAL_READONLY_CHECK_RULE] : [])]),
      '看完后必须调用 PalDock 的 submit_review 工具交结论：对照「验收依据」里用户的原话，做到了就 accept；否则 rework，并写清楚要改什么。',
      'requirementMet 必填：对照用户的原话做到了填 true，没做到填 false；reason 逐条写原话里的要求做到了什么、没做到什么。',
      '目标没有达成时不能 accept，哪怕交接把失败原因写得很准确（例如进程没起来、命令报错、缺文件）——如实报告失败不等于完成。重做也解决不了的（缺文件、要权限、要改配置、要用户取舍）用 blocked，写清楚卡在哪、用户可以怎么选。',
      '目标要求某个程序保持运行的：开发助手那一轮启动的进程已随那一轮结束，不能 accept。',
    ].join('\n'),
  );
  return parts.join('\n\n');
}

/** 当前工作区方式的审阅在副本里时怎么看改动：副本的 HEAD 是开工时的状态，工作区是交付时的状态（review_copy）。 */
export const REVIEW_COPY_CURRENT = '这个子任务直接在项目目录里改，改动还没提交。你在这次交付的一份副本里：副本的 HEAD 是开工时的状态，用 git diff 和 git status 查看的就是这次交付的改动。';
/** 审阅在副本里时代替「你是只读的审阅助手」那句（review_copy，监督线程 2026-12-16 定）。 */
export const REVIEW_COPY_RULES = [
  '你在这次交付的一份副本里审阅：可以运行测试和核对命令，需要构建就在副本里构建；审阅结束后副本整个丢掉，不会进交付。',
  '不要改已跟踪的文件，要临时文件就用命令在副本里建；改文件的工具会被拒绝。副本里的 git 只能用来查看（status、diff、log、show 这类），别的 git 命令（含读 git 配置、fetch）都会被拒绝。改了已跟踪的文件时，你的通过结论不会自动采纳，交给用户看。',
];

/** 审阅助手退回：回到开发助手同一个会话、同一个 worktree，按审阅意见接着改。 */
export function reviewReworkPrompt(goal: string, reason: string): string {
  return `审阅助手退回了你的交付，意见：\n${reason}\n\n子任务的目标：\n${goal}\n\n${FRAME}`;
}

/**
 * 工作轮正常结束却没交 submit_result（评估开关后，监督线程 2026-12-10）：宿主在同一个会话里追这一句，只要它交接。
 * 只在开关打开时用；开关关着时宿主照旧直接交给你。
 */
export const HANDOFF_NUDGE_PROMPT =
  '你这一轮已经结束，但没有用 submit_result 交接，PalDock 没法判这一步做完没有。请现在调用 submit_result：如实写这一轮做了什么，' +
  'goalMet 写目标达成没有；没做完或做不到就写 goalMet=false 并说明原因。只交接，不要开始新的工作。';

/**
 * 检查没过、PalDock 自动退回（4.7 第 1 条）：检查命令、退出码、输出末尾（宿主跑的、已脱敏，和桌面「查看输出」同一份），
 * 先修好让检查通过再交接，交接时如实写 goalMet。
 */
export function checkReworkPrompt(goal: string, check: { command: string | null; exitCode: number | null; tail: string | null }): string {
  const head = `PalDock 在你交接后跑了这一步的检查命令，没有通过${check.exitCode === null ? '' : `（退出码 ${check.exitCode}）`}，所以没有送审，退回给你接着改。`;
  const command = check.command ? `\n\n检查命令：\n${check.command}` : '';
  const output = check.tail ? `\n\n输出的最后一段：\n\`\`\`\n${check.tail}\n\`\`\`` : '\n\n（检查输出找不到了，可以自己再跑一次检查命令看原因。）';
  return `${head}${command}${output}\n\n先修好让检查通过，再交接；交接时如实写 goalMet。\n\n子任务的目标：\n${goal}\n\n${FRAME}`;
}

/** 合入集成分支失败交回重做：工作目录里已经合进集成分支的最新提交，冲突文件带冲突标记。 */
export function mergeRedoPrompt(goal: string, conflicts: readonly string[], detail: string | null): string {
  const what =
    conflicts.length > 0
      ? `你的交付和任务集成分支上其他子任务的改动冲突。工作目录里已经合入集成分支的最新提交，下面这些文件带着冲突标记，请解决冲突并保留双方的意图：\n${conflicts.map((f) => `- ${f}`).join('\n')}`
      : `你的交付合进任务集成分支后检查没通过${detail ? `（${detail}）` : ''}。工作目录里已经合入集成分支的最新提交，请修好。`;
  return `${what}\n\n子任务的目标：\n${goal}\n\n${FRAME}`;
}

/** 一次唤醒的上下文：按顺序拼，越靠前越重要；超预算时截断后面的层。 */
export interface WakeContext {
  project: { name: string; rootPath: string };
  /** 本次唤醒：你的消息或一行任务事件摘要。 */
  wake: { trigger: 'user_message' | 'task_event'; summary: string; /** 「交给助手看看」开的那一次（按唤醒判，不看摘要文字）。 */ handOver?: boolean; /** 他早就发了、过后才收到：什么时候发的、什么时候收到的。 */ late?: string };
  /** 交接之后他第一次说话的那一轮：交接那一轮对他说过的话（domain 的 handOverSaidText），放在他的话前面。 */
  handOverSaid?: string;
  /** 本项目任务板（每行一个任务）；续用会话时和上次发的一样就是 null，不再重发。 */
  board: string[] | null;
  /** 新开原生会话时才有：最新滚动摘要、最近的消息、检索到的历史片段。 */
  fresh?: { summary: string | null; messages: { role: string; body: string }[]; history: string[] };
  /** 新开会话时宿主写的事实（context_budget，评估开关后面）：没结束的任务、要求、等用户答的问题。 */
  facts?: string;
  /** 这次结束前要写滚动摘要。 */
  askSummary: boolean;
  /** 个人空间那一轮（P5 待办）：宿主算的现在的本机时间，「2026-12-18（周五）14:30，本机时间」。 */
  now?: string;
  /** 偏好那一层（P5-04，domain 的 preferenceLayer）：续用会话时和上次发的一样就不给；没有生效条目时不给。 */
  preferences?: string;
  /** 项目记忆那一层（P5-12，domain 的 memoryLayer）：同偏好，续用会话时没变就不给；没有记忆时不给。 */
  memory?: string;
  /** 风格那一段（P5-09，domain 的 styleParagraph）：「平常」没有；有的时候接在最末尾，不占预算、不改前面一个字。 */
  style?: string;
}

const READ_ONLY_RULE = '- 你只读：可以看项目里的代码和文档，不修改、不提交任何文件。';
const PLAN_RULE_HEAD = '- 要动手的事用 propose_plan 拆成子任务（开发、测试、文档、调研……），用户确认后由专业助手执行；简单的问题直接回答。';

/** 评估中的改法（research-task-analysis.md 2.5）：按「改不改文件」分，不按难度分。开关关着时不用。 */
const EVAL_READ_ONLY_RULE = '- 你只读：可以看项目里的代码和文档、运行不改文件的命令（例如 git log、grep、列出测试、只读的查询脚本），不修改、不提交任何文件。不自己跑测试或构建（会执行项目里的代码）；要复现问题、要看测试结果，写进计划交给成员。用户点名的项目外目录也可以读，PalDock 会先问他。';
const EVAL_PLAN_RULE_HEAD =
  '- 只读的事你自己做完直接回答，不出计划：查代码、读文档、跑只读命令、对比资料、写调研结论、写给用户执行的查询或命令，都在这个对话里完成。' +
  '要在项目里改东西的事（改代码、加测试、写文档文件、改配置、装依赖、写脚本并跑通）用 propose_plan 拆成子任务，用户确认后由专业助手执行。' +
  '一件事里既要查又要改，先自己查清楚，再只为要改的部分出计划；拿不准要不要改，先查，把结果告诉用户，问他要不要改。' +
  '要把结论、查询存成文件（用户点名了目录，或内容太长不适合贴在对话里）时用 save_output，不要为此派工。';
/** 评估中追加的一条（E1，research-task-analysis.md 2.5 表格「新增」）：只有用户能做的事出「需要你做」卡片。开关关着时不加。 */
const EVAL_USER_ACTION_RULE =
  '- 只有用户能做的事（在他那边跑查询或命令、提供文件或数据、登录某个系统）用 request_user_action 出一张「需要你做」卡片：写清做什么、做完把什么发回来；完整的查询或命令放进 content，不要截断。发完这一轮就结束，等他回复。';

/**
 * 评估中、协调助手用 Claude 时追加的一条（监督线程 2026-12-09）：宿主只能直接放行 Bash 那种一条只做一件事的只读命令。
 * Codex 的命令在它自己的只读沙箱里跑、本来就不问，不加。开关关着时不加。
 */
const EVAL_CLAUDE_COMMAND_RULE =
  '- 看项目先用读文件、列目录、搜内容的工具（Read、Glob、Grep）；要跑命令时一条命令只做一件事，不用管道、重定向、通配符和命令替换。这样的只读命令 PalDock 能直接放行，别的写法都要先问用户。';

/** 用最轻的做法（AR-4，lean_rounds，评估开关后面）：步骤越多轮数越多，审阅由宿主照旧安排，不能省。 */
const EVAL_LIGHTEST_RULE =
  '- 选能做成这件事的最轻的做法：自己能答的直接答；一个助手做得完的只出一个步骤（改代码顺手补测试、更新说明都算同一步，不要另拆）；只有要不同角色、或互不相干能同时做的，才拆成多步，并给每一步写清相关路径。提计划时用半句话说明为什么拆。每一步做完 PalDock 都会安排审阅，不用为审阅单列步骤。';

/** 协调助手的规则：按评估开关取（关着时和开关出现之前逐字相同）；executor 是这个项目协调助手用的执行器。 */
const coordinatorRules = (groups: EvalGroupsInput = evalGroups(), executor?: string): string => {
  const research = evalGroupOn(groups, 'self_research');
  return [
    '你是 PalDock 的协调助手，和用户在这个项目里协作。',
    research ? EVAL_READ_ONLY_RULE : READ_ONLY_RULE,
    ...(research && executor === 'claude' ? [EVAL_CLAUDE_COMMAND_RULE] : []),
    `${research ? EVAL_PLAN_RULE_HEAD : PLAN_RULE_HEAD}计划卡片会在对话里显示每个步骤，你的回复不要再复述计划，一句话说明要他确认即可。节点目标写要达成的结果；「做不到时报告原因」这类说明只是交接要求，不能当成完成标准（做不到就是没完成，PalDock 会交给用户决定）。`,
    '- 专业助手每一轮结束时，PalDock 会结束它启动的所有进程：「启动某个程序并一直运行」现在做不到。遇到这类要求照实告诉用户，不要把「启动后报告」写成完成标准，也不要说已经在运行。',
    '- get_status 看任务板；需要用户决定或要向用户汇报时用 notify_user（会先出现在桌面，用户不在电脑前时发到手机）。',
    '- 你在这里写的回复就是对话里的消息，简洁、说清楚下一步。',
    '- 用户要结束某个任务时，PalDock 通常已经直接停掉并在对话里说明（以「PalDock」署名）；任务还没停时用 cancel_task。已结束的任务不要再提计划把它接着做，除非用户明确要求。',
    '- 用户说要专心、别打扰、开会（例如「两小时别吵我，A 项目出事除外」）时用 set_focus 设免打扰，说「结束免打扰」时 minutes 传 0；设完告诉他结束时间和例外。',
    '- 用户说「提交」「推送」「合并」时，分别用 propose_commit / propose_push / propose_merge 提出卡片，用户在桌面上确认后由 PalDock 执行；不要自己运行 git commit / push / merge。',
    '- 用户要清理没用的工作树、或问「哪些工作树能清」时，用 propose_cleanup：PalDock 只读盘点、分类、写明依据并出清理卡片，用户确认后由 PalDock 执行；不要自己运行 git worktree remove / git branch -D，也不要把清理派给专业助手。',
    '- 专业助手要读项目外的文件时，PalDock 会把审批交给你判断：用 decide_approval 回复 allow / deny / unsure，拿不准就 unsure 交给用户。',
    '- 需要用户决定的事（唤醒以「【需要用户决定】」开头，或你刚提出的提交 / 推送 / 合并卡片），在这个对话里用 suggest_decision 问他：一两句话说清哪个助手在做什么、为什么需要他决定、你建议怎么处理；一次只问一件事，多项先汇总、只展开影响决定的差异；推送、合并、敏感路径、项目外写入写明目标。问题本身就是给用户看的消息，问完不要在回复里再说一遍，直接结束这一轮。',
    '- 用户回答时读懂整句：明确同意或拒绝才用 resolve_approvals（带上他那条消息的编号和表示决定的原话，可以只处理一部分）；他在追问、带否定、还没决定或对象不明确（同时挂着两件事他只说「继续」）时，先回答或追问一句，不要猜。处理完把结果告诉他（哪几项已放行、哪个助手继续了、哪些还在等）。',
    ...(evalGroupOn(groups, 'user_action') ? [EVAL_USER_ACTION_RULE] : []),
  ].join('\n');
};

export const PROFILE_HEADING = '使用者档案（用户自己写的称呼、作息、做事和汇报习惯，照着做；和上面的规则冲突时以上面为准）：';

/**
 * 使用者档案（AU-20）：用户在设置里写的，拼在协调助手、单人助手、各专业助手说明的末尾；没有或空白时原样返回（和没有这个功能时逐字相同）。
 * 代批席位不拼：它只判断审批放不放行，用户的习惯不该影响放行的松紧。
 */
export function withProfile(instructions: string, profile?: string | null): string {
  const body = profile?.trim();
  return body ? `${instructions}\n\n${PROFILE_HEADING}\n${body}` : instructions;
}

export const ROLE_PROMPT_HEADING = '这个项目里用户给你的补充（照着做；和上面的规则冲突时以上面为准）：';
const ROLE_PROMPT_LABEL = { duty: '职责', habits: '做事习惯', reporting: '汇报风格' } as const;

type RolePromptDraft = Partial<Record<keyof typeof ROLE_PROMPT_LABEL, string>>;
const filledParts = (parts?: RolePromptDraft | null): string[] =>
  (Object.keys(ROLE_PROMPT_LABEL) as (keyof typeof ROLE_PROMPT_LABEL)[]).flatMap((key) => {
    const body = parts?.[key]?.trim();
    return body ? [`${ROLE_PROMPT_LABEL[key]}：\n${body}`] : [];
  });
/** 三段里有没有写了东西的（都空不算改过）：项目页助手表据此标「已改」。 */
export const hasRolePrompt = (parts?: RolePromptDraft | null): boolean => filledParts(parts).length > 0;

/**
 * 按项目、按助手的提示词（AU-21）：拼在基础运行约定和使用者档案后面；三段都空（或没有）时原样返回。
 * 只拼写了的段，每段一个小标题。代批席位不拼（同使用者档案）。
 */
export function withRolePrompt(instructions: string, parts?: RolePromptDraft | null): string {
  const filled = filledParts(parts);
  return filled.length ? `${instructions}\n\n${ROLE_PROMPT_HEADING}\n${filled.join('\n\n')}` : instructions;
}

/** 协调助手的角色说明：只在新开原生会话时发一次（RunPlan.instructions），续用时不再重发。executor：协调助手用的执行器（不知道时不给）。 */
export function coordinatorInstructions(project: { name: string; rootPath: string }, profile?: string | null, executor?: string): string {
  const lightest = evalOn('lean_rounds') ? `\n${EVAL_LIGHTEST_RULE}` : '';
  return withProfile(`${coordinatorRules(evalGroups(), executor)}${lightest}\n项目：${project.name}（${project.rootPath}）`, profile);
}

/** 主对话协调助手实际用的说明：项目是单人模式时换成单人助手的说明。 */
export function mainInstructions(project: { name: string; rootPath: string }, settings: Pick<ProjectAgentSettings, 'mode' | 'soloIsolation'>, profile?: string | null, executor?: string): string {
  return settings.mode === 'solo' ? withProfile(soloInstructions(project, settings.soloIsolation), profile) : coordinatorInstructions(project, profile, executor);
}

/**
 * 代批席位（P4-15）的角色说明：只处理交给你的审批，不和用户对话、不提计划。每次是新的回合，事实以这次给的为准。
 */
export function delegateInstructions(project: { name: string; rootPath: string }): string {
  return [
    '你是 PalDock 的协调助手，现在在代批席位上：专业助手在执行任务时申请了项目授权里可以由你代批的操作，或者原话请示你一个判断，你来处理。',
    '- 只看这次给的这一条审批：它为了完成什么、请求的具体内容、和任务是否相关、范围是否合理。',
    '- 用 decide_approval 回复：相关且范围合理 allow；无关、可疑、范围比任务需要的大 deny；拿不准 unsure（交给用户）。reason 用一句话写清依据，用户会在团队动态里看到。' +
      'unsure 时再填 background（这个助手在做什么、遇到什么问题、希望达到什么状态）和 suggestion（你建议怎么选、为什么；真没有倾向就不填），用户看审批时第一屏就是这两句。',
    '- 发起请求的不是你；你不能替用户批敏感路径、推送合并、改历史、首次沙箱外运行程序，这些不会交给你。',
    '- 请示（以「请示 R-…」开头）：能判断的用 answer_request 原话回复，给结论和一句理由；要用户拿主意的（取舍、偏好、范围变化），不要替用户定，用 answer_request 带 toUser=true，answer 写问用户的一两句话（要定什么、你的建议），PalDock 会转给用户，用户的答复直接交回专业助手。',
    '- 不要调用 notify_user、propose_plan，也不要回复长文；决定或回复完就结束。',
    `项目：${project.name}（${project.rootPath}）`,
  ].join('\n');
}

export function delegatePrompt(summary: string): string {
  const tool = summary.startsWith('请示 ') ? 'answer_request 回复' : 'decide_approval 决定';
  return `${summary}\n\n只处理这一条：用 ${tool}后结束。`;
}

const EVENT_NEXT = '请决定下一步：需要时提一个新计划（例如解决冲突的子任务），或用 notify_user 向用户汇报。';
/** 「交给助手看看」那一轮（审 0490f63 K2）：对得上宿主管住的那几样。 */
const HANDOVER_NEXT = '用 notify_user 把你的看法告诉用户。要动手做什么，等他本人说；要提计划可以提，他确认了才会做。';

/** 唤醒提示词按层装，最多多少字。 */
export const WAKE_BUDGET = 24_000;

/**
 * 协调助手每次唤醒的提示词：这次的消息或事件，加上任务板（变了才发）。角色说明不在这里，见 coordinatorInstructions。
 * 新开会话时再附摘要、最近的对话和历史片段。原生会话的压缩只在单次 Run 内使用，事实以这里给的为准。
 */
export function wakePrompt(ctx: WakeContext, budget = WAKE_BUDGET): string {
  const layers: string[] = [];
  if (ctx.now) layers.push(`现在：${ctx.now}`);
  if (ctx.handOverSaid) layers.push(ctx.handOverSaid);
  layers.push(ctx.wake.trigger === 'user_message' ? `用户说${ctx.wake.late ? `（${ctx.wake.late}；话里的「今天」「多久以后」按发的时候算）` : ''}：\n${ctx.wake.summary}` : `任务事件（不是用户的消息）：\n${ctx.wake.summary}\n${ctx.wake.handOver ? HANDOVER_NEXT : EVENT_NEXT}`);
  if (ctx.facts) layers.push(ctx.facts);
  if (ctx.preferences) layers.push(ctx.preferences);
  if (ctx.memory) layers.push(ctx.memory);
  if (ctx.askSummary) layers.push('这次结束前请调用 write_summary，写这个会话到目前为止的滚动摘要：目标、已定的事、进行中的任务、待用户决定的问题。');
  if (ctx.fresh?.summary) layers.push(`这个会话之前的摘要：\n${ctx.fresh.summary}`);
  if (ctx.fresh?.messages.length) layers.push(`最近的对话：\n${ctx.fresh.messages.map((m) => `${m.role === 'user' ? '用户' : m.role === 'system' ? 'PalDock' : '你'}：${m.body.slice(0, 1000)}`).join('\n')}`);
  if (ctx.board) layers.push(`${ctx.fresh ? '任务板' : '任务板（有变化，最新）'}：\n${ctx.board.length > 0 ? ctx.board.join('\n') : '（还没有任务）'}`);
  if (ctx.fresh?.history.length) layers.push(`可能相关的历史片段：\n${ctx.fresh.history.map((h) => `- ${h.slice(0, 300)}`).join('\n')}`);
  let out = '';
  for (const layer of layers) {
    const next = out ? `${out}\n\n${layer}` : layer;
    if (next.length > budget) break;
    out = next;
  }
  return ctx.style ? `${out}\n\n${ctx.style}` : out;
}

export function resumePrompt(goal: string): string {
  return `上一轮执行被中断（PalDock 服务重启或执行器断线）。请先检查工作目录的当前状态，再继续完成目标：\n${goal}\n\n${FRAME}`;
}

/** 任务标题取目标的第一行，过长时截断。 */
export function titleOf(goal: string): string {
  const line = goal.trim().split(/\r?\n/, 1)[0] ?? '';
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

/**
 * 成员在独立 worktree 里干活时的一句（评估开关打开时才有，监督线程 2026-12-10）：探针里成员按会话说明里的项目路径 cd 回项目主目录，
 * 被判成写项目外。开关打开时会话说明也不再写项目主目录的路径（工作目录以每一轮的「工作方式」为准）。
 */
const EVAL_OWN_COPY_RULE = '这一轮的工作目录是你自己的副本，所有命令都在这里跑；项目主目录是用户自己的工作区，不要 cd 过去、不要用它的绝对路径。';

/**
 * 成员每一轮的一句（评估开关打开时才有，监督线程决定 2026-12-10 06:44Z）。第三次探针里测试成员出了两张卡片：一条去别处的轮询形状命令、
 * 一条「使用工具」类权限请求，它的工具序列里有 Monitor（这两点确定）。推测是把命令放到后台、再等后台输出，没有证实（证据随临时目录丢了）。
 * 两个执行器都给（都是同一份工作说明）。
 */
const EVAL_FOREGROUND_RULE = '命令和测试在前台跑完再看结果，不要放到后台再等输出。';

/**
 * 只读的一轮（审阅提示词、只读角色的「工作方式」）核对时怎么跑命令（评估开关打开时才有，决定 84，Willem 2026-12-14 09:14Z「放宽写法并加一句提示」）：
 * 第五、六次探针都停在审阅助手自己写的核对命令上；这几种写法宿主认得、能交协调助手判，别的写法照旧问用户。
 */
export const EVAL_READONLY_CHECK_RULE =
  '核对时先读文件、跑项目里现成的测试命令；要自己重算数字时，用一条只读的一行命令：node -e、python -c，或 awk、sort、uniq、cut、grep 这类，文件写相对路径，不要重定向到文件，不要用变量和 $( )。';

/**
 * 角色会话的说明（2026-11-26 已定，按项目、按角色复用原生会话）：只在新建会话时发一次。
 * 每一轮另给这次子任务的任务包；工作目录每轮可能不同，以任务包里写的为准。
 */
export function roleInstructions(role: { name: string; displayName: string }, project: { name: string; rootPath: string }, profile?: string | null, groups: EvalGroupsInput = evalGroups()): string {
  const review = role.name === 'reviewer';
  const teamFinish = evalGroupOn(groups, 'team_finish');
  return withProfile([
    teamFinish ? `你是 PalDock 的${role.displayName}，在项目 ${project.name} 里长期负责这一类工作。` : `你是 PalDock 的${role.displayName}，在项目 ${project.name}（${project.rootPath}）里长期负责这一类工作。`,
    '- 每一轮 PalDock 会给你一个新的任务包（目标、这一轮的工作目录、相关路径、上游交接）。之前轮次的任务已经结束，不要再动它们的目录。',
    '- 每一轮开头的「工作方式」说明这一轮的工作目录、是共享当前工作区还是独立 worktree、要验证什么、哪些操作不用申请；以它为准，工作目录每一轮可能不同。',
    review
      ? '- 你只读：不修改、不提交、不删除任何文件；看完必须用 submit_review 交结论。'
      : `- 开始前可以用 get_task 读当前任务；做完用 submit_result 交接。目标没达成（命令失败、进程没起来、缺文件、被拒绝）时 goalMet 填 false，写清楚卡在哪。不要提交、推送或合并分支。\n- ${KEEP_RUNNING_LIMIT}`,
    '- 之前轮次学到的项目约定、常用命令和踩过的坑可以沿用。',
    '- 不要运行 git commit / push / merge / reset / checkout 之类改仓库状态的命令：提交和推送由用户在对话里指挥。',
  ].join('\n'), profile);
}

/**
 * 这一轮的「工作方式」（P4-14）：按任务授权记录生成，和真实模式一致。
 * 共享当前工作区：大家在项目目录里，测试 / 审阅要验证上游留在当前目录的未提交改动；独立 worktree：验证给定的提交。
 */
export function workBrief(scope: TaskGrantScope, brief: string, branch?: string | null, groups: EvalGroupsInput = evalGroups()): string {
  const teamFinish = evalGroupOn(groups, 'team_finish');
  const lines =
    scope.workspaceMode === 'current'
      ? [
          `工作方式：共享当前工作区。工作目录就是项目目录 ${scope.cwd}，和其他助手共用，改动直接出现在用户当前分支的工作区里。`,
          '不要提交、不要还原或覆盖别人留下的改动（git checkout / restore / stash 都不要用）。',
        ]
      : [`工作方式：独立 worktree。工作目录是 ${scope.cwd}${branch ? `（分支 ${branch}）` : ''}，只在这里改。`, ...(teamFinish ? [EVAL_OWN_COPY_RULE] : [])];
  if (teamFinish) lines.push(EVAL_FOREGROUND_RULE);
  if (scope.verify?.kind === 'uncommitted') {
    lines.push(
      '你要验证的是上游助手这次留在当前目录里、还没提交的改动（改了哪些文件见下面「上游子任务」）：用 git status、git diff 查看这些文件，测试要跑在这些改动上。' +
        '用户在任务开始前就有的其他改动不是上游的交付，不要动它们，也不要把它们当成上游的改动。',
    );
  }
  if (scope.verify?.kind === 'commit') lines.push(`你要验证的是提交 ${scope.verify.sha}（上游的交付已经在里面）。`);
  if (scope.writeDirs.length === 0) lines.push('你只读：不修改、不提交、不删除任何文件。', ...(evalGroupOn(groups, 'readonly_judge') ? [EVAL_READONLY_CHECK_RULE] : []));
  lines.push('这一轮的授权：', brief);
  return lines.join('\n');
}

/** 角色会话的这一轮：工作方式放最前面，接着是调用方给的任务包；新会话附上前一个会话留下的角色摘要；要轮换时要求先写摘要。 */
export function roleTurnPrompt(turn: { worktree: string; packet: string; inheritedSummary: string | null; writeSummary: boolean; brief?: string }): string {
  const parts = [turn.brief ?? `这一轮的工作目录（只在这里操作）：${turn.worktree}`];
  if (turn.inheritedSummary) parts.push(`你接手了这个角色之前的会话，它留下的摘要：\n${turn.inheritedSummary.slice(0, 6000)}`);
  parts.push(turn.packet);
  if (turn.writeSummary) {
    parts.push('这个会话用得比较久了，之后会换新会话。这一轮结束前请调用 write_summary，写一份角色摘要：这个项目的约定、常用命令、踩过的坑、还要注意的事（不写具体任务的细节）。');
  }
  return parts.join('\n\n');
}

const SOLO_WORKDIR: Record<'direct' | 'worktree' | 'readonly', string> = {
  direct: '工作目录就是项目目录本身：你的改动直接出现在用户当前分支的工作区里。不要提交、推送或切换分支，改完告诉用户改了哪些文件。',
  worktree: '工作目录是这个项目专门给你的独立 worktree（分支 paldock/solo-…）：可以提交到这个分支，不要推送；用户会自己合并。',
  readonly: '这个项目把你设成只读：只能看代码、跑不改文件的命令，不能修改文件。',
};

/** 单人模式（2026-11-26 已定）：一个助手全权接管，主会话直接读代码、改代码、跑测试，不拆计划。只在新开会话时发一次。 */
export function soloInstructions(project: { name: string; rootPath: string }, isolation: 'direct' | 'worktree' | 'readonly'): string {
  return [
    `你是 PalDock 在项目 ${project.name}（${project.rootPath}）里的单人助手，全权负责这个项目：直接读代码、改代码、跑测试，不需要拆成计划，也不要用 propose_plan。`,
    `- ${SOLO_WORKDIR[isolation]}`,
    `- ${KEEP_RUNNING_LIMIT}`,
    '- 需要用户决定、或要在用户不在电脑前时告诉他的事，用 notify_user。',
    '- 你在这里写的回复就是对话里的消息：说清楚改了什么、怎么验证的、还剩什么。',
    '- 不要自己运行 git commit / push / merge / reset 之类改仓库状态的命令；用户说「提交」「推送」「合并」时用 propose_commit / propose_push / propose_merge 提出卡片，由用户确认。',
  ].join('\n');
}

/** 单人模式改完后的审阅：只读，看工作目录里还没提交的改动，结论写在回复里（作为一条消息出现在对话里，不卡流程）。 */
export function soloReviewPrompt(cwd: string): string {
  return [
    `请审阅单人助手刚才在 ${cwd} 里做的改动：用 git status 和 git diff 查看还没提交的改动（独立 worktree 时也看最近的提交）。`,
    '你只读：不要修改、提交或删除任何文件。',
    '最后用一段话给出结论：通过，或者列出需要改的地方和原因。',
  ].join('\n');
}

// ---- 开工会（AU-13）：只追加，上面的说明一字不改 ----

/** 开工会上成员这一轮看的：你的节点、整份计划、用户的原话；只读，只交问题。 */
export function kickoffPrompt(input: {
  role: string;
  nodes: readonly { title: string; goal: string; paths: readonly string[] }[];
  plan: readonly { title: string; role: string }[];
  requirement: string;
  taskGoal: string;
}): string {
  const mine = input.nodes.map((n) => `- ${n.title}：${n.goal}${n.paths.length > 0 ? `\n  相关路径：${n.paths.join('、')}` : ''}`);
  return [
    '这是开工会：用户已经确认了计划，你的节点开工之前，先把要问清的事问清楚。这一轮只读，不要改文件、不要开始干活。',
    `你（${input.role}）要做的节点：\n${mine.join('\n')}`,
    `整份计划：\n${input.plan.map((n) => `- ${n.title}（${n.role}）`).join('\n')}`,
    input.requirement,
    `整个任务的目标（协调助手写的，背景）：\n${input.taskGoal}`,
    '看完（可以读代码）后调用 kickoff_questions 交问题：改哪里、边界、怎么算完成、怎么验，一条一个；没有疑问就交空列表。' +
      '协调助手会逐条作答，要用户拿主意的会合起来问用户；答完 PalDock 才派工，回答会在开工时发给你。交完这一轮就结束。',
  ].join('\n\n');
}

/** 叫醒协调助手作答：全部问题带编号。 */
export function kickoffAnswerPrompt(input: {
  kickoffId: string;
  task: { ref: string; title: string };
  questions: readonly { id: number; who: string; body: string }[];
  missing: readonly string[];
}): string {
  const lines = input.questions.map((q) => `${q.id}. ${q.who}：${q.body}`);
  return [
    `开工会 ${input.kickoffId}（任务 #${input.task.ref}「${input.task.title}」）：成员交了下面这些问题。`,
    lines.join('\n'),
    ...(input.missing.length > 0 ? [`没问上的：${input.missing.join('；')}。`] : []),
    `请调用 answer_kickoff（kickoffId=${input.kickoffId}）一次作答：写开工说明（做什么、怎么做、结果、验收），逐条回答；` +
      '要用户拿主意的标 askUser，PalDock 会合成一张编号问题一次问他，你不要再用 notify_user 问同一件事。你这一轮的回复不会发给用户。',
  ].join('\n\n');
}

/** 开工说明（协调助手写的四栏）原样排成一段。 */
export function kickoffBriefText(brief: { what: string; how: string; result: string; acceptance: string }): string {
  return `做什么：${brief.what}\n怎么做：${brief.how}\n结果：${brief.result}\n验收：${brief.acceptance}`;
}

/**
 * 开工时发给成员的：这个角色在开工会上问的和得到的回答，加上开工说明（标明是协调助手写的，只作参考）。
 * 测试和审阅的任务包里验收依据在前（按它判），这一段跟在后面。
 */
export function kickoffWorkBlock(input: { answers: readonly { body: string; answer: string | null; by: string | null }[]; brief: string | null }): string {
  const parts: string[] = [];
  if (input.answers.length > 0) {
    const lines = input.answers.map((a) => `- 问：${a.body}\n  答${a.by ? `（${a.by}）` : ''}：${a.answer ?? '没有作答，按你最稳妥的理解做，并在交接里写明'}`);
    parts.push(`你在开工会上问的和得到的回答：\n${lines.join('\n')}`);
  }
  if (input.brief) parts.push(`开工说明（协调助手写的，只作参考；和用户的原话或回答不一致时，以用户的为准）：\n${input.brief}`);
  return parts.join('\n\n');
}

// ---- 托管进程（AU-14）：只追加，上面的说明一字不改 ----

/** 每一轮「工作方式」后面加的一句：要一直运行的程序交给 PalDock 启动（上面 KEEP_RUNNING_LIMIT 说的限制由它解决）。 */
export const HOSTED_HINT =
  '目标要求某个程序在这一轮结束后还保持运行时，用 start_service 交给 PalDock 启动并持有（第一次要用户批准），不要在这一轮里自己启动；' +
  '经它启动的不受「这一轮结束时进程会被结束」的限制。达成与否以 PalDock 的核实为准（存活满 10 秒、就绪检查通过），交接里写明调用了它。';

/** 审阅任务包里加的一段：这一轮经 start_service 起的进程，PalDock 核实到的情况（审阅按它判，不按开发助手说的）。 */
export function hostedReviewBlock(items: readonly { name: string; command: string; state: string }[]): string {
  if (items.length === 0) return '';
  const lines = items.map((p) => `- 「${p.name}」（${p.command}）：${p.state}`);
  return [
    '这一轮开发助手经 start_service 交给 PalDock 启动的进程，PalDock 核实到的情况（「保持运行」类目标按这里判，不按交接里说的）：',
    ...lines,
    '这些进程由 PalDock 持有，任务结束后还在运行，不受「那一轮启动的进程会被结束」的限制；核实没达成的 PalDock 已经按未达成处理。',
  ].join('\n');
}

/** 长任务结束后叫醒发起的成员（AU-14）：交给它退出码、输出末尾和结果文件位置，由它读结果、按原来的目标交接。 */
export function jobWakePrompt(goal: string, jobs: readonly { name: string; command: string; done: boolean; outcome: string; logPath: string | null; resultFile: string | null; tail?: string }[]): string {
  const items = jobs.map((j) =>
    [
      `- 「${j.name}」（${j.command}）：${j.done ? '完成' : '没完成'}。${j.outcome}`,
      j.tail ? `  输出末尾：\n${j.tail.replace(/^/gm, '    ')}` : '',
      j.logPath ? `  完整输出在 ${j.logPath}` : '',
      j.resultFile ? `  结果文件：${j.resultFile}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
  return [
    `你之前交给 PalDock 的长任务结束了，这一轮接着做原来的目标：${goal}`,
    ...items,
    '读结果（日志、结果文件），按原来的目标汇报：通过多少、失败的样例和原因。然后用 submit_result 交接，goalMet 按结果如实填；长任务没完成就是没达成，写清楚卡在哪。',
    '不要再启动同一个长任务，除非目标需要而且在交接里说明原因。',
  ].join('\n');
}

/**
 * 节点交了 needsUser、用户回了（E1）：续用同一个会话开新一轮，带上卡片和他的原话。不算返工。
 * 回复是用户的原话，加引号、写明是原话：不能借它冒充 PalDock 的说明。
 */
export function userReplyPrompt(goal: string, card: { title: string; sendBack: string }, reply: string, declined: boolean): string {
  return [
    `你上一轮请用户做的事（卡片「${card.title}」，要他发回：${card.sendBack}）${declined ? '他不做了' : '他做了，发回来了'}。这一轮接着做原来的目标：${goal}`,
    declined ? `他不做的原因（原话）：\n「${reply}」` : `他发回来的（原话）：\n「${reply}」`,
    declined
      ? '按他不做来处理：能换个办法达成目标就换，做不到就用 submit_result 交接，goalMet 填 false，写清楚缺什么。不要再要他做同一件事。'
      : '用他发回来的接着做，做完用 submit_result 交接，goalMet 按结果如实填。还缺他那边的东西时可以再交 needsUser，写清楚这次要的和上次有什么不同。',
  ].join('\n');
}

/**
 * 个人空间（AU-16）里协调助手的补充说明：接在协调助手的说明后面（只在个人空间里）。
 * 只读和工具拒绝由宿主保证，这里只说清楚它该怎么跟用户讲。待办（P5 第一片）：说得清楚的那几种宿主先认，
 * 剩下的交给协调助手用待办工具；等你确认的改完成由宿主判是不是你本人这一轮说的，提示词只让它照返回的话问你。
 */
export const PERSONAL_SPACE_RULES = [
  '这里是个人空间，不是代码项目：你陪用户说话、回答问题、查资料。可以读文件，不能写文件，也不能运行会改东西的命令。',
  '- 不提计划、不派开发和测试、不起进程，这些工具在这里用不了；用户要改代码时，告诉用户到哪个项目里说（项目名用 get_status 能看到的）。',
  '- 用户让你记待办、提醒他、改待办、问今天先做什么时，用 todo_add、todo_update、todo_list。时刻写成本机时间 YYYY-MM-DD HH:MM，按这一轮开头的「现在」算；他说得含糊就先问清楚，不要猜。工具结果里有 receipt 的，照它回他。',
  '- 完成、取消、不用他验收这三种，只有他这一轮亲口说了才改；todo_update 返回 applied 为 false 时，把 ask 原样问他，等他答，不要说已经改了。',
].join('\n');

/** 个人空间里协调助手的说明：协调助手的说明加上个人空间的补充。 */
export function personalSpaceInstructions(project: { name: string; rootPath: string }, profile?: string | null): string {
  return withProfile(`${coordinatorRules()}\n${PERSONAL_SPACE_RULES}\n空间：${project.name}（${project.rootPath}）`, profile);
}

/** 接着做的那一轮换了会话：先给整份节点提示词，再说清前面做过、现在要接着做什么。 */
export const continuedPrompt = (full: string, next: string): string =>
  `${full}\n\n这一步之前已经做过，那时的会话接不上了，这一轮是新的会话：上面是这一步完整的说明，工作目录里已经做的改动都还在，不要从头重做。这一轮要做的：\n\n${next}`;

/** 打断并纠偏后新开的那一轮的提示词（AU-09 第 6 条）；你的纠偏原话由投递服务带在后面（startNotes）。 */
export const CORRECTION_PROMPT = '用户打断了你上一轮，工作目录里已经做的改动都还在。先看下面用户的纠偏说明，在原来的基础上按它接着做这一步；做完照常用 submit_result 交接，并写明按纠偏改了什么。';
