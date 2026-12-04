# 界面上还写「工作树 / worktree」的地方（AU-07，2026-12-04）

AU-07 只改了一处：授权里那条操作名「只读盘点本仓库已登记的工作树」→「只读盘点项目里登记的工作目录」。
它出现在设置首页的预览、审批卡片、成员资料，以及项目页「授权」上面那句规则（同一个 OP_TEXT）。
发给助手的授权说明（scopeBrief）仍写「工作树」，单测守着；提示词改动要走评估。

下面是其余还写「工作树 / worktree」的人看得到的字（代码里的字符串，不含注释和变量名），以后统一时按这张表改。
清单由脚本扫出：带中文、又带「工作树」或「worktree」的字符串字面量。

## 界面上直接显示（10 处）

| 位置 | 文字 |
|---|---|
| `apps/desktop/renderer/src/views/new-task.ts:32` | 检查命令由 PalDock 在每次执行结束后、在任务的 worktree 里直接运行：它以你的账户权限运行、可以联网，不经过执行器的沙箱和审批。只填写你信任的命令。 |
| `apps/desktop/renderer/src/views/new-task.ts:46` | 新任务的 worktree 从 ${source.subtask?.branch ?? '来源任务的分支'} 出发，包含上个任务提交的改动；执行器会看到上个任务的目标和最后说明。 |
| `apps/desktop/renderer/src/views/new-task.ts:47` | PalDock 会在数据目录下为任务建立独立的 worktree 和 paldock/ 分支，不改动你的当前分支。 |
| `apps/desktop/renderer/src/views/plan-view.ts:310` | 这一步的工作目录：${subtask.worktreePath ?? '—'} |
| `apps/desktop/src/main.ts:216` | 选择 PalDock 数据目录（任务记录、worktree 和备份都放在这里） |
| `packages/application/src/worktree-cleanup.ts:346` | skip-worktree 标记（改动 git status 看不见） |
| `packages/application/src/worktree-cleanup.ts:520` | git 里标了锁定（worktree lock） |
| `packages/domain/src/agent-profiles.ts:26` | 在自己的 worktree 里改代码并提交结果 |
| `packages/domain/src/agent-profiles.ts:120` | 不隔离：执行器获批的命令能写到 worktree 以外，交付范围只在验收时核对 |
| `packages/domain/src/task-grant.ts:552` | Claude 没有沙箱：命令文本、文件工具和权限请求里看得到的路径由 PalDock 事前拦住（同仓库其他工作树和 git 管理目录直接拒绝，不问你）；脚本文件内部、运行时拼出来的… |

## 对话、审批卡片、外部渠道里的消息（12 处）

| 位置 | 文字 |
|---|---|
| `packages/application/src/git-ops.ts:78` | 这个项目用独立 worktree：改动在任务集成分支上，做完显示「待合并」，由用户自己合并 |
| `packages/application/src/git-ops.ts:99` | 这个项目用独立 worktree，不能按整个项目提交；只能提交这个对话里改用共享当前分支的任务 |
| `packages/application/src/git-ops.ts:185` | 这个项目用独立 worktree：助手的改动${where}，不在你的工作区里，不出撤回卡片；不要这些改动的话不合并那个分支就行 |
| `packages/application/src/hosted-processes.ts:350` | 「${line}」碰到了受保护的位置：${hit}。同仓库其他工作树和 git 管理数据只能经用户确认后由 PalDock 处理 |
| `packages/application/src/hosted-processes.ts:393` | 它在这个任务的独立工作目录里运行：${job ? '' : '任务合并后这个目录还在、跑的仍是这里的代码；'}有它在用时清理工作树会保留这个目录。 |
| `packages/application/src/integration.ts:104` | 清理临时 worktree |
| `packages/application/src/integration.ts:113` | 清理集成 worktree 的合并残留 |
| `packages/application/src/mcp-gateway.ts:306` | 工作树清理功能未启用 |
| `packages/application/src/plan-service.ts:84` | 这些依赖的两端一个直接在项目目录里改、一个用独立 worktree 或只读，下游拿不到上游的改动：${crossing.join('、')}。请让它们用同一种工作区（在「项目 → … |
| `packages/application/src/run-supervisor.ts:1514` | 拒绝了：${hit}。同仓库其他工作树和 git 管理数据只能经你确认后由 PalDock 处理 |
| `packages/domain/src/protected-paths.ts:135` | 要申请说不清范围的写权限（${vague.slice(0, 3).join('、')}），可能包含同仓库其他工作树或 git 管理目录 |
| `packages/domain/src/protected-paths.ts:140` | 要运行管理工作树或引用的 git 命令（${command.slice(0, 120)}） |

## 给助手的提示词或工具说明（改要走评估）（8 处）

| 位置 | 文字 |
|---|---|
| `packages/application/src/mcp-gateway.ts:323` | 开工预检发现提到的文件在独立工作树里拿不到（列在计划卡片上，选项也在卡片上）；用一两句告诉用户要他在计划卡片上选，不要另外列编号清单 |
| `packages/application/src/prompts.ts:167` | - 用户要清理没用的工作树、或问「哪些工作树能清」时，用 propose_cleanup：PalDock 只读盘点、分类、写明依据并出清理卡片，用户确认后由 PalDock 执行；… |
| `packages/application/src/prompts.ts:277` | - 每一轮开头的「工作方式」说明这一轮的工作目录、是共享当前工作区还是独立 worktree、要验证什么、哪些操作不用申请；以它为准，工作目录每一轮可能不同。 |
| `packages/application/src/prompts.ts:297` | 工作方式：独立 worktree。工作目录是 ${scope.cwd}${branch ?  |
| `packages/application/src/prompts.ts:312` | 这一轮的工作目录（只在这里操作）：${turn.worktree} |
| `packages/application/src/prompts.ts:323` | 工作目录是这个项目专门给你的独立 worktree（分支 paldock/solo-…）：可以提交到这个分支，不要推送；用户会自己合并。 |
| `packages/application/src/prompts.ts:342` | 请审阅单人助手刚才在 ${cwd} 里做的改动：用 git status 和 git diff 查看还没提交的改动（独立 worktree 时也看最近的提交）。 |
| `packages/domain/src/task-grant.ts:521` | 只读盘点本仓库已登记的工作树 |
