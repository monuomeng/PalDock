import { z } from 'zod';
import type { McpToolDefinition } from './ipc.js';
import { MAX_PLAN_NODES, PlanNodeInput } from './plans.js';
import { CheckCommand } from './records.js';
import { MAX_OUTPUT_BYTES } from './outputs.js';
import type { AgentRole } from './states.js';

/** reply_in_group、record_requirement_change 指哪条 @：交给成员的 @ 后面带的编号（Codex 2026-12-14 审 b2b38bf P1）。 */
const MENTION_ID = z.string().trim().min(1).max(64).describe('这一轮有多条 @ 时必填：那条 @ 后面带的编号（men_ 开头）');

/** reply_in_group 一条答复的字数上限（监督线程 10:27Z 第 5 条：超了拒绝并说上限，不悄悄截）。 */
export const MAX_GROUP_REPLY = 4000;

const SPECIALISTS: readonly AgentRole[] = ['developer', 'tester', 'reviewer', 'docs', 'researcher'];
const COORDINATOR: readonly AgentRole[] = ['coordinator'];
const REVIEWER: readonly AgentRole[] = ['reviewer'];
/** 干活的专业助手（审阅只读，不在里面）。 */
const WORKERS: readonly AgentRole[] = ['developer', 'tester', 'docs', 'researcher'];

/** 「需要你做」卡片的内容（E1）：协调助手的 request_user_action 和节点交接 submit_result.needsUser 共用。 */
const UserActionArgs = z
  .object({
    title: z.string().trim().min(1).max(80).describe('一句话：要他做什么，例如「在你那边跑一段查询，把结果发回来」'),
    steps: z.array(z.string().trim().min(1).max(500)).min(1).max(12).describe('步骤，一步一条'),
    content: z.string().min(1).max(MAX_OUTPUT_BYTES).optional().describe('完整的查询或命令，原样给他'),
    contentName: z.string().trim().min(1).max(120).optional().describe('内容太长另存成文件时用的文件名，例如「订单统计.sql」；不写按 .txt 存'),
    sendBack: z.string().trim().min(1).max(500).describe('做完把什么发回来，例如「把结果表粘贴回来，或导出成 CSV 拖进对话」'),
  })
  .strict();

/**
 * PalDock MCP 桥的工具：名字、哪些角色能用、参数。服务端按调用者令牌对应的角色校验，不信模型自报身份。
 * 这里只放已有后端的工具；跟进、取消、汇总等协调工具随主会话（P3-07）加入。
 * 工具都不写文件：MCP 服务进程在执行器沙箱外，能写文件就绕开了只读限制（P3-00 实测）。
 */
