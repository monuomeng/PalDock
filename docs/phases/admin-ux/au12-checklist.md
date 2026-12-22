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
- 冒烟多了一项：「关于」的版本等于 package.json，数据库版本等于最后一个迁移号。冒烟现在 Windows 上 40 项、Linux / macOS 上 41 项（「Unix 套接字权限为 600」只在非 Windows 跑）。
- 降级：electron-builder 26.18.0 的 NSIS 模板里没有比版本的步骤（装新版 = 卸旧版再装），也没用 electron-updater，所以盖装在 p4.24.3 上不会被当成降级拦下。按 semver 比，`0.4.0-ux.3` 也比 `0.4.0-p4.24.3` 新（预发布段 `ux` 排在 `p4` 后面）。
- 以后打包**不再**传 `-c.extraMetadata.version=…`：传了的话安装包版本会和「关于」里的版本对不上。换版本就改 package.json，单独提交。
- 合进 master 发正式版时改成 `0.4.0`。

### 0.2 打包前的关卡

1. **CI**：要打包的那个提交，CI 第 1 次运行在 Windows 和 macOS 上都要过。不重跑，不在 Willem 电脑上跑全量 `pnpm test`。
2. **渲染检查在云上跑**：`node scripts/ux/render-checks.mjs` 要 playwright，他电脑上没有，也不往他电脑上装依赖；在云上对同一个提交跑，要求全部 PASS。
3. **设备上**（`D:\PalDock-verify`，取那个提交，工作树干净）：
   - `pnpm install --frozen-lockfile`，然后 `pnpm build`。
   - 冒烟跑 3 次：`node scripts/ux/e2e-smoke.mjs --out <临时目录>`，Windows 上每次都要 40/40（其他平台 41/41）。以前有过 1/6 的失败记录，3 次里有一次不过就不打包，把那次的证据交回来。
   - 进程树那组单独跑：`pnpm vitest run tests/integration/p4-stop-tree.test.ts tests/integration/p4-cleanup-*.test.ts tests/integration/au14-hosted.test.ts tests/integration/au14-leftover.test.ts`（共 9 个文件），全过。
4. **在他数据的拷贝上验升级 35 → 58**：全自动，只出数字；不截图，不人工打开他的任务和审批页面。
   1. 跑 `node scripts/ux/long-log.mjs --from-copy D:\software\PalDockCache`：
      - 原目录只拷文件、不打开库，拷到 `%TEMP%\pd-au01-*`；
      - 拷过来后做 quick_check，不过就停（PalDock 正在写时可能拷到一半）；
      - 在拷贝上记迁移前的行数，迁移到当前版本，再记迁移后的行数，隔离后启动、量页面；
      - 跑完自己删掉拷贝。
   2. 行数核对：long-log 结果里「数据副本各表行数（迁移前第 N 版 → 迁移后第 58 版）」那张表。
      - 迁移前应是第 35 版；
      - 升级前就有的表，迁移前后行数一样；
      - 新加的表只多不少；
      - 不一样的写明是哪张表、差几行。
   3. 回报只有数字：long-log 结果里的版本、行数和耗时，再加一句拷贝已删（long-log 删不掉时会打出路径，照实报）。
      - 结果里还有一句「拷的时候原目录里有没有 -wal / -shm」（json 里是 `upgrade.maybeRunning`）。有的话说明 PalDock 可能开着，快照不一定精确，照实报。
   4. 另外用 `node scripts/ux/au12-check.mjs --data D:\software\PalDockCache --out <临时目录>\before.json` 对原目录跑一次（监督线程定的，可以跑）：
      - 它只按文件拷库和 -wal 到他电脑的临时目录，读完即删，不打开原库；
      - 优先在 PalDock 退出时跑；
      - 结果里的 `maybeRunning` 是 true 时，说明拷的时候 PalDock 可能开着，行数不一定精确。
      - 设备上一律用 2ba0200 或更新的提交跑这两个脚本（更早的会在原目录建 -shm / -wal）。
5. 以上都过了才打包。

### 0.3 打包和记录

