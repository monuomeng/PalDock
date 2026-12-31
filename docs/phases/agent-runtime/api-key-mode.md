# 验收用的 API Key 模式

只给评估脚本用，产品代码没有改动。正式产品接入 API 放在 0.6.0 之后。

## 怎么工作

- 你在终端里手动输入 Console 的 API Key，不显示。Key 只在脚本的内存里，不写文件、日志、报告、命令行。
- 脚本在本机开一个中转（只听 127.0.0.1，端口随机，跑完就关）。Claude Code 只拿到中转的地址和一次性口令，它执行的命令和 MCP 进程读得到口令，读不到 Key。
- Claude Code 的配置目录是这一次专用的空目录，里面没有套餐登录。Key 失效、余额不足、到了美元上限都直接失败，不会改用套餐。
- 模型、权限、工具和其他参数同套餐模式；缓存也设成同样的 1 小时。
- 报告名带 `-api`，里面有美元、请求数和四类用量，和套餐模式的报告分开放。美元是按 2026-12-31 的官方价目表算的，以 Console 的账单为准。

挡不住的：Key 在跑脚本的那个进程的内存里，同一个 Windows 用户下的程序理论上能读别的进程的内存。所以用单独的、有花费上限的 Key，跑完就停用。

## 第一步：一次极小的真实调用

预计 0.1 美元左右，硬上限 1 美元：每个请求发出去之前按最坏的算，会超就不发。Willem 确认后才跑；这时电脑上不能有别的真实测试在跑。

Willem 在 Console 做的（要用领取赠送额度的那个组织）：

1. 打开 Billing 页，记下赠送额度的余额、充值余额；确认自动充值是关的。
2. 新建一个工作区（例如 `paldock-acceptance`），花费上限设 5 美元；新建一个 API Key：Linked account 选自己（个人 Key，`sk-ant-usr-` 开头），Scope 选这个工作区，不要选整个组织（整个组织的 Key 每个请求都要另写工作区编号，会被 400 拒绝）。先不要关页面。

Willem 在 PowerShell 里跑的（不用 Git Bash，它不能隐藏输入）：

```powershell
cd D:\PalDock-api
$env:PATH = "$env:USERPROFILE\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin;$env:PATH"
node scripts/ux/api-probe.mjs --real --max-usd 1
```

第二行让这个窗口用 Node 24（假 Key 核对用的就是它；直接敲 `node` 是 26，没核对过）。看到提示后粘贴 Key，回车。约半分钟出结果，屏幕上只有数字，可以整段发回来。

核对：

1. 输出里 `ok` 是 `true`，`keyScan.hits` 是 0，`source` 是用到的那一份 Claude Code（这台电脑上应是 `desktop-bundled`）。
2. 回 Billing 页看：减少的是赠送额度还是充值余额，数目和输出里的 `usd` 差多少。账单可能晚一会儿才更新。
3. 扣的不是赠送额度就停在这里，停用 Key，不跑第二步。

## 第二步：一格公开基线

第一步核对过、Willem 再确认一次之后才跑。预计 0.16 到 0.31 美元，上限 1 美元（到了上限不再发新请求，已经在跑的请求会让总数略超）。

```powershell
node scripts/ux/five-tasks.mjs --real --auth api --max-usd 1 --step 1 --only T1:solo --executor claude --model claude-opus-5-6 --groups off --approvals deny --out D:\PalDock-api-out
```

跑完看 `D:\PalDock-api-out\five-tasks-step1-group0-api.json`：`cells[0]` 的耗时、四类用量和 `api.usd`。对照的套餐结果是同一格，26 秒，新输入 8，缓存读取 107,246，缓存写入 12,499，输出 2,002。然后按实测的数重算整个验收预算。

## 限制

- 只用于固定任务，不能用于独立验收（`--exam`）。独立验收要用 API 模式的话，要重新定候选版本，冻结单里写明启动壳和认证方式。
- 支持的模型只有价目表里的 Opus 5.6、Sonnet 5.6、Haiku 5.5，别的模型的请求不转发。
