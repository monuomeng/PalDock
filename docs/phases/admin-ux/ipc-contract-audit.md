# 事件契约自查表（2026-12-04，IPC 断开修复第 4 条）

起因：开工会那一轮的 run.created 尝试次数是负数，过不了 `attempt` 的正数限制，桌面收帧时断开，页面一直「IPC 未连接」。这张表查同一类问题：库里或服务端写得出来、但桌面收帧契约不收的值。

## 怎么查的

1. **桌面收什么**：桌面只校验 `ServerFrame`，里面是持久事件（`PersistentEvent`）、临时事件（`EphemeralEvent`）和命令结果。命令结果的值是 `unknown`，只可能超过一帧上限；超长的结果服务端现在改成错误发回去（3cac26e）。所以要查的是两类事件的载荷。
2. **入库时硬校验**：用例里设 `PALDOCK_STRICT_EVENTS=1`，事件过不了契约就当场抛错（ac2f3eb）。临时事件发出前也校验（3cac26e）。全量 1064 条用例在这个模式下跑过，只有 2 条已知的 Linux 路径用例不过，跟事件无关。
3. **用例到底写出过哪些事件**：临时在 `EventLog.append` 里记类型，跑一遍全量后去掉（没有提交）。契约里的 61 类持久事件，用例全都写出过，最少的一类写了 1 次。各类条数：run.status_changed 1255、run.created 994、wake.changed 922、subtask.status_changed 826、task.status_changed 700、subtask.created 699、task.created 614、message.created 582、plan.preflight_changed 468、main_session.created 386、project.settings_changed 339、plan.proposed 277、plan.status_changed 250、gate.decided 218、run.result_collected 202、process.changed 178、approval.requested 142、plan.auto_confirm_changed 133、cleanup.changed 126、workspace.mode_changed 117、run.handoff_submitted 103、kickoff.changed 101、review.decided 92、approval.decided 85、auto.decided 73、channel.inbound_rejected 48、channel.account_changed 47、run.notice 44、channel.pairing_requested 43、channel.settings_changed 42、git.proposed 37、run.exit_checked 36、task.stop_requested 34、notice.created 34、approval.outcome 34、recovery.performed 32、question.created 28、git.finished 24、git.confirmed 19、notice.escalated 18、question.closed 15、approval.escalated 14、focus.changed 13、workspace.settings_changed 11、main_session.updated 11、workspace.agent_override_changed 10、plan.escalated 10、notice.read 9、main_session.deleted 8、plan.edited 7、notice.answered 7、channel.conversation_changed 7、workspace.auto_policy_changed 5、approval.routed 5、agent.profile_changed 5、workspace.prepare_command_changed 4、summary.written 3、agent_request.created 3、agent_request.closed 3、task.member_renamed 2、agent_request.escalated 1。临时事件没有逐类统计。
4. **逐字段看**：凡是有长度、正数、枚举限制的字段，都顺着代码找到写它的地方，看值从哪来、会不会超出。迁移 053–058 新增的 CHECK 枚举，和对应事件的枚举逐个对照。
5. **他的真实数据**：用 frame-check 对 D:\software\PalDockCache 的拷贝跑过一次。2652 条事件全都发得出去。

## 逐字段结论

| 字段 | 契约限制 | 值从哪来 | 结论 |
|---|---|---|---|
| run.created attempt | 整数，不是 0 | 节点尝试从 1 往上数，开工会从 -1 往下数（054） | 原来是正数限制，开工会那一轮过不了。**这次的根因，已改（ac2f3eb）** |
| task/subtask/run/plan.status_changed reason | 最多 500 字 | 执行器报错原文、内部错误、用户退回意见 | **没截断**。报错原文常过 500 字，过了就发不到桌面（现在不会断开，但这条事件丢了，页面靠 events.skipped 重查）。**已改：事件里截到 500 字，全文留在行上**。用例：2000 字的原因，改之前在严格模式下抛错，改之后通过 |
| gate.decided reason、run.notice detail、run.exit_checked reason、recovery.performed detail | 最多 500 字 | 同上 | 写的地方已经截到 500 字 |
| recovery.performed outcome | 1–60 字 | 恢复服务里写死的文案，最长 14 字 | 没问题 |
| task.created title | 1–200 字 | 目标第一行截到 60 字；计划提的标题契约限 80 字 | 没问题 |
| task.stop_requested by | 1–100 字 | desktop、feishu、telegram 等固定来源 | 没问题 |
| plan.proposed revision、nodes | 正整数 | 版本从 1 起；提计划的 MCP 契约要求至少 1 个节点 | 没问题 |
| wake/notice/auto 的编号、summary version | 正整数 | 自增主键、从 1 起 | 没问题 |
| kickoff.changed status（053） | 5 个枚举 | kickoffs.status 的 CHECK | 两边一致 |
| process.changed kind、status、outcome（055） | 枚举 | hosted_processes 的 CHECK | 两边一致 |
| plan.preflight_changed status、choice | 枚举 | 预检状态和你的选择 | 用例里写出过 468 次，严格模式下全过 |
| approval.outcome、git.confirmed、task.member_renamed、gate kind、RunNoticeCode leftover_killed | 枚举或空对象 | 第二步新增 | 用例里都写出过，严格模式下全过 |
| 临时事件 | 各自的字段 | 输出片段、心跳、打断、渠道状态、events.skipped | 发出前校验，严格模式下用例没抛 |

## 还没覆盖到的

- 用例写出过某类事件，不等于写出过这类事件所有可能的值。上表逐字段看过的就是这一块，靠读代码，不是靠用例。
- 服务里没接住的异常和 promise 拒绝会记日志再退出，这一条没有自动用例（要让服务真的崩一次）。
- events.skipped 没有自动用例：服务端在严格模式下写不出过不了契约的事件，页面收到后重查也没有渲染用例。
- 日志里未捕获异常和拒绝的 message、堆栈可能带路径或用户输入的片段。这些只写在他本机数据目录的 logs/ 下，不外发，保留 14 天。
- 服务子进程自己写到 stderr 的东西（Node 警告等，比如上面那条 UnhandledPromiseRejectionWarning）不进日志文件，只有经过 log() 的才落盘。这是已知范围。
- 日志文件在第一次写的时候才建：logs/ 目录启动时就建好，但 desktop-日期.log 要有一行写进去才出现。设备上验证 7bacc0e 时没断线、没坏帧，所以没有这个文件，这是预期的。之后（下一个包起）主进程在连上和重连成功时各记一行（第几次尝试），文件在就说明日志在工作；冒烟也加了一条，要求至少连上两次。
- 日志文件名按本机的日期（一天一个文件，保留 14 天也按文件名里的日期算），每行开头的时间是 UTC 的 ISO 时间。跨午夜时同一次运行会写进两个文件。