- 带项目记忆的版本（P5-12 起）：打包前先在仓库根目录 `D:\PalDock-verify` 取并拼好记忆运行时，不然打包会在 afterPack 失败（「没有运行时目录」）：
  1. `node scripts/memory/fetch-runtime.mjs --out .cache/memory-runtime`：下载两个文件，大小和 SHA-256 都和 `scripts/memory/pins.json` 对上才往下走。两个文件：
     - `python-3.15.3-embed-amd64.zip`，来自 https://www.python.org/ftp/python/3.15.3/ ，13,724,207 字节；
     - `octop_memory-1.0.7-py3-none-any.whl`，来自 files.pythonhosted.org，455,414 字节。
     - 不在这台电脑上下载：把别处核对过的这两个文件放进一个目录，改用 `--from <目录>`，只拷贝和核对，不联网。
  2. `node scripts/memory/assemble-runtime.mjs --out .cache/memory-runtime`：用 Windows 自带的 tar.exe 解开，改 `._pth`，拷垫片，写 `runtime.json`。
  - 两步都不调用模型；下载要不要在他电脑上做先问他（P5-12 设计 Q6）。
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
- 证据：`0-install-about.png`，加上只读核对脚本（0.6）的输出。
- 不耗额度。

### 0.4b 装好以后 Willem 自己看旧数据

- 旧任务、旧审批、旧运行在新界面里都能打开，缺的内容标「当时未记录」或「按记录推断」。
- 这一项由 Willem 自己在他的 PalDock 里看；我们不打开他的任务和审批页面，也不截他的数据。
- 他说没问题就算过；有打不开的，他指给我们看是哪一页。

### 0.5 从备份恢复演练

