# 权限矩阵

> 2026-12-14 按代码整理（决定 85 之后，分支 claude/admin-ux）。每一格都注明出处；写「未实测」的是只从代码推断、没有用真实执行器验证过的。
> 钉住测试：`tests/integration/permission-matrix.test.ts`（表一的每一行按 `deriveScope`、`grantEnforcementOf` 对一遍，表二的每个审计代码在 `run-supervisor.ts` 里都要找得到）。改规则时先改这里和那张测试表。

## 怎么读

宿主收到执行器的一次审批请求（命令、改文件、扩展权限、读路径），在 `RunSupervisor.onApprovalRequest`（packages/application/src/run-supervisor.ts）里**从上往下**判，先命中的算数：

1. 强制拒绝的几条（表二上半）。
2. 远程变更一律问你（决定 85）。
3. 宿主直接放行的几条（敏感 git 例外问你）。
4. 只读角色的 Claude 命令（认得的形状交代批席位判）。
5. 按授权路由（表一）：`routeByGrant` → 放行 / 代批 / 问你。团队里干活的步骤用开工时记下的任务授权；单人、审阅、协调助手自己的对话按项目授权现算（`scopeOf`），项目授权中途收紧的马上跟着收紧（`tightenScope`）。
6. 没有工作目录的请求：远程变更问你，其余问你。

**代批席位**（2026-12-31 Willem）：文中「交协调助手」都是指它。每条审批另起一轮，固定只读、在项目目录里但不占它、不用单人的工作树；自己要的权限只放行项目里不敏感的只读查看（`allow:delegate_readonly`），别的一律拒绝、不再往下转（`deny:delegate_seat`）。只有席位能决定审批，任何对话里的回合都不能，不管那一轮由谁的话开始。
席位的「允许」生效前再核对一次：项目授权的版本、任务标题和这一步的目标、要运行的文件、发起的那一轮还在不在、有没有叫停，对不上就交回你（`staleDelegation`）。请求超过 3500 字、席位看不全的直接问你。个人空间、接着群的对话不进席位。
做不到的：席位也是模型，请求内容本身仍可能影响它的判断；所以远程变更、敏感路径、越过授权的操作不交给它。

最后都落到 `askApproval`：远程变更、敏感路径不交席位；交过去的由 `CoordinatorService.decideApproval`（packages/application/src/coordinator.ts）判，它只认代批席位那一轮、 `routedTo = coordinator`、不敏感、带授权类别（或只读请求）、不是远程变更的审批，协调助手拿不准、没按时答的回到你。

四种处理：**自动放行**（宿主直接回 allow，记审计 `approval.auto allow:…`）、**协调助手代批**（审批 `routed_to = coordinator`）、**问你**（出卡片）、**强制拒绝**（宿主直接回 deny，记 `deny:…`，不出卡片）。

## 表一：任务授权里的操作类别（GrantOp）

默认项目授权：访问「当前项目」、审批人「协调助手」、联网「可代批」（`packages/storage-sqlite` grant-repository 的默认值）。规则在 `deriveScope`（packages/domain/src/task-grant.ts）。可写角色 = 开发、测试、文档；只读角色 = 调研、审阅（`READONLY_ROLES`）。项目设成「我来批」时所有「代批」都变成「问你」。

