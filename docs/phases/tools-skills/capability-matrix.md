# 全接口 AI 操作能力明细

> 对照提交：按 `d66d304d`（0.6.0-p6.2）。只读代码得出，没有逐条运行。
> 盘点时逐条读的是 `1bf6c4ec`，两个提交之间桌面命令和工具表没有差别，数字不变。

## 统计口径

- 桌面命令数的是 `packages/contracts/src/ipc.ts` 里 `CommandArgs` 的键，共 154 条。另列 9 项只在桌面外壳（`apps/desktop/src/preload.cts`）里的功能，不计入下面的数字。
- 154 条里有 9 条标为「内部」，是界面同步用的，或者就是说话本身。其余 145 条面向用户。
- 145 条里，「AI 现在能用的工具」一栏以「无」开头的有 124 条。只看内部工具，外部 MCP 能做到的不算。
- 124 条里，拟定分级为「读」「直接做」「确认后做」的有 104 条（成本小 81，中 23），「只能你做」的有 20 条。
- 一条命令对应一行。多条命令会合并成一个工具，所以行数不是工具数。
- 目前所有接口都没有对应的 Skill。

## 怎么读

- 「拟定分级」「撤销」「成本」「批次」是建议，不是现状。
- 成本小：现有业务服务直接包一层。成本中：还要补确认、回执、撤销或范围检查。
- 批次 P6 是现在这一版；T2 对应计划里的 2a 和 2b；T3 在这之后逐步开放；AR 随 Agent Runtime。
- 外部 MCP 有 6 个工具：list_projects、list_sessions、read_messages、send_message、list_tasks、get_task。

## 以后怎么保持一致

能力登记表做好以后（2a），这份明细从登记表生成，测试核对三件事：每条桌面命令在登记表里都有一行；权限矩阵和登记表的分级一致；这份文件和生成结果一致。在那之前手工维护，改了桌面命令或工具就改这里。

## 明细

### 待办与提醒

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `todo.board` | 看待办 | todo_list（只在个人空间） | 读 | — | 小 | P6 |
| `todo.add` | 记一条 | todo_add（只在个人空间） | 直接做 | 删掉或取消 | 小 | P6 |
| `todo.act` | 改、完成、取消、置顶、稍后提醒 | todo_update，缺改周期、单独停提醒 | 直接做 | 部分能改回 | 小 | P6 |
| `todo.ofTask` | 任务关联的待办 | 无 | 读 | — | 小 | T2 |
| `todo.ofProject` | 项目关联的待办 | 无 | 读 | — | 小 | T2 |
| `todo.delegate` | 把待办交给项目去做 | 无 | 确认后做 | 停止任务 | 中 | T2 |

### 偏好与免打扰

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `pref.page` | 看偏好 | pref_list（只在个人空间） | 读 | — | 小 | T2 |
| `pref.act` | 停用、启用、删除 | pref_update（只在个人空间） | 直接做 | 删除后要重记 | 小 | T2 |
| `pref.edit` | 改一条 | pref_update（只在个人空间） | 直接做 | 改回原文 | 小 | T2 |
| `pref.rule` | 固定安静时段 | 无，pref_save 不收通知类 | 直接做 | 停用规则 | 小 | P6 |
| `focus.get` | 看免打扰 | 无 | 读 | — | 小 | T2 |
| `focus.set` | 开免打扰 | set_focus | 直接做 | 结束免打扰 | 已有 | P6 |
| `focus.end` | 结束免打扰 | set_focus | 直接做 | 重新开 | 已有 | — |

### 项目记忆

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `memory.page` | 看项目记忆 | memory_recall，只搜不列全 | 读 | — | 小 | T2 |
| `memory.add` | 加一条 | memory_remember | 直接做 | 忘掉这条 | 已有 | — |
| `memory.correct` | 改一条 | memory_correct | 直接做 | 改回原文 | 已有 | — |
| `memory.forget` | 忘掉 | memory_forget | 确认后做 | 不能 | 已有 | — |
| `memory.candidate` | 确认或拒绝候选 | 无 | 直接做 | 部分 | 小 | T2 |
| `memory.clear` | 清空项目记忆 | 无 | 只能你做 | 不能 | — | 不开放 |
| `memory.retry` | 重试写入 | 无 | 直接做 | 不需要 | 小 | T3 |

