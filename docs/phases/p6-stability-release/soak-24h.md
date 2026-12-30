# P6-04 连着跑 24 小时：操作单

在 Willem 的电脑上跑一次。Windows 构建机上跑过 5 小时的，顶替不了这一次。**开跑要排时间，他先知道**：占一整天，这期间不打安装包、不跑真实基线，不然量出来的数不作数。

| 问 | 答 |
|---|---|
| 花不花额度 | 不花。执行器是模拟的，不连飞书、Telegram、GitHub，不联网 |
| 动不动他的东西 | 不动。不碰装着的 PalDock、数据目录、`D:\PalDock`；不改电源设置，不装东西 |
| 桌面上会不会出现东西 | 不会。没有 PalDock 的窗口，进程都在隐藏的控制台里。任务管理器里看得到几个 `node.exe`，每分钟闪过一个 `powershell.exe`，是在问内存 |
| 会不会卡 | 每 20 秒忙一小会儿。装着的 PalDock 和别的程序可以照常用 |
| 要多少地方 | D 盘先空出 25 GB。数据 0.6 GB，每 2 小时手动备份一份（和数据库一样大），24 小时约 8 GB，跑完一起删 |

## 跑之前

在 `D:\PalDock-verify`（候选版那个提交，`pnpm build` 过）里：

```powershell
$soak = 'D:\PalDock-verify\soak-24h'
New-Item -ItemType Directory -Force "$soak\tmp" | Out-Null
(Get-PSDrive D).Free / 1GB        # 要大于 25
git rev-parse HEAD                # 记下来
node scripts/p6/year-data.mjs --out "$soak\year"
```

先看查不查得到这台电脑睡过没有，分睡着和卡住全靠它（只读系统日志）：

```powershell
node -e "import('./scripts/p6/soak.mjs').then(m => console.log(m.sleepSpans(m.powerEvents(Date.now() - 7 * 864e5) ?? []).map(s => new Date(s.from).toLocaleString() + ' 到 ' + new Date(s.until).toLocaleString()), m.powerEvents(Date.now() - 6e4)))"
```

前面列的是最近七天睡着的几段，和他记得的对一下。这七天睡过却是空的，或者最后写的是 `null`：照样能跑，只是中间睡过一次就会记成卡住，要人看。

再试 5 分钟，和正式的同一条命令、只改 `--minutes 5` 和 `--out "$soak\try"`。看到「停下来后没有留下子进程」「跑满 5 分钟」都过，再开正式的。

## 开跑

```powershell
$env:TEMP = "$soak\tmp"; $env:TMP = $env:TEMP
$p = Start-Process node -WindowStyle Hidden -PassThru -WorkingDirectory D:\PalDock-verify `
  -ArgumentList 'scripts/p6/soak.mjs','--data',"$soak\year",'--out',"$soak\out",'--minutes','1440','--backup-every','120','--awake' `
  -RedirectStandardOutput "$soak\soak.log" -RedirectStandardError "$soak\soak.err.log"
$p.Id | Set-Content "$soak\pid"
```

- 三分钟后看 `soak.log` 有没有「第 1 分钟」；`soak.err.log` 应当是空的。
- 从远程会话里开的，会话停掉以后再看一次 `out\samples.jsonl` 还在不在长。不长就是跟着会话一起被关了，换成他自己在终端里开。
- 写「没能让电脑不自己睡，不跑了」就是没开成，不要去掉 `--awake` 硬跑。

## 中间会遇到的

| 情况 | 会怎样 | 做什么 |
|---|---|---|
| 没人碰电脑 | 脚本在跑的时候 Windows 不会自己睡。屏幕照常会关 | 不用管 |
| 合盖、手动睡眠 | 停在那儿，醒来接着跑，停的时间往后顺延。收尾时查 Windows 的系统日志，记着这段时间睡过又醒来的，记在汇总的 `sleeps` 里 | 不用管，结束得晚一些 |
| 整台电脑停了一分钟以上，系统日志里没有睡着的记录，或者查不到 | 记在汇总的 `stalls` 里，「没有卡住过」写没过 | 问他那会儿在干什么，写进结果，由人定算不算 |
| 服务不回话 | 一次调用等 30 秒（备份 5 分钟）没有回，记一次报错，接着跑；一轮因此多用了两分钟以上的，也记在 `stalls`。连着 10 次没有回，提前收尾，照样出汇总 | 这次没过，带回结果查原因，不用重跑 |
| 重启、关机、注销、更新重启 | 这次作废，没有汇总；`out\samples.jsonl` 里已经采的还在 | 带回已有的数，另排时间从头跑，不能接着跑 |
| 他要用电脑干重活 | 用时那几项可能超 | 照常用；结果里写明那一段在干什么 |

**中途停**：`New-Item "$soak\out\stop"`。一分钟内停手（服务正好不回话的话，最多五分钟），等手上的做完（最多两分钟），出汇总，「跑满 1440 分钟」那一项写没过。等不及就 `Stop-Process -Id (Get-Content "$soak\pid")`，这样没有汇总；`soak-24h\tmp` 下面的 `pd-soak-…` 要自己删。只停这一个进程号，别按名字结束 `node.exe`。

## 带回来

`soak.log` 最后那段「过 / 没过」，`out\summary.json`，`out\samples.jsonl`，`out\errors.jsonl`（应当是空的），`out\service-output.log`，还有提交号。里面都是编的内容，没有他的数据。

全部是「过」才算过：

- 内存、自己占的内存：最后一段比热身后那段多不超过 20%；句柄多不超过 5 个或 5%；停下来以后没有子进程。
- 每一页第 95 百分位 100 毫秒以内；命令没有报错；服务自己正常退出；退出以后数据库从头查没有问题。
- 没有卡住过。这一项没过时先看写的原因：「分不清」「没有醒来的记录」要问他，新式待机的电脑（合盖后还会断断续续醒一下）可能把真睡着记成这样；「电脑没停，这一轮用了这么久」就是服务慢，不用问。
- 跑满 1440 分钟，睡着的、停住的都不算在内。

线程、堆内存分项、每个命令最久一次的用时只看不判。写进 [README](README.md) P6-04 那一行时，写明提交号、跑了多久、睡了几段、卡住几段。

收尾：结果拷走以后，删掉 `D:\PalDock-verify\soak-24h`，删之前看一眼里面只有上面这几样。
