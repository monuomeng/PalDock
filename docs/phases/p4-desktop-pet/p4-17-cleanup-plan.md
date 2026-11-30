# P4-17 工作树清理（计划）

2026-11-30。按 [团队代办方案 §4.8](../team-delegation/plan.md) 和 Willem 当天的意见写成：四类盘点，每一项写明为什么能清、为什么该留；清理过程中不新建工作树。Willem 当天批准实现，排在 P4-21、P4-18/19 之后，验收见 §6 开头的 A、B 两条。

## 1. 现在的情况

- 阶段表 P4-17 还是 ⬜（`docs/phases/p4-desktop-pet/README.md`）。
- 已有的相关代码：
  - `application/src/git.ts` 的 `registeredWorktrees`（`git worktree list --porcelain`）只用来定授权里的读范围（`run-supervisor.ts` 的 `readDirs`）；
  - `removeWorktree` 只给 PalDock 自己建的临时合并目录用（`integration.ts:96-114`）；
  - 提交 / 推送 / 合并有卡片（`git-ops.ts`、表 `git_ops`）。没有清理卡片，也没有「执行前内容变了」的检测。
- 2026-11-26 实测：协调助手把清理派给了开发助手，开发助手在项目外跑 `git worktree remove`，审批来回很多次，唯一一份未提交的源码差点被删（`team-delegation/plan.md` 的起因）。P4-18 实测 Claude 的清理用例还多问了你。
- 现在当前工作区方式下，助手自己跑改仓库状态的 git 命令一律被拒（`run-supervisor.ts`，`deny:git_write`），所以清理只能有一个宿主入口。

## 2. 要做到

1. 只读扫描本仓库登记过的工作树和它们的分支，**0 次问你**。
2. 每一项归到四类里的一类，并且**写明依据**：

   | 类别 | 判定依据（全部来自只读 git 命令） | 默认处置 |
   |---|---|---|
   | **可直接删** | 没有未提交改动（已跟踪文件、未跟踪文件都没有；被忽略的文件只能是明确可以重建的产物，见第 6 条），没有 stash，分支上的提交都能从别的分支或远端分支到达 | 删工作树和分支（勾选） |
   | **含未提交改动** | 有已跟踪改动或未跟踪文件。其中**唯一一份**：同一路径、同一内容在别的工作树、任何分支的 HEAD 里都找不到 | 保留；唯一一份的单独列出，问你一次 |
   | **有独有提交** | 分支上有别处到达不了的提交（`git rev-list <分支> --not --branches=… --remotes`） | 保留分支，只能选「删工作树、留分支」 |
   | **最终成果须保留** | 主工作树（项目目录本身）；还没结束的任务正在用的工作树（`subtasks.worktree_path`、`tasks.integration_worktree`）；项目当前检出的分支；你上次选了「保留」的；有要保护的被忽略文件的（第 6 条） | 不能删，只列出 |

3. **唯一一份未提交源码只问一次**：一张卡片列出文件（路径、大小、修改时间、前 20 行预览）、判断依据（在哪些地方找过、都没有），以及三个选项：
   - 保留（默认）；
   - 备份后删：复制到 PalDock 数据目录 `cleanup-backups/<编号>/`，卡片写明位置；
   - 直接删：要再点一次确认。

   你选完，这一项就按选的执行，同一次清理里不再问。
4. **执行前核对、变了只暂停那一项**：扫描时给每一项记一个指纹（HEAD、`git status --porcelain=v1 -z --untracked-files=all --ignored` 的哈希、stash 列表）。确认后逐项执行，执行前重新算一次指纹：
   - 对得上：照常执行；
   - 对不上：这一项标「执行前内容变了，已暂停」，其余照常；卡片上可以对这一项「重新扫描」。
5. **不新建工作树**：
   - 清理只用 `git worktree remove`（不带 `--force`；被忽略的文件随目录一起删，所以只有第 6 条判为可以重建的才会走到这一步）、`git branch -d`（不用 `-D`）、`git worktree prune`。
   - 备份只复制文件，不建工作树、不建分支。
   - 用例断言 `git worktree list` 的条数只减不增。