### 项目关注、近况与巡检

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `steward.board` | 所有项目近况 | 无 | 读 | — | 小 | T2 |
| `steward.project` | 一个项目的近况 | 无 | 读 | — | 小 | T2 |
| `steward.setStage` | 改项目阶段 | 无 | 直接做 | 改回 | 小 | T2 |
| `steward.setMilestone` | 改里程碑 | 无 | 直接做 | 改回 | 小 | T2 |
| `steward.acknowledge` | 知道了 | 无 | 直接做 | 不需要 | 小 | T2 |
| `steward.hitToTodo` | 把一条发现记成待办 | 无 | 直接做 | 取消待办 | 小 | T2 |
| `steward.handOver` | 把一条发现交给助手处理 | 无 | 确认后做 | 停止任务 | 中 | T2 |
| `steward.ruleAdd` | 盯着一个项目 | 无 | 直接做 | 撤掉规则 | 小 | P6 |
| `steward.rulePause` | 暂停或恢复关注 | 无 | 直接做 | 恢复 | 小 | T2 |
| `steward.ruleRemove` | 不盯了 | 无 | 直接做 | 重新建 | 小 | P6 |
| `inspection.view` | 看巡检设置 | 无 | 读 | — | 小 | T2 |
| `inspection.enable` | 开巡检 | 无 | 确认后做 | 关掉 | 中 | T2 |
| `inspection.disable` | 关巡检 | 无 | 直接做 | 重新开 | 小 | T2 |
| `inspection.configure` | 改分支、关注项、账号、令牌 | 无 | 确认后做，令牌部分只能你做 | 改回 | 中 | T2 |
| `inspection.checkNow` | 现在查一次 | 无 | 直接做 | 不需要 | 小 | T2 |

### 助手风格与简报

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `assistant.settings` | 看风格、主动程度、早上时刻、每日上限 | 无 | 读 | — | 小 | T2 |
| `assistant.saveSettings` | 改上面这些 | 无 | 直接做 | 改回 | 小 | T2 |
| `briefs.ofSession` | 看简报 | 无 | 读 | — | 小 | T2 |

### 任务与团队

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `task.create` | 建任务 | propose_plan，先出计划 | 确认后做 | 停止任务 | 已有 | — |
| `task.list` | 列任务 | get_status，只有标题和状态 | 读 | — | 小 | T2 |
| `task.get` | 任务详情 | 无 | 读 | — | 小 | T2 |
| `task.cancel` | 停止任务 | cancel_task | 直接做 | 不能，可重做 | 已有 | — |
| `task.members` | 看成员 | 无 | 读 | — | 小 | T2 |
| `task.renameMember` | 给成员改名 | 无 | 直接做 | 改回 | 小 | T3 |
| `task.say` | 在任务群说话 | 说话本身 | 内部 | — | — | — |
| `task.mention` | 点名成员 | 无 | 确认后做 | 撤下这条 | 中 | T3 |
| `task.mentions` | 看点名记录 | 无 | 读 | — | 小 | T3 |
| `mention.resend` | 重发点名 | 无 | 直接做 | 撤下这条 | 小 | T3 |
| `mention.drop` | 撤下点名 | 无 | 直接做 | 重发 | 小 | T3 |
| `mention.judge` | 判断是提问还是改要求 | 无 | 确认后做 | 部分 | 中 | T3 |
| `member.profile` | 成员这一轮的情况 | 无 | 读 | — | 小 | T2 |
| `plan.confirm` | 确认计划 | 无，宿主认「确认」或按钮 | 只能你做 | 停止任务 | — | 保持现状 |
| `plan.reject` | 不同意计划 | 无 | 只能你做 | 重新出计划 | — | 保持现状 |
| `plan.editNode` | 改计划里的一步 | 重新 propose_plan | 确认后做 | 改回 | 中 | T3 |
| `plan.withdrawAuto` | 撤回自动确认 | 无 | 直接做 | 再确认 | 小 | T2 |
| `plan.preflight` | 处理开工预检 | 无 | 确认后做 | 部分 | 中 | T3 |
| `workspace.resume` | 停着的任务继续或取消 | 无 | 确认后做 | 部分 | 中 | T2 |
| `run.recover` | 出错后接着做、重做、放弃、再审 | 无 | 确认后做 | 部分 | 中 | T2 |
| `run.get` | 看一次执行 | 无 | 读 | — | 小 | T2 |
| `run.launch` | 看启动参数 | 无 | 读 | — | 小 | T3 |
| `run.checkOutput` | 看检查输出 | 无 | 读 | — | 小 | T3 |
| `output.text` | 看待存内容全文 | 无 | 读 | — | 小 | T3 |
| `merge.redo` | 合并冲突交回处理 | 无 | 确认后做 | 部分 | 中 | T3 |
| `requirement.recheck` | 按新要求重新核对 | 无，开关后 | 确认后做 | 不需要 | 中 | AR |
| `review.decide` | 通过或打回一步 | 无 | 只能你做 | 部分 | — | 不开放 |
| `userAction.answer` | 回答助手请你做的事 | 说话由协调助手转 | 内部 | — | — | — |
| `question.decide` | 采纳或拒绝助手的提问建议 | answer_request，只答成员 | 确认后做 | 部分 | 中 | T3 |
| `delivery.acknowledge` | 收下交付 | 无 | 直接做 | 不需要 | 小 | T2 |
| `auto.list` | 看自动处理记录 | 无 | 读 | — | 小 | T2 |

