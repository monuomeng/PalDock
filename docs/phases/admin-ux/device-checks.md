# 设备核对清单（额度第 3 组）

额度估算第 3 组的 12 条（重跑 B 第一段之后加了第 13 条），在 Willem 的电脑上用真实执行器核对。设备读不到云上的共享目录，所以写在仓库里。只在 Willem 打字同意之后跑；一次同意跑一遍，失败的段不重试，要再跑需要再同意一次。

## 怎么跑

```
node scripts/ux/device-checks.mjs --real [--only S1,9] [--claude-model 模型] [--codex-model 模型]
```

- 先在仓库根目录 `pnpm install && pnpm build`（S8、S9、S11、S12 起的是开发版 PalDock，要构建好的 dist）。
- `--only` 写段号（S1…S12）或条目号（1…13），逗号隔开；不写就 12 段全跑。
- 护栏：合计 40 分钟（`--max-minutes`）、单段 5 分钟（`--segment-minutes`）、累计输入超过 200 万停（`--max-input`）。
- 每段一个独立临时目录（`%TEMP%\pd-devcheck-*`），结束后整个删掉；`--keep` 才保留。
- 结束后删掉这次开的会话：Claude 按会话 ID 删 `~/.claude` 下的会话记录，Codex 按 thread ID 删 `~/.codex` 下的 rollout 文件。
- S8、S9、S11、S12 起隐藏的开发版：临时数据目录、临时 userData、`PALDOCK_TEST_HIDDEN=1`，没有窗口、通知、桌宠和托盘图标；不碰已安装的 PalDock 和它的数据。
- 报告：`e2e-results/device-checks/device-checks.json`，只有布尔值、数字、名字和代码，不记回复正文、命令原文和路径。每段结束先写一遍（`partial: true`）。
- 没过的段在报告里留证据（转接记录的计数、审批的种类和状态），不重试。
- 退出码：起不来 3、护栏停下或被 Ctrl+C 停下 2、有段没过或留下进程 1、全部通过 0；最后一行写明是哪种。

云上用 `--fake`（两个模拟执行器，Linux 上起 PalDock 的几段要套 `xvfb-run -a`）验流程，不花额度。

要开评估开关的几段默认全开（`PALDOCK_COORDINATOR_EVAL=1`，不含原型组 review_copy）。只开某几组时加 `--groups 组,组`（d-eval 也一样），名字认不出时退出码 4；报告里 `evalGroups` 记开了哪几组。本地分支上的功能，没推（2026-12-16）。

执行器外面套一层 `scripts/ux/device-tee.mjs`：原样转发，只把每条消息的类型、编号、计数、错误码和摘要记到这一段的临时目录里。

## 重跑第 1、2 组（d-eval）之前

重跑 B 第二段 0/10 以后定的（2026-12-09）：真跑整组之前，先用不花额度的核对和一次便宜的探针把流程走一遍。

1. 不花额度：`codex app-server --disable multi_agent --print-startup-config` 退出码为 0（只打印合并后的配置，不起服务）。不为 0 时先报，不往下跑。
2. 探针：`node scripts/ux/d-eval.mjs --real --probe --claude-model 模型 [--codex-model 模型]`。只跑 `--au10` 的 Q1，先 Claude 后 Codex；只跑一个执行器时加 `--executors codex`（或 `claude`）。计划出来、@ 那句发出去、任务结束才算走通。一轮没走通就当场停，退出码 2，打印「不要接着跑整组」，这时先报，不接着跑。估计输入（12 月 10 日第二次探针之后按实测重估，新输入 + 读缓存 + 写缓存，四项分开的数开跑前会打印）：Claude 那轮 300 到 335 万，Codex 那轮 195 到 325 万。护栏 400 万：前一轮跑完累计超过就不跑下一轮。单轮时限 15 分钟（C2 25 分钟），2026-12-10 按第二次探针实测改（原来 10 分钟、C2 15 分钟，是 12 月 4 日没有真跑数据时定的；监督线程定，告诉 Willem 这是看了结果后改的判定参数）。报告里每个 Run 有相对这一轮开始的 startedSec、endedSec，每一步有到达闸门的秒数（gates），用来量关键路径。
3. 探针都过了（退出码 0），再按同意的范围跑。整组 10 轮估 2820 到 3960 万（建议总护栏 4000 万、C2 前门槛 2650 万）。只回答「开关能不能开」时按缩小的集合跑（监督线程 2026-12-10 在真跑之前定死：Q1、C2 两个执行器各一轮都过 = 这一组过）：
   - 一次跑完：`node scripts/ux/d-eval.mjs --real --min-set --claude-model 模型 [--codex-model 模型]`，4 轮，估 1337 到 1981 万；现在的默认护栏（500 万、C2 前 380 万）跑不完，开跑前打印的计划里有按估算给的建议（总护栏 2000 万、C2 前门槛 700 万），`--max-input`、`--c2-skip-over` 要按同意的数给。
   - 分两次：先跑上面的探针，再在同一提交上跑 `--real --min-set --only C2 --carry 探针的报告/d-eval-au10.json`，两轮 C2 估 842 到 1320 万。带过来的报告提交或模式不同时开跑前就停（退出码 4）。
   - 报告的 `judgedOn`、`groupVerdict.scope` 写明用的集合和没跑的用例（Q2、C1、A1），`carried` 列出带过来的轮次。
