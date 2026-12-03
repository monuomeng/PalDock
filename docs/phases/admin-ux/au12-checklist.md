# AU-12 整轮验收清单

本轮（管理端改版）最后一次整体验收，P4 签收三组也在这一版上重做。每一项写四样：怎么做、耗不耗额度、证据存哪、怎样算过。
耗额度的项每项只走一次、目标尽量小；第 4 节末尾有合计，监督线程一次报给 Willem 批，批了才跑。

通用规矩：

- 不碰 Willem 装着的 PalDock（`D:\software\PalDock`）和数据目录（`D:\software\PalDockCache`），除了第 0 节里写明的「整份备份」和他自己选的安装。
- 设备上干活只用 `D:\PalDock-verify` 和临时目录。
- 截图和录屏存 `release\ux-acceptance\<节号>-<简述>.png`（录屏 `.mp4`）。
- 结果写进 `docs/phases/admin-ux/au12-results.md`：每项一行，写过 / 没过、证据路径、没过的原因。

## 0. 安装包和升级

### 0.1 版本号（已在仓库里）

- 版本号只写在一处：`apps/desktop/package.json` 的 `version`，现在是 `0.4.0-ux.3`。
  - 安装包文件名和 app.asar 里的版本由 electron-builder 从这里取。
  - 本地服务的 `SERVICE_VERSION` 在 `pnpm build`、`pnpm typecheck` 和跑用例前，由 `scripts/gen-version.mjs` 生成到 `apps/local-service/src/version.ts`（这个文件不进仓库）。运行时不读 package.json。
  - 设置页最后「关于」写着「PalDock 版本 · 数据库第 N 版」。
- 用例 `apps/local-service/src/version.test.ts` 核对：
  - 两处版本一致；
  - 这一版比 `0.4.0-p4.24.3` 和 `0.4.0-ux.2` 都新，比 `0.4.0` 早。
- 冒烟多了一项：「关于」的版本等于 package.json，数据库版本等于最后一个迁移号。冒烟现在是 41 项。
- 降级：electron-builder 26.18.0 的 NSIS 模板里没有比版本的步骤（装新版 = 卸旧版再装），也没用 electron-updater，所以盖装在 p4.24.3 上不会被当成降级拦下。按 semver 比，`0.4.0-ux.3` 也比 `0.4.0-p4.24.3` 新（预发布段 `ux` 排在 `p4` 后面）。
- 以后打包**不再**传 `-c.extraMetadata.version=…`：传了的话安装包版本会和「关于」里的版本对不上。换版本就改 package.json，单独提交。
- 合进 master 发正式版时改成 `0.4.0`。

### 0.2 打包前的关卡

1. **CI**：要打包的那个提交，CI 第 1 次运行在 Windows 和 macOS 上都要过。不重跑，不在 Willem 电脑上跑全量 `pnpm test`。
2. **设备上**（`D:\PalDock-verify`，取那个提交，工作树干净）：
   - `pnpm install --frozen-lockfile`，然后 `pnpm build`。
   - 冒烟跑 3 次：`node scripts/ux/e2e-smoke.mjs --out <临时目录>`，每次都要 41/41。以前有过 1/6 的失败记录，3 次里有一次不过就不打包，把那次的证据交回来。
   - `node scripts/ux/render-checks.mjs`：要求全部 PASS。
   - 进程树那组单独跑：`pnpm vitest run tests/integration/p4-stop-tree.test.ts tests/integration/p4-cleanup-*.test.ts`（现在共 7 个文件），全过。
3. **在他数据的拷贝上验升级 35 → 58**：
   - 把 `D:\software\PalDockCache` 拷到临时目录，原目录只读不写。
   - 用 `D:\PalDock-verify` 的构建指向这份拷贝启动一次，看到这些：
     - 先自动备份（`backups\paldock-v35-*.db`）；
     - 迁移到 58；
     - 项目数、任务数、对话数、审批数和升级前一样；
     - 任务页、审批、运行记录都能打开。
   - 只报数字，不报任何对话、任务、日志的正文。
   - 用完删掉拷贝，回报里写明已删。
4. 以上都过了才打包。

### 0.3 打包和记录