| 类别 | 默认（可写角色） | 只读角色 | 能代批吗 | 哪个设置改得了 | 谁来挡（宿主函数 / 执行器沙箱 / 提示词） | Claude 实际 | Codex 实际 | 评估开关的差别 |
|---|---|---|---|---|---|---|---|---|
| read 读项目文件 | 自动放行 | 自动放行 | — | 无 | 宿主 `readRoute`（项目里的放行） | 读工具不来问的不经宿主（见下面「从不到宿主的命令」） | read-only / workspace-write 沙箱里读，不来问 | 无 |
| write 改项目文件 | 自动放行 | 问你 | 否 | 访问「只读」→ 问你（团队、单人、审阅都一样，不交协调助手；干活途中改成只读，下一个请求起生效）；角色隔离「只读」→ 强制拒绝 | 宿主：`projectReadOnly` 在 `isAutoApproved` 前面判、只读时 `deny:readonly` | 文件工具的改动和会写的命令来问；宿主只看得到命令文本，`npm test` 这类放行的命令里面写不写文件看不到 | 访问「只读」时按只读沙箱起；沙箱里的改动不来问，所以干活途中改成只读，已经在跑的那一轮要到下一轮才换成只读沙箱 | 无 |
| run_commands 运行构建和测试 | 自动放行 | 只读白名单和测试命令放行，其余见表二「只读角色的命令」 | 否 | 无（库里留着的角色审批严格度见表一下面那段） | 宿主：`isAutoApproved`、`runsTestsIn`，运行目录的真实位置要在项目里（`staysInProject`） | 工作目录内的普通命令宿主放行（`allow:run_command_in_worktree`） | 沙箱里跑，不来问；来问的是要越过沙箱：认得全的查看放行，跑测试可写角色放行、只读的轮次交代批，别的归 launch_outside_sandbox | 无（2026-12-31 起认得的形状都交代批，不看开关；决定 83 / 84） |
| inventory_worktrees 盘点已登记的工作树 | 自动放行 | 自动放行 | — | 无 | 宿主：`grantOpFor` 认盘点、`allow:grant:inventory_worktrees` | 宿主看命令文本 | 未实测 | 无 |
| install_dependencies 联网安装依赖 | 代批（联网「可代批」时），否则问你 | 问你 | 是 | 联网、审批人 | 宿主看命令文本（`classifyCommand`） | 只认命令里写明的；脚本里装的挡不住（能力表 host_text） | 沙箱整轮关网，装依赖直接失败、不来问（能力表注释） | 无 |
| network 其他联网 | 代批（联网「可代批」时），否则问你 | 同左 | 是 | 联网、审批人 | 宿主看命令文本 | 同上（host_text） | 外网被沙箱挡住、不来问，本机回环挡不住（能力表 none） | 无 |
| delete_in_project 在项目里大范围删除 | 代批 | 问你 | 是 | 审批人 | 宿主看命令文本 | 命令里写明的能认出 | 沙箱里删，不来问（未实测） | 无 |
| read_outside 读项目外的文件 | 代批 | 代批 | 是 | 审批人 | 宿主：`readRoute`、`grantOpFor` | 读工具带读路径来问 | 未实测 | 无 |
| read_sensitive 读敏感路径 | 问你 | 问你 | 否 | 无 | 宿主：`isSensitiveFor`（按真实路径再判一次） | 读工具、命令里写明的路径；路径前面是变量、替换、主目录的看尾巴（`credentialRead`）；打印名字像凭据的变量（`printedCredentials`）。脚本自己读的、整个环境一起打出来的认不出 | 未实测 | 无 |
| launch_outside_sandbox 首次在沙箱外运行程序 | 启动程序（.exe、.app）问你；Codex 的内联脚本、脚本文件和认不全的命令交代批 | 同左，看得出要写、删、动 git 的问你 | 只有 Codex 的后一种能，每次只批这一次 | 无 | 执行器沙箱（Codex）；Claude 没有沙箱，按命令文本 | host_text | sandbox：来问的都是要越过沙箱；宿主拆开 shell 外壳按里面的命令判（`unwrapShell`、`codexAsksSeat`），除了命令还要额外权限的一律问你 | 无 |
| write_outside 项目外写入 | 问你；访问「完全访问」时代批 | 问你 | 访问「完全访问」时是 | 访问、审批人 | 宿主：`protectedWriteHit`（保护路径强制拒绝）、`outsideReason` | host_text：命令文本和文件工具里看得到的路径事前拦住，脚本内部的挡不住 | sandbox：沙箱挡住，不来问（%TEMP% 例外） | 无 |
| push 推送远端 | 问你（走推送卡片） | 问你 | 否 | 无 | 宿主：推送 / 合并卡片锁定预览的提交；当前工作区里助手自己跑 git 写强制拒绝 | host_text | 未实测 | 无 |
| merge 合并分支 | 问你（走合并卡片） | 问你 | 否 | 无 | 同上 | host_text | 未实测 | 无 |
| rewrite_history 改写提交历史 | 问你 | 问你 | 否 | 无 | 同上 | host_text | 未实测 | 无 |
| send_external 对外发消息 | 问你（规则上） | 问你 | 否 | 无 | **代码里没有哪条分类会得出这一类**：`classifyCommand` 从不返回 send_external_message。往外发的命令按远程变更走（问你、每次都问）：`gh issue comment` 这类是「改 GitHub / GitLab」，`Send-MailMessage`、`sendmail`、`mail`、`mutt`、`msmtp`、`swaks`、`git send-email` 是「往外发邮件或消息」（决定 85）；脚本里发消息的（`node -e` 里 nodemailer、`python -c` 里 smtplib）认不出 | 见左 | 未实测 | 只读角色开着时：决定 83 第二层的 message 类不交协调助手 |
| start_process 启动常驻进程或长任务 | 问你 | 不能启动（只读一轮直接报错） | 否 | 无（你批时可以「本任务内同范围」） | 宿主：`HostedProcessService`，进程由宿主启动，启动前审批（host_pre） | 走 MCP 工具，不经执行器 | 同左 | 无 |

