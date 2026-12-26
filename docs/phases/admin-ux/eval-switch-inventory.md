# 评估开关清单（草稿，2026-12-16，分支 `claude/admin-ux` @ `54ec5b7`）

只写现状和判断，不改开关本身，不写以后怎么做。开关是环境变量 `PALDOCK_COORDINATOR_EVAL=1`，只在没打包的开发版里认（`apps/desktop/src/service-host.ts`：`!app.isPackaged`），安装包里一律关着。代码里按 `coordinatorEvalOn()`（`packages/application/src/coordinator-eval.ts`）分；工具和参数按 `EVAL_TOOLS` / `EVAL_FIELDS`（`packages/contracts/src/mcp.ts`）分。开关关着时六个角色的工具表和 `92c7aef` 一样、提示词和启动参数逐字不变，由 `prompt-pins` 等测试钉住。

2026-12-16 起开关按组分（本地分支 local/eval-split、local/review-copy，没推；拆分方案在项目文件 eval-switch-split/split-plan-2026-12-16.md）：
- 组名在 `EVAL_GROUPS`（`packages/contracts/src/mcp.ts`）：self_research、user_action、group_reply、team_finish、requirement_change、readonly_judge、revert，加原型组 review_copy。代码里按 `evalOn(组)`（`packages/application/src/coordinator-eval.ts`）分，上面说的 `coordinatorEvalOn()` 在这两个分支上已经换掉。
- 安装包里开的组是 `RELEASED_GROUPS`，现在是空的，所以安装包里照旧全关。
- 开发版里 `PALDOCK_COORDINATOR_EVAL=1` 仍然是全开，但不含原型组；`PALDOCK_EVAL_GROUPS=组,组` 按名字开，原型组只能这样开。两个一起给时是全开再加上列出的组。
- 评估脚本 d-eval、device-checks 加了 `--groups 组,组`：只开列出的组，继承来的上面两个变量不用；不给就和原来一样全开。报告里 `evalGroups` 记开了哪几组（`all` 为真是全开，`named` 是按名字开的）。
- 下面第一节还按整个开关写，没按组重排（未做）。

列的意思：

- **和「人不在场团队自己跑完」的关系**：直接 = 没有它，人不在时任务会停下或走错；间接 = 让过程更省、更看得清，但没有它也能跑完；无。
- **单独放出来还依赖**：只打开这一项时，还要哪些开关后的项一起才说得通。
- **离线用例**：现有的测试文件（都是模拟执行器）；真实执行器上有没有跑过写在备注。
- **单独放出来的风险**：我的判断，不是测出来的。

## 一、评估开关后面的功能