export const MCP_TOOLS = {
  get_task: {
    roles: SPECIALISTS,
    description: '读取当前子任务：任务目标、你的职责、交付范围、检查命令。开始工作前先调用一次。',
    args: z.object({}).strict(),
  },
  submit_result: {
    roles: SPECIALISTS,
    description: '提交这次的交接记录：做了什么、怎么验证的、还剩什么。每次 Run 只能提交一次；提交后由 PalDock 核对检查与交付范围。',
    args: z
      .object({
        summary: z.string().trim().min(1).max(4000).describe('做了什么、结果如何'),
        notes: z.string().trim().max(8000).optional().describe('给下游或审阅的补充：验证方式、已知问题、遗留事项'),
        goalMet: z
          .boolean()
          .describe('必填：这一步的目标达成了没有。没达成（命令失败、进程没起来、缺文件、被拒绝）填 false：如实报告失败不等于完成，PalDock 会交给用户决定'),
        needsUser: UserActionArgs.optional().describe(
          '只有用户能做的事（在他那边跑查询或命令、提供文件或数据、登录某个系统）才能接着做时填：PalDock 出一张「需要你做」卡片，这一步等他；他回了 PalDock 开新一轮、带上他的回复',
        ),
        unresolved: z.array(z.string().trim().min(1).max(300)).max(10).optional().describe('没解决的问题，一条一句；下一步和审阅都会看到。没有就不填'),
      })
      .strict(),
  },
  read_evidence: {
    roles: [...COORDINATOR, ...SPECIALISTS],
    description: '按引用取原文：检查命令的输出（check:…）、交接全文（handoff:…）、那一轮最后的回复（reply:…）。引用写在 PalDock 给你的交接里；只在开头不够判断时才取。太长时分段，用返回的 nextOffset 接着取。',
    args: z
      .object({
        ref: z.string().trim().min(1).max(120).describe('交接里写的引用，原样填'),
        offset: z.number().int().min(0).default(0).describe('从第几个字开始'),
      })
      .strict(),
  },
  ask_coordinator: {
    roles: SPECIALISTS,
    description:
      '卡在一个要别人拿主意的判断上（需求有两种理解、要不要扩大范围、上游交付和说明对不上）时，原话请示协调助手。' +
      '返回请示编号；接着用 get_reply 等回复（最多等 2 分钟，没回复就按你最稳妥的理解继续，并在 submit_result 里写明）。不要用它要权限：权限照常由执行器申请。',
    args: z.object({ question: z.string().trim().min(1).max(2000).describe('请示原话：卡在哪、有哪几种做法、你倾向哪种') }).strict(),
  },
  get_reply: {
    roles: SPECIALISTS,
    description: '等 ask_coordinator 那条请示的回复：有回复返回原话；超时返回 pending（可以再等一次，或按自己的判断继续）；任务已叫停返回 cancelled，这时停下。',
    args: z
      .object({
        requestId: z.string().trim().min(1).max(40).describe('ask_coordinator 返回的请示编号（例如 R-1a2b3c4d）'),
        waitSeconds: z.number().int().min(0).max(120).default(60).describe('最多等多少秒'),
      })
      .strict(),
  },
  answer_request: {
    roles: COORDINATOR,
    description:
      '回复专业助手的请示（代批席位里会把请示原话和编号给你）：直接给结论和理由。要用户拿主意的（取舍、偏好、范围变化），toUser 填 true，answer 写问用户的一两句话（要定什么、你的建议）：PalDock 原样转到发起任务的对话，用户的答复直接交回发起请示的助手。每条请示只回一次。',
    args: z
      .object({
        requestId: z.string().trim().min(1).max(40).describe('请示编号'),
        answer: z.string().trim().min(1).max(4000).describe('回复原话；toUser 为 true 时是问用户的话'),
        toUser: z.boolean().default(false).describe('true：转给用户决定，不由你回复'),
      })
      .strict(),
  },
  submit_review: {
    roles: REVIEWER,
    description:
      '审阅结束时交结论：accept 通过；rework 退回并写明要改什么；blocked：目标没达成、重做也解决不了（缺文件、要权限、要改配置、要用户取舍），交给用户决定。' +
      '只有审阅这次交付的 Run 能交，每次只能交一份。',
    args: z
      .object({
        decision: z.enum(['accept', 'rework', 'blocked']).describe('accept 通过；rework 退回重做；blocked 交给用户决定'),
        requirementMet: z.boolean().describe('必填：对照「验收依据」里用户的原话，这次交付做到了没有。没做到时不能 accept'),
        reason: z.string().trim().min(1).max(4000).describe('必填：对照用户原话写做到了什么、没做到什么；退回时写要改什么、为什么'),
      })
      .strict()
      .refine((v) => v.decision !== 'accept' || v.requirementMet, { message: '对照用户原话没做到时不能 accept：用 rework 或 blocked' }),
  },
  notify_user: {
    roles: COORDINATOR,
    description:
      '给用户发一条消息：汇报进展，或问一个需要用户决定的问题。先出现在桌面；用户没在电脑前时会发到已绑定的飞书或 Telegram 单聊。返回编号（例如 Q12），问题请让用户回复时带上编号。',
    args: z
      .object({
        message: z.string().trim().min(1).max(2000).describe('要告诉用户的话，简洁、说清楚需要用户做什么'),
        question: z.boolean().default(false).describe('需要用户回答时为 true'),
      })
      .strict(),
  },
  decide_approval: {
    roles: COORDINATOR,
    description:
      '处理交给你判断的审批：专业助手要读项目外的文件，或做项目授权里可以代批的操作（联网安装依赖、其他联网、项目里大范围删除等）。' +
      '看它为了完成什么、请求的内容和理由：和当前任务相关、范围合理就 allow，明显无关或可疑就 deny，拿不准就 unsure（交给用户）。' +
      '敏感路径、推送、合并、改历史、首次沙箱外运行程序不会交给你。scope 填 task 表示本任务内同范围的后续请求都允许（只对带授权信息的审批有效）。',
    args: z
      .object({
        approvalId: z.string().min(1).max(100).describe('唤醒消息里给的审批编号'),
        decision: z.enum(['allow', 'deny', 'unsure']),
        reason: z.string().trim().min(1).max(500).describe('一句话说明为什么'),
        scope: z.enum(['once', 'task']).optional().describe('once：只这一次（默认）；task：本任务内同范围都允许'),
        background: z.string().trim().min(1).max(500).optional().describe('unsure 时写：这个助手在做什么、遇到什么问题、希望达到什么状态（一两句，用户看审批时的背景）'),
        suggestion: z.string().trim().min(1).max(300).optional().describe('unsure 时写：你建议用户怎么选、为什么（一句）；真没有倾向就不填'),
      })
      .strict(),
  },
  suggest_decision: {
    roles: COORDINATOR,
    description:
      '在这个对话里问用户一个需要他决定的问题（审批或 Git 卡片），登记你的明确建议；问题下面会出现按钮。一次只问一件事；' +
      '推送、合并、敏感路径、项目外写入要在 text 里写明目标。对话里已经有问题在等回答时，只能在回应用户的这一轮里把它改成范围更小的版本。',
    args: z
      .object({
        text: z.string().trim().min(1).max(1000).describe('给用户的一两句话：哪个助手在做什么、为什么需要他决定、你建议怎么处理'),
        items: z
          .array(
            z
              .object({
                ref: z.string().min(1).max(100).describe('审批编号或 Git 卡片编号'),
                decision: z.enum(['allow', 'deny', 'confirm', 'cancel']).describe('你的建议：审批 allow / deny，Git 卡片 confirm / cancel'),
                hunkIds: z.array(z.string().min(1).max(40)).max(200).optional().describe('提交卡片：要提交的改动块'),
              })
              .strict(),
          )
          .min(1)
          .max(20),
      })
      .strict(),
  },
  resolve_approvals: {
    roles: COORDINATOR,
    description:
      '用户在这个对话里回答了你的问题时，把他的决定交给 PalDock 执行。读懂整句再交：提问、带否定或还没决定的话不算同意，先追问。' +
      '可以只处理问题里的一部分（例如「第一张可以」只放行第一张）；问题之外的事项不能顺带处理。',
    args: z
      .object({
        questionId: z.string().min(1).max(100),
        items: z
          .array(
            z
              .object({
                ref: z.string().min(1).max(100),
                decision: z.enum(['allow', 'deny', 'confirm', 'cancel']),
                hunkIds: z.array(z.string().min(1).max(40)).max(200).optional().describe('提交卡片：用户说要提交的块'),
              })
              .strict(),
          )
          .min(1)
          .max(20),
        userMessageId: z.number().int().positive().describe('用户这条回复的消息编号（唤醒里给出）'),
        decisionQuote: z.string().trim().min(1).max(500).describe('用户那条消息里表示决定的原话（原样引用）'),
      })
      .strict(),
  },
  write_summary: {
    roles: [...COORDINATOR, ...SPECIALISTS],
    description:
      '写这个会话的摘要，PalDock 提示时调用。协调助手：到目前为止的目标、已定的事、进行中的任务、待用户决定的问题。' +
      '专业助手：这个项目的约定、常用命令、踩过的坑（换新会话时交给接手的会话）。',
    args: z.object({ summary: z.string().trim().min(1).max(8000).describe('摘要正文') }).strict(),
  },
  get_status: {
    roles: COORDINATOR,
    description: '列出最近的任务及其状态。',
    args: z.object({ limit: z.number().int().min(1).max(20).default(10) }).strict(),
  },
  propose_plan: {
    roles: COORDINATOR,
    description:
      '把一个目标拆成带依赖的子任务计划，交给用户确认；确认前不会执行。没带 taskId 时新建任务；带 taskId 时给这个还在等确认的任务提新一版。',
    args: z
      .object({
        taskId: z.string().min(1).max(100).optional().describe('给已有的草稿任务提新一版时填写'),
        title: z.string().trim().min(1).max(80).describe('任务标题'),
        goal: z.string().trim().min(1).max(8000).describe('整个任务的目标'),
        nodes: z.array(PlanNodeInput).min(1).max(MAX_PLAN_NODES).describe(`子任务，最多 ${MAX_PLAN_NODES} 个`),
      })
      .strict(),
  },
  propose_commit: {
    roles: COORDINATOR,
    description:
      '用户说「提交」时用：提出一张提交卡片，只列这个对话发起的任务（或 taskId 指定的那个任务）还没提交的改动块，' +
      '每一行都能和助手的写入记录核对上的块默认勾选；用户在桌面上勾选、确认后由 PalDock 提交到当前分支。' +
      '用户说「只提交某个任务」时填 taskId；只有用户明确说要看整个项目的改动时才填 wholeProject。只在「当前工作区」方式的项目里可用。不要自己运行 git commit。',
    args: z
      .object({
        message: z.string().trim().min(1).max(2000).describe('提交说明'),
        taskId: z.string().min(1).max(100).optional().describe('只提交这个任务的改动（必须是这个对话发起的任务）'),
        wholeProject: z.boolean().optional().describe('用户明确要求看整个项目的改动时才填 true'),
      })
      .strict(),
  },
  propose_revert: {
    roles: COORDINATOR,
    description:
      '用户说「撤回助手的改动」时用：提出一张撤回卡片，只看这个对话发起的任务（或 taskId 指定的那个任务）期间变的、还没暂存的改动块，分两组：' +
      '每一行都和助手的写入记录核对上的默认勾；这一轮期间变的、核对不上的（命令写的、用户同时改的）单列「来源不确定」、默认不勾，只能由用户在桌面卡片上勾，你不能把它们放进问题里。' +
      '新建的文件列为删除，删掉的文件列为恢复。用户已经暂存或提交的、混了这一轮之外改动的不列、不撤，暂存区不动；有助手正在项目目录里干活时提不了。' +
      '用户确认后由 PalDock 先留一份（7 天内可恢复），再只在工作区里撤掉勾选的块。只在「当前工作区」方式的项目里可用；独立 worktree 的项目会告诉你改动在哪个分支上。不要自己运行 git checkout、git restore 或改文件来撤回。',
    args: z
      .object({
        taskId: z.string().min(1).max(100).optional().describe('只撤回这个任务的改动（必须是这个对话发起的任务）'),
      })
      .strict(),
  },
  propose_push: {
    roles: COORDINATOR,
    description:
      '用户说「推送」时用：提出一张推送卡片（实际推送地址、远端分支、要推的提交），用户确认后由 PalDock 推送预览时的那个提交，远端变了就作废，不强推。不要自己运行 git push。',
    args: z
      .object({
        remote: z.string().trim().min(1).max(100).optional().describe('远端名，缺省为当前分支的上游远端或 origin'),
        branch: z.string().trim().min(1).max(200).optional().describe('远端分支名，缺省为上游分支或同名分支'),
      })
      .strict(),
  },
  propose_merge: {
    roles: COORDINATOR,
    description: '用户说「合并」时用：提出一张本地合并卡片（源分支 → 目标分支），用户确认后由 PalDock 合并；冲突时不落地。不要自己运行 git merge。',
    args: z
      .object({
        source: z.string().trim().min(1).max(200).describe('源分支'),
        target: z.string().trim().min(1).max(200).describe('目标分支'),
      })
      .strict(),
  },
  propose_cleanup: {
    roles: COORDINATOR,
    description:
      '用户要清理没用的工作树（或问「哪些能清」）时用：PalDock 只读盘点本仓库登记的工作树，分成可直接删、含未提交改动、有独有提交、必须保留四类，' +
      '每一项写明依据，在对话里出一张清理卡片；用户在桌面上确认后由 PalDock 执行，执行前内容变了的项会跳过并说明。盘点不改任何东西、不用审批。' +
      '不要自己运行 git worktree remove / git branch -D，也不要把清理派给专业助手。',
    args: z.object({ reason: z.string().trim().max(500).optional().describe('为什么要清理（可选，会写在卡片上方）') }).strict(),
  },
  cancel_task: {
    roles: COORDINATOR,
    description:
      '用户要结束某个任务时用（「结束这个任务」「别做了」）：由 PalDock 立刻取消——拦住新派单和审批、撤销待批、中断正在执行的助手，并在对话里告诉用户「正在停止 / 已停止」。' +
      '用户的话通常已经被 PalDock 直接处理；只有在你确认用户要结束、而任务还没结束时才调用。不要说自己没有取消的工具。',
    args: z.object({ task: z.string().trim().min(1).max(100).describe('任务编号（例如 #a1b2c3）或任务 ID') }).strict(),
  },
  set_focus: {
    roles: COORDINATOR,
    description:
      '用户说要专心、别打扰（「接下来两小时别吵我，A 项目出事除外」）时用：设免打扰。期间要他决定的事和任务完成都留在对话里，不发到手机；' +
      '只有点名的例外（项目或任务）里卡住了才提醒他一次。minutes 为 0 表示结束免打扰。设完把结束时间和例外原样告诉他。',
    args: z
      .object({
        minutes: z.number().int().min(0).max(1440).describe('持续多少分钟；0 表示结束'),
        silent: z.boolean().default(false).describe('完全静音：例外也不打断'),
        exceptProjects: z.array(z.string().trim().min(1).max(100)).max(10).default([]).describe('例外的项目名'),
        exceptTasks: z.array(z.string().trim().min(1).max(40)).max(10).default([]).describe('例外的任务编号（例如 #a1b2c3）'),
      })
      .strict(),
  },
  kickoff_questions: {
    roles: SPECIALISTS,
    description:
      '只在开工会那一轮能用（PalDock 会在提示里写明「这是开工会」）：动手之前看完计划和用户的原话，把要先问清的事交上来——改哪里、边界、怎么算完成、怎么验。' +
      '没有疑问就交一个空列表，明确表示「没有疑问」。每一轮只交一次；这一轮只读，交完就结束，不要开始干活。',
    args: z
      .object({
        questions: z.array(z.string().trim().min(1).max(1000)).max(10).describe('要问的问题，一条一个；没有疑问交空列表'),
      })
      .strict(),
  },
  answer_kickoff: {
    roles: COORDINATOR,
    description:
      '开工会上成员交了问题后，PalDock 会把问题和编号给你：逐条作答，并写「开工说明」。能答的直接答；要用户拿主意的（取舍、偏好、范围）标 askUser，PalDock 合成一张编号问题一次问用户，用户答完才开工。' +
      '开工说明标明是你写的，原样发给每个成员，只作参考；验收按用户的原话和他的回答，不按开工说明。只答一次。',
    args: z
      .object({
        kickoffId: z.string().trim().min(1).max(64).describe('开工会编号（PalDock 给的）'),
        brief: z
          .object({
            what: z.string().trim().min(1).max(2000).describe('做什么'),
            how: z.string().trim().min(1).max(2000).describe('怎么做'),
            result: z.string().trim().min(1).max(2000).describe('结果是什么样'),
            acceptance: z.string().trim().min(1).max(2000).describe('验收什么'),
          })
          .strict()
          .describe('开工说明'),
        answers: z
          .array(
            z
              .object({
                questionId: z.number().int().positive().describe('问题编号'),
                answer: z.string().trim().max(2000).optional().describe('你的回答；标了 askUser 时写你的建议（会一起给用户看）'),
                askUser: z.boolean().default(false).describe('true：要用户决定，合进一张编号问题问他'),
                later: z.boolean().default(false).describe('true：这条决定以后的任务也适用（只记标记，记忆功能做好后才能存）'),
              })
              .strict(),
          )
          .max(100)
          .describe('每条问题一项；没写到的问题算你没作答，开工时写明'),
      })
      .strict(),
  },
  start_service: {
    roles: WORKERS,
    description:
      '目标要求某个程序在这一轮结束后还保持运行（网页服务、开发服务器、后台监听）时用：交给 PalDock 启动并持有它，不要在你这一轮里自己启动（这一轮结束时会被结束）。' +
      '第一次要用户批准（同一条命令同一个目录已经在运行的，会问用户要不要替换）；PalDock 启动后核实「存活满 10 秒、就绪检查通过」才算达成。' +
      '调用后这一轮照常用 submit_result 交接，写明调用了它；达成与否以 PalDock 的核实为准。命令是可执行文件加参数，不经 shell。',
    args: z
      .object({
        name: z.string().trim().min(1).max(60).describe('给人看的名字，例如「贪吃蛇网页」'),
        command: CheckCommand.describe('要运行的命令：可执行文件加参数数组，例如 {"executable":"node","args":["server.js"]}'),
        cwd: z.string().trim().min(1).max(1000).optional().describe('工作目录，缺省为这一轮的工作目录；必须在这一轮的工作目录或项目里'),
        purpose: z.string().trim().min(1).max(500).describe('为什么要它一直运行（会写在给用户的审批里）'),
        readyPort: z.number().int().min(1).max(65535).optional().describe('就绪检查：本机这个端口能连上就算起来了'),
        readyCommand: CheckCommand.optional().describe('就绪检查：这条命令退出码为 0 就算起来了（和 readyPort 二选一）'),
      })
      .strict()
      .refine((a) => !(a.readyPort && a.readyCommand), 'readyPort 和 readyCommand 只能填一个'),
  },
  start_job: {
    roles: WORKERS,
    description:
      '要跑很久、跑完就结束的脚本（几个小时的回归测试、批量处理）时用：交给 PalDock 启动并持有，不要在你这一轮里自己跑或等它。' +
      '第一次要用户批准；PalDock 启动后，这一轮就到此结束：照常交接（submit_result 可以不调），不要等它、不要轮询日志。' +
      '跑完（或超时被停、被拒）后 PalDock 叫醒你一次，交给你退出码、输出末尾和结果文件位置，那时再读结果并交接。退出码为 0 且结果检查通过才算完成。命令是可执行文件加参数，不经 shell。',
    args: z
      .object({
        name: z.string().trim().min(1).max(60).describe('给人看的名字，例如「回归测试」'),
        command: CheckCommand.describe('要运行的命令：可执行文件加参数数组，例如 {"executable":"node","args":["eval.js"]}'),
        cwd: z.string().trim().min(1).max(1000).optional().describe('工作目录，缺省为这一轮的工作目录；必须在这一轮的工作目录或项目里'),
        purpose: z.string().trim().min(1).max(500).describe('跑它是为了什么（会写在给用户的审批里）'),
        maxMinutes: z.number().int().min(1).max(1440).describe('最长运行多少分钟，到时还没结束 PalDock 会停掉它并记未达成'),
        resultFile: z.string().trim().min(1).max(1000).optional().describe('结果检查：跑完后这个文件存在才算（相对工作目录）'),
        resultCommand: CheckCommand.optional().describe('结果检查：跑完后这条命令退出码为 0 才算（和 resultFile 二选一）'),
      })
      .strict()
      .refine((a) => !(a.resultFile && a.resultCommand), 'resultFile 和 resultCommand 只能填一个'),
  },
  save_output: {
    roles: COORDINATOR,
    description:
      '把调研结论、给用户执行的查询或命令存成文件时用（用户点名了目录，或内容太长不适合贴在对话里）：内容交给 PalDock 存，你本身仍然只读，也不用为此派工。' +
      'PalDock 只新建不覆盖（同名已存在会自动加后缀，返回实际路径）；不写 dir 存进这个任务的输出目录；写到项目外或「只读」项目里要用户批准，批了 PalDock 再存并在对话里写「已存」。' +
      '只能存文本类文件（.md .txt .sql .csv .tsv .json .log），最多 2 MB。',
    args: z
      .object({
        name: z.string().trim().min(1).max(120).describe('文件名，不带目录，例如「订单统计.sql」'),
        content: z.string().min(1).describe('文件内容，原样写入'),
        dir: z.string().trim().min(1).max(1000).optional().describe('要存进的目录：用户点名的绝对路径，或相对项目根目录；不写存进任务的输出目录'),
      })
      .strict(),
  },
  request_user_action: {
    roles: COORDINATOR,
    description:
      '只有用户能做的事（在他那边跑查询或命令、提供文件或数据、登录某个系统）时用：PalDock 在对话里出一张「需要你做」卡片，写清做什么、做完把什么发回来。' +
      '完整的查询或命令放进 content，不要截断（太长 PalDock 会另存成文件，卡上写文件名）。发完这一轮就结束，等他回复；他回了 PalDock 会叫醒你并带上卡片原文。',
    args: UserActionArgs,
  },
  reply_in_group: {
    roles: SPECIALISTS,
    description:
      '用户在任务群里 @ 了你、要你答复时用：这句答复署你的名记进任务群（一条 @ 只答一次）。这一轮有多于一条还没答的 @ 时，用 mentionId 指明答的是哪一条（每条 @ 后面带着编号）。' +
      '这一轮没有等你答复的 @ 时会被拒绝；不要用它闲聊或汇报进度，交接照常用 submit_result。',
    args: z
      .object({
        text: z.string().trim().min(1).max(MAX_GROUP_REPLY, `答复最多 ${MAX_GROUP_REPLY} 字，请只写要紧的`).describe('给用户的答复，直接写给他'),
        mentionId: MENTION_ID.optional(),
      })
      .strict(),
  },
  record_requirement_change: {
    roles: SPECIALISTS,
    description:
      '用户在任务群里 @ 你说的话是在改这一步的要求（不只是问问）时用：PalDock 把用户的原话记成要求的新版本（不用你转述），之后的测试和审阅按新版本验收；' +
      '这一步已经做完的会回到待做、按新要求重做。这一轮有多于一条还没判定的 @ 时，用 mentionId 指明登记的是哪一条；只是问问的不要调用，正常答复就行。分不清是问还是改、而且两种理解做法不同时，先追问一句。',
    args: z.object({ mentionId: MENTION_ID.optional() }).strict(),
  },
  review_requirement_change: {
    roles: COORDINATOR,
    description:
      '用户更正了要求（撤掉了之前登记的一条改动）以后，PalDock 唤醒你、列出要求已经变了的已完成步骤时用，每一步交一个结论：' +
      'still_valid 旧验收在现在的要求下仍然有效（reason 写清为什么，原样进时间线给用户看）；reverify 要按现在的要求重新核对（审阅助手重审同一次交付，不重做；每次更正最多自动核对 3 步，其余 PalDock 合成一张卡片问用户）；' +
      'unsure 拿不准，交给用户决定。不要自己改代码或派工重做。',
    args: z
      .object({
        ref: z.string().trim().min(1).max(100).describe('步骤编号（唤醒里每一步后面带着）'),
        verdict: z.enum(['still_valid', 'reverify', 'unsure']).describe('still_valid 仍有效 / reverify 重新核对 / unsure 拿不准、交给用户'),
        reason: z.string().trim().min(1).max(1000).describe('理由，一两句，给用户看'),
      })
      .strict(),
  },
} as const;

