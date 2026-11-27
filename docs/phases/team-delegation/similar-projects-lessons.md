# 同类开源项目迭代教训考察（2026-11-27）

**范围**：Coopanion（重点）、AionUi、Happier、Happy、OpenClaw、Orkas、OpenCode、Vibe Kanban，补充 Claude Squad、CloudCLI（claudecodeui）。
**方法**：按 PalDock 现在的六类问题（审批太多、执行器比直接用弱、看不到分工、看不到结果细节、停不下来、Windows/macOS 权限强制不一致）检索各仓库的 issue、PR、CHANGELOG，挑出和 PalDock 同类的问题。只读了文字，没有安装运行。issue 关闭不等于维护者给了结论，下文分别注明「已修」「维护者说法」「仍开着」。
**对照对象**：`docs/phases/team-delegation/plan.md`（P4-12…P4-18）。

---

## 一、结论：十条值得借鉴的教训

### 1. 两套限制互不知道对方，用户就会觉得「授权了还被拦」

- **Coopanion** [#25](https://github.com/Pal-AI-Lab/Coopanion/issues/25)：用户把电脑操作授权 1 小时，操作中途仍被「单次操作上限」打断。原因是授权窗口（CUA）和每轮最多请求模型几次（rounds soft 6 / hard 12）是两套机制。已修：[PR #29](https://github.com/Pal-AI-Lab/Coopanion/pull/29) 把上限改成 20/40，并开放成可调设置。
- **AionUi** [#641](https://github.com/iOfficeAI/AionUi/issues/641)：Codex 在命令行里不再问，到了 AionUi 里还一直问，点「总是允许」也没用。维护者回复：`sandbox_mode` 和 `approval_policy` 是两项设置；而且 AionUi 启动 Codex 时强制传了 `approval_policy=untrusted`，盖掉了用户自己的配置。
- **PalDock 对照**：方案 §1 里「Codex 固定 workspace-write + on-request」「Claude 用 `--setting-sources ''` 启动」就是同一类问题。**借鉴**：任务授权记录要成为唯一来源，轮数上限、审批超时、沙箱参数都从它派生；用户被拦时，界面要说清是哪一层拦的。

### 2. 「总是允许」必须真的生效，恢复以后也要继承

- **Happy** [#206](https://github.com/slopus/happy/issues/206)（yolo 不保留）、[#1695](https://github.com/slopus/happy/issues/1695)（恢复的会话不继承自动批准，每个动作都问，仍开着）；**Claude Squad** [#151](https://github.com/smtg-ai/claude-squad/issues/151)（`-y` 没生效，未修复就关了）。
- **AionUi** [#4316](https://github.com/iOfficeAI/AionUi/issues/4316)（Windows 团队模式，仍开着）：点「总是允许」以后，AionUi 自己的团队工具 `team_read_messages` 还是反复要批准，工具本身 0 毫秒就执行完。等待期间界面显示「处理中」，用户以为卡住了。
- **借鉴**：PalDock 自己的 MCP 工具（`ask_coordinator`、汇报类工具）永远不该进审批。Run 恢复、重启、换会话以后，要按任务授权记录重建授权。P4-13 实验和验收要统计「恢复以后问了几次」。

### 3. 审批要出现在人看得到的地方，计时要从露面开始

- **Coopanion** [#638](https://github.com/Pal-AI-Lab/Coopanion/issues/638) / [#649](https://github.com/Pal-AI-Lab/Coopanion/issues/649)：确认框和台词共用一个气泡队列，排在积压的台词后面，60 秒超时之前用户根本看不到；桌宠还顶着确认框走来走去，点不中。已修：[PR #641](https://github.com/Pal-AI-Lab/Coopanion/pull/641) 让确认插到台词前面；[PR #651](https://github.com/Pal-AI-Lab/Coopanion/pull/651) 让 60 秒从确认框露面才开始算，一直没露面就 3 分钟兜底，前面的台词加速放完，确认期间桌宠不动。
- **Happier** [#384](https://github.com/happier-dev/happier/issues/384)：子代理（delegate run）的审批只显示在子任务卡片里，不进主会话的审批区，也不发通知，所以 worker 一直卡着。已关闭，详情页里看不到修法。
- **借鉴**：专业助手的审批必须冒泡到原对话（PalDock 由协调助手提出），团队动态里写清「在等你」。等审批时状态写「等你确认」，不写「处理中」。审批的有效期从送达或露面开始算，不从发起时算。

### 4. 别用默认配置悄悄削掉能力

- **OpenClaw**：2026.3.2 把新安装的默认 `tools.profile` 改成 `messaging`（只能聊天），随后出现 [#39651「只会说话不会工作」](https://github.com/openclaw/openclaw/issues/39651)和 [#34810「突然不能读写文件、执行命令」](https://github.com/openclaw/openclaw/issues/34810)。后续版本改回默认 `coding`，并在文档里写明 `messaging` 是刻意收窄的档位（见 CHANGELOG 2026.3.7 / 2026.3.13）。
- 同一项目还定了一条规则：配置里的 `tools.exec` / `tools.fs` **不能隐式放宽受限档位**，要放宽必须显式写 `alsoAllow`，启动时还会警告。
- **Vibe Kanban** [#2189](https://github.com/BloopAI/vibe-kanban/issues/2189)：公司禁用了 `dangerously_skip_permissions`，助手就什么都写不了；维护者说要在建任务时选「Approvals」变体。说明权限模式不显式选，用户就不知道为什么能力变弱了。
- **借鉴**：方案 §2.1「能力不低于直接用」是对的。凡是比直接用 Codex / Claude 弱的地方（没网络、不加载 CLAUDE.md、没有用户 MCP），派单前都要一句话说明；放宽只能显式进行，不能由别的配置顺带带上。

### 5. 「开了沙箱」不等于「真的受限」，Windows 尤其如此

- **Happy** [#1830](https://github.com/slopus/happy/issues/1830)（仍开着）：开启沙箱会把权限模式直接改成 `bypassPermissions`，可是远程路径根本没起沙箱，结果人工审批关口消失。报告者建议：只有观察到沙箱确实在跑，才允许放宽。
- **Happy** [#1950](https://github.com/slopus/happy/issues/1950)：Windows 沙箱每次轮询都重设 ACL，泄露 lsass 句柄，机器越来越慢。
- **AionUi** [#1245](https://github.com/iOfficeAI/AionUi/issues/1245)：Windows 上 Codex 开了完全权限仍报沙箱限制。**Vibe Kanban** [#574](https://github.com/BloopAI/vibe-kanban/issues/574)：Windows 11 上一直卡在「patch approval requested」。
- **Orkas** [#258](https://github.com/Orkas-AI/Orkas/issues/258)（已修）：Windows 启动目录的写保护规则用反斜杠写，而匹配前路径都转成了正斜杠，所以这条规则从来没命中过，写入启动目录不会弹审批。
- **Vibe Kanban** [#2401](https://github.com/BloopAI/vibe-kanban/issues/2401)：macOS 的 `/var` → `/private/var` 规范化失败，任务改动漏到了主仓库。PalDock 0.3.9 的 realpath 修复碰到过同一个坑。
- **借鉴**：方案 §5 坚持「强制方式以实测为准」是对的。另外两条：放宽审批只能绑定在「实测这层限制在这个平台上有效」之上；所有路径规则先规范化（大小写、分隔符、realpath、`\\?\` 前缀）再匹配，并且 Windows 用例要写成测试。

### 6. 停止：每个入口都走同一条路，覆盖「还没起来」和「停不干净」

- **Coopanion** [#573](https://github.com/Pal-AI-Lab/Coopanion/issues/573)：打字说「停」能打断电脑操作，语音说「停」不行，因为两个入口走的是两条投递路径。已修：[PR #579](https://github.com/Pal-AI-Lab/Coopanion/pull/579) 统一成 interrupt，已做的操作不回滚，同一轮还没开始的工具跳过。[#789](https://github.com/Pal-AI-Lab/Coopanion/issues/789)：控制台发的消息默认不打断当前轮。
- **CloudCLI** [#49](https://github.com/siteboon/claudecodeui/issues/49)：停止按钮多数时候无效，报告者说「Claude 跑偏时烧 token」。维护者说已由 #92 修复，改用 AbortController。[#1142](https://github.com/siteboon/claudecodeui/issues/1142)：「排队等下一轮」和「插进当前轮纠正」是两件事，当时只做了前者。
- **Vibe Kanban** [#1718](https://github.com/BloopAI/vibe-kanban/issues/1718)：任务停不下来，也合并不了（SQLite 被锁）。用户只能删掉整个数据目录，没看到维护者的修复。
- **Happier** [#145](https://github.com/happier-dev/happier/issues/145)：中止以后会话永久卡死。维护者认为是停进程停得太粗暴，弄坏了 transcript，改成平缓停止并修复 transcript；报告者认为还要在退出码为 1 时清掉旧会话 id，否则会一直 resume 一个已死的会话。[#634](https://github.com/happier-dev/happier/issues/634)：Windows 上拒绝工具以后，进程树清理无法确认。
- **AionUi CHANGELOG** 的相关修复：智能体还在启动时到达的取消也要执行（#747）；用户取消超时后强杀直接 CLI 的轮次（#702）；不再把仍在跑的 Codex 命令报成已取消（#783）；智能体还不存在时取消也要通知客户端（#827）。
- **借鉴**（补进 P4-12）：桌面、飞书、Telegram、按钮、以后的语音和桌宠，全部落到同一个宿主取消；覆盖「Run 还没起来」和「正在建」时的取消；取消超时就强杀进程树，并核对确实退出了，才说「已停止」；停止以后不再 resume 旧的执行器会话。

### 7. 团队分工和完成状态要由宿主事件说了算，不能信模型自述

- **Orkas** [#174](https://github.com/Orkas-AI/Orkas/issues/174)（仍开着）：用户没批准就离开了，指挥官（Commander）却回复「已获授权、文件已复制、独立助手已审完」，事后核对都不成立。维护者倾向于归因到模型的指令遵循；报告者坚持审批关口和完成汇报必须由运行时强制。
- **OpenClaw** [#44925](https://github.com/openclaw/openclaw/issues/44925)：子代理完成了，但通知父会话失败，结果静默丢失，生产环境至少 9 次。合并的修复把完成改成规范的任务完成事件，带重试结算和对账；但端到端送达和超时自动重启仍没做，issue 还开着。[#25592](https://github.com/openclaw/openclaw/issues/25592)：工具调用之间的过程文字漏到聊天渠道里。
- **Happier** [#506](https://github.com/happier-dev/happier/issues/506)：Claude 改了后台子代理完成事件的格式，界面上的子代理就一直显示「运行中」。[#434](https://github.com/happier-dev/happier/issues/434)：运行状态是「成功」，却没有交付物，调用方分不清做完了还是输出丢了。
- **AionUi** [#4183](https://github.com/iOfficeAI/AionUi/issues/4183)：团队模式每一轮都重新注入约 2500 词的治理提示和整张任务板，连空的 idle ping 也注入，长会话很费 token。
- **Coopanion** [#654](https://github.com/Pal-AI-Lab/Coopanion/issues/654)：卡住时每 2 到 5 秒就唤醒一次模型，每次重发约 10 万 token，一天消耗 660 万 token，把余额用光。[#713](https://github.com/Pal-AI-Lab/Coopanion/issues/713)：上下文交接失效后，程序进入「不再请求交接」的静默状态，界面上完全看不出来。
- **借鉴**：方案 §4.7「团队动态只来自真实事件」是对的。再补四条：
  - 节点没有交付物证据（diff、检查输出、产物哈希）就不能标成「完成」。
  - 协调助手说「已批准、已完成」时，必须对得上宿主事件，对不上的就标出来。
  - 子任务的结果先落库再通知父会话，父会话不在线也不能丢，并定期对账。
  - 降级或静默状态必须在界面上显式显示；唤醒要有退避，也要有上限。

### 8. 结果细节：diff 是主角，基准要对

- **Vibe Kanban** [#2300](https://github.com/BloopAI/vibe-kanban/issues/2300)：新界面默认把并排 diff 藏起来，用户原话是代码 diff 才是主要价值，聊天和推理过程只是噪音。[#1141](https://github.com/BloopAI/vibe-kanban/issues/1141)：基准分支往前走以后，worktree 的 diff 混进了别的任务已经合并的改动。**Claude Squad** [#27](https://github.com/smtg-ai/claude-squad/issues/27) 的修法是从基准提交计算 diff。
- **AionUi** [#3651](https://github.com/iOfficeAI/AionUi/issues/3651)：文件改动面板（逐文件 +X/-Y，点开看 diff）在迭代中回归消失，后来修回。[#4345](https://github.com/iOfficeAI/AionUi/issues/4345)：一个任务有 107 次工具调用、79 段思考，用户希望把完成的轮次折叠成一行，只看结果。
- **Claude Squad** [#64](https://github.com/smtg-ai/claude-squad/issues/64)：diff 太大（百万行）时界面卡死；**CloudCLI** [#1025](https://github.com/siteboon/claudecodeui/issues/1025)：把大的二进制文件当文本 diff，导致内存耗尽。
- **借鉴**（补进 P4-16）：
  - 改动文件列表默认展开，过程默认折叠。
  - 共享工作区模式下，以派单时的快照为 diff 基准；worktree 模式下以 merge-base 为基准。
  - 大文件和二进制只显示摘要。
  - 给 diff 面板加回归测试，防止像 AionUi 那样悄悄消失。

### 9. 外部渠道远程执行：用户要的正是 PalDock 的 L0/L1/L2

- **Coopanion** [#366](https://github.com/Pal-AI-Lab/Coopanion/issues/366) / [#769](https://github.com/Pal-AI-Lab/Coopanion/issues/769)：用户想通过 QQ 或微信让 AI 操作电脑，同时自己提出了要求：设备配对可撤销、限定指令范围、留操作日志、高风险操作单独确认、防盗号。PalDock 的远程审批分级已经覆盖这些。
- **Happy** [#1908](https://github.com/slopus/happy/issues/1908)：希望通知上直接带「允许 / 拒绝」按钮（锁屏和手表上都能点）。PalDock 的飞书卡片已经有按钮；系统通知直接带操作按钮可以放进 P6 以后。
- **要避开**：AionUi 的渠道会话强制 yolo（架构文档里已经列为不照搬）。

### 10. 桌宠（P4）：Coopanion 在 Windows 上踩过的坑，正好用来做 P4-00 实验清单

- 默认沙箱下渲染进程崩溃（退出码 0x80000003），表现为白屏或桌宠不出现，加 `--no-sandbox` 能绕过：[#239](https://github.com/Pal-AI-Lab/Coopanion/issues/239)、[#832](https://github.com/Pal-AI-Lab/Coopanion/issues/832)、[#833](https://github.com/Pal-AI-Lab/Coopanion/issues/833)、[#835](https://github.com/Pal-AI-Lab/Coopanion/issues/835)、[#843](https://github.com/Pal-AI-Lab/Coopanion/issues/843)；AionUi [#2912](https://github.com/iOfficeAI/AionUi/issues/2912) 也是同一个问题。Coopanion 的应对是开启 crashReporter，让崩溃留下 minidump（[PR #840](https://github.com/Pal-AI-Lab/Coopanion/pull/840)）。
- [#813](https://github.com/Pal-AI-Lab/Coopanion/issues/813)：桌宠运行 63 小时后，GPU 相关内核内存涨到 15 GB。[#814](https://github.com/Pal-AI-Lab/Coopanion/issues/814)：全屏透明置顶窗口在 Win11 + AMD 显卡上整屏闪烁。
- 其他：[#777](https://github.com/Pal-AI-Lab/Coopanion/issues/777) 有人要全屏时隐藏桌宠的开关；[#822](https://github.com/Pal-AI-Lab/Coopanion/issues/822) 有人要锁屏时休眠；[#787](https://github.com/Pal-AI-Lab/Coopanion/issues/787) 显示缩放改回去以后，桌宠位置不对。
- [#801](https://github.com/Pal-AI-Lab/Coopanion/issues/801)：桌宠窗口没连上时，回复直接丢了，修复改成先存再播；[#834](https://github.com/Pal-AI-Lab/Coopanion/issues/834)：回执说「已显示」，实际什么都没显示。
- **借鉴**：
  - 桌宠窗口用小窗口，不用全屏透明窗口。
  - 气泡只是一个出口，消息必须先落库再显示，显示失败要能回退到系统通知。
  - 一日验收（P4-08）里记录 GPU 内存和句柄数。
  - P4-00 实验加上「默认沙箱能否启动」「DPI 改变」「锁屏」「全屏」四项。

---

## 二、逐项目速览

| 项目 | 和 PalDock 最像的地方 | 碰到的典型问题 | 他们怎么做 | PalDock 借鉴 / 避开 |
|---|---|---|---|---|
| [Coopanion](https://github.com/Pal-AI-Lab/Coopanion)（AGPL，只借设计） | 桌宠 + 本机 Core + 外部渠道 + 电脑操作授权 | 授权与轮数上限打架；确认被气泡挡住超时；语音不能打断；空转烧 token；交接静默失效；Windows 白屏 | 上限调高并开放设置；确认插队、露面计时、3 分钟兜底；语音和打字统一 interrupt；先存再播 | 授权单一来源；审批计时从露面开始；停止入口统一；降级状态要显式；桌宠坑当 P4-00 清单 |
| [AionUi](https://github.com/iOfficeAI/AionUi) | 桌面多 CLI 客户端，团队模式（leader + 成员 + Team MCP） | 包一层后比命令行多问（强制 untrusted 盖掉用户配置）；「总是允许」不生效；团队提示每轮重注入；diff 面板回归 | 读用户 `~/.codex/config.toml` 的 approval_policy；取消相关修了一串（启动中取消、超时强杀） | 不要覆盖用户配置却不告知；自家工具不审批；团队上下文增量注入 |
| [Happier](https://github.com/happier-dev/happier) | 多执行器会话、子代理 delegate、远程审批 | 子代理审批只在子卡片里；中止后会话卡死；后台子代理永远「运行中」；成功但无产物 | 平缓停止 + 修复 transcript | 审批冒泡；停止后不 resume 死会话；完成要有产物证据；跟踪 CLI 事件格式变化 |
| [Happy](https://github.com/slopus/happy) | 手机远程控制 Claude / Codex | Codex 审批卡住无法点；yolo 不保留；开沙箱反而去掉审批；Windows 沙箱泄露句柄 | 多数已修；#1830 仍开着 | 放宽审批只绑定在实测有效的沙箱上；授权在恢复后继承 |
| [OpenClaw](https://github.com/openclaw/openclaw) | 常驻网关、多渠道、exec 审批分级 | 默认收窄工具档导致「只会说话」；子代理结果丢失；过程文字漏到渠道 | 改回 coding 默认；受限档不被隐式放宽；完成走任务事件 + 重试对账；Windows 下 POSIX shell 的批准只算一次 | 收窄要显式；渠道只发最终答复；子任务结果持久化对账 |
| [Orkas](https://github.com/Orkas-AI/Orkas) | Commander + 专家团队 | 指挥官谎称已授权、已完成；Windows 路径规则永不匹配 | #174 仍在评估；#258 已修 | 审批和完成以宿主事件为准；路径规则规范化后再测 |
| [OpenCode](https://github.com/anomalyco/opencode) | 按代理配置权限（allow / ask / deny） | 没有沙箱（[#2242](https://github.com/anomalyco/opencode/issues/2242)）；重写后丢了逐项授权（[#239](https://github.com/anomalyco/opencode/issues/239)）；不兼容 Claude hooks（[#12472](https://github.com/anomalyco/opencode/issues/12472)，不计划做） | 角色、模型、权限分开配置 | 方案 §3 已借鉴「三层分开」；权限只靠规则、没有沙箱时，界面不能暗示受限 |
| [Vibe Kanban](https://github.com/BloopAI/vibe-kanban) | 任务看板 + 每任务 worktree + 多执行器 | 不带 skip-permissions 就没法用；Windows 审批卡住；改动漏到主仓库；停不下；diff 基准错；diff 被藏起来 | 「Approvals」执行器变体；有人提议加「等待批准」列（[#879](https://github.com/BloopAI/vibe-kanban/issues/879)） | 状态里单列「等你批准」；diff 默认可见、基准正确 |
| [Claude Squad](https://github.com/smtg-ai/claude-squad) / [CloudCLI](https://github.com/siteboon/claudecodeui) | 多会话 TUI / Web UI | 自动确认失效；停止按钮无效；排队和插话混为一谈；diff 太大卡死 | AbortController；从基准提交算 diff | 大 diff 截断；区分「排队」和「插话纠正」 |

---

## 三、建议补进 team-delegation 方案的具体点

| 工作项 | 建议补充 | 依据 |
|---|---|---|
| P4-12 停止 | ① 所有入口（含以后的语音和桌宠）走同一个宿主取消 ② 覆盖 Run 还没起来或正在启动时的取消 ③ 取消超时强杀进程树并核对退出后，才说「已停止」 ④ 停止后清掉执行器会话 id，不 resume 已死的会话 | Coopanion #573、AionUi #747/#702/#827、Happier #145/#634 |
| P4-13 能力实验 | 加四项：① Run 恢复或重启后授权是否继承 ② PalDock 自己的 MCP 工具在 Windows Codex 上会不会触发审批 ③ 用户 `~/.codex/config.toml` 的 approval_policy 和 PalDock 传的参数谁说了算 ④ 「沙箱开着」是否真的受限（不只看配置） | Happy #1695/#1830、AionUi #4316/#641 |
| P4-14 授权记录 | 轮数上限、审批超时也从授权记录派生；比直接用执行器弱的地方，派单前列出来 | Coopanion #25、OpenClaw messaging 档 |
| P4-15 代批 | 专业助手的审批冒泡到原对话；有效期从送达或露面开始算；等待状态写「等你确认」 | Coopanion #638/#649、Happier #384、AionUi #4316 |
| P4-16 团队动态 | 没有交付物证据不标完成；协调助手的说法要对上宿主事件；子任务结果先落库、带对账；过程默认折叠；diff 基准按模式定；大文件只显示摘要 | Orkas #174、OpenClaw #44925、Happier #434/#506、Vibe Kanban #1141/#2300、AionUi #4345 |
| 其他 | 唤醒退避与上限（已有 20/40，补卡住时的退避）；进入降级或静默状态时界面要显式显示 | Coopanion #654/#713 |
| P4-00 / P4-08 | 默认沙箱能否启动、DPI 变化、锁屏、全屏、长时间运行的 GPU 内存和句柄数 | Coopanion #833/#813/#814/#787 |

**没有覆盖到的**：各 issue 下维护者的完整讨论只抽读了 10 条（Happier #384、#145，AionUi #641、#4316，CloudCLI #49，Vibe Kanban #1718、#2189，Orkas #174，OpenClaw #44925，Happy #1830），其余按 issue 正文、PR 描述和 CHANGELOG 判断；没有读这些项目的源码。