能力表（执行器在哪个平台上实测过能事前挡住哪些）在 `GRANT_ENFORCEMENT`（packages/domain/src/task-grant.ts），只列了 Windows 上 Codex 0.166.0 和 Claude Code 2.1.325 的实测结果；macOS 全部「未实测」。

**库里留着的审批严格度**（0.4.0 挡发布 #6，监督线程 2026-12-16 定）：0.3.11 的项目页能按角色和单人设「审批严格度」（worktree_auto 工作目录内自动批准 / all 每条都审批 / high_only 只审批高风险），P4 团队委托改版按 Willem 2026-11-27 的决定去掉了入口（docs/phases/team-delegation/plan.md 4.1），库里留着的值界面上看不到也改不回。`runPolicy`（packages/application/src/project-policy.ts）把 high_only 一律按 worktree_auto 算（角色设置和单人设置都算）；all 原样传，实测（tests/integration/stored-strictness.test.ts）：有任务授权的那一轮（成员干活）和默认逐条相同，只是审计代码从 `allow:run_command_in_worktree` 换成 `allow:grant:run_commands`；没有任务授权的那一轮（审阅那一轮、单人模式下协调助手那一轮）用 Claude 时每条命令都问你（默认时审阅的只读命令、跑测试和单人的工作目录内命令直接放行），用 Codex 时两边一样（来问的都问你）。没有入口改回（已知限制）。以前 high_only 时风险不是「高」的请求宿主直接放行（审计 `allow:…:high_only`），只读角色用 Codex 时越过沙箱的写命令也会执行。

## 表二：不在任务授权里、宿主另外判的规则

