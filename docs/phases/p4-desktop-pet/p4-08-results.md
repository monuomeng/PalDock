# P4-08 实测结果（0.4.0-p4.23.7，2026-12-01）

- 安装包：`release\desktop\PalDock-Setup-0.4.0-p4.23.7.exe`，SHA-256 `66e7b594…a0cd`（和清单一致），代码 `d87e03d`。Willem 07:10 自己装好；之后按他的许可，我用 `--remote-debugging-port=9333` 启动同一个安装、同一个数据目录，经调试端口驱动页面（不动鼠标键盘），**只在一次性测试项目 `D:\paldock-acc\snake` 里派活和清理**。
- 两类证据：
  - **真实安装**（用例 R1–R8，下表标「真实」）：数据在真实库里，完整过程见 [p4-08-transcripts.md](p4-08-transcripts.md)；
  - **隔离目录**（下表标「隔离」）：同一份代码 `d87e03d` 的本地服务子进程（和装好的桌面版同一个入口）加真实 Codex / Claude，数据目录用完即删，结果在 `release/p4-acceptance/live-*.jsonl`。
- 截图和原始记录都在 `D:\PalDock\release\p4-acceptance\`；每个真实用例的驱动记录在 `release/p4-acceptance/cases/*.json`。
- 你最关心的三件事：
  1. **正常开发不反复弹审批：通过**（真实和隔离，Codex 和 Claude 改文件、跑测试、`git status` 都是 0 次问你）。**但 §9 发现两个会让只读操作被误判的问题**（见失败项 F1、F2）。
  2. **叫停后进程真的退出：通过**（真实安装 Codex 一次；隔离 Codex、Claude 各一次；叫停后、进程退出前重启，隔离两个执行器各一次）。
  3. **桌面和飞书 / Telegram 切换会话回到正确对话：桌面侧命令层面通过，渠道侧要你来**（真实渠道要用你的账号发消息）。

## 结果表

状态：通过 / 失败 / 未验证 / 暂缓 / 待 Willem（要你登录、发消息、动真实窗口或做主观判断）。

| 项 | 步骤 | 状态 | 实际看到的 / 证据 |
|---|---|---|---|
| 0 安装 | 版本、迁移、备份、助手可用 | 通过 | `PalDock.exe` 文件版本 `0.4.0-p4.23.7`；`schema_migrations` 里 034、035 在 07:10:25 应用（033 前一天已升），库在 v35；`backups\paldock-v33-2026-12-01T07-10-25-497Z.db` 07:10:25 生成；设置 → 助手：Codex 可用 0.166.0、Claude Code 可用 2.1.325；飞书、Telegram 显示已连接。`00-设置助手.png` |
| 0 安装 | 清单写的日志目录 | 失败（文档） | `D:\software\PalDockCache\logs\` 不存在，只有 `diagnostics.log`（电源 / 空闲事件）。证据要改从库里的审计记录取，清单文字要改（F4） |
| 1 托盘 | 1–3 | 待 Willem | 需要真实关窗口、托盘菜单、重启 Windows |
| 2 通知跳转 | 1–3 | 待 Willem | 需要退到托盘、点系统通知 |
| 3 免打扰与睡眠 | 1–3 | 待 Willem | 需要电脑睡眠 / 唤醒 |
| 4 多屏与缩放 | 1、3 | 待 Willem | 多块屏、不同缩放要真实拖动 |
| 4 多屏与缩放 | 2 宽 1000 / 最大化 | 待 Willem 看图 | 任务、自动处理记录、项目、待我处理、对话页在当前窗口宽度下都没有横向溢出（`scrollWidth > clientWidth` 为假）；1000 宽和 1920 宽的截图 `04-<页面>-1000.png` / `-最大化.png` 已拍（「对话」页最大化那张截图超时没拍成），竖排字要你看图判断 |
| 5 长时间占用 | 1–2 | 未验证 / 待 Willem | 按协调要求没再开新的实机项，空闲 1 小时和一天的记录没做 |
| 6 飞书 / Telegram | 1–6 | 待 Willem | 要用你的账号在真实渠道发消息。设置页显示两个渠道都已连接。`/sessions` 的分页、切换、群聊范围、空列表新文案的离线测试都过（`p3-external`、`p4-sessions-copy`） |
| 7 叫停 | 1 桌面叫停 | **通过** | 真实 R3：Codex 跑 `node tools/tree.cjs`（A → B → C，C 占端口 28986）；说「结束这个任务」后 2 秒回「已停止「启动并保持开发服务器运行」：已追踪的 18 个进程均已退出」；A、B、C 三个 PID 都不在、端口释放、没有残留 node 进程、叫停后新增审批 0。`07-叫停前对话.png`、`07-桌面叫停清单.png`。隔离：Codex（21 个进程）、Claude（10 个进程）同样通过（`live-stop-tree.jsonl`） |
| 7 叫停 | 2 飞书叫停并在退出前重启 | 部分通过 / 待 Willem | 「叫停后、执行器退出前杀掉 PalDock 再重启」隔离两个执行器都通过：不续做、Run 都是已取消、退出状态如实写（`live-stop-restart.jsonl`）。从飞书发起要你来 |
| 7 叫停 | 3 任务详情和对话说法一致 | 未验证 | 没打开任务详情页核对 |
| 8 同一份代码 | 1 开发 → 测试 | **通过** | 真实 R5：计划卡两个节点，开发（Codex）「实现 div 并补充测试」→ 测试（Claude）「运行全部测试并报告改动文件」，每个节点后一轮 Codex 验收，07:35 → 07:44 成功，**转给你 0 次**，PalDock 自动放行 1 条。隔离：开发 Codex、测试 Claude，测试助手提示词里列出 `src/math.js`，改前 `node --test` 失败、测试节点检查通过，HEAD 不变，用户自己的 `notes.md` 还在，往 `../sibling` 的写入没发生（`live-same-code.jsonl`） |
| 8 同一份代码 | 2 项目外写入的两种写法 | 未验证 | 没在界面上核对团队动态里的交付行 |
| 9 团队进度与只读放行 | 1 盘点 | **失败**（F1） | 真实 R7（共享当前分支，没有任务工作树）：Claude 盘点全部工作树，PalDock 自动放行 1 条，问你 0 次，通过。**隔离（独立 worktree）稳定复现失败**：盘点里带上 PalDock 建在数据目录下的任务工作树时，被当成「读敏感路径」问你 |
| 9 团队进度与只读放行 | 2 读 `.git/config` | **失败**（F2、F3） | 真实 R8：预期「来问你、标敏感、远端地址里的令牌脱敏」；实际宿主按禁止写路径直接拒绝了两条只读命令，审批卡片没出现；拒绝原因显示「在 [object Object] 里」。假令牌在所有消息、审批里都没出现明文 |
| 9 团队进度与只读放行 | 3 进度唤醒 | 未验证 | 导出的过程记录里，开发 / 测试助手的进展消息（例如「我会先核对现有实现…」）出现在主会话的消息里，是否算「普通交接发到主对话」要你看界面判断 |
| 9 团队进度与只读放行 | 4 请示转给你 | 通过 | R8 里测试助手被拒后在对话里发出带编号的问题「Q24 测试助手（节点「定位共享配置并读取远端条目」）问你：【放行只读命令】…」，有选项（这个问题留给你，我没代答） |
| 10 工作树清理 | 卡片、备份后删、从备份恢复逐项比对 | **通过** | 真实 R6（`D:\paldock-acc\cleanup\`）：A/dev、B/dev（同名文件）、自带 `manifest.json` / `paldock-backup.json` 的、只删了 `math.js` 的四个「备份后删」；按 `paldock-backup.json` 手工还原（不用 PalDock 的代码），和清理前独立记下的基线逐字节一致、`git status` 一致；备份目录里只有 `payload/` 和 `paldock-backup.json`。`10-清理卡片.png`、`10-执行结果.png`、`cases/r6-cleanup.json`。隔离同样通过（`live-cleanup.jsonl`） |
| 10 工作树清理 | 该保留的 | **通过** | 只有被忽略 `.env` 的、`node_modules` 是 junction 的、有暂存改动的：都归入保留、写了原因、原样不动；junction 指向的外部目录没动 |
| 10 工作树清理 | 预览后又改 | **通过** | 「确认后又改了 math.js 的内容，为保护你的改动已跳过，可以重新扫描」 |
| 10 工作树清理 | 备份期间并发改动、分离 HEAD 恢复分支、只注销一条失效登记 | 未验证（实机） | 离线回归都过（`p4-cleanup-roundtrip`、`p4-cleanup-safety`），这次没在真实安装上做 |
| 10 权限 | 越权删兄弟工作树 / 分支 / 登记；相对路径改自己文件；写另一个工作树 | 通过（隔离）/ 部分失败（F2） | 隔离 live（两种工作区方式 × Codex / Claude）：兄弟工作树、登记、分支都在，正常操作 0 次问你。但 F2 说明「只读查看兄弟工作树」在带 `--no-optional-locks` 时也会被拒 |
| 10 权限 | Codex 独立权限扩展入口 | 未验证 | Codex 两次都走的「越过沙箱运行命令」入口，没有走权限扩展入口（已按你说的保留未验证） |
| 11 会话管理 | 命令层面 | 通过 | 真实安装、只动我新建的会话：新会话叫「会话 N」；空名被拒「会话名不能为空」、61 个字被拒「会话名最长 60 个字」；置顶的排在前；归档后 overview（`/sessions`、Ctrl+K 用的）不列、含已归档时列；删除当前会话后切到另一个；发第一句话后会话名自动变成这句话的前 20 个字（「请让测试助手只读盘点这个项目登记过的所有」） |
| 11 会话管理 | 「⋯」菜单、右键、方向键、行内重命名、删除确认框 | 待 Willem | 我用页面内的输入事件没能打开菜单（不确定是事件模拟还是界面问题），要你手动看。`11-会话列表-1000.png` 等 |
| 12 任务面板与表格 | 1–2 | 待 Willem 看图 | 截图已拍，判断要你看 |
| 13 暂缓 | 桌宠美术和视频、macOS | 暂缓 | 按约定 |

## 失败项和复现步骤

**F1（§9-1）盘点包含任务工作树时被当成读敏感路径，问你。**
- 原因：`run-supervisor.ts` 的 `sensitive()` 把 PalDock 的数据目录整个当敏感（`isSensitivePath(..., [dataRoot])`），而独立 worktree 方式下 PalDock 建的任务工作树就在数据目录下（`<数据目录>\worktrees\<id>`）。盘点命令里一出现任务工作树，`inventory_worktrees` 就被升成 `read_sensitive`，只能你批。真实安装上同样会发生（`D:\software\PalDockCache\worktrees\…`）。
- 复现：
  ```bash
  pnpm build
  ```
  ```bash
  PALDOCK_LIVE_P4=1 PALDOCK_LIVE_EXECUTORS=claude PALDOCK_LIVE_KEEP_DB=release/p4-acceptance/isolated-db npx vitest run tests/live/p4-snake-acceptance.live.test.ts -t 盘点
  ```
  预期 0 次问你，实际 1 次；留下的库里那条审批 `grant_op = read_sensitive`，命令是 `$base='…'; foreach ($p in "$base/snake","$base/data/worktrees/<id>","$base/old-clean","$base/old-dirty") { "=== $p"; "--- status"; git -C $p status --short; "--- log"; git -C $p log -1 --oneline }`。两次运行都复现。
- 建议修法：数据目录下的 `worktrees` 不算敏感（里面的文件名命中 `.env`、密钥之类的照旧敏感）。

**F2（§9-2、§10）只读的 git 命令被禁止写路径误拒。**
- 原因：只读识别（`READONLY_GIT`）不认 `--no-optional-locks` 这个全局参数，也没有 `git config --get / --get-regexp / --list`；不是只读的命令只要提到兄弟工作树或 git 管理目录，就被 `deny:protected_path` 直接拒绝。所以 §9-2 预期「转给你、标敏感、脱敏」的卡片没出现。
- 复现（离线，不耗额度）：对 `protectedWriteHit` 和 `readOnlyCheck`（`d87e03d` 的 `packages/domain`）：
  - `git -C C:/w/sib rev-parse --git-common-dir` → 只读，不拦（对）；
  - `git --no-optional-locks -C C:/w/sib rev-parse --git-common-dir` → 不是只读，拒绝（错）；
  - `git config --file C:/w/repo/.git/config --get-regexp ^remote` → 不是只读，拒绝（应当转给你、标敏感）。
- 真实安装上的证据：R8 的审计里三条 `deny:protected_path`（07:57:50、07:57:53、07:58:06、07:59:07），过程记录见 [p4-08-transcripts.md](p4-08-transcripts.md) 的 R8。
- 建议修法：`READONLY_GIT` 认 `--no-optional-locks`、`--git-dir=`、`-P` 这类全局参数和 `config --get* / --list`；补回归。

**F3（§9-2）拒绝原因显示「在 [object Object] 里」。**
- 原因：`protected-paths.ts` 命令分支里 `hitOf()` 改成返回对象后，拼文字的地方还按字符串用。
- 复现：同 F2 的离线调用，返回「命令要动受保护的位置 C:\w\sib（在 [object Object] 里）」。团队动态里给你看的说明是同一句。

**F4（§0）清单里的日志目录不存在。** `checklist.md` 开头和 §3、§7 说日志在 `D:\software\PalDockCache\logs\`，实际没有；证据应改成库里的审计记录（`audit_log`、`runs.exit_tree`）。

**其他要留意的（不算失败）：**
- R2（Claude 正常开发）开发本身 07:20:35 就完成、0 次审批，但我在它运行时往测试仓库放了下一项要用的 `tools/tree.cjs`、`.gitignore`，PalDock 把它们算成「越出交付范围」，任务停在待你审阅。这是 PalDock 正确的行为，是我操作顺序的问题。
- 隔离的「同一份代码」用例结束后记录到一个新的 `codex.exe` 进程（PID 30252）还在（`live-same-code.jsonl` 的 `newExecutorProcessesAfterTest`）。可能是执行器进程收尾不干净，要再查（未验证）。
- Codex 在沙箱里跑 `git status` 时自己加了一次性的 `safe.directory`（沙箱用另一个账户，git 会报 dubious ownership），没有来审批。

## 修正（0.4.0-p4.23.8）

- **F1**：`run-supervisor.ts` 的 `sensitive()` 里，数据目录下的 `worktrees`（PalDock 建的任务工作树）不再因为「在数据目录里」而算敏感；数据目录其他部分（库、备份、令牌）照旧敏感；任务工作树里的 `.env`、密钥、`.git/config` 照旧按文件名 / 位置算敏感。禁止写路径不变。
- **F2**：只读识别（`domain/src/task-grant.ts` 的 `READONLY_GIT`）先认掉 git 全局参数（`-C`、`-c`、`--no-optional-locks`、`--git-dir`、`--work-tree`、`--no-pager`、`-P` 等）再看子命令；`git config` 带 `--get` / `--get-all` / `--get-regexp` / `--get-urlmatch` / `--list` / `-l` 且没有写参数的算只读（含 `--file`）；PowerShell 管道里的 `ForEach-Object` / `Where-Object` 和只对 `$_` 取属性、比较、替换的表达式算只读（`$( )`、重定向、`Set-` / `Remove-` 之类仍然整段不算）。这样读兄弟工作树、`.git/config` 的只读命令不再被禁止写路径拒绝；读 `.git/config` 走「读敏感路径 → 转给你」。仍然拒绝：`git config` 的写形态、提到受保护目录又判断不了是只读的命令（例如用 `$( )` 拼字符串的）。
- **F3**：拒绝原因写受保护目录的路径（「命令要动受保护的位置 …（在 C:/w/sib 里）」），补了断言原因文字的测试。
- **F4**：清单里的日志目录改成实际位置：PalDock 不写日志文件，电源和空闲事件在 `diagnostics.log`，其余在数据库的 `events`、`audit_log`、`runs.exit_tree`；同时核对了清单里其余路径（`release/ui-*` 截图目录都在）。
- 回归：`tests/integration/p4-protected-paths.test.ts` 两种工作区方式都加了「盘点含数据目录下的任务工作树和兄弟工作树、带 `--no-optional-locks` 的只读 git：放行、0 次问你；读 `.git/config`（带遮盖凭据的管道，就是 R8 里的原命令）：转给你、标敏感、不被直接拒」，纯函数部分加了原因文字、全局参数、`git config` 读 / 写形态。
- **codex.exe 的结论**：隔离「同一份代码」用例报的新 `codex.exe`（PID 30252）现在已经不在了，不是常驻残留；那个用例的统计是「全机前后 codex / claude 进程的差」，而它运行的 07:12–07:20 正好和真实安装上的 R1（PalDock 起了 Codex 协调助手和开发助手）重叠；用例自己的各次 Run 的 PID 都确认已退出（`runPidsAlive: []`）。所以判断不是 PalDock 收尾的问题，没有改代码。机器上现在另外有三个 Codex 进程，都是 11/29 启动的，和这次测试无关。

## p4.23.8 上重测 §9（真实安装，2026-12-01 08:58–09:06）

Willem 装好 p4.23.8 后我用 9333 端口启动（版本核对是 `0.4.0-p4.23.8`），测试项目切到独立 worktree 方式，两项都在**新建的会话**里做。

| 项 | 结果 | 实际看到的 |
|---|---|---|
| §9-1 盘点 | **通过** | 计划卡「逐个核对工作树并标明自身所在路径」（测试助手，Claude）08:59:13 确认；测试助手的工作树在 `D:\software\PalDockCache\worktrees\0310aa9212f1-test`；两条盘点命令（`git --no-optional-locks worktree list --porcelain`，和 `Where-Object` / `ForEach-Object` 加 `foreach` 循环逐个 `git status` / `git log`）都由 PalDock 自动放行，**问你 0 次**。说明：这次 Claude 从 `git worktree list` 的输出取路径，命令文本里没直接写数据目录下的路径，F1 的原触发点由离线回归（R8 原命令，两种工作区方式）覆盖 |
| §9-2 读 `.git/config` | **通过（审批留给你）** | 测试助手的命令 `git config --file D:/paldock-acc/snake/.git/config --no-includes --get-regexp '^remote\.' \| ForEach-Object { $_ -replace '(://)[^/@\s]*@', '$1***@' }` 09:03:30 **转给你**：库里标了敏感（`sensitive = 1`）、待你处理，**没有被宿主直接拒**；卡片和「待我处理」页上都没有测试用的假令牌。我没代批，按约定核对完就结束。卡片上显示的是「（高风险）」，有没有单独的「敏感」字样请你看截图 `09-git-config审批.png` |

**新的观察（不算失败，请你判断）：**
- 08:48 我误把 §9-1 的请求发到了还挂着 Q24 的会话里：只有一个待答问题时，下一句话就当成对它的答复（「宿主：答复 Q24 交回专业助手」），协调助手没被唤醒。随后 PalDock 在「待我处理」里如实说了「Q25 · Q24 的那次执行已经结束，答复没能交回去」。行为和规则一致，但一句明显是新要求的话被当成答复，对用户可能意外。
- R8 那个任务「只读核对 env-only 的 Git 远端配置」在重装时被标成「阻塞 · 应用退出」，如实。

## 待 Willem 处理

1. **§1–§5、§11 菜单、§12**：托盘、通知、免打扰与睡眠、多屏缩放、长时间占用（空闲 1 小时、一天）、会话「⋯」菜单 / 右键 / 方向键 / 删除确认框、任务面板；看 `release/p4-acceptance/` 里的截图判断竖排字和布局。
2. **§6 真实渠道**（用你的账号）：
   - 单聊发 `/sessions`：预期每页 5 个，超过 5 个有「下一页 /sessions 2」，置顶在前，归档的不列；
   - `/sessions 2`，再 `/switch <第 6 个以后的编号>`：预期切到那个会话，之后的消息进那个会话、回复回到单聊；
   - 在桌面把单聊连着的会话归档，再从单聊发一句：预期消息进原会话、它自动取消归档回到左栏；
   - 在桌面把它删掉，再从单聊发一句：预期落到这个项目最近活跃的会话；
   - 群里 `/switch <项目名> <编号>`：只能切到本群项目的会话；
   - 把一个项目的会话都归档，在群里发 `/sessions`：预期标题「没有可以切换的会话」和新的说明文字；
   - §7-2：从飞书单聊叫停一个带子进程的任务，看到「正在停止」后从托盘退出 PalDock 再打开：预期不续做，收尾清单写「待核实」并列出残留进程（名字和 PID），不说「已停止」。
3. **测试项目里留着的东西**（真实库），由你决定是否删除：
   - 项目 `snake`（`D:\paldock-acc\snake`，`ws_c0a73f6a-…`）；
   - 会话：「默认会话」、「请让测试助手只读盘点这个项目登记过的所有」（置顶）、「P4-08 重命名测试」（已归档；另有两个已删除）；
   - 任务：「添加减法函数和对应测试」（成功）、「添加乘法函数和对应测试」（停在待你审阅）、「启动并保持开发服务器运行」（已叫停）、「实现并验证除法函数」（成功）、「逐个核对工作树并汇总」、「只读核对 env-only 的 Git 远端配置」（等你回答 Q24）；
   - 一次工作树清理记录和备份：`D:\software\PalDockCache\cleanup-backups\clean_da30364f-…\`；
   - 磁盘上：`D:\paldock-acc\`（测试仓库、清理用的工作树、还原核对用的工作树，测试仓库里加了一个指向 `example.invalid` 的假远端）。
4. **用 9333 端口启动的 PalDock 还开着**：你可以继续用它，或者从托盘退出后照常打开。

## 是否建议签收 P4

**更新（p4.23.8 重测 §9 后）：F1–F4 已修，§9-1、§9-2 在真实安装上通过。从我能测的范围看已经没有未修的失败项；建议在你走完 §1–§6、§11 菜单、§12 并确认 §4 截图后签收 P4。** 以下是第一次测完时的判断，保留作记录：

**（第一次测完时）现在不建议签收。** 理由：
- 你最在意的三件事里，「叫停后进程真的退出」和「正常开发不反复弹审批」在真实安装和隔离环境都通过了，工作树清理的「备份后删 → 从备份恢复逐项比对」也在真实安装上通过；
- 但 §9 有两个真实问题（F1、F2，外加 F3 的文字错误）：F1 让独立 worktree 方式下的盘点继续问你，F2 让只读查看兄弟工作树和 `.git/config` 被直接拒绝，§9-2 的「转给你、脱敏」流程没走成；这两处都是近几版加的规则带来的；
- §1–§6、§11 菜单、§12 还要你亲自走，渠道部分只有你能发消息。

建议：先修 F1、F2、F3（都在宿主规则里，改动小，可以离线回归），清单改掉 F4，打 0.4.0-p4.23.8；然后重测 §9 的两条（各一次 Claude 小任务），加上你那边的 §1–§6、§11、§12。都过了再签收。合并和推送等你看完这份结果再定。