### 审批与授权

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `approval.decide` | 批准或拒绝 | resolve_approvals，照你说的话；decide_approval，授权内代批 | 只能你做 | 不能 | 已有 | 归独立审批助手 |
| `project.grants` | 看项目授权 | 无 | 读 | — | 小 | T2 |
| `project.setGrant` | 改授权范围、谁来批、联网、外部 MCP | 无 | 只能你做 | 改回 | — | 不开放 |
| `workspace.setRemoteApprovalLevel` | 手机上能批到哪一级 | 无 | 只能你做 | 改回 | — | 不开放 |
| `workspace.setAutoPolicy` | 自动确认、跳过审阅 | 无 | 只能你做 | 改回 | — | 不开放 |
| `settings.preview` | 改之前先看效果 | 无 | 读 | — | 小 | T2 |

### Git 与清理

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `gitop.decide` | 确认提交、推送、合并 | propose_* 只提议 | 只能你做 | 提交可回退，推送不能 | — | 保持现状 |
| `cleanup.scan` | 扫描可清理的 | 无 | 读 | — | 小 | T3 |
| `cleanup.propose` | 提议清理 | propose_cleanup | 直接做 | 不需要 | 已有 | — |
| `cleanup.decide` | 确认清理 | 无 | 只能你做 | 不能 | — | 不开放 |
| `cleanup.list` | 清理记录 | 无 | 读 | — | 小 | T3 |

### 对话与查找

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `chat.sessions` | 列对话 | 无，外部 list_sessions 有 | 读 | — | 小 | T2 |
| `chat.overview` | 所有对话概览 | 无 | 读 | — | 小 | T2 |
| `chat.newSession` | 开新对话 | 无 | 直接做 | 归档 | 小 | T2 |
| `chat.rename` | 改名 | 无 | 直接做 | 改回 | 小 | T2 |
| `chat.pin` | 置顶 | 无 | 直接做 | 取消置顶 | 小 | T2 |
| `chat.archive` | 归档 | 无 | 直接做 | 取消归档 | 小 | T2 |
| `chat.delete` | 删除对话 | 无 | 只能你做 | 不能 | — | 不开放 |
| `chat.get` | 读对话 | 当前对话自带，外部 read_messages 有 | 读 | — | 小 | T2 |
| `chat.send` | 发消息 | 外部 send_message 有 | 内部 | — | — | — |
| `chat.reply` | 回复一条通知 | 说话本身 | 内部 | — | — | — |
| `messages.search` | 搜历史消息 | 无 | 读 | — | 小 | T2 |
| `attention.list` | 待我处理 | 无 | 读 | — | 小 | T2 |
| `attention.markRead` | 标为已读 | 无 | 直接做 | 不需要 | 小 | T2 |
| `notice.ack` | 通知已看 | 无 | 内部 | — | — | — |
| `events.since` | 界面同步用 | 无 | 内部 | — | — | — |

