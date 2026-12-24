# macOS 测试手册

给愿意帮忙在真的 Mac 上试 PalDock 的人，也给他们的 AI 编码助手（Claude Code、Codex 等）。分两段，可以只做一段：

- **A. 自动检查**：在终端里跑一个脚本，约 15 分钟。AI 助手可以从头做到尾。
- **B. 打包好的应用**：要人动手，约半小时。这一段还没有人在真的 Mac 上做过，最有用。

PalDock 是开源的（Apache-2.0），这份手册和结果都可以公开。两段都用不着你的飞书、Telegram 账号。

## 给 AI 助手的规矩

- 只在这个仓库的目录里操作，不读写测试者的其他项目和文件。
- 不输入账号、密码、API Key，不替人登录任何服务。
- 不 `git push`，不改全局的 git 配置，不装下面没列的软件。
- 哪一步没过就记下来接着做，不改 PalDock 的代码让它通过。
- B 段不要代做：放行、锁屏、睡眠都要人来。

## 要先有的

| 东西 | 要求 | 怎么看 |
|---|---|---|
| macOS | Apple 芯片或 Intel 都行 | `sw_vers` |
| Node.js | 24（只有 A 段用） | `node -v` |
| pnpm | 仓库 `package.json` 里 `packageManager` 写的那一版，`corepack enable` 后自动用它 | `pnpm -v` |
| git | Xcode 命令行工具自带的就行 | `git --version` |
| 网络 | 能访问 npm 和 GitHub。在中国大陆建议先 `export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` | |

## A. 自动检查

```bash
git clone https://github.com/monuomeng/PalDock.git && cd PalDock
git checkout <要测的提交或标签>
bash scripts/macos/check.sh
```

第 4 步会弹出 PalDock 的窗口，脚本自己点、自己关，这几分钟别动它。已经装了打包好的应用时，先退出它，再加上 `--app /Applications/PalDock.app`，会用那个应用再跑一遍同样的冒烟（临时的数据，不碰你的）。

| 步骤 | 查什么 | 怎样算过 |
|---|---|---|
| 1 环境 | 系统、Node、git 的版本 | 记下来就行 |
| 2 装依赖 | 锁定的依赖和 Electron 在 Mac 上装得上 | `exit=0` |
| 3 构建和用例 | 全部单元和集成测试 | 两个 `exit=0` |
| 4 冒烟：源码 | 真窗口里建任务、审批、关掉再开、服务被结束后自己恢复；套接字权限是 600 | `smoke-source/e2e-smoke.json` 里 `failed` 是 0 |
| 5 冒烟：装好的应用 | 同上；另记签名和系统的判定 | `smoke-app/e2e-smoke.json` 里 `failed` 是 0；`signing.txt` 里写被拒绝是正常的，这个包没有公证 |
| 6 找执行器 | 找不找得到 Codex、Claude Code，登没登录。不发起对话，不耗额度 | 没装时报找不到，也算正常 |
| 7 钥匙串 | 用随机的假内容写入、读回、覆盖、删除 | `p2-credential-check.json` 里 `failed` 是 0。弹出授权框时选「允许」，并记一笔 |

跑完在仓库目录里有一个 `paldock-macos-results.zip`，把它发回来。里面是日志和演示项目的截图，你的用户名已经换成 `~`；发之前可以自己打开看一遍。

## B. 打包好的应用

安装包从 PalDock 开发者那里拿，或者从 GitHub Release 下载（有的话）。每一条记「行 / 不行 / 没试」，不行的附上屏幕上的原文或截图。

| # | 做什么 | 应该看到 |
|---|---|---|
| 1 | 打开 dmg，把 PalDock 拖进「应用程序」，双击 | 被系统拦下。照 [上手指南](../../guide/getting-started.md) 第 1 节放行。步骤对不上的，记下你的系统版本和实际的字 |
| 2 | 选数据目录，用默认的 | 出现主窗口，菜单栏有 PalDock 的图标 |
| 3 | 设置 →「执行器」，点「测试连接」 | 装过 Codex、Claude Code 的，看找没找到、版本对不对。找不到的，从终端运行 `/Applications/PalDock.app/Contents/MacOS/PalDock` 再看一次，记下两次的差别 |
| 4 | 待办页加一条，设两分钟后提醒 | 到点弹系统通知；第一次可能先问你给不给通知权限 |
| 5 | 关窗口 | 应用还在菜单栏，点图标能再打开 |
| 6 | 打开桌宠 | 能拖动，透明的地方点得穿，别的应用全屏时不挡着 |
| 7 | 设一条十分钟后的提醒，让 Mac 睡眠十五分钟再唤醒 | 醒来后只补一次 |
| 8 | 锁屏时让一条提醒到点 | 锁屏上的通知不带提醒的内容 |
| 9 | 任务页「备份数据」，再退出、重新打开 | 说备份好了；重新打开后待办都在 |
| 10 | 设置里选「开机启动，直接进托盘」，重新登录一次 | PalDock 在菜单栏里，不弹窗口 |
| 11 | 从菜单栏退出，等十秒，在终端运行 `pgrep -fl PalDock` | 什么都没有 |

有登录好的 Codex 或 Claude Code、也愿意花一点自己额度的，再试一件：新建一个空项目，让它写一个 `hello.txt`，看能不能做完、验收。

最后把这几样一起发回来：上面的记录，「关于」里的那一行，`sw_vers` 的输出，设置 → 高级里导出的诊断（存之前能看到全文，默认不带日志）。

**删干净**：退出 PalDock，把应用移到废纸篓，再删 `~/PalDockData` 和 `~/Library/Application Support/PalDock`。

## 常见问题

- **装依赖时卡在 Electron**：设上面的 `ELECTRON_MIRROR` 再跑一遍脚本。
- **第 4 步没看到窗口**：结果包照样发回来，`e2e-smoke.json` 里有当时的情况。
- **提示「已损坏，无法打开」**：不要在网上找命令绕过，把原文和系统版本发回来。
