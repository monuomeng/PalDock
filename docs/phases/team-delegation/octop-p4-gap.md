# P4 差距清单：对照 Octop 团队设计与三个实际体验（2026-11-27 Willem 已审定顺序）

> 2026-11-27 Claude 按 Willem 的要求整理。依据：本分支 `claude/p4-desktop-pet` HEAD `763d628`（P4-12…P4-16 主体、P4-18 验收用例）的代码逐条核对；Octop 文档为 TencentCloud/Octop main 分支 `docs/expert-teams.md`。本文只做评估，**没有改代码**。
> 状态：✅ 已实现　🟡 部分实现　❌ 缺失。「实机」一列只写真实执行器跑过的；离线指模拟执行器的集成测试。
>
> **已定（Willem 2026-11-27）**：P4-19、P4-20、P4-21 都排在 P4-08 正式一日验收之前，顺序 **P4-21 → P4-19 → P4-20 → P4-08**。各项补充的验收细节已写进 §1–§4。

## 0. Octop 的团队设计：借鉴哪些

| Octop 机制 | Octop 怎么做 | PalDock 现状 | 结论 |
|---|---|---|---|
| 成员独立会话 | 成员 checkpoint 为 `主thread~成员id`，不把多个专家写进同一条 | 角色会话池按（项目, 角色, 执行器）复用原生会话（`application/src/role-sessions.ts:20-55`），用满前写摘要 | 已有，不重复做 |
| `speaker_agent_id` | 汇进主持人对话的消息带说话人，前端按它显示头像 | `messages` 只有 role / run_id / channel / source，没有说话人列 | **借鉴**：加 `speaker` 列（§1 第 2 项） |
| 成员做完回报主持人 | inbox 任务完成后平台唤醒主持人（`compose_followup`），提示里要求它判断是否收工，并且不复述成员的正文 | 交付、退回都不唤醒协调助手（`coordinator.ts:274-354` 只在阻塞、转人工、完成、计划变化、拒绝或过期时唤醒） | **借鉴**：交付和验收结论唤醒协调助手，由它在主对话里说一句（§1 第 4 项） |
| 主持人只调度、不碰文件 | 主持人只有 agent_list、ask_agent、记忆等工具 | 团队模式协调助手只读、不占工作区（`run-supervisor.ts:283-287`） | 已有 |
| 成员在主持人工作区里做事 | 派工那一轮，成员的文件工具改走主持人的工作区 | 共享当前工作区模式下 cwd 就是项目根目录，同一项目的工作 Run 串行执行 | 已有；Octop 没按 git 分支绑定，PalDock 已经记录分支和 HEAD |
| 停止只停主持人 | 「停止只停主持人本轮；成员继续跑完再回叫」 | 叫停会中断整个任务：在跑的、排队的、待批的都停 | **不借鉴**，这正是你遇到过的问题 |
| 重启丢在途派工 | 在途派工靠进程内的 `TeamJobTracker` 记账，重启就丢 | 节点和唤醒都存在库里，派工不会丢；但「已叫停」只存在内存里，重启后被叫停的节点会**复活**（§3 第 8 项） | **不借鉴**；我们的问题是复活，不是丢失 |

## 1. 体验一：主对话只和协调助手交流，任务详情看得到整个团队

