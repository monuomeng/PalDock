import type { PlanRecord, PreflightIssue, StorePort } from '@paldock/contracts';
import { parsePorcelainZ, pathCandidates, preflightIssues } from '@paldock/domain';
import { git } from './git.js';
import { worksInProject } from './project-policy.js';
import { ignoredVerdict } from './worktree-cleanup.js';

export type PreflightResult = { status: 'clear' | 'issues' | 'skipped'; issues: PreflightIssue[] };

/**
 * 开工预检（AU-00）：拿你的原话、确认 / 退回时写的意见、任务目标、节点目标和节点路径里像路径的词，
 * 对照项目目录的 git status（未跟踪的逐个文件列，被忽略的按匹配到的目录列）。
 * 所有节点都在项目目录里干活时不用查（skipped）；git 跑不了也记 skipped，不拦开工。
 */
export async function checkPlan(store: StorePort, plan: PlanRecord, log?: (message: string) => void): Promise<PreflightResult> {
  const task = store.tasks.getTask(plan.taskId);
  const workspace = task && store.tasks.getWorkspace(task.workspaceId);
  const nodes = store.plans.nodes(plan.id);
  if (!task || !workspace || nodes.every((n) => worksInProject(store, task, n.role))) return { status: 'skipped', issues: [] };
  const candidates = pathCandidates([
    ...store.requirements.planSourceMessages(task.id).map((m) => m.body),
    ...store.requirements.planNotes(task.id),
    task.goal,
    ...nodes.flatMap((n) => [n.goal, ...n.paths]),
  ]);
  if (candidates.length === 0) return { status: 'clear', issues: [] };
  let out: string;
  try {
    out = await git(workspace.rootPath, ['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=all']);
  } catch (error) {
    log?.(`preflight ${plan.id}: git status failed: ${(error as Error).message}`);
    return { status: 'skipped', issues: [] };
  }
  const issues = preflightIssues(parsePorcelainZ(out), candidates, (path) => ignoredVerdict(path) === null);
  return { status: issues.length > 0 ? 'issues' : 'clear', issues };
}