export type McpToolName = keyof typeof MCP_TOOLS;
export type McpToolArgs<N extends McpToolName> = z.output<(typeof MCP_TOOLS)[N]['args']>;

export const isMcpTool = (name: string): name is McpToolName => Object.hasOwn(MCP_TOOLS, name);

/**
 * 评估开关按组分（2026-12-16 监督线程定，拆分方案 eval-switch-split/split-plan-2026-12-16.md）：
 * self_research 协调助手自己查、user_action「需要你做」卡片、group_reply 助手在群里答复、team_finish 成员缺东西和收尾、
 * requirement_change 群里改要求（AU-10）、readonly_judge 只读核对交协调助手判（一次性副本做成后可能整组撤掉）、revert 撤回助手的改动、
 * review_copy 计划节点的审阅那一轮放进一次性副本（第二段原型，监督线程 2026-12-16 定；开着时 readonly_judge 不再管审阅轮，只管调研）。
 */
export const EVAL_GROUPS = ['self_research', 'user_action', 'group_reply', 'team_finish', 'requirement_change', 'readonly_judge', 'revert', 'review_copy', 'host_progress', 'handoff_card', 'context_budget', 'lean_rounds', 'run_limits'] as const;
export type EvalGroup = (typeof EVAL_GROUPS)[number];
/**
 * 原型组：「全开」（PALDOCK_COORDINATOR_EVAL=1、true）不含它们，只能按名字开（PALDOCK_EVAL_GROUPS）。
 * 评估开关那一套（前七组）的评估和钉住测试不受原型影响。
 */
