import { EVAL_ALL, type EvalGroup } from '@paldock/contracts';

/**
 * 评估开关（research-task-analysis.md 2.5 起），2026-12-16 按组拆开（拆分方案 eval-switch-split/split-plan-2026-12-16.md）。
 * 组关着时，跟它的说明、工具和宿主行为都和开关出现之前逐字相同。
 * 安装包里只开 RELEASED_GROUPS；没打包的开发构建另外可以用 PALDOCK_COORDINATOR_EVAL=1 全开、PALDOCK_EVAL_GROUPS 按组开（桌面主进程判断后随 init 传给服务）。
 * 宿主这边的能力（卡片、状态、决定来源）不跟这个开关。
 */

/** 安装包里打开的组。放出一组 = 改这里，单独一个提交，要监督线程点头；钉住测试按它算「安装包那一份」。 */
export const RELEASED_GROUPS: ReadonlySet<EvalGroup> = new Set<EvalGroup>();

let on: ReadonlySet<EvalGroup> = RELEASED_GROUPS;

/** 这一组开着吗。 */
export const evalOn = (group: EvalGroup): boolean => on.has(group);

/** 现在开着的组（工具表、参数表按它分）。 */
export const evalGroups = (): ReadonlySet<EvalGroup> => on;

/** 服务启动时设一次：安装包那几组加上开发构建另外开的组。测试里用完要 setEvalGroups([]) 设回去。 */
export function setEvalGroups(groups: Iterable<EvalGroup>): void {
  on = new Set<EvalGroup>([...RELEASED_GROUPS, ...groups]);
}

/** 全开（不含原型组 PROTOTYPE_GROUPS）或回到安装包那一份（PALDOCK_COORDINATOR_EVAL=1 和老测试用）。 */
export function setCoordinatorEval(value: boolean): void {
  setEvalGroups(value ? EVAL_ALL : []);
}