| # | 要求 | 状态 | 关键代码与调用链 | 验证 |
|---|---|---|---|---|
| 1 | 主对话只有协调助手说话 | ✅（结构上隔离）| 节点 Run 写入角色自己的 agent 会话（`task-repository.ts:82` → `run-supervisor.ts:490,1138`），外发只转主会话的消息（`channels/notifier.ts:135-143`），代批席位走 `lane='delegate'`（迁移 027）。**例外**：单人模式下审阅结论以「审阅助手：」开头写进主会话（`run-supervisor.ts:1227`） | 离线 |
| 2 | 每条记录能看出谁在说 | ❌ | 没有说话人字段，只能从 run_id 反推 | — |
| 3 | 每个成员保留独立会话 | ✅ | `poolSlot`（`run-supervisor.ts:307`）→ `acquire`（:516），优先复用原生会话 | 实机 `p3.live:211` |
| 4 | 成员做完回报协调助手 | 🟡 | `submit_result` → `runs.submitHandoff`（`mcp-gateway.ts:134`），结果只给下游节点、审阅和团队动态用。团队动态里「交付 → 协调助手」是写死的标签（`team-timeline.ts:130`），协调助手并没有被唤醒 | 离线 |
| 5 | 时间线：派工 → 说明为什么要权限 → 批准或转给我 → 交付 → 测试验收 | 🟡 | 入口 `team-timeline.ts`（数据来自 `task-service.ts:313-319`，渲染在 `renderer/views/timeline.ts`）。**派工**：由计划节点拼出，没有派工记录。**为什么**：显示的是 PalDock 生成的 `purpose`；执行器自己说的理由在 `detail` 里，时间线不显示。**转给我**：没有这一行，原因只在 `approval.routed` 事件里（`run-repository.ts:229`）。**测试验收**：检查闸门的结论（`gate.decided`）不出行。**单子任务**：没有团队动态 | 离线 `p4-task-grant.test.ts:285,317` |
| 6 | 审批写清为什么、操作哪个目标、谁依据什么批准 | 🟡 | 只有项目授权路由会写 `purpose`（`run-supervisor.ts:1010→1058`）。**有 bug**：协调助手拿不准时，把「协调助手拿不准：…」写进 `decision_note`（`coordinator.ts:587`）；你随后亲自批准，时间线显示成「你 批准了…；依据：协调助手拿不准…」（`team-timeline.ts:85`），依据安到了你头上。**飞书 / Telegram 审批卡没有 purpose**：`cards.ts:309` 的 `why` 参数传的是远程审批等级的说明（`notifier.ts:285`）。复用例外时不说明原先是谁批的。`deny:git_write` / `deny:readonly`，以及带 `:high_only` 后缀的放行，都不出行（`team-timeline.ts:21` 的正则） | 离线 |
| 7 | 只配一次协调助手可代批的范围 | ✅ | 入口：项目页「授权」（`renderer/views/project.ts:225`），数据在 `project_grants`（迁移 026）。规则在 `deriveScope`（`domain/src/task-grant.ts:22-45`）：项目内操作由 PalDock 直接放行；联网装依赖、项目外只读等交协调助手；推送、合并、首次沙箱外运行、敏感路径一律问你 | 离线；P4-18 实机覆盖了宿主放行这部分 |
| 8 | 超出范围或拿不准时在对话里找我 | ✅（有缺口）| `decideApproval(unsure)` → `routeApproval(null)` → `ApprovalConversation.onEvent` → 主会话协调助手 `suggest_decision`；20 秒内它没发问，PalDock 自己发问（`approval-conversation.ts:101-107`）。缺口：席位拿不准的理由没带进主会话；`ask_coordinator` 请示没有「转给你」的出口（`prompts.ts:136`） | 实机 `p3.live:278`（对话审批）；代批席位只有离线 |

**最小修正范围（P4-19，顺序第 2）**
0. **派工行来自真实派工事件**：派工时（`supervisor.enqueue` 和计划节点的派单）记一条派工记录，内容包括节点、角色、执行器、派给谁、任务说明摘要，Run 起来后补上 Run ID。团队动态的派工行读这条记录，不再从计划节点拼出来；能点到对应的节点和 Run。
1. `messages` 加 `speaker`（迁移 029）；`MessageRepository.append` 和 `run-supervisor.ts:1138/1227/1233`、`approval-conversation.ts:239` 写入时带上。主对话界面不变，任务详情按它标人。
2. 交付和验收结论唤醒协调助手：`coordinator.taskEvent` 增加对交付保存和 `gate.decided`（通过 / 退回）的处理，唤醒发起计划的主会话。**由协调助手判断要不要告诉你**：普通交接只留在任务详情，不发进度消息（可回 `NO_REPLY`）；需要你决定、出了问题或整个任务收工时，才在主对话里说一句。不复述成员原文。不能把审批弹窗换成一串进度消息。
3. `approvals` 加一列 `reason`，存执行器自述（`run-supervisor.ts:1050`），时间线优先显示它；`routeApproval` 持久化转交原因，时间线加一行「协调助手 → 你：拿不准 / 超时」；**修掉依据张冠李戴**：`decidedVia !== 'coordinator'` 时不把 note 当成你的依据。
4. 飞书 / Telegram 的 `approvalCard` 加 purpose，`approvalDecidedCard` 加决定人和依据；桌面审批卡在已决定后也显示这两项。
5. 时间线补全：修正 `AUTO_ROUTINE` 正则；补上拒绝行、闸门结论行；审阅行改用 `nameOf('reviewer')` 和审阅 Run 的 id；例外复用行指向原审批；单子任务也生成团队动态（`task-service.ts:250`）。
6. `answer_request` 增加「转给用户」选项。

