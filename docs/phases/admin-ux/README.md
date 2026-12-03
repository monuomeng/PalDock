# 管理端改版（admin-ux）

| 项 | 内容 |
|---|---|
| 所属 | 一期，P4 之后、P5 之前单独一轮（Willem 2026-11-30 定） |
| 状态 | 进行中（2026-12-02 07:19Z Willem 同意开工，第一步开发中） |
| 时间 | 2026-12-02 起 |
| 分支 | `claude/admin-ux`（从 `claude/p4-desktop-pet` 的 `fd8a898` 开） |
| 负责人 | 云端开发会话实施；监督线程复核；Willem 在关口验收 |

**目标**：超越 Coopanion 的管理端：入口好找、每个设置写清后果、状态一眼可见、操作顺滑；任务详情变成工作群，能看懂每个助手拿到了什么、在做什么；没做到不能算完成。

**退出条件**：整体验收一次（AU-12）：P4 签收三组 + 本轮主线 + tree.cjs 原样重做，通过后合进 master、发 0.4.0。

文档：[plan.md](plan.md)（权威）、[glossary.md](glossary.md)（界面词表）、[requirements.md](requirements.md)、[ideas-backlog.md](ideas-backlog.md)、[decisions.md](decisions.md)（开发中替 Willem 定的细节）、[考察报告](../p4-desktop-pet/coopanion-admin-study.md)。

## 工作项

第一步顺序：AU-00 → AU-01 → AU-02 → AU-03 → AU-04 → AU-05 → AU-06 → AU-07 → AU-16（添加项目）。第二步见 plan 第 3 节。

