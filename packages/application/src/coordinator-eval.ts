/**
 * 评估中的协调助手改动（research-task-analysis.md 2.5）的开关，默认关。
 * 管三样：协调助手规则里「只读的事自己做完」那几条、save_output 等评估中的工具列不列出、给助手的说明里提不提这些工具。
 * 关着时协调助手拿到的说明和工具与开关出现之前逐字相同；只有没打包的开发构建、设了 PALDOCK_COORDINATOR_EVAL=1 才打开（桌面主进程判断后随 init 传给服务）。
 * 宿主这边的能力（卡片、状态、决定来源）不跟这个开关。
 */
let on = false;

export const coordinatorEvalOn = (): boolean => on;

/** 服务启动时设一次；测试里用完要设回 false。 */
export function setCoordinatorEval(value: boolean): void {
  on = value;
}
