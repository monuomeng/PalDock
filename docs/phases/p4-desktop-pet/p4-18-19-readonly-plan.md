# P4-18 / P4-19：减少只读盘点的误报（计划）

2026-11-30。Willem 同日确认顺序：P4-21 → 本项 → P4-17 → P4-08。全部离线做，不用真实执行器额度。

## 1. 问题

2026-11-27 的贪吃蛇实测里，Claude 盘点和清理工作树时有几种只读写法没被认出来，多问了你（`docs/phases/p4-desktop-pet/README.md` P4-18 行）。2026-11-30 我用现有分类函数离线重跑了一遍：

| 写法 | 现在的结果 | 原因 |
|---|---|---|
| PowerShell `foreach` 里夹一句 `"--status"` 输出 | 问你 | 只把带空格或 `=` 的字符串当成输出（`task-grant.ts` 的 `readOnlyPaths`） |
| bash `B=/c/…`，再 `for w in …; do git -C $B/$w status; done` | 问你 | 不认 bash 赋值、`for … do … done` 和 `$B/…` 这种变量路径 |
| bash `ls -la $B/…; echo ---; cat $B/…` | 问你 | 同上；另外 `echo "=== $w"` 因为参数里带 `=` 被拒 |
| 直接写 `cat /c/Users/…`（MSYS 路径） | 交协调助手 | `/c/` 没被当成 `C:/`，判成了项目外读取 |

已经修好、不用再动的：AskUserQuestion 不再算审批（`runtime-claude/src/claude-adapter.ts:316`）；PowerShell 写法、Windows 路径、`git worktree list`、`.git` 下的文件都已经直接放行。

## 2. 方案（`packages/domain/src/task-grant.ts`）

- **能确定的才直接放行**：赋值、循环和变量路径，只有在展开后的目标都能确定、循环体每一句都是只读命令时，才算只读盘点（宿主放行）。
- **确定不了的交协调助手**：每一句都是只读命令，但有变量展开不出来。新增 `readOnlyCheck(command)`，返回三种结果：
  - `readonly`：带上路径；
  - `uncertain`：带上原因；
  - `no`：不是只读。

  `uncertain` 的请求按「项目外读取」交协调助手判断（还是要经过授权分层，项目设成「我来批」时照旧问你）。`no` 维持现状。
- **bash 写法**：
  - 认 `NAME=值` 赋值：值是字面量或别的已知变量，不允许 `$(…)`、反引号；
  - 认 `for NAME in 项 …; do …; done`，忽略单独的 `do`、`done`；
  - 认 `$NAME`、`${NAME}` 开头的路径，展开后再判断。
- **输出字符串**：没有路径分隔符、并且以非字母数字开头（`--status`、`===`、`---`）或带空格 / `=` 的引号字符串，都算输出。`echo`、`Write-Host` 判断只读时不看引号里面的内容，`echo "=== $w"` 不再被拒。
- **MSYS 路径**：`/c/…` 这种单字母盘符写法换成 `C:/…` 再判断。变量展开以后的值也一样换。

## 3. 敏感读取与脱敏

- `.git/config`、`.git-credentials` 在任何位置都算敏感路径（`domain/src/read-access.ts`）。读它们一律问你，不当成盘点直接放行（`run-supervisor.ts` 的 `routeByGrant`：只读命令碰到敏感路径就改成 `read_sensitive`）。
- 审批说明和日志不展示可能带令牌的远端地址。执行器的审批请求一进来，就对说明、命令原文、执行器自述做一次脱敏（`application/src/redact.ts`）。脱敏规则补上 URL 里只有用户名的写法，例如 `https://ghp_xxx@github.com/…`、`https://oauth2:xxx@…`，统一换成 `[已脱敏]@`。

## 4. 离线回归

- `packages/domain/src/task-grant.test.ts` 把上表的实测写法全部写进去，每条断言 `readOnlyCheck` 的结果和碰到的路径。另补几种反例：
  - 循环体里有 `git worktree remove` → `no`；
  - 赋值里有 `$(…)` → `no`；
  - 变量没定义 → `uncertain`；
  - 读 `.git/config` → 是只读，但路径是敏感的。
- `tests/integration/p4-task-grant.test.ts` 用真实的审批路由走一遍：
  - 上面三类实测写法都由宿主放行、0 次问你；
  - 变量展开不出来的交协调助手；
  - `.git/config` 问你；
  - 审批卡片和审计里看不到 `ghp_…` 令牌。
- 后半条（协调助手会不会把普通交接频繁发到主对话）要用真实执行器，留到额度够的时候再验证。

## 5. 不做什么

- 不解析完整的 bash 语法：管道到别的程序、`while`、函数、重定向一律不算只读，维持现状。
- 不放宽写操作：清理（`git worktree remove`）仍按原规则走。
