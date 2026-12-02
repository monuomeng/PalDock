import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { PlanRecord, PreflightIssue, StorePort } from '@paldock/contracts';
import { parsePorcelainZ, pathCandidates, preflightIssues } from '@paldock/domain';
import { git } from './git.js';
import { worksInProject } from './project-policy.js';
import { ignoredVerdict } from './worktree-cleanup.js';

export type PreflightResult = { status: 'clear' | 'issues' | 'skipped'; issues: PreflightIssue[] };

/**
 * 开工预检（AU-00）：拿你的原话、确认 / 退回时写的意见、任务目标、节点目标和节点路径里提到的路径（像路径的词，
 * 中文或带空格的路径按原文找），对照项目目录的 git status（未跟踪的逐个文件列，被忽略的按匹配到的目录列）。
 * 所有节点都在项目目录里干活时不用查（skipped）；git 跑不了也记 skipped，不拦开工。
 */
export async function checkPlan(store: StorePort, plan: PlanRecord, log?: (message: string) => void): Promise<PreflightResult> {
  const task = store.tasks.getTask(plan.taskId);
  const workspace = task && store.tasks.getWorkspace(task.workspaceId);
  const nodes = store.plans.nodes(plan.id);
  if (!task || !workspace || nodes.every((n) => worksInProject(store, task, n.role))) return { status: 'skipped', issues: [] };
  const texts = [
    ...store.requirements.planSourceMessages(task.id).map((m) => m.body),
    ...store.requirements.planNotes(task.id),
    task.goal,
    ...nodes.flatMap((n) => [n.goal, ...n.paths]),
  ].map((t) => t.replaceAll('\\', '/'));
  const candidates = pathCandidates(texts);
  let out: string;
  try {
    // --no-optional-locks：status 默认会顺手刷新索引、拿 index.lock，会和同时在建 worktree 的节点撞上（和清理盘点同一做法）
    out = await git(workspace.rootPath, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=all']);
  } catch (error) {
    log?.(`preflight ${plan.id}: git status failed: ${(error as Error).message}`);
    return { status: 'skipped', issues: [] };
  }
  // 只写了目录名（「tools 目录里的脚本」）：项目里真有这个目录才按目录算
  const dirs = new Set(candidates.filter((c) => !c.includes('/') && isDirectory(join(workspace.rootPath, c))));
  const issues = preflightIssues(parsePorcelainZ(out), { candidates, texts, dirs }, (path) => ignoredVerdict(path) === null);
  return { status: issues.length > 0 ? 'issues' : 'clear', issues };
}

const isDirectory = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