| # | 是什么 | 落在哪些文件 | 和人不在场跑完 | 单独放出来还依赖 | 离线用例 | 单独放出来的风险（判断） |
|---|---|---|---|---|---|---|
| 1 | 协调助手的「存文件」工具 save_output：长结果存成文件，对话里只放路径 | contracts/mcp.ts（EVAL_TOOLS）、application/output-service.ts、mcp-gateway.ts、协调助手规则（prompts.ts coordinatorRules） | 间接 | 无 | d-save-output.test.ts、d-save-output-frames.test.ts、coordinator-eval.test.ts | 低。多一个工具、多一句提示词；只给协调助手和单人助手，会被别的工具自动读的路径一律拒（research-task-analysis.md 2.3.1）。真实执行器上用得对不对：D 评估的轮次里有没有单独判它，未核实 |
| 2 | 协调助手的「需要你做」卡片 request_user_action（对话里一张卡，飞书 / Telegram 同步） | contracts/mcp.ts、application/user-actions.ts、mcp-gateway.ts、coordinator.ts、prompts.ts | 直接（缺东西时问你，而不是瞎做或卡住） | 无（协调助手自己出卡）；成员出卡要第 3 项 | e1-user-actions.test.ts、coordinator-eval.test.ts | 中。卡片多了会打扰；回复绑定哪张卡靠内容判断（两张以上时） |
| 3 | 成员交结果时带 needsUser：干到一半缺东西，经计划节点出卡片等你，你回了接着做 | contracts/mcp.ts（EVAL_FIELDS submit_result.needsUser）、application/user-actions.ts（answerNode）、review-gate.ts | 直接 | 第 2 项（卡片）；要有计划节点 | e1-node-needs-user.test.ts；设备核对清单第 13 项（S11 / S12） | 中。成员可能该问不问、不该问也问；真实执行器上只在设备核对里考过 |
| 4 | 协调助手那一轮的只读命令由宿主直接放行（对话那一轮、没有任务授权、不在个人空间） | application/run-supervisor.ts（coordinatorReadOnlyRound、约 1713、1725 行）、domain/command-policy.ts | 间接（少一些卡片） | 无 | coordinator-readonly.test.ts、permission-matrix.test.ts | 中。只读判断是文本规则；协调助手那一轮同时不给 Claude 的 PowerShell、Codex 加 `--disable multi_agent`（第 5 项），单独放这一项不放第 5 项会多一条没验证的路 |
| 5 | 协调助手那一轮的启动参数：Claude `--disallowedTools PowerShell`；Codex `--disable multi_agent`（不起子代理） | run-supervisor.ts 约 1063 行；runtime-claude/claude-adapter.ts、runtime-codex 的 disabledFeatures | 无（是收紧） | 跟第 4 项一起 | claude-adapter.test.ts、codex-adapter.test.ts、coordinator-readonly.test.ts | 低。改了启动参数，开关关着时逐字不变由钉住测试保证 |
| 6 | 协调助手那一轮不跑测试：规则里一句，宿主遇到测试命令直接拒（deny:coordinator_test） | prompts.ts、run-supervisor.ts | 间接（省额度） | 无 | coordinator-readonly.test.ts、permission-matrix.test.ts | 低 |
| 7 | 协调助手用 Claude 时的命令写法一句（先用 Read / Glob / Grep，一条命令只做一件事） | prompts.ts（coordinatorRules 按执行器） | 间接 | 无 | prompts 相关钉住测试（开关开着那份在评估开关补丁里） | 低。只是提示词 |
| 8 | 成员没交 submit_result 就结束时，宿主在同一个会话里追问一次（handoff.nudge） | review-gate.ts（约 276 行）、prompts.ts（HANDOFF_NUDGE_PROMPT） | 直接（以前直接判卡住交给你） | 无 | handoff-nudge.test.ts | 中。追问一次多一轮额度；「自动处理记录」里这条显示成「自动退回」，写法不准（findings 1353 行，没改） |
| 9 | 省协调助手的用量：交给你处理、@ 成员那几次的唤醒不单独起一轮，带进下一轮；进度唤醒加「只更新进度，不用读文件核对」 | coordinator.ts（约 667、852、866 行）、wake-marks.ts、mentions.ts | 间接（省额度） | 无 | au09-mentions.test.ts、handoff-nudge.test.ts、d-eval.test.ts | 中。带进下一轮的事要等下一轮才处理，时效变慢；第四、五次探针看到进度那一轮仍读了 5 次文件（findings），效果没在真实执行器上确认 |
| 10 | 成员工作方式里加的几句：独立工作树里只在自己副本跑、不进项目主目录（并去掉 roleInstructions 里的项目根路径）；命令和测试在前台跑完再看结果 | prompts.ts（roleInstructions、workBrief） | 间接（少撞宿主规则、少出卡片） | 无 | prompts-profile.test.ts 等 | 低。只是提示词；前台那一句的成因是推测（findings 1576 行） |
| 11 | 群里 @ 先记「待判定」：依赖它的步骤判通过前等它判完；成员这一轮正常结束没登记的记为追问；等你判的进「待我处理」 | mentions.ts（约 148、710、720 行）、requirement-change.ts（judgingOf、waitingFor）、review-gate.ts（pass 里 held）、task-service.ts、coordinator.ts（约 194 行）、attention 查询的 judging 参数 | 直接（改要求不被漏掉） | 第 12 项（不然没人登记改要求） | au10-requirement-change.test.ts | 高。会挡住下游；真实执行器上判得准不准没过评估（--au10 那组没通过，见 findings「重跑 B」「探针」各节） |
| 12 | 成员的工具 record_requirement_change（按你的原话追加一版要求）和 reply_in_group（在群里答复你）；@ 带编号、要指明是哪一条 | contracts/mcp.ts、mcp-gateway.ts、mentions.ts、requirements.ts | 直接 | 第 11 项 | au09-mentions.test.ts、au10-requirement-change.test.ts（含 Codex 12-14 审出的两条 P1 和五个场景） | 高。同上；判错要你更正 |
| 13 | 只认当前版本的要求：按旧版做的通过不算；上游被改要求重开时下游结论作废、重来；更正和改要求按同一个范围算「没看过」 | review-gate.ts（staleVersion、reopenedUpstream）、requirement-change.ts（unseenSince） | 直接 | 第 11、12 项 | au10-requirement-change.test.ts | 高。作废重来多花额度；范围是监督线程 12-14 定的，Willem 可以改回 |
| 14 | 撤回助手的改动 propose_revert：只撤有写入证据的块、留底 7 天；来源不确定的单列一组、默认不勾；外部渠道确认要 L2 | contracts/mcp.ts、mcp-gateway.ts、application/git-ops 相关、domain revertKeptText 等；迁移 065（不在开关后，表在每个版本里） | 间接（是补救，不是跑完的必要条件） | 无 | p3-git-ops.test.ts、git-revert-migration.test.ts、p3-approval-conversation.test.ts；设备核对清单第 10 项（S9） | 中。会动你的工作区。设备核对第 10 项（S9）12-09 在真实执行器上跑过，撤回卡片没出来（Windows 上 Codex 常用命令改文件，没有写入证据，findings 1360 行）；之后加了「来源不确定」组，没再在真实执行器上跑 |
| 15 | 只读角色（审阅、调研）的 Claude 命令：认得的形状（决定 83 的两种、决定 84 的文本工具管道、引号里的多行脚本、只读 git 段）交协调助手判，宿主照旧拦写文件、联网、项目外、敏感路径、远程变更 | run-supervisor.ts（readonlyCommandAsk，约 1396 行）、domain/delegable-shape.ts、text-tools.ts、command-policy.ts；coordinator.ts（代批唤醒那一句） | 直接（第四、五、六次探针都停在审阅那一轮的核对命令上） | 协调助手代批要能起（项目设成协调助手代批时） | delegable-shape.test.ts、text-tools.test.ts、command-policy.test.ts、p4-task-grant.test.ts（adv83 / adv84 对抗清单）、remote-change.test.ts | 高。两层都只看文本，内联脚本里拼出来的名字认不出（findings 决定 83 节「剩下的风险」）；真实执行器上还没跑过一次 |
| 16 | 只读角色那一轮前后比工作区，变了记 readonly.changed、团队动态里提醒（只提醒，不判失败） | run-supervisor.ts（readonlyWatched）、team-timeline.ts | 间接 | 无 | p4-task-grant.test.ts | 低。共享工作区时别的步骤改的也会算进来，所以只提醒 |
| 17 | 审阅提示词和只读「工作方式」里那一句核对写法（EVAL_READONLY_CHECK_RULE） | prompts.ts | 间接 | 跟第 15 项一起才有意义 | prompts-profile.test.ts | 低 |
| 18 | 决定 86：要求更正后，按旧要求验收通过的步骤标「要求已变化，待复核」；协调助手用 review_requirement_change 判仍有效 / 重新核对（每次更正自动最多 3 步，其余一张卡片）/ 拿不准交给你；重新核对先跑检查命令再重审同一次交付；有待复核步骤时任务不算完成；桌面「重新核对」按钮 | application/requirement-review.ts、requirement-change.ts（marksOf）、review-gate.ts（reverify、handToUser）、integration.ts（recheck）、transitions.ts、mentions.ts、task-service.ts、key-nodes.ts、桌面 plan-view / task-side / task-detail、local-service commands.ts（requirement.recheck）；迁移 066 | 直接（更正后不沿用旧验收） | 第 11–13 项（更正来自群里 @ 的判定） | au10-requirement-change.test.ts「决定 86」两组、store.test.ts（065 → 066） | 高。多唤醒协调助手、多跑审阅；成本没量过（估：判一轮 15–40 万，每步重新核对 30–60 万）；已知限制见 findings 决定 86 节 |