| 规则 | 处理 | 能代批吗 | 设置改得了吗 | 在哪判（审计代码） | Claude | Codex | 评估开关的差别 |
|---|---|---|---|---|---|---|---|
| 任务已叫停 | 回 cancel | 否 | 否 | `onApprovalRequest`（`deny:cancelled`） | 同 | 同 | 无 |
| 开工会那一轮 | 只看项目里不敏感的东西放行，别的强制拒绝 | 否 | 否 | `justLooks`（`allow:look`）、`onApprovalRequest`（`deny:kickoff`） | 同 | 同 | 无 |
| 个人空间里不是纯只读的请求 | 强制拒绝 | 否 | 否 | `onApprovalRequest` + `readsOnly`（`deny:personal_readonly`） | 同 | 同 | 无 |
| 分支被移动了 | 强制拒绝 | 否 | 否 | `branchMoved` | 同 | 同 | 无 |
| 写同仓库其他工作树、git 管理目录 | 强制拒绝 | 否 | 否 | `protectedWriteHit`（`deny:protected_path`） | 命令文本、文件工具、权限请求里看得到的 | 同左（沙箱另外也挡） | 无 |
| 当前工作区里助手自己跑改仓库状态的 git | 强制拒绝 | 否 | 工作区方式 | `isGitWrite`（`deny:git_write`） | 同 | 同 | 无 |
| 只读一轮改文件 | 强制拒绝 | 否 | 角色隔离 | `onApprovalRequest`（`deny:readonly`） | 同 | 只读沙箱本来就改不了 | 无 |
| **远程变更**（发布、部署、远程登录和执行、远程传文件、云平台命令行、改凭据、上传、改 GitHub / GitLab、往外发邮件或消息、连别的机器上的数据库，决定 85） | 问你，每次都问，高风险，不带授权和指纹 | **否**（decideApproval 也拒） | 否（不看联网、审批人、完全访问、角色） | `asksRemoteChange` + `askApproval` 兜底，认法 `remoteChangeOf`（packages/domain/src/remote-change.ts）（`ask:remote_change:<类>`）；托管进程同样不按例外启动；决定 83 第二层返回 `remote` | 命令里写明的（含包装和转交、bash -c、cmd /c、powershell -Command、find -exec 里的，认法见 findings 决定 85）；包在项目脚本、make、变量里的，喂给 shell 的文字、内联脚本里起的进程、表里没登记的包装程序后面的命令、docker exec 进容器以后的命令、事先 export 的数据库地址和配置文件里的地址、只在跑测试或脚本时带的数据库地址（`DATABASE_URL=… npm test`）、别的迁移工具等认不出（指南「已知认不出来的写法」） | 来问的才看得到；沙箱默认关网，一般会来问；用户自己的 Codex 配置打开沙箱联网时看不到（未实测） | 无 |
| **认不得的 git 操作**（不在只读和本地写名单里的子命令、`git config` 写入、强改或删引用、带进来的配置不在无害名单里、命令名或子命令是变量或替换；2026-12-23） | 问你 | 否 | 否 | `gitAskOf`（`ask:git:<类>`）；当前工作区里强改或删引用归上面那条拒绝 | 命令文本；脚本文件和 npm run 里面调的看不见 | 沙箱里能跑的不来问 | 不交协调助手，不按本任务内同范围记住 |
| 读项目里的真实 `.env`（2026-12-31 Willem：直接读要他批） | 第一次拒绝，把变量名（不带值）告诉它；这一轮里再读，问你。`.env.example` 这类样例照常放行；程序自己拿 `--env-file` 当配置的不算读 | 否 | 否 | `guardsCredentials`（`deny:env_names`） | 命令文本、读文件工具 | 沙箱里读，不来问；挡不住 | 无 |
| 读项目里别的凭据文件（*.pem、*.key、id_rsa、.npmrc 这些） | 问你（敏感） | 否 | 否 | `guardsCredentials`、`readRoute` | 同上 | 同上 | 无 |
| 递归搜索会扫到凭据文件（按各工具真的读得到的范围：rg 默认跳过点开头和被忽略的，git grep 只看已跟踪的，Claude 的 Grep 工具跳过被忽略的；grep -r 和 PowerShell 都读） | 第一次拒绝并告诉它怎么排除，原样再来问你 | 否 | 否 | `guardsCredentials`（`deny:credential_sweep`） | 命令文本 | 同上 | 无 |
| package.json 里的脚本正文（npm test、npm run build） | 每次现读正文，按正文归类：有发布、远程变更、认不得的 git、直接打出凭据的问你；只读的轮次里脚本和任务开始时不一样、展开不全的代批 | 按归出来的类 | 同那一类 | `lookAtScripts`（`ask:script_credentials`） | 看得到正文；正文里 `node x.mjs` 那个文件、make、mvn、gradle 里面做什么看不到 | 沙箱里跑，不来问 | 无 |
| 太长、有换行，席位看不全 | 第一次拒绝并告诉它拆成几条，这一轮里再来问你（「我来批」时直接问你） | 拆开后按各条 | 审批人 | `askToSplit`（`deny:split_request`） | 能收到说明 | 协议里没有放说明的地方，直接问你 | 无 |
| 只读角色装依赖 | 第一次拒绝并说明不归它装，再来问你 | 否 | 审批人 | `routeByGrant`（`deny:readonly_install`） | 同上 | 同上 | 无 |
| 宿主判断时自己出错 | 拒绝并说明，不放行、不让执行器干等 | 否 | 否 | `deny:judge_failed` | 同 | 拒绝，没有说明 | 无 |
| 看远端地址（git remote -v、get-url） | 宿主先在它会跑的目录里跑一遍（目录不确定时项目根也看）：地址里没有凭据就按只列名字放行，有凭据就拒绝，把去掉凭据的结果给它 | 否 | 否 | `remoteLook`（`deny:git_remote_redacted`） | 同 | 同 | 无 |
| 读 git 凭据（.git/config、.git-credentials、git config） | 问你（敏感） | 否 | 否 | `SENSITIVE_GIT` | 同 | 同 | 无 |
| 叫醒看长任务结果那一轮读自己的日志 | 自动放行 | — | 否 | `readsOnlyJobLogs`（`allow:read_job_log`） | 同 | 同 | 无 |
| 答复轮（@ 某个助手、它没在干活） | 只读命令、跑测试放行；别的问你 | 否 | 否 | `replyReadsOnly`、`runsTestsIn`（`allow:reply_readonly`） | 同 | 同 | 无 |
| 只读角色（调研、审阅）的 Claude 命令 | 只读白名单、跑测试放行；别的：认得的形状（内联脚本、自己目录里的脚本文件、文本工具，决定 83 / 84）代批一次（`grantOp run_commands`、不带指纹），其余问你 | 认得的形状是 | 审批人 | `readOnlyCheck`、`runsTestsIn`；`READONLY_ROLE_OTHER_COMMANDS` | 见左 | Codex 用只读沙箱，不来问 | 无；第二层排除项目外、删除、联网、装依赖、git、写、系统、间接执行、往外发消息、远程变更、太长、看不见的字符 |
| 每一句都只读但有变量展开不出 | 按 read_outside（代批） | 是 | 审批人 | `grantOpFor` | 同 | 同 | 无 |
| 协调助手自己那一轮（对话） | 确定只读的命令放行（`allow:coordinator_readonly`），改文件问你，别的按只读角色走表一 | 跑测试、认得的形状、读项目外这些是；不是你本人说话开的那一轮只有认得的查看和跑测试是，别的直接问你 | 审批人；单人模式按单人设置 | `coordinatorReadsProject`、`routeByGrant` | 同 | 同 | 开着：跑测试拒绝（`deny:coordinator_test`），Claude 不给 PowerShell、Codex 不起子代理 |
| 对话里只读的助手要跑测试、构建，项目目录里正有助手在改文件 | 拒绝并说明，等它交付再跑 | 否 | 工作区方式 | `othersEditing`（`deny:tests_while_editing`） | 同 | 问你，没有这条说明 | 无 |
| 单人模式的那个助手 | 按单人设置的隔离和审批严格度（`runPolicy`；库里的 high_only 按 worktree_auto 算），默认和开发一样放行工作目录内的命令。不是用户本人在桌面或单聊里说的话开的那一轮（群里、外部客户端；外部客户端说过话之后、他再说话之前的任务事件）从只读起步：看和跑测试照常，改文件、会写的命令、联网、读项目外一律问你，卡片写明来源 | 按授权；从只读起步的那一轮否 | 单人设置 | `runPolicy`、`openedByOther` | 同开发 | 同开发 | 无 |

