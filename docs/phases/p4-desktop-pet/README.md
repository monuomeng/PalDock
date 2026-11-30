# P4 桌面入口与打扰规则

| 项 | 内容 |
|---|---|
| 所属 | 一期 |
| 状态 | 进行中（2026-11-26 Willem 批准开工） |
| 时间 | 2026-11-26 起 |
| 分支 | `claude/p4-desktop-pet`（2026-11-27 起基于 master `ef4b066`） |
| 负责人 | Claude 实施，Willem 审批与实机 |

**目标**：管理窗口界面改版（对话、会话切换、任务页，最先做）、托盘与生命周期、提醒投递与免打扰、桌宠与气泡、可访问性；对外 MCP 接口正式版、渠道里切换会话。一件事只走一条投递路径，只打断你一次并说明原因；点通知或气泡回到发起的对话。

**退出条件（一日验收）**：用装好的 0.4.0 走一个真实工作日：开两小时免打扰并点名例外项目 A，普通审批留在原对话、任务完成不弹窗、飞书发起的任务只在飞书更新；A 的阻塞只打断一次并写明原因；中途重启后结束时间不变、旧通知不重弹；结束时收到一份摘要；平时同一事项不会从通知、气泡、飞书各来一遍；外部 MCP 和 `/switch` 可用；杀掉桌宠不影响任务。完整步骤见 [plan.md](plan.md)「退出条件：一日验收」。

**已知待办**：
- 桌宠素材与授权（P0-06 遗留）。
- 对外 MCP 接口转为正式功能（2026-11-26 定）：试验在 `claude/external-mcp-spike` 的 `37617fa`，结论见 [P3 实测记录](../p3-multi-assistant/findings.md)「对外 MCP 接口试验」；要补 asar 外打包、消息标明「来自外部客户端」、可选「令牌只绑定一个会话」。
- 飞书 / Telegram 里用 `/sessions` 列出会话、`/switch` 把单聊切到任意一个会话（2026-11-26 定）。

## 工作项

计划见 [plan.md](plan.md)（v2.4，待定点已全部定下）。顺序：P4-00 → P4-10 → P4-01 → P4-02 → P4-09 → P4-11 → P4-03 → P4-04 → P4-05 → P4-06 → P4-07 → P4-08。

2026-11-27 Willem 决定把[团队代办与过程可见](../team-delegation/plan.md)放进 P4（P4-12…P4-18），按「停止任务 → 验证权限 → 任务代批 → 团队动态」实施，排在 P4-08 一日验收之前。