开关关着时也在、但只在开关开着时才会走到的代码（不算功能，列出来免得漏）：子任务重开状态机里的 succeeded → review（决定 86）、事件 `requirement.reviewed`、IPC `requirement.recheck`（开关关着时报「还没开放」）、迁移 066 的两列（开关关着时读写会抛错，有用例钉住两列一直是空）。

打开之前要先改的（开关关着时走不到，打开就会碰上）：

- 第 2 项「需要你做」卡片和 P5 宿主先认（待办「提醒我…」、偏好「记住…」）：对话里只有一张开着的卡片时，你这句话在存下的同一步就被当成卡片的回复、卡片关掉，轮到宿主先认时已不算「在等你」，这句话又被记成待办或偏好。改法（监督 12-18 定）：被绑成卡片回复的那句，除「停止」外不再交给宿主先认。见 p5-personal-assistant/findings.md「复审 f35801d 以后」。
- 第 9 项（交给你处理、@ 成员的唤醒带进下一轮，carriedInto）和 P5 第四片的「亲口说的那一轮」：开关打开后，成员写的进度会并进你亲口说的那一轮提示词里，那一轮 set_focus 设免打扰、pref_update 改偏好的条件（ownWords + 只用过 PalDock 工具）照现在的写法还会成立。打开之前要定这两个工具在带了进度的那一轮怎么处理（监督审 29ac31e，2026-12-23）。

## 二、分支上默认生效、但 0.4.0-ux.8 安装包里没有的改动

