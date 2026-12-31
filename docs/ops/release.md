# 发布一个版本

从版本号到标签的一份清单。正式安装包在 Willem 的电脑上打（2026-12-24 定），GitHub 不按标签自动打包。这一期不买签名证书，也没有自动更新。

**每次都要他当场点头的**：合并进 `master`、打标签、公开 Release、在他电脑上装。点过一次只管那一次。

| # | 做什么 | 谁做 | 要他点头 |
|---|---|---|---|
| 1 | 定版本号，写变更记录 | 开发 | |
| 2 | 全量测试和打包冒烟 | GitHub、云上 | |
| 3 | 合并进 `master` | 他，或者他点头后代做 | **要** |
| 4 | 打包前查一遍 | 他的电脑 | |
| 5 | 打安装包 | 他的电脑 | 不耗额度；第一次要下载时先问 |
| 6 | 算校验值，写发布说明 | 他的电脑 | |
| 7 | 签名 | 现在跳过 | |
| 8 | 安装，验收 | 他 | **要** |
| 9 | 打标签 | 他，或者他点头后代做 | **要** |
| 10 | 公开 Release | 他，或者他点头后代做 | **要** |

## 1. 版本号和变更记录

- 版本号只改 `apps/desktop/package.json` 的 `version`，单独一个提交。打包时不传 `extraMetadata.version`，不然和「关于」里的对不上。
- 试用版写成 `0.6.0-p6.2` 这样，正式版去掉 `-` 后面的。
- `apps/local-service/src/version.test.ts` 写着这一版该比哪些新、比哪个早，跟着改。
- [兼容表](compatibility.md) 按候选版重填，[已知限制](../guide/known-limits.md) 逐组抽查。
- `CHANGELOG.md` 里这一版的一节写完，标题后面的「还没发布」换成日期。

## 2. 全量测试

都对着要打包的那个提交，提交说明带 `[win-pack] [mac-pack]`：

- GitHub：CI 在 Windows 和 macOS 上都过；Windows 的「打包版冒烟」和「装、升级、卸载走一遍」都过；mac 打包过。
- 云上：`node scripts/ux/render-checks.mjs` 全过；`node scripts/check-licenses.mjs` 过；`pnpm audit --prod` 没有新的。
- 没过的先弄清原因。不靠重跑变绿。

## 3. 合并进 master

等他点头。先看 `master` 上有没有这条分支没有的提交：没有就快进，提交号不变，第 2 步的结果照用；有就得先合进分支，第 2 步对新的提交重做一遍，再快进。这样要打包的总是测过的那个提交。

## 4. 打包前查一遍

在他电脑上另放一份的仓库里做（现在是 `D:\PalDock-verify`），不在他正在用的 `D:\PalDock` 里：

```powershell
git fetch origin --tags
git checkout --detach <提交号>
pnpm install --frozen-lockfile
pnpm build
node scripts/memory/fetch-runtime.mjs --out .cache/memory-runtime
node scripts/memory/assemble-runtime.mjs --out .cache/memory-runtime
node scripts/release.mjs before 0.6.0
```

最后一条查五样：版本号、有没有一样或更新的标签、变更记录、工作区干不干净、项目记忆运行时。有「没过」就不打包。

在他电脑上跑的检查，结果都写到 `release\<这一版>\` 下（例如 `release\p61\`）：`release/` 不进 git。写在仓库根目录会让「工作区干不干净」过不了；以前留下的要移走或删掉，先问他。

再拿他数据的副本验一次升级，原来的不动。用 Electron 自带的 Node 跑，和装好以后是同一个（他电脑上装的 Node 是另一个大版本）：

```powershell
cd apps\desktop
$env:ELECTRON_RUN_AS_NODE='1'
pnpm exec electron ..\..\scripts\ux\upgrade-check.mjs --data D:\software\PalDockCache --out ..\..\release\upgrade.json
Remove-Item Env:ELECTRON_RUN_AS_NODE
cd ..\..
```

## 5. 打安装包

```powershell
cd apps\desktop
$env:ELECTRON_BUILDER_BINARIES_MIRROR='https://npmmirror.com/mirrors/electron-builder-binaries/'
pnpm exec electron-builder --win nsis --x64 --publish never
cd ..\..
```

镜像只是换个地方下载，下来的每一样都按 electron-builder 自带的校验值核对。日志里出现 `downloading without an integrity checksum` 就停下：那一样没有核对过，先查清楚是什么，这次打的包不用。

出来的是 `release\desktop\PalDock-Setup-<版本>.exe`。

## 6. 校验值和发布说明

```powershell
node scripts/release.mjs after release\desktop\PalDock-Setup-0.6.0.exe
```

会在安装包旁边写两个文件：`.sha256`，和 `release-notes-<版本>.md`（变更、字节数、SHA-256、提交号、签没签名）。这三样记进这一版的验收记录。

以后安装包要是换过一次，哪怕版本号一样，这一步也要重跑。

## 7. 签名（现在跳过）

有证书以后放在第 5 步和第 6 步之间：签完再算校验值，因为签名会改文件。没有证书时第 6 步会自己在说明里写「未签名」，并写上 Windows 会弹什么、怎么核对。

## 8. 安装和验收

1. 他把数据文件夹整份拷一份，记下在哪。
2. 从 0.5.0 或更早升上来的，先在托盘上退出 PalDock。0.6.0 起不用，安装程序会自己请它退出。
3. 向导里选「仅为我安装」：只装给当前用户，不要管理员权限，自动检查跑的也是这一种。选「所有用户」会要管理员权限，这种没有量过。
4. 装完看「关于」里的版本，再走这一版的验收单。

## 9. 标签

验收过了、他点头以后，打在第 4 步那个提交上，名字是 `v` 加版本号：

```bash
git tag -a v0.6.0 <提交号> -m "PalDock 0.6.0"
git push origin v0.6.0
```

标签推上去以后不挪。发现问题就出下一个版本。

## 10. 公开 Release

另外问他一次，和标签分开。发之前把 `.github/workflows/` 里用的别人的步骤（`uses:` 那些）从版本号换成固定的提交号：版本号指着什么，作者随时能改。放三样：安装包、`.sha256`、发布说明。发出去之前，说明里不能有他的路径、项目名和账号；再重看一遍 [执行器的条款](executor-terms.md)，「还没有定论的」三条要先有结论。

## 出错了怎么退

- 装完打不开、数据不对：先照窗口上写的做。还不行就装回上一个安装包，照 [装回旧版](../guide/troubleshooting.md#装回旧版) 一步步来：先放回升级前的备份，不打开，再装旧包。不要在界面上恢复，新版会把数据又升级一遍。
- 安装包发出去才发现有问题：Release 上写明，出下一个版本。已经下载的人那里收不回来。
