# P4 桌面入口与打扰规则

| 项 | 内容 |
|---|---|
| 所属 | 一期 |
| 状态 | 进行中（2026-11-26 Willem 批准开工） |
| 时间 | 2026-11-26 起 |
| 分支 | `claude/p4-desktop-pet`（从 P3 `67c5030` 新建） |
| 负责人 | Claude 实施，Willem 审批与实机 |

**目标**：管理窗口界面改版（对话、会话切换、任务页，最先做）、托盘与生命周期、提醒投递与免打扰、桌宠与气泡、可访问性；对外 MCP 接口正式版、渠道里切换会话。一件事只走一条投递路径，只打断你一次并说明原因；点通知或气泡回到发起的对话。

**退出条件（一日验收）**：用装好的 0.4.0 走一个真实工作日：开两小时免打扰并点名例外项目 A，普通审批留在原对话、任务完成不弹窗、飞书发起的任务只在飞书更新；A 的阻塞只打断一次并写明原因；中途重启后结束时间不变、旧通知不重弹；结束时收到一份摘要；平时同一事项不会从通知、气泡、飞书各来一遍；外部 MCP 和 `/switch` 可用；杀掉桌宠不影响任务。完整步骤见 [plan.md](plan.md)「退出条件：一日验收」。

**已知待办**：
- 桌宠素材与授权（P0-06 遗留）。
- 对外 MCP 接口转为正式功能（2026-11-26 定）：试验在 `claude/external-mcp-spike` 的 `37617fa`，结论见 [P3 实测记录](../p3-multi-assistant/findings.md)「对外 MCP 接口试验」；要补 asar 外打包、消息标明「来自外部客户端」、可选「令牌只绑定一个会话」。
- 飞书 / Telegram 里用 `/sessions` 列出会话、`/switch` 把单聊切到任意一个会话（2026-11-26 定）。

## 工作项

计划见 [plan.md](plan.md)（v2.4，待定点已全部定下）。顺序：P4-00 → P4-10 → P4-01 → P4-02 → P4-09 → P4-11 → P4-03 → P4-04 → P4-05 → P4-06 → P4-07 → P4-08。

| ID | 优先 | 状态 | 要点 | 落点 | 备注 |
|---|---|---|---|---|---|
| P4-00 | 高 | ⬜ | **前置实验与素材**：透明置顶窗口、鼠标穿透、多屏与缩放、空闲占用、通知点击回调实测；动画格式；自己的占位形象与形象包导入格式 | `apps/desktop`、`findings.md` | 要在 Windows 实机上跑 |
| P4-10 | 高 | 🧪 | **管理窗口界面改版**：统一样式变量与组件，重做对话页、会话切换、任务页；先出界面稿给你选 | `apps/desktop/static/style.css`、`apps/desktop/renderer/src/views/` | 2026-11-26 选定方案 A；`f5e90f4` 对话页三栏 + `chat.overview`，之后任务页列表 + 详情、Ctrl+K 快速切换；`scripts/p4/ui-preview.mjs` 浏览器预览截图（深浅色）。待你在 Electron 里实看；计划节点的竖线时间轴（界面稿里的样子）还没做 |
| P4-11 | 中 | 🧪 | **执行器里的模型选择**：角色选 Codex / Claude 时同时选模型，项目级也能单独设 | 两个适配器、角色设置、设置页 / 项目页 | 2026-11-26 你提出。迁移 021（角色、项目覆盖、Run 各加 model）；Claude 传 `--model`，Codex 在 `thread/start` / `thread/resume` 带 `model`，续用会话也换；模型属于执行器，换执行器时清空，项目覆盖整组覆盖；下拉候选：Claude 为 opus / sonnet / haiku 别名，Codex 来自 `model/list`，都可以手填。Run 详情显示模型。待真实 CLI 验证 Codex 续用时换模型 |
| P4-01 | 高 | 🧪 | **托盘与生命周期模式**（默认托盘常驻） | `apps/desktop/src/lifecycle.ts`、`tray.ts`、`main.ts`、设置页「运行方式」、`build/installer.nsh` | 2026-11-26 代码完成：三种模式、第一次关窗口提示、托盘图标按等你 / 在跑 / 空闲变化、`--background` 登录后只进托盘、卸载删登录项；免打扰和桌宠菜单项随 P4-09、P4-03 加。待 Windows 实测（开发版不写登录项） |
| P4-02 | 高 | 🧪 | **提醒投递与系统通知**：一个事项只打断一次，点开回到原对话 | `packages/application/src/delivery.ts`、`apps/desktop/src/notifications.ts` | 迁移 020 投递记录；桌面来源的问题、待确认计划、任务完成、阻塞各打断一次（同一子任务重复失败合并），窗口在前台不弹，锁屏只写概要，点开回原对话；外部来源的不另弹。待 Windows 实看通知；桌宠出口在 P4-04 |
| P4-09 | 高 | 🧪 | **免打扰与紧急例外** | `packages/domain/src/focus.ts`、MCP 桥、渠道命令 | 带例外 / 完全静音两档；托盘菜单、页头状态、`/dnd 2h [项目]` `/dnd off`、协调助手 `set_focus`；期间不升级到单聊，例外里的阻塞打断一次（不在电脑前发单聊），到点或手动结束给摘要。还没做：「这次静音」「这类以后不要提醒」、桌宠右键入口（P4-05）、对话里的确认卡片（现在由协调助手转述） |
| P4-03 | 高 | ⬜ | **桌宠窗口**（默认开） | `apps/desktop/src/pet-window.ts`、`apps/desktop/renderer/src/pet/` | |
| P4-04 | 高 | ⬜ | **气泡与快速输入**、「你在忙什么」 | `apps/desktop/renderer/src/pet/` | |
| P4-05 | 中 | ⬜ | **桌宠设置与可访问性** | 设置页、`apps/desktop/renderer/src/pet/` | |
| P4-06 | 中 | 🧪 | **对外 MCP 接口正式版** | `apps/local-service/bridge`、`packages/application/src/external-mcp.ts` | 并入 `37617fa`（迁移 023）；`external-mcp.mjs` 放到 asar 外（asarUnpack）；设置页生成令牌后给出整段 Claude Desktop 配置（用 PalDock 自己的程序以 Node 模式运行，不用另装 Node），另有带占位的模板；可以只绑定一个会话；外部客户端发的消息记来源，对话页显示「来自 Claude Desktop」。待做：装好的版本里在 Claude Desktop 实测，定 `send_message` 的默认等待 |
| P4-07 | 中 | 🧪 | **渠道里切换会话**（群聊需指定项目） | `packages/application/src/channels` | `/sessions` 列出所有项目的会话（标当前、在等你回答、最近一条）；单聊 `/switch <编号>`，群聊 `/switch <项目名> [编号]`；`/switch` 显示当前；切换后默认项目跟着改，已连着别的聊天的会话不能抢；写审计 `channel.switch`；旧会话还有问题在等你时提醒。离线测试覆盖单聊；群聊待飞书实测 |
| P4-08 | 中 | ⬜ | **一日验收与收尾**、0.4.0 | `tests/live`、`findings.md`、`checklist.md` | |

规划依据：Codex 整理的 [个人助理规划交接](assistant-roadmap.md)（2026-11-26）。