### 项目

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `workspace.list` | 列项目 | 无，外部 list_projects 有 | 读 | — | 小 | T2 |
| `workspace.stats` | 项目概况 | 无 | 读 | — | 小 | T2 |
| `workspace.inspect` | 添加前看文件夹 | 无 | 读 | — | 中 | T3 |
| `workspace.add` | 添加已有项目 | 无 | 确认后做 | 没有移除入口 | 中 | T3 |
| `workspace.initialize` | 初始化文件夹再登记 | 无 | 确认后做 | 不能自动还原 | 中 | T3 |
| `workspace.create` | 新建项目 | 无 | 确认后做 | 不能自动还原 | 中 | T3 |
| `workspace.setMode` | 当前目录或独立工作树 | 无 | 确认后做 | 改回 | 中 | T2 |
| `workspace.setPrepareCommand` | 准备命令 | 无 | 确认后做 | 改回 | 中 | T3 |

### 助手、模型与提示词

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `agent.settings` | 看执行器和模型 | 无 | 读 | — | 小 | T2 |
| `agent.models` | 列可选模型 | 无 | 读 | — | 小 | T2 |
| `agent.testConnection` | 测连接 | 无 | 直接做 | 不需要 | 小 | T3 |
| `agent.setExecutor` | 全局改某个助手的执行器和模型 | 无 | 确认后做 | 改回 | 中 | T2 |
| `agent.overrides` | 看项目里的覆盖 | 无 | 读 | — | 小 | T2 |
| `agent.setOverride` | 只在一个项目里改模型 | 无 | 确认后做 | 改回 | 中 | T2 |
| `project.assistants` | 看项目的助手设置 | 无 | 读 | — | 小 | T2 |
| `project.setMode` | 单人或团队、单人的隔离和审批 | 无 | 确认后做，隔离、审批、跳过审阅部分只能你做 | 改回 | 中 | T2 |
| `project.setRole` | 启停角色、角色的隔离和审批 | 无 | 确认后做，隔离和审批部分只能你做 | 改回 | 中 | T2 |
| `rolePrompt.get` | 看助手职责 | 无 | 读 | — | 小 | T2 |
| `rolePrompt.set` | 改助手职责、习惯、汇报方式 | 无 | 确认后做 | 改回上一版 | 中 | T2 |
| `prompts.get` | 看提示词和使用者档案 | 无 | 读 | — | 小 | T2 |
| `profile.set` | 改使用者档案 | 无 | 确认后做 | 改回上一版 | 中 | T2 |
| `sessions.refreshPlan` | 换新会话前看会换哪些 | 无 | 读 | — | 小 | T3 |
| `sessions.refresh` | 让助手换新会话 | 无 | 确认后做 | 不能 | 小 | T3 |

### 渠道与外部接入

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `channel.overview` | 看渠道状态 | 无 | 读 | — | 小 | T2 |
| `channel.configure` | 启停、代理、应用凭据 | 无 | 只能你做 | 改回，凭据要重填 | — | 不开放 |
| `channel.pairings` | 看待配对 | 无 | 读 | — | 小 | T3 |
| `channel.decidePairing` | 同意配对 | 无 | 只能你做 | 撤销账号 | — | 不开放 |
| `channel.accounts` | 看已绑账号 | 无 | 读 | — | 小 | T3 |
| `channel.setAccountStatus` | 撤销或解绑账号 | 无 | 只能你做 | 重新配对 | — | 不开放 |
| `channel.groups` | 看群 | 无 | 读 | — | 小 | T3 |
| `channel.setGroupAllowed` | 允许一个群 | 无 | 只能你做 | 改回 | — | 不开放 |
| `external.list` | 看外部接入 | 无 | 读 | — | 小 | T3 |
| `external.config` | 看接入写法 | 无 | 读 | — | 小 | T3 |
| `external.create` | 发一个外部令牌 | 无 | 只能你做 | 撤销 | — | 不开放 |
| `external.revoke` | 撤销外部令牌 | 无 | 只能你做 | 重新发 | — | 不开放 |