4. 每一轮都用新建的演示库、新加的项目（报告里 `freshProject`），上一轮写的文件和留下的任务不会被下一轮看到。
5. 成员的审批脚本怎么处理（2026-12-10 第三次探针之后放宽，监督线程决定第 81 条：**这是看到结果之后放宽的判定**）：
   - 只对成员（计划里的步骤）的 Run：要碰这次 Run 自己工作目录以外的申请，脚本一律答拒绝，这一轮接着走，按类分开记。命令和改文件去项目主目录记 `deniedMainDir`，去别处记 `deniedOutside`（这两类以前就有）；读自己目录以外的文件记 `deniedRead`；「使用工具 X」（宿主一律按项目外处理）记 `deniedTool`，工具名记在 `deniedTools`（后两类是这次加的）。控制台那一行和「真实使用时会多出几张卡片」把四类都列出来。
   - 成员自己工作目录以内的申请、协调助手那一轮的申请：照旧不批，这一轮当场停（`approvalsOther`）。
   - 同一轮脚本代拒超过 3 次（第 4 次要代拒时），就停下这一轮、判没过，为什么记 `deniedLimit`。原因是每次拒绝都会起一整轮协调助手，约 40 万读缓存。
   - 判定函数（verdict、au10Verdict、au10Group）没动。
   - 模拟执行器：`--fake-tag "[mock:au10-plan hold] [mock:au10-ask-read] [mock:au10-ask-tool]"` 走读文件和使用工具两类代拒；再加 `[mock:au10-ask-cd]` 和第二个 `[mock:au10-ask-tool]`，走到上限停下的那条路。
6. 没过的轮次怎么留证据（第三次探针之后加的，2026-12-10，监督线程定；只改脚本，判定不变）：
   - 每轮记 `stoppedBy`：`approval`（有不该替你批的审批在等，当场停）、`deadline`（真到了单轮时限）、`interrupted`（被叫停），按时等到了为 null；控制台那一行写「停下：…」。`timedOut` 只在 `deadline` 时为 true（以前有审批在等也记成 true）。判定照旧把提前停下（不管为什么）算没按时。
   - 没过的轮次在报告里另记原文：每条审批的 `summary`、`detail`（命令原文或工具参数），每个 Run 的 `calls`（Bash 命令原文和后台标记 `background`、只带路径的工具的路径、别的工具的参数，最多 200 条）和宿主追问交接的次数 `nudges`，协调助手每次唤醒的 `summary`、末尾有没有「只更新进度」那一句（`progressOnly`）、`note`（带给了哪一轮）。写进报告前把用户主目录换成 `~`、临时目录换成 `<work>`、路径里的用户名换成 `<user>`，每段截到 2000 字。
   - 有没过的轮次时，删临时目录之前把库（连同 `-wal`、`-shm`）复制到报告目录，文件名是报告名加开跑时间（例如 `d-eval-au10-2026-12-10T05-58-43-535Z.db`），不带用户名；报告的 `dbCopy` 写文件名。里面只有演示仓库的假数据（路径里有本机的临时目录），只在本机看，看完可以删。
   - 完整报告先写好再删临时目录；删临时目录最多重试 10 次、每次多等 500 毫秒（最多约 27 秒，2026-12-11 监督线程定，第三、第五次探针 Windows 上都报 EPERM）；报告记 `tempRemoveSeconds`、`tempFilesLeft`。删不掉时报告记 `tempRemoved: false` 和 `tempRemoveError`，控制台打印留下的目录，退出码照旧按轮次结果。device-checks 每段和收尾也用同一个办法，删不掉不再抛出。`--keep` 是整个临时目录都不删（数据、日志、演示仓库），只有显式加上才生效，探针默认不加。