| ID | 优先 | 状态 | 要点 | 落点 | 备注 |
|---|---|---|---|---|---|
| AU-00 | 高 | 🔶 | **完成判定与开工预检**：审阅 / 测试拿你的原话验收；完成 / 未达成 / 卡住三种结局分开；独立工作树派单前查未跟踪、未提交的路径；「一直运行」类目标如实报未达成；协调助手说「完成」要和宿主记录对上 | 迁移 036；domain preflight / claim-check / review-gate；application plan-service / requirements / claim-check；桌面计划卡片、任务详情、对话 | 离线测试通过；「一直运行」的进程记录（⑤）待定；桌面界面和飞书真机没法在云上核实 |
| AU-01 | 高 | ✅ | **先测「卡」再换渲染方式**：长日志任务实测；切页先出骨架；模型列表不挡页面；长内容只排版看得见的部分（按 key 增量更新不做，见 decisions.md） | `scripts/ux/long-log.mjs`、`big-render.mjs`、`render-checks.mjs`；本地服务 CachedRuntime；渲染进程 main.ts、scroll-anchor.ts、model-picker.ts | AU-01② 在 copy5 上通过；合成大数据下对话、任务详情快了约一半，p50 在 100 ms 上下 |
| AU-02 | 高 | 🔶 | **样式变量与组件**：先出界面稿给你选（G1）；模型选择改成真下拉 | [mock/](mock/README.md) 三个方向 × 7 页 × 长 / 空 + 深色 | 界面稿已出（2026-12-02），等 Willem 选方向 |
| ↳ | | | **待做**：新建任务表单的草稿切到别的页再回来不保留（data-keep 只管同一页重绘），界面稿里定要不要保留、保留多久 | `scripts/ux/render-checks.mjs` 里的「现状」一行 | 监督线程 11:46Z |
| ↳ | | | **AU-00 截图里已知待改**（留给 AU-02 界面稿一起改）：验收依据展开后平铺太长（8000 字撑好几屏）；计划节点表「状态」窄栏里塞整段原因；角色和执行器显示 developer / claude 这类内部名 | `scripts/p4/ui-preview.mjs` 的 au00-* 截图 | 监督线程 09:05Z |
| AU-03 | 高 | ✅ | **运行快照采集**：下发内容脱敏分段去重存、要求版本、模型回报、目录分支 HEAD；预留「项目背景」分段 | 迁移 037（run_launches、prompt_blobs）、038（正文引用表、按会话和子任务找 Run 的索引）；run-supervisor recordLaunch；命令 run.launch | 采集完成，界面在 AU-05；真实 Codex 的模型回报待他电脑上核实 |
| AU-04 | 高 | ✅（数据层） | **成员与任务群视图**（只读） | 迁移 039（task_members、member_steps、派工和 Run 的 member_id）；application/members.ts；domain/compose-target.ts；命令 task.members、task.renameMember | 数据层完成；版式等界面方向（G1） |
| ↳ | | | **待做，这轮先不做**：任务群和对话默认只取最近一段（例如最近 200 条），往上翻到顶再取更早的 | | 监督线程 11:46Z；现在整段取，合成 2000 条消息时切进去 65 ms |
| AU-05 | 高 | 🔶（数据） | **成员资料面板** | application/member-profile.ts；命令 member.profile（只走桌面）；迁移 041（按成员找 Run 的部分索引）；domain grantRules / grantLines 和设置预览共用 | 面板布局等方向（G1） |
| AU-06 | 高 | ✅（数据层） | **审批变更描述模板**：一条审批两处显示、决定与结果分两层、按渠道裁剪 | 迁移 040（approvals 结构化字段与结果、git_ops.confirmed_at）；domain/approval-content.ts；外部卡片、系统通知按裁剪后的内容生成 | 桌面审批卡片、Git 卡片改用 approvalView / gitOpStatusText 等界面方向（G1）；Git 卡片执行中按钮要置灰 |
| AU-07 | 高 | 🔶（预览逻辑） | **设置首页**：谁替我批、什么事还会打扰我，改动即预览 | domain/settings-preview.ts；命令 settings.preview；审批卡片「为什么要你决定」同用 routeReason | 设置首页的界面等方向（G1） |
| AU-16 | 高 | ✅（逻辑层） | **添加项目**：三种方式常驻入口；报错写「怎么办」（个人空间在第二步） | application/project-setup.ts、domain/project-setup.ts；命令 workspace.inspect / initialize / create；空状态文字；现有三处「选择项目目录」（对话、项目、新任务）都先看一下、普通文件夹弹确认后初始化 | 入口放哪、长什么样等界面方向（G1）；「新建空项目」还没有界面入口（命令和测试有） |
| AU-08 | 高 | ⬜ | 执行器中途插话实测 | | 第二步 |
| AU-09 | 高 | ⬜ | @ 投递与送达状态 | | 第二步。**同角色有 A / B 时，不带字母的「@开发助手」不能悄悄投给协调助手**：选人只能选具体成员，或提示选一个（decisions 2026-12-02）；团队动态发言改按角色键或 member_id 对成员，不比显示名 |
| AU-15 | 高 | ✅（外部渠道和状态数据） | 等待时看得见状态 | domain/receipt-status.ts；application/receipt-input.ts、channels/receipts.ts；迁移 043（回执）、044（发件箱按主题的索引） | 真重启、真实飞书卡片更新和 Telegram 编辑待他电脑上看；任务群成员状态留给 AU-09 |
| AU-10 | 高 | ⬜ | 需求变更 | | 第二步 |
| AU-13 | 高 | ⬜ | 派发前澄清 | | 第二步。**开工确认单做出来时要填运行快照的「项目背景」段**（AU-03 这轮写「无」，来源标「项目规则 / 上次确认单」） |
| AU-14 | 高 | ⬜ | 托管常驻进程和长任务 | | 第二步 |
| AU-11 | 中 | 🔶（数据） | 用量页 | application/usage-report.ts；命令 usage.report（只读，只走桌面）；迁移 045（按开始时间的 Run 索引）；费用口径和 5 万条耗时见 findings | 页面等方向（G1）；费用口径待真机核对 |
| AU-12 | 高 | ⬜ | 整体验收（含 P4 签收） | | 第二步 |
| AU-17 | 高 | ⬜ | 对话页改版（含右栏「这个对话里的任务」） | 迁移 048 tasks.from_conversation_task_id | v3.1；c 段之后 |
| AU-18 | 高 | ⬜ | 待我处理加项目目录 | 不加迁移 | v3.1；AU-17 之后，G2 之前 |
| AU-19 | 高 | ⬜ | 项目页改版（目录、锚点、助手表、项目现况、授权；外部 MCP 和常驻进程写「还不能用」） | 不加迁移 | v3.1；G2 之后 |
| AU-20 | 高 | ⬜ | 设置里的系统提示词页（使用者档案默认空、空时逐字相同；现在就换新会话） | 迁移 049、050 | v3.1 |
| AU-21 | 高 | ⬜ | 按项目按助手改提示词（三段） | 迁移 051 | v3.1 |
| AU-22 | 高 | ⬜ | 按任务自动加助手、按项目的助手名单 | 待定 | v3.1；先出方案，监督线程定了再写代码 |