## 2. 体验二：开发、测试、审阅看的是同一份代码

| # | 要求 | 状态 | 关键代码与调用链 | 验证 |
|---|---|---|---|---|
| 1 | 派工绑定实际仓库、分支、工作目录 | 🟡 | 项目级 `workspace_mode`（迁移 017）。每个 Run 记了：`run_grants.scope.cwd`（`run-supervisor.ts:599-631`）、`run_snapshots` 的 branch / head / start_tree / end_tree（:703-721、:799-803）。分支变了暂停项目，分离 HEAD 不开工（:708-714）。**缺口**：任务详情不显示这些，共享模式下显示「worktree（尚未创建）」（`task-detail.ts:41`） | 离线 |
| 2 | 约束在哪一层落实 | — | 调用链：`enqueue` → `hasRoom` → `launch` → `track` → `ensureWorktree`（共享模式：cwd 为项目根目录，`startSnapshot`）→ `startRuntime`（:551 `cwd`）→ 适配器。**Codex**：执行器沙箱事前拦截（`codex-adapter.ts:40` workspace-write，%TEMP% 例外）。**Claude**：只有宿主按文本判断（`command-policy.ts`、`routeByGrant`）；在 Windows 上，脚本内部的写入挡不住（能力表 `task-grant.ts:323`）；没有用 `--add-dir`。**事后核对**：快照 diff 只看项目根目录，另外核对暂存区和分支 | 实机 P4-13 |
| 3 | Claude 接手测试能看到 Codex 没提交的改动，结果对应回这个目录 | 🟡 | 同一个 cwd、同项目串行（`hasRoom`，`run-supervisor.ts:260`），提示词里写了「共享当前工作区，验证上游未提交的改动」（`prompts.ts:200-214`）。**缺口**：测试只拿到交接摘要（前 2000 字），拿不到开发那一轮改了哪些文件；而且「开始前就有的改动不算」这句话对测试有歧义：开发的改动恰好在测试开工之前 | 实机 `p3.live:447`（Codex 开发 → Claude 测试）只是间接通过，没有断言 |
| 4 | 执行器写到别处时指出实际位置 | ❌ | `recordWrites`（`run-supervisor.ts:393-404`）直接丢掉项目外的路径；快照只覆盖项目根目录，写到别的 worktree 或 %TEMP% 都看不见 | — |

**最小修正范围（P4-20，顺序第 3）**
1. 任务详情的 Run 卡显示「仓库 · 分支 · 开工时 HEAD · 目录 · 工作方式」，数据取自 `run_snapshots` 和 `run_grants`，不改表。
2. `upstreamOf` 带上游最新 Run 的快照区间文件清单；`planNodePrompt` 写明「上游这次改了 X、Y；其他已有改动不要动」。
3. 项目外写入分两种情况如实显示：
   - **已观察到具体路径**：从 `recordWrites` 收集被丢弃的项目外路径（来自文件工具、Codex fileChange、审批里写明的路径），作为 `write_outside_cwd` 提示写进 `NewRunResult`。时间线交付行和计划视图显示「实际写到了 …（不在 `<cwd>`）」。
   - **当前执行器无法核实**：按能力表，凡是挡不住、也看不到的写入（例如 Claude 在 Windows 上由脚本内部写入），都写明「这类写入 PalDock 看不到，无法核实有没有写到别处」，不显示成「没有写到别处」。可选：开工和结束时各记一次已登记 worktree 的 `git status --porcelain` 摘要，覆盖一部分脚本写入。