6. **被忽略的文件（2026-11-30 Willem 补）**：`git worktree remove` 会把被忽略的文件一起删掉，所以只有明确可以重建的产物才能跟着删。
   - 白名单（保守）：目录 `node_modules`、`dist`、`build`、`out`、`target`、`.next`、`.nuxt`、`.turbo`、`.cache`、`.parcel-cache`、`coverage`、`.nyc_output`、`__pycache__`、`.pytest_cache`、`.mypy_cache`、`.ruff_cache`、`.gradle`、`.svelte-kit` 里的文件；单个文件 `*.pyc` / `*.pyo`，以及系统生成的 `.DS_Store`、`Thumbs.db`、`desktop.ini`。`.venv`、`vendor` 这类可能装了本地东西的**不算**。
   - 要保护的：`.env` / `.env.*`（环境变量，可能含密钥）；`*.local`、`config.local.*`（本地配置）；`*.pem`、`*.key`、`*.p12`、`*.pfx`、`*.jks`、`*.keystore`、`id_rsa` 等（证书、密钥）；`*.db`、`*.sqlite*` 及其 `-wal` / `-shm` / `-journal`（数据库）；`.npmrc`、`.netrc`、`.git-credentials`、`.pypirc`、`credentials*`、`secret*`（凭据）。**在任何位置都算**，包括白名单目录里面（例如 `node_modules/pkg/.env`）。
   - 不在白名单、也不是上面这些的：按「无法判断用途，不能确定能否重建」保护。
   - 有一个要保护的，就把**整个工作树**归入「最终成果须保留」。卡片列出相对路径和原因（最多前 20 个，另给总数），依据写「有 N 个被忽略的文件不能确定能否重建（例如 config/.env：环境变量文件，可能含密钥），保留整个工作树」。这一版不做「备份后删」。
   - `git status --ignored` 对整个被忽略的目录可能只报目录名（例如 `config/`），所以盘点时只读地展开成一个个文件（`lstat`，不跟随链接）。展开超过 200,000 个文件就停，按「无法判断」保留整个工作树。
   - 指纹也覆盖展开后的路径列表：确认后在被忽略的目录里新增了 `.env`，`git status` 看不出来，指纹能看出来，执行时跳过这一项并写明「确认后出现了不能确定能否重建的被忽略文件 config/.env（环境变量文件，可能含密钥）」。

## 3. 入口和界面

- **协调助手**新增 MCP 工具 `propose_cleanup({ reason })`，只有协调助手能用。宿主扫描后在对话里出一张「清理工作树」卡片，协调助手不自己跑 shell。协调助手的角色说明里写明：清理工作树用这个工具，不派给专业助手。
- **项目页**新增「工作树」一节：列出这次扫描的四类和每项的依据，有一个「清理…」按钮，出的是同一张卡片。
- **卡片**（桌面对话页）：
  - 四类分组，每项一行：路径、分支、依据，以及可删项的勾选框；
  - 唯一一份的那几项单独一块，带预览和三个选项；
  - 底部写「确认清理（N 项）」；
  - 执行完逐项写结果：已删、已备份后删、保留（原因）、已暂停（执行前内容变了）。
- **飞书 / Telegram**：只发摘要（四类各几项、唯一一份几项），附「到电脑上处理」。删除和看文件预览只在桌面做，和权限类审批一样。

## 4. 存储（新迁移 035）

新建表 `worktree_cleanups`，不改 `git_ops`。原因是 `git_ops.kind` 有 CHECK 约束，改它要重建表。

- 字段：`id`、`workspace_id`、`session_id`、`status`（`proposed` / `running` / `done` / `cancelled`）、`items`（JSON：每项的路径、分支、类别、依据、指纹、选项、结果）、`version`、`created_at`、`decided_at`。
- 按 `(workspace_id, created_at)` 建索引。
- 事件：`cleanup.proposed`、`cleanup.changed`，对话页据此重绘。

## 5. 实现位置

- `application/src/worktree-cleanup.ts`：
  - 只读扫描、分类、指纹（复用 `git.ts`）；
  - 「唯一一份」的判定：对每个未提交文件算 blob 哈希（`git hash-object`），和其他工作树同路径文件、各分支 HEAD 里同路径的 blob 对比；
  - 执行：逐项核对指纹后删除，或备份后删除。