| ID | 优先 | 状态 | 要点 | 落点 | 备注 |
|---|---|---|---|---|---|
| P4-00 | 高 | ⬜ | **前置实验与素材**：透明置顶窗口、鼠标穿透、多屏与缩放、空闲占用、通知点击回调实测；动画格式；自己的占位形象与形象包导入格式 | `apps/desktop`、`findings.md` | 要在 Windows 实机上跑 |
| P4-10 | 高 | 🧪 | **管理窗口界面改版**：统一样式变量与组件，重做对话页、会话切换、任务页；先出界面稿给你选 | `apps/desktop/static/style.css`、`apps/desktop/renderer/src/views/` | 2026-11-26 选定方案 A；`f5e90f4` 对话页三栏 + `chat.overview`，之后任务页列表 + 详情、Ctrl+K 快速切换；`scripts/p4/ui-preview.mjs` 浏览器预览截图（深浅色）。待你在 Electron 里实看；计划节点的竖线时间轴（界面稿里的样子）还没做 |
| P4-11 | 中 | 🧪 | **执行器里的模型选择**：角色选 Codex / Claude 时同时选模型，项目级也能单独设 | 两个适配器、角色设置、设置页 / 项目页 | 2026-11-26 你提出。迁移 023（角色、项目覆盖、Run 各加 model）；Claude 传 `--model`，Codex 在 `thread/start` / `thread/resume` 带 `model`，续用会话也换；模型属于执行器，换执行器时清空，项目覆盖整组覆盖；下拉候选：Claude 为 opus / sonnet / haiku 别名，Codex 来自 `model/list`，都可以手填。Run 详情显示模型。待真实 CLI 验证 Codex 续用时换模型 |
| P4-01 | 高 | 🧪 | **托盘与生命周期模式**（默认托盘常驻） | `apps/desktop/src/lifecycle.ts`、`tray.ts`、`main.ts`、设置页「运行方式」、`build/installer.nsh` | 2026-11-26 代码完成：三种模式、第一次关窗口提示、托盘图标按等你 / 在跑 / 空闲变化、`--background` 登录后只进托盘、卸载删登录项；免打扰和桌宠菜单项随 P4-09、P4-03 加。待 Windows 实测（开发版不写登录项） |
| P4-02 | 高 | 🧪 | **提醒投递与系统通知**：一个事项只打断一次，点开回到原对话 | `packages/application/src/delivery.ts`、`apps/desktop/src/notifications.ts` | 迁移 022 投递记录；桌面来源的问题、待确认计划、任务完成、阻塞各打断一次（同一子任务重复失败合并），窗口在前台不弹，锁屏只写概要，点开回原对话；外部来源的不另弹。待 Windows 实看通知；桌宠出口在 P4-04 |
| P4-09 | 高 | 🧪 | **免打扰与紧急例外** | `packages/domain/src/focus.ts`、MCP 桥、渠道命令 | 带例外 / 完全静音两档；托盘菜单、桌宠右键、页头状态、`/dnd 2h [项目]` `/dnd off`、协调助手 `set_focus`；期间不升级到单聊，例外里的阻塞打断一次（不在电脑前发单聊），到点或手动结束给摘要；中途延长不丢之前压住的事（迁移 025）。还没做：「这次静音」「这类以后不要提醒」、对话里的确认卡片（现在由协调助手转述） |
| P4-03 | 高 | 🧪 | **桌宠窗口**（默认开） | `apps/desktop/src/pet-window.ts`、`apps/desktop/renderer/src/pet/` | 透明无边框置顶、不进任务栏、出现时不抢焦点；透明处鼠标穿透；六种姿态（出问题 / 免打扰 / 等你 / 协调助手在想 / 在跑 / 空闲）用自己画的占位形象和 CSS 动画；拖动按显示器记位置，屏拔掉回主屏右下角；右键菜单（打开、免打扰、置顶、设置、隐藏），托盘加「显示桌宠」。`scripts/p4/pet-preview.mjs` 离线截图。透明窗口、穿透、多屏高 DPI 待 Windows 实测（P4-00） |
| P4-04 | 高 | 🧪 | **气泡与快速输入**、「你在忙什么」 | `apps/desktop/renderer/src/pet/` | 点桌宠开气泡：打断的事（带为什么现在提醒，锁屏不露正文）、出错原因、在问你的对话、待处理数、免打扰、最新回复，每行点开回原对话 / 任务，不放批准按钮；快速输入发到选中的会话，回复到了自动弹出；「你在忙什么」宿主直接答；没人碰自动收起，「晚点说」/ Esc 收起、事项保留；桌宠开着时打断走气泡、不弹系统通知 |
| P4-05 | 中 | 🧪 | **桌宠设置与可访问性** | 设置页、`apps/desktop/renderer/src/pet/` | 设置页「桌宠」：显示、大小、不透明度、总在最前、减少动画（跟随系统 / 一直减少）、形象，立即生效；Ctrl+Alt+Space 叫出输入框（桌宠关着时开对话页）；桌宠是按钮，回车开气泡、菜单键开菜单，姿态和气泡内容读屏可读；形象包导入（manifest + 各姿态图，复制到 userData，不收链接文件）。**还没做：全屏应用时自动隐藏**（Electron 没有现成接口，要 P4-00 在 Windows 上试） |
| P4-06 | 中 | 🧪 | **对外 MCP 接口正式版** | `apps/local-service/bridge`、`packages/application/src/external-mcp.ts` | 并入 `37617fa`（迁移 024）；`external-mcp.mjs` 放到 asar 外（asarUnpack）；设置页生成令牌后给出整段 Claude Desktop 配置（用 PalDock 自己的程序以 Node 模式运行，不用另装 Node），另有带占位的模板；可以只绑定一个会话；外部客户端发的消息记来源，对话页显示「来自 Claude Desktop」。待做：装好的版本里在 Claude Desktop 实测，定 `send_message` 的默认等待 |
| P4-07 | 中 | 🧪 | **渠道里切换会话**（群聊需指定项目） | `packages/application/src/channels` | `/sessions` 列出所有项目的会话（标当前、在等你回答、最近一条）；单聊 `/switch <编号>`，群聊 `/switch <项目名> [编号]`；`/switch` 显示当前；切换后默认项目跟着改，已连着别的聊天的会话不能抢；写审计 `channel.switch`；旧会话还有问题在等你时提醒。离线测试覆盖单聊；群聊待飞书实测 |
| P4-12 | 高 | 🧪 | **停止任务**：原对话说「结束这个任务」时宿主先识别（唯一就直接取消，多个只问一句），协调助手另有 `cancel_task`；先拦新派单和审批、撤销待批、再中断 Run；正在停止 / 已停止如实说；晚到的批准或协调回复不能让任务复活 | `application/src/stop-service.ts`、`run-supervisor.ts`（cancel、onApprovalRequest、forwardDecision）、`coordinator.ts`（intercept）、`contracts/src/mcp.ts`、`channels/notifier.ts` | 2026-11-27 代码完成：宿主处理掉的话不再唤醒协调助手（唤醒记为 done）；叫停后执行器再来要审批直接回 cancel、不记审批（审计 `deny:cancelled`）；宿主消息署名 PalDock，外部渠道照常转发。`tests/integration/p4-stop-task.test.ts` 覆盖「等审批 + 协调助手正忙」、两个任务问一句、`cancel_task`、意图识别 11 例。待 Windows 实机（真实执行器慢退出） |
| P4-13 | 高 | ⬜ | **执行器能力实验**（Windows 先，macOS 进测试包）：范围内顺畅执行、越界能否事前停住（哪一层拦、PalDock 是否拿到请求、收紧后要不要重启 Run）、任务级授权能复用能撤销；产出 Codex / Claude × Windows / macOS 能力表 | `scripts/p4/`、`findings.md` | 计划 §5 |
| P4-14 | 高 | 🔄 | **项目授权 + 任务授权记录**：只配置一次（默认当前项目 + 协调助手代批），升级保留较严格授权；记录是角色说明、启动参数、宿主审批、团队动态的统一依据；换执行器不改范围，差异派单前告诉你；角色说明按真实工作区模式生成；Claude 加载偏好和项目说明（权限类设置单独验证），外部 MCP 按项目开、默认关 | `contracts`、`storage-sqlite`、`application`、两个适配器、项目页 | 2026-11-27 第一部分完成：迁移 026（`project_grants` 升级来的项目写成「我来批 + 联网问我」、`run_grants`、`grant_exceptions`）；`domain/src/task-grant.ts`（范围、例外指纹、一句话规则、执行器差异）；工作 Run 开始时存授权快照并在提示词开头给「工作方式」（共享工作区验证未提交改动、独立 worktree 验证提交）；项目页「授权」一节，角色表去掉审批列、显示执行器差异；计划卡片在确认前显示差异。还没做：Claude 加载你的偏好（等 P4-13 实测权限类设置）、外部 MCP 真正注入执行器、宿主按授权放行（P4-15） |
| P4-15 | 高 | 🔄 | **任务代批**：符合记录的宿主直接放行；要判断的走独立协调回合，发起的 Run 不能自批；范围指纹；「仅此一次 / 本任务内同范围」；审批第一屏讲目的、原因、区别、影响 | `run-supervisor.ts`、`approval-conversation.ts`、审批卡、渠道卡片 | 2026-11-27 主体完成：迁移 027（会话分 chat / delegate 两条道，审批记 `grant_op`、`fingerprint`、`purpose`）；工作 Run 的审批按任务授权走（`RunSupervisor.routeByGrant`）：只读盘点已登记工作树直接放行，可代批的交项目的代批席位（每次新开一轮，主对话忙也不排队，这一轮没决定就交回你），推送 / 合并 / 首次沙箱外运行问你；「本任务内同范围都允许」记成任务例外（目标、产物哈希、目录、网络、上传一致才复用，任务结束即失效），复用时记一条「由 PalDock 放行」；桌面审批卡第一屏是说明，命令和路径收进详情。离线用例 `tests/integration/p4-task-grant.test.ts`。还没做：对话里用文字选「本任务内」、外部渠道卡片的第三个按钮 |
| P4-16 | 中 | 🔄 | **团队动态**：真实事件时间线（负责 / 等谁 / 下一步）、带请求编号的 `ask_coordinator` / `reply_to_agent`、主对话点一下定位、diff / 输出 / 产物 / 完整交接 | `application`、`renderer/views/task-detail.ts` | 2026-11-27 主体完成：任务详情顶部「团队动态」（`application/src/team-timeline.ts`），从真实的派单、审批、宿主放行记录、交付、审阅和停止拼出「谁 → 谁：做了什么」，带审批编号；每个节点写谁负责、在等谁、下一步；协调助手代批时的一句话依据存进审批（`decision_note`）；对话里的审批问题有「在任务记录里看」，打开任务详情并定位到那张审批卡。还没做：助手之间请示的独立队列（现在代批席位已不被主对话占住，工作区队列另做） |
| P4-17 | 中 | ⬜ | **工作树清理宿主操作**：只读扫描四类、唯一未提交源码只问一次、执行前变化只暂停那一项、不新建工作树 | `application/src/git-ops.ts`、项目页 | 计划 §4.8 |
| P4-18 | 高 | 🧪 | **贪吃蛇验收**：四条用例，Codex、Claude 各列请求数 / 自动处理 / 协调判断 / 问你次数、结果、耗时、用量 | `tests/live/p4-snake-acceptance.live.test.ts`、`findings.md` | 计划 §7；并入 P4-08。2026-11-27 Windows 实测两轮：Codex 4/4 过；Claude 盘点、清理两项因只读写法（`"--status"` 输出、bash 循环）没认出来多问了你，见 [差距清单](../team-delegation/octop-p4-gap.md) |
| P4-21 | 高 | 🧪 | **停止补强**（Willem 2026-11-27 定，排第一）：停止意图先持久化（迁移 029：`tasks.stop_requested_at/by`），之后禁止新派工、新版计划、确认、请示、唤醒，旧审批不生效、迟到的交付记为取消；叫停时还活着的 Run 记「等核实」（`runs.exit_state = pending`），进程树确认退出才记 exited 并说「已停止」，等不到、杀不掉记 unverified 并说「停止已请求，退出状态待核实」；看门狗兜底；重启后不续做，按 PID 核实；飞书 / Telegram 在答复待答问题、当成返工指令之前先识别停止；`/cancel` 和桌面按钮走同一个操作；收尾清单逐项列出节点和撤销的审批；任务详情显示停止状态 | `stop-service.ts`、`run-supervisor.ts`、`recovery-service.ts`、`task-service.ts`、`channels/remote-commands.ts`、`renderer/views/task-detail.ts` | 2026-11-27 代码完成，离线用例 `tests/integration/p4-stop-durable.test.ts`（开发等批 + 测试排队、进程退不掉、看门狗、重启时进程还在 / 已不在）与 `p3-external.test.ts`（飞书单聊有待答问题时叫停）。**限制**：Windows 上没有 Job Object，已脱离父进程的孙进程不在 taskkill /T 的范围里，PalDock 核实的是执行器进程树。待实机：桌面、飞书各一次，其中一次在叫停后、进程退出前重启 |
| P4-19 | 高 | 🧪 | **团队链路可见**：派工行来自真实派工记录（关联节点和 Run）、消息带说话人、交付和验收结论交给协调助手判断要不要告诉你（普通交接只留在任务详情）、审批存执行器自述和转交原因、修依据错位、外部卡片补「为什么」和依据、团队动态补漏行 | `team-timeline.ts`、`coordinator.ts`、`cards.ts`、`approval-conversation.ts`、迁移 030 | [差距清单](../team-delegation/octop-p4-gap.md) §1；顺序第 2。2026-11-27 代码完成：<br>- 迁移 030：`dispatches`（每次派工一条：谁派、派给哪个角色、说明原文，Run 起来按派工编号补 Run ID）、`approvals.reason / route_reason / routed_at`、`messages.speaker`；<br>- 团队动态派工行只读派工记录（老任务没有时按计划推断并注明），新增「转交」（协调助手 → 你及原因）和「验收」（节点通过）两类，拦下的请求、非日常放行逐条列；决定依据只记协调助手的，你批的不再借用它「拿不准」的话；单子任务也有团队动态；<br>- 节点通过验收、被退回重做时唤醒协调助手（进度唤醒：回复不进主对话，要说时它调 notify_user，不计入每日唤醒上限）；整个任务收工照常说一句（当前工作区方式也说）；<br>- 飞书 / Telegram 审批卡带「为什么」（PalDock 的说明、执行器的原话、协调助手转给你的原因），已处理卡写协调助手代批的依据；对话里的审批问题也带上，执行器原话压成一行加引号；桌面审批卡显示谁决定的。<br>离线用例 `p4-task-grant.test.ts`「团队链路可见」3 条。**没做**：真实执行器下协调助手对进度唤醒的判断（随 P4-08 一日验收看）。<br>2026-11-27 补「请示转给你」（迁移 032）：代批席位拿不准、要你拿主意的请示，`answer_request` 带 `toUser`，PalDock 在发起任务的对话里问一个带编号的问题，你的答复直接交回发问的助手，不经协调助手；团队动态写「协调助手 → 你：转给你决定请示」和「你 → 测试助手：回复」。用例 `p4-task-grant.test.ts`「请示转给你」 |
| P4-20 | 高 | 🧪 | **同一份代码**：Run 卡显示仓库 / 分支 / HEAD / 目录，测试拿到上游改动文件清单，项目外写入分「已观察到具体路径」和「当前执行器无法核实」；验收要求测试结论依赖那次修改（改前失败、改后通过） | `run-supervisor.ts`、`prompts.ts`、`task-service.ts`、`team-timeline.ts`、`git.ts`、`task-detail.ts`、`plan-view.ts`、迁移 031 | [差距清单](../team-delegation/octop-p4-gap.md) §2；顺序第 3。2026-11-27 代码完成：<br>- 每次执行写明「在哪干活」：工作方式 · 目录 · 分支 · 开工时 HEAD（授权记录 + 开工快照）；<br>- 迁移 031 `run_results.outside_writes`：PalDock 观察到的写到工作目录以外的路径（批准过的文件工具写入、执行器报告的写入）写进交付；执行器能力表里事前挡不住的（如 Windows 上的 Claude），任务详情和团队动态明说「脚本内部的写入无法核实」，不说「没有写到别处」；<br>- 测试助手拿到上游这次改了哪些文件（改动统计不再截断长路径，重命名取新路径），验证说明写明开工前用户已有的改动不是上游的交付。<br>离线用例 `p4-task-grant.test.ts`「同一份代码」（Codex 改不提交 → Claude 测，检查命令改前失败、改后通过；写到项目旁边的路径出现在交付里；HEAD、暂存区和用户的 notes.md 不变）、`p4-stat-files.test.ts`。**没做**：结束时扫描其他已登记工作树的新改动来发现脚本写入（那些改动也可能是你或并行节点写的，记成「这次写到了」会是假证据）。待实机：真实 Codex 开发 → Claude 测试；写到 `../sibling` 的变体 |
| P4-22 | 高 | 🧪 | **桌宠互动**（Willem 2026-11-30 定，做 [Coopanion 考察](coopanion-pet-study.md) §4 的高、中优先级）：身体上方的状态气泡（在等你几件事、谁在做哪个任务、在等谁，全来自团队动态，不调模型）；任务完成欢呼、失败担心、要你决定举手、叫停停下；戳、连戳会晕、摸头开心、拎起来晃、甩出去碰边会晕；眨眼、眼睛跟鼠标、伸懒腰、空闲 3 分钟打盹 10 分钟睡着；空闲时左右走动（移动的是桌宠这个小窗口，不铺全屏透明层）；悬停出现说话 / 免打扰 / 穿透 / 隐藏；气泡打字机、× 关闭、停留按字数；三种合成音效（默认关）；本次运行的鼠标穿透；别的程序全屏时变淡或隐藏（Windows）；锁屏睡着；渲染进程崩溃自动重建；形象包可给动作配图 | `renderer/src/pet/{main,status,reactions,gesture,idle,sound}.ts`、`static/pet.{html,css}`、`src/pet.ts`、`pet-window.ts`、`fullscreen-watch.ts`、`avatar.ts`、设置页 | 计划 [plan-p4-22-pet-interaction.md](plan-p4-22-pet-interaction.md)。2026-11-30 代码完成（e11d24d），同日按设备验收意见修一轮（自动隐藏任务栏误判全屏、甩出被打断卡住、混合缩放、崩溃后静默消失等，见提交说明），单测（状态气泡、动作队列、手势、空闲判断、甩出 / 走动、全屏判断、形象包动作图）和浏览器预览截图；**待实机**：走动和甩出在多屏 / 150% 缩放下的边界、全屏变淡（游戏、视频、PPT 放映）、鼠标穿透、锁屏睡着 |
| P4-08 | 中 | ⬜ | **一日验收与收尾**、0.4.0 | `tests/live`、`findings.md`、`checklist.md` | 排在 P4-21 → P4-19 → P4-20 之后 |

规划依据：Codex 整理的 [个人助理规划交接](assistant-roadmap.md)（2026-11-26）。