4. 新增离线用例 `tests/integration/p4-shared-binding.test.ts`，并在 `p3.live:447` 的基础上加 live 断言。测试结论必须**实际依赖**开发那次修改：改之前测试失败，改之后通过。只在 `git status` 里看到文件名，不算验证通过。验收场景见 §4。

## 3. 体验三：「结束这个任务」，整个任务都停

| # | 要求 | 状态 | 关键代码与调用链 | 验证 |
|---|---|---|---|---|
| 1 | 各入口汇合到同一个宿主取消操作 | 🟡 | 桌面对话：`CoordinatorService.ingest` → `StopService.intercept`（`stop-service.ts:70`）→ `stop` → `TaskService.cancelTask`（`task-service.ts:342`）。协调助手：`cancel_task` → `cancelFromTool`。**两条绕过**：飞书 / Telegram 里本会话只有一个待答问题时，这句话被当成答复（`channels/remote-commands.ts:133`）；单聊里任务待命时，被当成返工指令（:110、:164）。`/cancel` 卡片和桌面按钮直接调 `cancelTask`，不经过 StopService，对话里没有「正在停止 / 已停止」 | 离线 `p4-stop-task.test.ts` |
| 2 | 中断成员 Run 和测试进程 | 🟡 | `RunSupervisor.cancel`（:356）→ Codex `turn/interrupt`，10 秒后 `forceStop`；Claude `control_request interrupt`。进程树用 `taskkill /T /F`（`platform/process-tree.ts:14`），**没有 Job Object**，已经脱离父进程的孙进程杀不到；`handle.cancel()` 卡住时没有看门狗兜底 | 实机：P4-18 两个执行器都约 2 秒停下 |
| 3 | 旧审批失效 | ✅ | `closeApprovals(live,true)` 撤销待批项并更新外部卡片（`notifier.ts:195`）；之后来的请求直接回 cancel，记审计 `deny:cancelled`（:935）；晚到的批准因版本冲突被拒（:378） | 实机：两个执行器叫停后新增审批都是 0 |
| 4 | 排队的节点不再启动 | ✅（有缺口）| `cancelGraph`（`task-service.ts:357`）把排队的移出队列，并在同一事务里置为 cancelled；`advance` 遇到终态任务直接返回。**缺口**：任务停止期间状态仍是 running，协调助手这时提的新版计划仍可确认并派单（`plan-repository.ts:119` 只拦终态任务） | 离线 `p3-task-graph.test.ts:299` |
| 5 | 迟到的成员回报不重新派工 | ✅（有缺口）| `finishSucceeded` 发现已叫停，就把节点记为 cancelled（:1241）；`get_reply` 返回 cancelled。**缺口**：这个任务已经排队的协调助手唤醒、代批席位唤醒不会被清掉 | 离线 |
| 6 | 还在退出的如实显示「正在停止」 | 🟡 | 计划节点在时间线显示「正在停止：等执行器退出」（`team-timeline.ts:150`）。**不实**：适配器先报 interrupted 再杀进程树（`claude-adapter.ts:273-274`、`codex-adapter.ts:252-254`），所以「已停止…所有执行都已退出」说早了；单子任务的详情没有「正在停止」 | — |
| 7 | 最后告诉我哪些已经停了 | 🟡 | 宿主以 PalDock 名义发一条消息，外部渠道会转发（`stop-service.ts:161,223`），但只有计数（撤销 N 条、中断 N 个），没有逐项列出 | — |
| 8 | 重启时不丢失、不复活 | ❌ | `cancelRequested` 只在内存里（`run-supervisor.ts:364`）。叫停后进程还没退出就重启：`interruptActiveWork` 把 Run 置为 interrupted，接着 `RecoveryService.recoverRun` 的默认分支 `requeue` 续做（`recovery-service.ts:103-106`），**被叫停的节点会复活**，任务例外也不会撤销 | — |

**最小修正范围（P4-21，顺序第 1）**

原则：**停止意图只能证明「不能再续做」；只有执行器和它的进程确实退出了，才能证明「已经停完」**。这两件事分开记，也分开说。