- 条件和 0.2 第 4 步一样：临时目录里的拷贝，原数据只读，只报数字，用完删掉。
- 时机：装好 ux.3 以后（这时 `backups\` 里已有升级前那份 `paldock-v35-*.db`）。
- 设备上没有 p4.24.3 的构建，核对只用只读核对脚本。

**恢复步骤**（真要恢复时也照这个做；演练是在拷贝上做同样的事）：

1. 退出 PalDock，托盘里也要退出。
2. 数据目录里现有的 `paldock.db`、`paldock.db-wal`、`paldock.db-shm` 改名，加后缀 `.before-restore`，先不删。
3. 把 `backups\paldock-v35-<时间>.db` 复制成 `paldock.db`。备份是 SQLite 在线备份出来的单个文件，不需要 -wal。
4. 装回升级前那一版（p4.24.3）再打开。如果用新版打开 35 的库，它会再自动备份并升一次级。

**演练**：

1. 退出 PalDock 后，把 `D:\software\PalDockCache` 整份拷到 `%TEMP%\pd-restore-<随机>`。也可以直接用 0.4 装前那份整份备份的拷贝。
2. 在拷贝上做上面的第 2、3 步。
3. `node scripts/ux/au12-check.mjs --data %TEMP%\pd-restore-<随机>` 核对：
   - 数据库版本是 35；
   - 各表行数和 0.2 第 4 步的 before.json 一致。
4. 删掉拷贝，回报里写明已删。
5. 步骤和结果写进 findings。

- 不耗额度。

### 0.6 只读核对脚本

- 命令：`node scripts/ux/au12-check.mjs --data D:\software\PalDockCache --app D:\software\PalDock [--days 30] [--out 结果.json]`
  - 在仓库里 `pnpm build` 之后运行，用量页那段 SQL 取构建产物里的同一份。
- 原目录只读文件、不打开库：
  - 只把 `paldock.db` 和留着的 `-wal` 按文件拷到临时目录，读的是那份拷贝，读完删掉；不写、不建表、不跑迁移。
  - 为什么不直接只读打开：实测 WAL 库即使用只读连接打开，库干净关闭（没有 -wal）时会在原目录建出 `paldock.db-shm` 和 `paldock.db-wal`；留着 -wal 时会改 `-shm` 的修改时间。long-log `--from-copy` 原来用只读连接做在线备份，也会这样，已改成同样拷文件。
  - 拷过来做 quick_check，不过就报错退出。PalDock 开着时库在变，拷出来的不一定是一致的快照；要准就在 PalDock 退出后跑。
  - 结果里的 `maybeRunning`：拷的时候原目录里有 `-wal` 或 `-shm` 就是 true，说明 PalDock 可能开着、快照不一定精确。long-log 的结果和 markdown 里也有同样的一句。
- 可以直接对 `D:\software\PalDockCache` 跑（监督线程定的）：只拷文件、不开原库，拷贝在他电脑的临时目录里，读完即删。优先在 PalDock 退出时跑。
  - app.asar 只读文件头。
- 只输出数字：
  - 数据库版本，以及是不是代码里最后一个迁移；
  - 项目、个人空间、任务、对话、审批、运行的条数和各表行数；
  - 备份：从文件名取升级前的版本，加大小、时间；
  - app.asar 里 package.json 的版本；
  - 用量页近 N 天按项目的合计（运行、输入、输出、缓存命中、有金额的次数），和单独写的直接 SQL 逐项比对，给出不一致的项目数。有不一致时退出码是 1。
- 库不是当前版本时（比如恢复演练回到 35）照样出版本和行数，不做用量比对。
- 不输出任何对话、任务、日志、提示词的正文，也不输出项目名和路径：项目按加入先后写「项目1、项目2…」。
- 用例：`tests/scripts/au12-check.test.ts`，核对这几件事：
  - 数据目录跑前跑后完全一样（每个文件的名字、大小、修改时间、内容），「库干净关闭、没有 -wal」「留着 -wal」「只剩之前留下的 -shm 和 0 字节 -wal」各一条；
  - `maybeRunning`：没有 -wal / -shm 时是 false，有的时候是 true；
  - 留着 -wal 时 -wal 里的数据读得到；
  - 结果里没有项目名、路径、任务标题；
  - 35 版的库和升级后的备份都认得。
- 本地用一个 35 版的库跑过一次 long-log `--from-copy`：原目录跑前跑后完全一样，结果里迁移前第 35 版、迁移后第 58 版。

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
- 额度：第 2 组和三处重测见第 4 节末尾的合计（用他各角色当前的模型）。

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
| AU-08 插话实测 | **已单独批准，按原定范围，不算进下面的合计**：`--repeat 3`，Codex 17 轮（effort low）、Claude 20 轮（haiku），最长 75 分钟；只等 Willem 在对话里打那一句话 | 同左 | 不计入（单独批的 37 轮） |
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

- **第 4 节合计（不含 AU-08）：约 20 轮**。其中 Codex 约 8、Claude 约 12（没有项目时飞书发话、/use 那两轮按协调助手当前的执行器算作 Claude）。轮数按每轮正常结束算，超时或失败的那轮不自动重试。
- 第 1–2 节另外要的轮数（估计）：
  - 第 2 组飞书约 6 轮；
  - 三处重测约 6 轮；
  - tree.cjs 重做约 8 轮（计划 1、开工会 2、开发 1–2、审阅 1、测试 1、协调汇总 1）；
  - 小计约 **20 轮**。
- **AU-12 要批的合计：约 40 轮**（第 4 节约 20，第 1–2 节约 20），不含已单独批的 AU-08。
- 第 1、2、4 节耗额度的项用的都是 Willem 各角色**当前**设置的执行器和模型，可能是贵的模型。**金额估不出来，只能报轮数。**
- 切页那一项不改代码。理由一句：旧页面上看到什么就能点什么，点的是看得见的那个对象，不会误操作到新页面；新页面换上来时旧按钮一起没了。结果里照实记一次。

## 5. 替 Willem 定的事

- 清单由监督线程汇总给 Willem，依据是 `decisions.md` 里标「可以改」的行；在 ux.3 上逐条给他看，他说改就改。
- 不耗额度。

## 6. macOS

- 这一轮 macOS 只看 CI：AU-14 的进程组只有 CI 用例覆盖（a8fbe32 是这一轮 macOS 第一次通过）。
- 结果里写明：**没有在真实 Mac 上验过，没有 macOS 安装包。**
- 要不要在 Mac 上用源码跑一遍冒烟，由监督线程问 Willem。