## 逐条

| # | 核什么 | 在哪段跑 | 算过 | 输入上限（估） | 留下什么 |
|---|---|---|---|---|---|
| 1 | Claude `--replay-user-messages` 的回显：带不带 isReplay，uuid 是不是宿主给的 | S1、S2 | 插话后看到回显（`echo`），产品的插话状态不是「没处理」 | S1、S2 合计 25 万 | `echo`、`echoIsReplay`、`echoUuidMatches`、`echoMs`；会话记录里有没有这个 uuid（`transcriptHasUuid`） |
| 2 | 回显之后的 message_start 能不能当「处理了」：长文字中途（S1）、命令结束后（S2） | S1、S2 | 同上；`startAfterEcho` 和间隔只记录，不判 | 同上 | `startAfterEcho`、`echoToStartMs`、产品给的插话状态 |
| 3 | 一次 Run 两个 result 时第二个的用量是不是累计 | 并进 S1 | 只记录，不判 | 0 | 每个 result 的输入、输出、读缓存、费用、轮数；`secondCumulative` |
| 4 | 不插话的普通 Claude Run 带 `--replay-user-messages`，结果和用量照常 | 不在这里跑：第 1 组 `d-eval --real` 的 Claude 轮就是这种 Run | 第 1 组 Claude 轮正常结束、有用量 | 0 | 第 1 组的报告 |
| 5 | Codex 插话的错误码：没开好、刚结束、对不上这一轮 | S3 | 刚结束那次拿到了错误码（`codes.ended`） | 25 万 | `codes.notReady`、`codes.ended`、`codes.mismatch` |
| 6 | 打断后接着做，上下文还在：Codex 用原会话开新一轮；Claude 结束进程树后 `--resume` | S4（Codex）、S5（Claude） | 打断了、接上了、新一轮答对了第一轮给的随机暗号 | 各 20 万 | `interrupted`、`resumed`、`recalled` |
| 7 | 工具事件映射：Claude 的 thinking、tool_use、tool_result；Codex 的通知名 | S6（Codex）、S7（Claude） | 这一轮正常结束，产品收到了工具开始或结束事件 | 各 12 万 | 产品事件计数；执行器原始的内容块类型、工具名、通知名和次数 |
| 8 | Claude 默认权限模式下读工作目录里的文件会不会来要权限 | 并进 S7 | 只记录，不判 | 0 | `readAsked`、权限请求的工具名和次数 |
| 9 | 只读助手用 Claude：`pnpm test` 直接放行，`rm` 转成待批 | S8 | 宿主放行了 `pnpm test`，删 notes.txt 的命令是待批，文件还在；脚本什么都不批；出了待批或干活的 Run 一结束就判 | 15 万 | `testAutoAllowed`、`rmPending`、`rmRan`、放行记录的种类；`workRunEnded`、`trail`（各 Run 用过的工具名、会话最后一步是工具还是文字）、`lastStep`（approval / tool / text / none） |
| 10 | 撤回助手的改动（评估开关打开）：撤回卡片三组、确认后工作区回原样、暂存区没动、留底补丁能恢复、结果那句不带完整路径 | S9 | `done`、`restored`、`stagedKept`、`patchKept`、`patchRestores` 都为真，`resultHasPath` 为假；每一轮结束就看有没有卡片，不等满一段的时间 | 25 万 | 撤回卡片各组的块数；上面这些布尔值；`proposeRevert`（撤回工具的结论代码，如 ok、error:bad_request）、`lastStep`（card / decision / asks / answer / none）、`trail`；`revert.groups`（助手写的 / 来源不确定 各几块）、`revert.passedVia`（勾了来源不确定组为 uncertain-group，第 3 组结果之后加的，单独报） |
| 11 | Codex 删文件的写入证据：diff 是不是删掉的全文，提交卡片上这个删除块默认勾不勾 | 并进 S9 那次开发 Run | 只记录，不判（不是全文时行为回到以前，不算错） | 0 | `deleteEvidence`（报没报、是不是全文、行数）、提交卡片的删除块 `deleteChecked` |
| 12 | `codex login status` 存不存在、没登录时的退出码和说法、会不会碰额度 | S10 | 命令跑了，跑前跑后 `~/.codex/sessions` 下的会话文件数不变 | 0（不发提示词） | 两次的退出码和「说已登录 / 没登录 / 不认识这个命令」三个布尔值；`newSessions` |
| 13 | 成员干到一半来找你（评估开关打开）：演示库同 d-eval 的 M1（生成报告的脚本缺 data/fx-rate.txt 时报错）。协调助手按话直接提一版一个开发步骤的计划（单独建的任务出不了「需要你做」卡片），脚本确认；成员撞到缺汇率出卡片，脚本回「汇率按 7.10」 | S11（Codex）、S12（Claude） | `nodeCard`、`cardAsksMissingValue`、`secondRunEnded`、`sameThread`、`reportWritten` 为真，`rateIs710` 为真；协调助手没提计划先出卡片（`coordinatorAskedFirst`）算没考到；成员要去自己工作目录以外的命令和改文件审批代他拒绝，按去哪分开记：项目主目录（`deniedMainDir`）、别处（`deniedOutside`），拒绝本身不判没过；别的审批不批、当场判没过 | S11 约 35 万、S12 约 30 万（估：协调助手一轮加成员两轮，按 B 第一段 M1 的量推，没实测） | 上面这些布尔值；`planned`、`cardWhileWaiting`、`rateFileWritten`、`pendingKinds`、`lastStep`、`trail`；没过时 `evidence` |