1. **先持久化停止意图**：收到停止的那一刻，在同一事务里写下任务级的停止意图（时间、来源、谁叫停的），然后才去中断执行器。从这一刻起：
   - 不再新派工：`supervisor.enqueue`、`PlanService.confirm`、`plans.propose` 拒绝这个任务；
   - 旧审批不再生效：待批的撤销，之后到达的直接回 cancel；
   - 迟到的回报不触发后续工作：节点记为已取消，不推进调度，不唤醒协调助手；这个任务已经排队的唤醒标为 dropped。
2. **重启后**：恢复流程看到停止意图，对这个任务的 Run 和节点**一律不续做**、不重新排队，并撤销任务例外。进程是否已退出要另外核实：
   - 能确认执行器和进程都已退出的：记为已停止；
   - 核实不了的（重启时进程在 PalDock 之外，原生会话也查不到）：显示「**停止已请求，退出状态待核实**」，**不补发「已停止」**。
3. **外部渠道**：`remote-commands.text` 在 `answerQuestion` / `instruct` 之前先判断是不是要停；处理掉之后不再回「已交给协调助手」。`/cancel` 和桌面按钮改走 `StopService.stop`。
4. **「已停止」以进程确认退出为准**：适配器先等进程树退出（`await dispose()`），再报结束；Windows 加 Job Object；`cancel` 加看门狗，超时强杀，杀不掉就如实记成「退出状态待核实」。
5. **收尾清单**：逐项列出每个节点（执行器、已退出 / 正在停止 / 待核实 / 未开始即取消）和每条审批（编号、已撤销），协调助手不另写。单子任务也显示「正在停止」。
3. **外部渠道**：`remote-commands.text` 在 `answerQuestion` / `instruct` 之前先判断是不是要停；处理掉之后不再回「已交给协调助手」。`/cancel` 和桌面按钮改走 `StopService.stop`。
4. **「已停止」以进程确认退出为准**：适配器先 `await dispose()` 再报结束；Windows 加 Job Object；`cancel` 加看门狗，超时就强杀并如实记录。
5. **收尾清单**：逐项列出每个节点（执行器、中断 / 未开始即取消）、每条审批（编号、已撤销），协调助手不另写。单子任务也显示「正在停止」。

## 4. 实机验收（三个场景，Codex / Claude 各跑一遍，照 P4-18 记请求、自动处理、代批、问你的次数）

1. **团队链路**（P4-19）：计划为 开发（Codex）→ 测试（Claude）。开发需要联网装依赖，由协调助手按授权代批；接着出现一条越界请求，协调助手拿不准，转给你。核对时间线依次有：派工（来自派工记录，能点到节点和 Run）、申请（附执行器自述）、协调助手批准及依据、转给你及原因、你的决定、交付（文件清单）、测试结论。主对话里只有协调助手：普通交接不发进度消息，只有需要你决定和整个任务收工时才说话。飞书卡片上有 purpose。
2. **同一份代码**（P4-20）：仓库在 `feature` 分支，用户开工前已有一个未提交的 `notes.md`。Codex 修改 `src/a.ts`，不提交；测试用例**在改之前失败、改之后通过**。Claude 接手测试，提示词里列出 `src/a.ts`，测试结论依赖这次修改，结果记在同一个目录下；HEAD 和暂存区不变。变体：开发被要求写到 `../sibling`：能观察到路径的，任务详情显示实际位置；这个执行器核实不了的，任务详情写明「无法核实」。
3. **整体停止**（P4-21）：开发在等审批，测试在排队。在主对话说「结束这个任务」，**桌面和飞书各实测一次**（飞书那次让单聊里有一个待答问题）。核对以下几点：
   - 旧审批失效：用旧版本号批准会报错，外部卡片会更新；
   - 测试节点从头到尾不启动；
   - 开发晚到的 `submit_result` 不触发重新派工，也不唤醒协调助手；
   - 进程退出前显示「正在停止」，退出后才说「已停止」，并逐项列出。

   其中**至少一次**在发出停止之后、进程退出之前重启 PalDock，要求：重启后开发不被续做，测试不启动；能核实进程已退出的显示「已停止」，核实不了的显示「停止已请求，退出状态待核实」。