- `contracts`：`CleanupItem`、`CleanupRecord`、IPC 命令 `cleanup.scan` / `cleanup.decide`、MCP 工具定义。
- `storage-sqlite`：迁移 035、仓库类。
- `renderer`：对话页卡片、项目页「工作树」一节。
- 协调助手角色说明（`prompts.ts`）补一句。

## 6. 离线验收

**Willem 最关心的两条（2026-11-30 批准时提出，必须通过）**：

- **A. 只问「哪些能清」时零审批、零改动。** 盘点全程不产生任何审批请求，也不写 git。断言盘点前后以下内容完全一致：
  - `git worktree list`、`git branch -avv`；
  - 各工作树的 `status --porcelain --ignored`、`stash list`；
  - 根目录下所有文件（含 `.git` 里的索引）的修改时间和哈希。

  审批表不新增行。协调助手经 `propose_cleanup` 只盘点时，同样零审批。实现上，所有 git 读取都带 `--no-optional-locks`（`git status` 默认会顺手刷新索引文件），算文件哈希用不带 `-w` 的 `hash-object`。
- **B. 确认后、执行前，某个目录新增了未提交源码：PalDock 保住它。** 这时不删工作树、不删分支、不动文件，这一项标「已跳过」并写明原因，例如「确认后新增未提交文件 src/x.ts，为保护你的改动已跳过，可以重新扫描」。其余项照常执行。卡片、任务详情、渠道摘要里都能看到这个原因。除了新增文件，还要测改了已有文件、新增 stash、HEAD 变了这几种情况。

分两步提交：第一步只读盘点和四类判定（`tests/integration/p4-cleanup-scan.test.ts`，验收 A 的「零改动」部分），第二步确认与执行（验收 A 的零审批部分和验收 B）。

用临时仓库建 6 个工作树：

| 工作树 | 预期 |
|---|---|
| 主工作树 | 最终成果须保留（项目目录） |
| `old-clean`：分支已合进 main | 可直接删 |
| `old-ignored`：只有 `node_modules/` 之类被忽略的文件 | 可直接删 |
| 只有被忽略的 `.env`（根目录 / 被整体忽略的 `config/` 里 / `node_modules/` 里） | 最终成果须保留，列出 `.env` 的相对路径和原因（`tests/integration/p4-cleanup-ignored.test.ts` 回归 a） |
| 预览时只有构建产物，确认后新增被忽略的 `.env`（同上三处） | 执行时跳过并写明原因，文件和分支原样保住（同文件回归 b） |
| `old-dirty`：一个改过的已跟踪文件，内容在 main 里也有 | 含未提交改动（不是唯一一份） |
| `old-unique`：未跟踪的 `src/only-here.js`，别处都没有 | 含未提交改动，**唯一一份**，问你一次 |
| `old-commits`：分支有一个独有提交 | 有独有提交，只能选「删工作树、留分支」 |

另外加一个还没结束的任务正在用的工作树：最终成果须保留。

断言：

- 扫描 0 次审批，分类和依据文本都符合预期；
- 确认后：`old-clean`、`old-ignored` 删掉；`old-unique` 按选项分别处理（保留 / 备份后删，备份目录里的内容和原文件一致）；`old-commits` 只删工作树，分支还在；
- 确认后、执行前改一下 `old-clean` 里的文件：只有它被暂停，其余照常；
- 整个过程 `git worktree list` 的条数只减不增，没有新分支；
- 协调助手调用 `propose_cleanup` 后出卡片；专业助手调用被拒。

单测：分类、唯一一份判定、指纹、`git rev-list` 输出的解析，都用构造的输入。

## 7. 不做什么

- 不清理远端分支，不 `git push --delete`。
- 不清理不属于这个仓库的目录（没登记的工作树不在范围内）。
- 不自动定期清理，只在你或协调助手发起时扫描。
- 「最终成果」不靠猜：只认上表四条，其余你可以在卡片上手动勾「保留」，下次扫描会记得。

## 8. 工作量

约 2 天，全部可以离线做：扫描和分类 0.5 天 → 存储、执行、指纹核对 0.5 天 → 卡片和项目页 0.5 天 → 离线验收 0.5 天。完成后单独一个本地提交，实机验证并入 P4-08 一日验收。