### 运行情况与用量

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `usage.report` | 用量 | 无 | 读 | — | 小 | T2 |
| `usage.rework` | 返工情况 | 无 | 读 | — | 小 | T3 |
| `process.list` | 看托管进程 | 无 | 读 | — | 小 | T2 |
| `process.stop` | 停一个托管进程 | 无 | 确认后做 | 重新启动 | 小 | T2 |
| `service.status` | 运行状态 | 无 | 读 | — | 小 | T2 |
| `service.working` | 现在在忙什么 | 无 | 读 | — | 小 | T2 |
| `service.diagnostics` | 自检 | 无 | 读 | — | 小 | T2 |
| `service.diskUse` | 占用空间 | 无 | 读 | — | 小 | T2 |
| `service.diagnosticFacts` | 诊断包用 | 无 | 内部 | — | — | — |

### 备份、恢复与个人数据

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `maintenance.backup` | 现在备份 | 无 | 直接做 | 不需要 | 小 | T2 |
| `maintenance.lossSince` | 恢复会丢什么 | 无 | 读 | — | 小 | T3 |
| `recovery.report` | 恢复报告 | 无 | 读 | — | 小 | T3 |
| `restore.notice` | 恢复后的提示 | 无 | 内部 | — | — | — |
| `restore.acknowledge` | 知道了 | 无 | 内部 | — | — | — |
| `restore.keepAccounts` | 恢复后保留账号 | 无 | 只能你做 | 撤销账号 | — | 不开放 |
| `restore.held` | 恢复后扣住的消息 | 无 | 读 | — | 小 | T3 |
| `restore.settleHeld` | 放行扣住的消息 | 无 | 只能你做 | 不能 | — | 不开放 |
| `oldFiles.list` | 旧文件 | 无 | 读 | — | 小 | T3 |
| `oldFiles.remove` | 删旧文件 | 无 | 只能你做 | 不能 | — | 不开放 |
| `oldRun.list` | 旧的执行 | 无 | 读 | — | 小 | T3 |
| `oldRun.end` | 结束旧的执行 | 无 | 确认后做 | 不能 | 小 | T3 |
| `oldRun.clear` | 清掉旧的执行 | 无 | 确认后做 | 不能 | 小 | T3 |
| `personal.export` | 导出个人数据 | 无 | 只能你做 | 不需要 | — | 打开页面 |
| `personal.clear` | 清除个人数据 | 无 | 只能你做 | 不能 | — | 不开放 |

### 只在桌面外壳里的功能

| 接口 | 做什么 | AI 现在能用的工具 | 拟定分级 | 撤销 | 成本 | 批次 |
|---|---|---|---|---|---|---|
| `setPet` | 桌宠大小、透明度、置顶、走动、音效、气泡、全屏时怎么办、换形象 | 无 | 直接做 或确认后做，按自主权限 | 改回 | 中，要接一条到桌面进程的路 | T2 |
| `setLifecycle` | 关窗后留在托盘还是退出 | 无 | 确认后做 | 改回 | 中 | T2 |
| `setKeepAwake` | 有长任务时不休眠 | 无 | 确认后做 | 改回 | 中 | T2 |
| `importAvatar` | 导入形象 | 无 | 只能你做，要选本地文件 | 删除形象 | — | 打开页面 |
| `removeAvatar` | 删除形象 | 无 | 只能你做 | 不能 | — | 打开页面 |
| `backups` | 列备份 | 无 | 读 | — | 中 | T3 |
| `restore` | 恢复备份 | 无 | 只能你做 | 用另一份备份 | — | 不开放 |
| `saveDiagnostics` | 存诊断包 | 无 | 只能你做，要选位置 | 不需要 | — | 打开页面 |
| `pickProject` | 选文件夹 | 无 | 只能你做，系统对话框 | — | — | 打开页面 |
