import { mkdirSync } from 'node:fs';
import { CodedError, type StorePort, type WorkspaceRecord } from '@paldock/contracts';
import { personalSpaceDir } from './sensitive-path.js';

/**
 * 个人空间（AU-16 后半）：内置、只有一个、第一次启动就有；目录是数据目录下的普通文件夹（不是 git 仓库）。
 * 只有协调助手，只用来说话、查东西：不派开发和测试、不提计划、不起进程、不碰 git。
 */

/** 本地服务每次启动调一次：没有就建（目录和记录），返回它。 */
export function ensurePersonalSpace(store: StorePort, dataRoot: string): WorkspaceRecord {
  const dir = personalSpaceDir(dataRoot);
  mkdirSync(dir, { recursive: true });
  return store.tasks.ensurePersonalSpace(dir);
}

/** 个人空间的设置是固定的：只有协调助手（能改它用哪个执行器和模型），没有单人模式、其他助手和工作方式。 */
export const PERSONAL_SETTINGS_FIXED = '个人空间只有协调助手，不能切单人模式、加别的助手或改工作方式；可以改协调助手用哪个执行器和模型';

/** 个人空间的记录（启动时已确保有一个；测试里没调 ensurePersonalSpace 时为 undefined）。 */
export const personalSpaceOf = (store: StorePort): WorkspaceRecord | undefined => store.tasks.listWorkspaces().find((w) => w.kind === 'personal');

export const isPersonalSpace = (store: StorePort, workspaceId: string): boolean => store.tasks.getWorkspace(workspaceId)?.kind === 'personal';

/** 个人空间里不能用的编排工具：派工、计划、提交 / 推送 / 合并、清理工作树、托管进程。 */
export const PERSONAL_BLOCKED_TOOLS: ReadonlySet<string> = new Set([
  'propose_plan',
  'propose_commit',
  'propose_push',
  'propose_merge',
  'propose_cleanup',
  'start_service',
  'start_job',
  'cancel_task',
]);

/** 你最近用的代码项目（按任务最近的活动）；一个任务都没有时取最后加的项目；没有项目时为 undefined。 */
export function recentProject(store: StorePort): WorkspaceRecord | undefined {
  const projects = store.tasks.listWorkspaces().filter((w) => w.kind === 'project');
  const byId = new Map(projects.map((w) => [w.id, w]));
  const recent = store.tasks.recentTasks(50).find((t) => byId.has(t.task.workspaceId));
  return recent ? byId.get(recent.task.workspaceId) : projects.at(-1);
}

/** 个人空间里要做只有项目里才能做的事：说清楚、指个去处（有项目点名最近用的那个，没有就先添加项目）。 */
export function personalRefusal(store: StorePort): CodedError {
  const project = recentProject(store);
  const where = project ? `要动代码请到项目「${project.name}」里说` : '要让助手改代码，先在 PalDock 里添加一个项目';
  return new CodedError('bad_request', `个人空间只用来说话、查东西，不派开发和测试、不提计划、不起进程；${where}`);
}