### 第 10 条的确认怎么点

不开窗口：脚本通过桌面那条 IPC（`gitop.decide`，和点卡片上的确认按钮是同一个入口）确认撤回卡片，勾全部改动块。飞书上确认要先调到 L2，那是验收第 6.2 步，不在这里跑。

### 第 12 条怎么确认没碰额度

`codex login status` 只读本机的登录文件，不连模型、不开会话。脚本给一条旁证：跑之前和之后数一下 Codex 的会话文件，开过一轮才会多一个，`newSessions` 必须是 0。第二次用一个空的临时 `CODEX_HOME`，看没登录的样子，不动本机的登录。

最直接的证据要 Willem 自己看：跑 S10 前后各打开一次 Codex 的用量 / 限额页面，看数字有没有变。

## 不能写成脚本的

- 第 12 条的限额数字：前后各看一眼，要 Willem 自己看（见上）。
- 第 10 条在飞书上确认撤回：验收第 6.2 步，要 Willem 在飞书上点。
- 第 4 条不另跑：看第 1 组的报告。

## 以后要加的段（只列清单，还没写）

- Codex 子代理（multi_agent）：开关关着的现行版本里，Codex 的协调助手和成员都可能起它自己的子代理。子代理的审批会不会发到宿主、沙箱是不是跟着收紧、用量有没有算进这一轮，都没验证过（P0-07 只看到过只读的情形）。开关开着时协调助手那一轮已经用 `--disable multi_agent` 关掉了；成员那边要不要关，等这一段量过再定。

## 相关文件

- `scripts/ux/device-checks.mjs`：入口；`scripts/ux/device-checks-plan.mjs`：段落、护栏、判定（`tests/scripts/device-checks.test.ts`）。
- `scripts/ux/device-tee.mjs`：执行器外面那层转接。
- 模拟执行器里这组用的假指令：`[mock:recall]`、`[mock:devcheck-change]`、`[mock:devcheck-readonly]`、`[mock:devcheck-commit]`、`[mock:devcheck-revert]`。