- 在 `D:\PalDock-verify\apps\desktop` 下执行：
  - PowerShell 里先设 `$env:ELECTRON_BUILDER_BINARIES_MIRROR='https://npmmirror.com/mirrors/electron-builder-binaries/'`；
  - 再执行 `pnpm exec electron-builder --win nsis --publish never`。不加 extraMetadata。
- 记录以下几项，写进 findings 和 au12-results.md 第 0 节：
  - 安装包路径 `release\desktop\PalDock-Setup-0.4.0-ux.3.exe`；
  - 字节数；
  - SHA-256（`Get-FileHash -Algorithm SHA256`）；
  - 对应的提交号。
- ux.2 的安装包不挪动。参考：ux.2 来自 0115ad9，125,256,807 字节，SHA-256 `EDE00C74…31C0BF`。
- 打包过程不调用模型，不耗额度。

### 0.4 安装（谁来装由 Willem 在卡片上选）

- 不管谁装，先把 `D:\software\PalDockCache` **整份**拷一份做备份，记下备份路径和大小。
- 装之前先退出旧版，托盘里也要退出。装到原位置。
- 启动后核对：
  - 设置页「关于」是 `PalDock 0.4.0-ux.3 · 数据库第 58 版`；
  - `backups\` 里多了一份 `paldock-v35-*.db`；
  - 项目和各项目的助手名单都在。
- 证据：`0-install-about.png`，加上上面那些数字。
- 不耗额度。

### 0.5 从备份恢复演练

- 条件和 0.2 第 3 步一样：临时目录里的拷贝，原数据只读，只报数字，用完删掉。
- 步骤：
  1. 在拷贝上先升级到 58；
  2. 按 findings 里写的恢复步骤，用 `backups\paldock-v35-*.db` 换回去；
  3. 用旧版（p4.24.3 的构建）或只读核对脚本确认数据库版本回到 35、各项数字和升级前一致。
- 步骤和结果写进 findings。
- 不耗额度。

### 0.6 只读核对脚本（装好后在设备上跑）

- 用只读方式打开数据库（`file:…?mode=ro`），不写、不建表、不跑迁移。
- 只输出数字：
  - 数据库版本；
  - 各表行数（项目、任务、对话、审批、运行）；
  - 备份文件在不在、多大；
  - app.asar 里 package.json 的版本；
  - 用量页近 30 天按项目的合计，和直接用 SQL 算的结果逐行比对，输出「一致 / 不一致的行数」。
- 不输出任何对话、任务、日志、提示词的正文，也不输出项目名和路径（用编号代替）。

## 1. P4 签收三组（原 p4-signoff-steps，在 ux.3 上重做）

- **第 1 组：真实工作日**。免打扰 2 小时加例外项目、重启和睡眠、摘要、空闲与全天用量。这一组就是 Willem 正常用一天，额度算在他自己的工作里，不另外跑。
- **第 2 组：飞书**。
  - /sessions 翻页、/switch、归档和删除兜底、叫停、退出重开；
  - 第 6 步：飞书发起的任务被拒或没达成时，飞书收到一次带原因和做法的问题。
- **第 3 组：桌面走查**。三处数据核对、托盘、通知跳转、多屏缩放。
- P4 冻结时没在真机验过的三处：
  - e1d9f04：目标没达成不算完成；
  - 82a1bcf：审批卡片改成人话；
  - 91dea89：协调助手不重复。
- 证据：`1-<组>-<步>.png`。
- 额度：第 2 组和三处重测见第 4 节末尾的合计。

## 2. tree.cjs 原样重做（AU-00 + AU-14）

- 那句话从飞书原样再发一次。
- 走完这一串：
  1. 预检发现 tools/ 没提交，先问你；
  2. 你选共享当前分支；
  3. 审批启动；
  4. 宿主启动；
  5. 任务群显示运行中、任务完成；
  6. 退出再打开 PalDock 后状态如实；
  7. 在任务群停掉。
- 证据：每一步一张截图，加上进程树核对的数字。
- 额度见合计。

## 3. 主线和两种情况（AU-09 / AU-10）

- 占位。前提：AU-08 实测完，AU-09、AU-10 做完，现在还卡着。
- 写法照 plan 的 AU-12 段：主线、共享工作区和允许并行、重启三个时点、改动归属。
- 前提满足后再补步骤和额度估计。

## 4. 各 AU 留到真机的核对项

模型一栏是脚本参数或设置里那个角色当前的模型。开跑前在设置页「助手」里读一遍，把实际模型填进结果。

| 项 | 做什么 | 执行器 / 模型 | 估计轮数 |
|---|---|---|---|
| AU-08 插话实测 | `node scripts/ux/au08-steer.mjs --repeat 1`：Codex C1–C5 + 映射核对 2；Claude L1–L4 + 回放对照 2 + 映射核对 2 | Codex 默认模型、`--codex-effort low`；Claude `--claude-model haiku` | Codex 7 + Claude 8 = **15**（`--repeat 3` 是 37） |
| AU-11 金额 | 订阅登录跑一次 Claude Code，看 result 里有没有 total_cost_usd、数是多少；Codex 看一轮 app-server 通知原文里有没有金额 | 两边各用开发助手当前的模型 | 和下一行共用，不另算 |
| AU-11 续做 token | Claude 同一会话连续两次 Run，看第二次的数是不是累计；Codex 续做一次，看续做后第一条通知的 total 和 last | 同上 | Claude 2 + Codex 2 = **4** |
| AU-11 用量页对账 | 用量页的数和只读核对脚本算的对一遍 | 不用模型 | 0 |
| AU-13 开工会 | 两个角色的计划，确认后看执行器是不是真的调 kickoff_questions；开完会就叫停，不派工 | Codex、Claude Code 各一次（协调、开发、测试三角色当前的模型） | 每边：提计划 1 + 两个成员各 1 + 协调助手作答 1 = 4，共 **8** |
| AU-14 飞书批准启动和 /stop | 让开发助手起一个本地端口，飞书上批，再在飞书 /stop | Claude Code（开发助手当前的模型） | 协调 1 + 开发 1 = **2** |
| AU-14 退出对话框和防睡眠 | `node scripts/ux/au14-device.mjs --manual`，要 Willem 在场 | 模拟执行器 | 0 |
| AU-14 电脑真的重启 | 重启后看合并说明 | 用上面那一项留下的任务 | 0 |
| AU-16 个人空间读敏感路径 | 让协调助手读数据目录里的 paldock.db，看宿主有没有收到审批请求 | Codex、Claude Code 各一次（协调助手当前的模型） | **2** |
| AU-16「记一下」 | 两边各说一次，看协调助手有没有照实说记不下来 | 同上 | **2** |
| AU-16 没有项目时飞书发话 | 看回执是不是写「在个人空间里答复」 | 协调助手 | **1** |
| AU-16 /use 之后 | 看话是不是进了项目的对话 | 协调助手 | **1** |
| AU-01 / AU-12 切页 | 切页超过 100 毫秒、旧页面还没换骨架时，旧页面上的按钮仍能点 | 不用模型 | 0 |

- **第 4 节合计：约 35 轮**。其中 Codex 约 16、Claude 约 19；按 `--repeat 3` 跑 AU-08 是约 57 轮。轮数按每轮正常结束算，超时或失败的那轮不自动重试。
- 第 1–2 节另外要的轮数（估计）：
  - 第 2 组飞书约 6 轮；
  - 三处重测约 6 轮；
  - tree.cjs 重做约 8 轮（计划 1、开工会 2、开发 1–2、审阅 1、测试 1、协调汇总 1）；
  - 小计约 **20 轮**，用 Willem 设置里各角色当前的执行器和模型。
- 切页那一项不改代码。理由一句：旧页面上看到什么就能点什么，点的是看得见的那个对象，不会误操作到新页面；新页面换上来时旧按钮一起没了。结果里照实记一次。

## 5. 〔待 G2〕替 Willem 定的 7 处

- 在 ux.3 上逐条给他看，他说改就改。位置见 plan 里标〔待 G2〕的段落。
- 不耗额度。

## 6. macOS

- 这一轮 macOS 只看 CI：AU-14 的进程组只有 CI 用例覆盖（a8fbe32 是这一轮 macOS 第一次通过）。
- 结果里写明：**没有在真实 Mac 上验过，没有 macOS 安装包。**
- 要不要在 Mac 上用源码跑一遍冒烟，由监督线程问 Willem。