export const PROTOTYPE_GROUPS: ReadonlySet<EvalGroup> = new Set<EvalGroup>(['review_copy', 'host_progress', 'handoff_card', 'context_budget', 'lean_rounds', 'run_limits']);
/** 「全开」开的组：除了原型组的全部。 */
export const EVAL_ALL: readonly EvalGroup[] = EVAL_GROUPS.filter((g) => !PROTOTYPE_GROUPS.has(g));
/** 开着的组；true = 全开（不含原型组）、false = 全关（测试和老的调用方便）。 */
export type EvalGroupsInput = ReadonlySet<EvalGroup> | boolean;

/** 这一组在 groups 里开着吗（true / false = 全开 / 全关；全开不含原型组）。 */
export const evalGroupOn = (groups: EvalGroupsInput, group: EvalGroup): boolean => (typeof groups === 'boolean' ? groups && !PROTOTYPE_GROUPS.has(group) : groups.has(group));

/**
 * 还在评估的工具（research-task-analysis.md 2.5）和它跟的组：工具说明也算提示词，跟着组开关。
 * 组关着（默认）时不列出，被调用也按没有这个工具拒绝；评估过了再去掉。
 */
export const EVAL_TOOLS: Readonly<Partial<Record<McpToolName, EvalGroup>>> = {
  save_output: 'self_research',
  request_user_action: 'user_action',
  reply_in_group: 'group_reply',
  record_requirement_change: 'requirement_change',
  review_requirement_change: 'requirement_change',
  propose_revert: 'revert',
  read_evidence: 'handoff_card',
};