**席位等待期间**：请求里提到的每个文件（脚本、数据）和运行目录的 package.json、.npmrc 变了，席位的允许就不算数，交回你；脚本再引用的别的文件看不到。「本任务内同范围」绑定命令、脚本内容、包配置、授权版本，12 小时过期。

**Claude 的 Shell 停在哪**：`cd` 之后它会留在那个目录，请求里不带。宿主按放行过的 cd 记一个大概位置，只用来找文件；说不准时从项目根目录再看一遍，还说不准的代批。读凭据的判断两处都看。

## 从不到宿主的命令（Claude）

PalDock 启动 Claude Code 用 `--permission-mode default`、`--setting-sources ''`、`--strict-mcp-config`（packages/runtime-claude/src/claude-adapter.ts），只对 PalDock 自己的 MCP 桥用 `--allowedTools mcp__<桥>`。宿主只能处理 Claude Code 来问的请求：

- PalDock 的 MCP 工具：整体放行，不来问（交付、提计划这些由宿主自己的接口判）。
- Claude Code 自己认为只读的命令（cat、grep -r、git diff）**默认不来问**（2.1.358 离线实测；只写 Read 规则时 Bash 的 `cat .env` 照样不来问）。所以 PalDock 用 `--settings` 加了 ask 规则：Bash、PowerShell、Grep 全部来问，Read 只在文件名像凭据时来问；普通查看由宿主当场放行（`allow:look`），用户感觉不到。
- 仍然不来问的：Read 读普通文件、Glob。脚本自己打开的文件宿主也看不到。
- 所以表里「自动放行」以外的处理，只对**来问的**请求成立；脚本内部、运行时拼出来的动作宿主看不到（能力表的 host_text）。

Codex 用 `sandbox: workspace-write`、`approvalPolicy: on-request`（只读一轮 `read-only`）（packages/runtime-codex/src/codex-adapter.ts）：沙箱里能做的不来问，来问的都是要越过沙箱的。沙箱的联网、写入范围还受用户自己的 `~/.codex/config.toml` 影响（未实测）。

## 新执行器要回答的问题

接一个新执行器之前，按这张表逐格回答，答不上的在能力表里记「未实测」，派单前的提示会照实告诉你：

1. 它有没有沙箱？沙箱挡住的动作会不会来问宿主（还是直接失败）？哪些路径、联网是沙箱外的例外？
2. 哪些动作它自己放行、根本不来问宿主（读文件、搜索、它认为只读的命令、它自己的工具）？能不能关掉？
3. 来问的请求里，命令原文是否完整（有没有截断、包一层 shell）？改文件的请求里有没有路径？扩展权限的请求里有没有读写范围？
4. 能不能按次回答（允许一次 / 拒绝 / 取消），拒绝后它会不会换个写法重试？
5. 用户自己的配置文件（全局设置、MCP、沙箱选项）会不会被读进来、改变上面的答案？能不能只用 PalDock 给的？
6. 远程变更（表二那一行）它会不会来问？沙箱默认联网吗？
7. 只读一轮能不能真的只读（沙箱级别），还是只能靠宿主看命令文本？
8. 中途插话、叫停、续上原来的会话各是什么行为（AU-08 那样实测一次）。