ux.8 的版本号提交是 `b21124b`（2026-12-10）。下面是之后进分支、开关关着也生效的产品改动（脚本、测试、文档不算）。ux.8 有没有装到 Willem 电脑上：12-10 的记录是打了包没装，之后未核实。

| 改动 | 提交 | 影响 | 上手指南写了没有 |
|---|---|---|---|
| 决定 82：只读角色和答复轮的「跑测试直接放行」多认两种写法（`cd 自己目录 && 测试命令`、结尾 `2>&1` 或 `; echo …$?`），cd 的目标按真实路径要在自己目录里 | a9a99c2、fca2bcb（2026-12-10、12-11） | 少一类卡片（第四次探针停在这里） | 写了（getting-started.md「这一版（0.4.0 候选，版本号 0.4.0-ux.9）和 0.4.0-ux.8 不同的地方」） |
| 决定 85：远程变更一律问你（发布、部署、远程登录和传文件、云平台命令行、改凭据、上传、改 GitHub / GitLab、往外发邮件或消息、连别的机器上的数据库），协调助手不能代批、不能记住 | 41c9487、8c71c3e、24abf3f、765cd31、bfe049e、9ba2588（2026-12-14） | 多一类卡片；以前开发助手用 Claude Code 时大部分直接放行 | 写了（getting-started.md「这一版（0.4.0 候选，版本号 0.4.0-ux.9）和 0.4.0-ux.8 不同的地方」） |
| 迁移 066：subtasks 加两列（requirement_checked_version、requirement_check_verdict），只加列、老数据都是空；开关关着不读不写 | f0aeab0（2026-12-14） | 升级时数据库从 65 到 66，会先自动备份 | 没写（用户看不到） |
| 决定 86 带进来的、开关关着也在的代码：重开状态机多一条 succeeded → review，新事件 requirement.reviewed，新 IPC requirement.recheck | f0aeab0、2c3b514 | 开关关着时走不到（见第一节末尾） | 不用写 |

12-10 之后进分支的其余产品改动都在评估开关后面（第一节第 8、9、10、13、15、16、17、18 项和第 12 项的 P1 修正）。上面按 `git log b21124b..54ec5b7` 改了 packages / apps 下非测试文件的提交逐个核过。

## 三、仍标「待设备核对」的条目和整轮验收步骤的对应

整轮验收步骤见 [acceptance-steps.md](acceptance-steps.md)；设备核对清单见 [device-checks.md](device-checks.md)（12-09 在 Willem 电脑上跑过一次第 3 组，结果见 findings.md；哪几项因此可以划掉，未核实，下面照旧列）。

| 条目（README 工作项表里的待设备核对） | acceptance-steps.md | 设备核对清单 |
|---|---|---|
| AU-00 真机上看到「用你的原话验收」生效（tree.cjs 原样重做） | 第 2 组 2.1–2.3 | — |
| AU-06 飞书 / 锁屏不含路径；推送被拒显示「已批准，推送失败」 | 第 7 组 7.1、7.2 | — |
| AU-07 测试连接在真实执行器上的三种结果 | 没有对应步骤 | 第 12 项（S10，`codex login status`） |
| AU-09 真实 CLI 原样记下插话编号、答复轮真的只读、打断后上下文还在 | 第 3 组 3.3；第 5 组 5.1 | 第 1、2、5、6 项 |
| AU-10 群里改要求那一套在真实执行器上（判定、升版本、按新版验收） | 第 3 组 3.3、3.4；第 4 组 4.1、4.2（都写着「评估通过、开关打开后的安装包上做」） | — |
| AU-10 撤回助手的改动（Windows CRLF、真实执行器） | 第 6 组 6.1、6.2 | 第 10 项（S9） |
| AU-11 订阅时金额是不是实际支出、续做 token 是否累计、两个结果按哪个计 | 没有对应步骤 | 第 3 项（只记录） |
| AU-12 整轮验收本身 | 第 1–11 组全部 | — |
| AU-13 真实执行器会不会真的调开工会工具 | 第 2 组 2.2 | — |
| AU-14 退出对话框、防睡眠、电脑真重启、飞书批准和 /stop | 第 2 组 2.3–2.5（退出对话框在 2.5）；防睡眠、电脑真重启、飞书 /stop：没有对应步骤 | — |
| AU-15 从飞书发一句、全程不看电脑说得出进度 | 没有直接对应的步骤（第 1 组 1.3、1.4 在飞书上，但看的是问题和叫停） | — |
| AU-16 个人空间读敏感路径；「记一下」；没有项目时的飞书；/use 之后 | 第 11 组 11.1（只有读敏感文件）；其余没有对应步骤 | — |
| 评估开关后面的各项在真实执行器上（第一节） | 第 3、4、6 组写着在「开关打开后的安装包上做」 | 第 10、13 项 |