/** 这些组开着时这个工具存在吗。 */
export const mcpToolEnabled = (name: McpToolName, groups: EvalGroupsInput): boolean => {
  const group = EVAL_TOOLS[name];
  return !group || evalGroupOn(groups, group);
};

/**
 * 还在评估的参数和它跟的组：参数的说明专业助手在工具列表里看得到，也是提示词。
 * 组关着时不列出，带了按未知字段拒绝（参数都是 strict）。
 */
const EVAL_FIELDS: Partial<Record<McpToolName, Readonly<Record<string, EvalGroup>>>> = { submit_result: { needsUser: 'team_finish', unresolved: 'handoff_card' } };

/** 这些组开着时这个工具的参数。 */
export function mcpToolArgs(name: McpToolName, groups: EvalGroupsInput): z.ZodType {
  const args: z.ZodType = MCP_TOOLS[name].args;
  const off = Object.entries(EVAL_FIELDS[name] ?? {}).filter(([, group]) => !evalGroupOn(groups, group));
  const fields: Record<string, true> = Object.fromEntries(off.map(([field]) => [field, true as const]));
  return off.length === 0 ? args : (args as z.ZodObject).omit(fields);
}

/** 某个角色能看到的工具（MCP tools/list）。 */
export function mcpToolsFor(role: AgentRole, groups: EvalGroupsInput = false): McpToolDefinition[] {
  return Object.entries(MCP_TOOLS)
    .filter(([name, tool]) => tool.roles.includes(role) && mcpToolEnabled(name as McpToolName, groups))
    .map(([name, tool]) => ({ name, description: tool.description, inputSchema: z.toJSONSchema(mcpToolArgs(name as McpToolName, groups), { io: 'input' }) as Record<string, unknown> }));
}