## 等界面方向（G1）的清单

G1 定了方向后按这张表派工。数据、命令都已在分支上，缺的只是页面。

| 项 | 数据已就绪（命令 / 模块） | 缺的界面 |
|---|---|---|
| AU-02 | 界面稿三个方向（[mock/](mock/README.md)） | 选一个方向；样式变量和组件；AU-00 截图里已知待改的三处；新建任务草稿要不要跨页保留 |
| AU-00 | 完成 / 未达成 / 卡住三种结局、开工预检、验收依据（已接在计划卡片、任务详情、对话） | 按新方向重排：验收依据收起、窄栏不塞整段原因、不露内部名 |
| AU-04 | task.members、task.renameMember；团队动态带 fromMember / toMember | 任务群视图（成员栏、发言按成员、改名） |
| AU-05 | member.profile（现在的资料、某次 Run 的资料、权限和批过的例外、交付给谁、角色默认说明） | 成员资料面板；「最近进展」从团队动态 fromMember 取 |
| AU-06 | approvalView、gitOpStatusText 等（domain/approval-content.ts） | 桌面审批卡片、Git 卡片改用两层显示；Git 卡片执行中按钮置灰 |
| AU-07 | settings.preview（未保存的选项翻成几句话） | 设置首页：谁替我批、什么事还会打扰我，改动即预览 |
| AU-11 | usage.report（时间范围、按项目 / 任务 / 成员 / 角色 / 执行器 / 模型拆分、按模型筛；对话和任务分开） | 用量页：范围选择、拆分切换、模型筛选、费用覆盖和「执行器估算 / 未上报」说明、每行点回任务或对话 |
| AU-15 | 回执状态句（domain/receipt-status.ts）；桌面「处理中」那一行已用同一句 | 不缺；任务群成员的「当前状态」随 AU-09 |
| AU-16 | workspace.inspect / initialize / create | 「添加项目」常驻入口放哪；「新建空项目」的入口 |

## 每个关口要跑的

都在仓库根目录、`pnpm build` 之后跑。前四个在云上也能跑，最后一个要在 Willem 电脑上。

| 脚本 | 看什么 | 通过 |
|---|---|---|
| `pnpm test` | 单元和集成测试 | 全过（Linux 上 p4-protected-paths 两条已知失败除外） |
| `node scripts/ux/e2e-smoke.mjs` | 真实 Electron + 本地服务 + 模拟执行器的关键路径（要图形环境，Linux 用 `xvfb-run -a`） | 退出码 0；「应用没起来」也是退出码 1，但单独报，和功能失败分开看 |
| `node scripts/ux/render-checks.mjs` | 切页骨架和输入保留；长内容只排版看得见的部分后的定位和跳动（要 playwright） | 全部 PASS |
| `node scripts/ux/big-render.mjs` | 合成大数据下切进去和事件重绘的耗时（要 playwright） | 三页 p50 在 100 ms 内；和 findings.md 比趋势 |
| `node scripts/ux/long-log.mjs --from-copy <数据目录>` | 他电脑上真实数据副本的切页、重绘、慢请求 | 和 copy3 / copy5 比，见 findings.md |
