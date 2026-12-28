import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  CodedError,
  type CommitHunk,
  type CommitScope,
  type GitOpRecord,
  type GitOpRequest,
  type PersistentEvent,
  type PushTarget,
  type RevertKept,
  type RunWriteRecord,
  type StorePort,
  type TaskSnapshot,
} from '@paldock/contracts';
import { classifyHunk, GIT_DOING, hunkFromPatch, INDEX_PAUSE, isIndexPause, joinHunks, revertKeptText, type DiffHunk } from '@paldock/domain';
import { attributeHunks, LITERAL, type AttributedHunk } from './attribution.js';
import { branchAndHead, git, gitInput, withWorktreeLock, indexTree, revertedPatchFile, snapshotTree, treeChangedFiles } from './git.js';
import { titleForModel } from './handover.js';
import { errorText } from './util.js';
import { landingSession } from './landing-session.js';
import { modeOf } from './project-policy.js';
import { nodeTitle } from './task-graph-scheduler.js';
import { oldRunText, type OldRuns } from './old-runs.js';

export interface GitOpsDeps {
  store: StorePort;
  dataRoot: string;
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
  /** 宿主自己改了暂存区（提交、恢复）：正在跑的 Run 以现在的暂存区为准重新核对，免得误报。 */
  indexChanged?(workspaceId: string): void;
  /** 项目恢复写入后，让调度器接着排。 */
  kick?(): void;
  /** 上次没退干净的执行器锁着的目录（P6-03）：提交、撤回、合并这些也等它。 */
  oldRuns?: Pick<OldRuns, 'lockOn'>;
}

/** tasks：这个对话发起的、在项目目录里干活的任务；projectShared：项目本身是共享当前工作区（才能按整个项目提交）。 */
type GitContext = { workspaceId: string; repo: string; sessionId: string | null; taskId: string; tasks: string[]; projectShared: boolean };

/** 暂存区保护暂停项目时的原因前缀（0.3.7）。 */
const SCOPE_LIMIT = 500;
/** 撤回留底在哪（不写绝对路径）：卡片结果和工具结果都用这句。 */
const revertKeptWhere = (opId: string) => `留底在数据目录的 reverted 文件夹，文件名 ${opId}.patch，保留 7 天（在项目目录里 git apply 它就能恢复）。`;
/** 撤回留底的保留期：同工具输出，7 天。 */
const REVERT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 提交、推送、合并分开指挥（默认在当前仓库协作，2026-11-26 已定；0.3.7 收紧）。助手只能提出卡片，你在桌面上确认后才由宿主执行；
 * 执行前再核对一次，和你看到的不一样就作废。只在当前工作区方式的项目里用。
 * - 提交：只列这个任务 / 这个对话的改动块（按行归属，不是按文件名）；默认只勾每一行都能用助手自己的写入重放核对上的块；
 *   你原来暂存的内容提交后仍是暂存状态，工作区不动。
 * - 推送：推的是预览时的那个提交；目标状态取实际推送地址上的分支（ls-remote），确认时再核对一次，变了就作废；不强推。
 * - 合并：锁定预览时源和目标两边的提交；冲突不落地、交给你。
 * - 暂存区变了：这一轮里暂存区和开始时不一样，暂停项目，由你选择保留或恢复。
 */
export class GitOpsService {
  constructor(private readonly deps: GitOpsDeps) {}

  private scratch(): string {
    const dir = join(this.deps.dataRoot, 'tmp');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * 协调助手这次 Run 所在的项目、主会话、它自己的任务和这个对话发起的任务。要在当前工作区方式下：项目是共享当前分支，
   * 或这个对话发起的任务里有选了「改用共享当前分支」的（AU-00，它的改动在你的分支上，照样由你指挥提交和推送）。
   */
  private contextOf(runId: string, inWorktree?: (taskIds: string[]) => string): GitContext {
    const { store } = this.deps;
    const run = store.runs.getRun(runId);
    const subtask = run && store.tasks.getSubtask(run.subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    const workspace = task && store.tasks.getWorkspace(task.workspaceId);
    if (!workspace) throw new CodedError('not_found', '找不到这次 Run 所在的项目');
    // 这个对话发起的任务（加上协调助手自己的）里，在项目目录里干活的：项目用独立 worktree 时只有改用共享当前分支的任务
    const started = new Set([task.id, ...(run.sessionId ? store.plans.plansOfSession(run.sessionId, 200).map((p) => p.taskId) : [])]);
    const tasks = [...started].filter((id) => modeOf(store, store.tasks.getTask(id) ?? task) === 'current');
    if (tasks.length === 0) throw new CodedError('bad_request', inWorktree?.([...started]) ?? '这个项目用独立 worktree：改动在任务集成分支上，做完显示「待合并」，由用户自己合并');
    if (workspace.pausedReason) throw new CodedError('bad_request', `项目已暂停：${workspace.pausedReason}`);
    return { workspaceId: workspace.id, repo: workspace.rootPath, sessionId: run.sessionId, taskId: task.id, tasks, projectShared: workspace.workspaceMode === 'current' };
  }

  private propose(ctx: { workspaceId: string; sessionId: string | null }, runId: string | null, request: GitOpRequest): GitOpRecord {
    const { record, events } = this.deps.store.git.proposeOp({ workspaceId: ctx.workspaceId, sessionId: ctx.sessionId, runId, request });
    this.deps.publish(events);
    return record;
  }

  // ---- 提交 ----

  /**
   * 提交卡片的范围：默认这个对话发起的任务（加上协调助手自己，单人模式时它也会改文件）；
   * 指定任务时只看这个任务，而且必须是这个对话发起的；整个项目只在你明确要求时（wholeProject）。
   */
  private scopeOf(ctx: GitContext, taskId: string | undefined, wholeProject: boolean): CommitScope {
    const { store } = this.deps;
    if (wholeProject) {
      // 独立 worktree 的项目里别的任务的改动在各自分支上，项目目录里只该提交改用共享的那几个任务的
      if (!ctx.projectShared) throw new CodedError('bad_request', '这个项目用独立 worktree，不能按整个项目提交；只能提交这个对话里改用共享当前分支的任务');
      return { kind: 'project', label: '整个项目（你明确要求扩大的范围）', taskIds: [] };
    }
    const mine = ctx.tasks;
    if (taskId) {
      if (!mine.includes(taskId)) throw new CodedError('bad_request', '这个任务不是这个对话发起的或不在项目目录里干活；要看别的任务或整个项目的改动，请用户明确说');
      const task = store.tasks.getTask(taskId);
      return { kind: 'task', label: `任务「${task ? titleForModel(store, task) : taskId}」`, taskIds: [taskId] };
    }
    return { kind: 'session', label: '这个对话发起的任务', taskIds: mine };
  }

  /**
   * 拟提交：范围内的 Run 改过、现在相对 HEAD 还有改动的文件；逐块、逐行看归属（见 scopedHunks）：
   * 只列有范围内 Run 期间改动的块（别的任务、你在 Run 之外改的块不列）；每一行都是范围内助手自己的改动才默认勾选。
   */
  async proposeCommit(runId: string, message: string, options: { taskId?: string; wholeProject?: boolean } = {}): Promise<GitOpRecord> {
    const ctx = this.contextOf(runId);
    const scope = this.scopeOf(ctx, options.taskId, options.wholeProject ?? false);
    const { branch } = await branchAndHead(ctx.repo);
    if (!branch) throw new CodedError('bad_request', '当前是分离 HEAD，请先切到一个分支再提交');
    const { head, items, staged } = await this.scopedHunks(ctx, scope);
    // 提交卡片和以前一样：不带撤回用的「来源不确定」标记
    const hunks = items.map(({ uncertain: _uncertain, ...h }) => h);
    return this.propose(ctx, runId, { kind: 'commit', message, branch, head, scope, hunks, staged });
  }

  /**
   * 撤回助手的改动（AU-10）：范围同提交卡片，基线是工作区相对暂存区。只列第 2 类（每一行都和范围内助手的写入记录核对上）、
   * 而且没有暂存的块，默认全勾；助手新建的文件（全文核对上）单列为「删除这个新建的文件」，助手删掉的文件单列为「恢复」。
   * 已暂存的、已提交的、你自己改的、归属不明的（第 1、3 类，含二进制）只按原因记个数，不列、不撤。
   * 有助手正在项目目录里干活时不提（撤回会和它的写入打架）。
   */
  async proposeRevert(runId: string, options: { taskId?: string } = {}): Promise<GitOpRecord> {
    const ctx = this.contextOf(runId, (taskIds) => this.worktreeRevertText(taskIds));
    const writing = this.writingRun(ctx.workspaceId, ctx.sessionId);
    if (writing) throw new CodedError('bad_request', `${writing}正在项目目录里干活，现在撤回会和它的写入打架；等它这一轮结束再提`);
    const scope = this.scopeOf(ctx, options.taskId, false);
    const found = await this.attribution(ctx, scope);
    if (found.items.length === 0) throw new CodedError('bad_request', `${scope.label}没有还留在工作区里、这一轮期间的改动，没有要撤的`);
    const { head, items, committed } = found;
    const staged = await stagedOverlap(ctx.repo, items);
    // 两组：助手写的（默认勾）、这一轮期间变的来源不确定（默认不勾，只能在桌面上勾）；混了轮次之外改动的、二进制的不列
    const candidates = items.filter((h) => h.evidenced || h.uncertain);
    const hunks = candidates.filter((h) => !staged.has(h.id)).map((h) => ({ ...h, ...changeOf(h.patch) }));
    const untrackedDeleted = await this.untrackedDeleted(ctx.repo, ctx.workspaceId, scope, head);
    const kept: RevertKept = { staged: candidates.length - hunks.length, committed: committed.length, unattributed: items.length - candidates.length, ...(untrackedDeleted > 0 ? { untrackedDeleted } : {}) };
    if (hunks.length === 0) throw new CodedError('bad_request', `${scope.label}现在没有能撤回的改动块：${revertKeptText(kept)}`);
    return this.propose(ctx, runId, { kind: 'revert', head, scope, hunks, kept });
  }

  /** 范围内的 Run 期间删掉、运行前没进 git、现在也不在的文件个数：从 HEAD 到现在的差异里看不到，撤回恢复不了，卡片上只记个数。 */
  private async untrackedDeleted(repo: string, workspaceId: string, scope: CommitScope, head: string): Promise<number> {
    const all = this.deps.store.git.snapshotsOfWorkspace(workspaceId, SCOPE_LIMIT);
    const gone = new Set<string>();
    for (const [i, s] of all.entries()) {
      const end = s.endTree ?? all[i + 1]?.startTree;
      if (!end || !scope.taskIds.includes(s.taskId)) continue;
      for (const f of nul(await git(repo, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=D', s.startTree, end], 60_000, LITERAL))) gone.add(f);
    }
    let count = 0;
    for (const f of gone) {
      const tracked = await git(repo, ['cat-file', '-e', `${head}:${f}`]).then(() => true, () => false);
      if (!tracked && !existsSync(join(repo, f))) count += 1;
    }
    return count;
  }

  /**
   * 改要求登记时工作区里的差异（AU-10「三类差异」）：只看这个任务，宿主写进任务群，防止把你的改动算成助手的。
   * 1. 登记时工作区已有的差异：有改动、但不是这个任务的 Run 期间改的，宿主只核实它们在，不说是谁写的；
   * 2. 助手所改：每一行都和这个任务助手的写入记录核对上的块；
   * 3. 归属不明：这个任务期间改的、核对不上的块（脚本写的、你同时改的、二进制等）。
   * 独立 worktree 的任务改动在它自己的分支上，不在你的工作区里，只说一句。
   */
  async requirementDiffs(taskId: string): Promise<string> {
    const { store } = this.deps;
    const task = store.tasks.getTask(taskId);
    const workspace = task && store.tasks.getWorkspace(task.workspaceId);
    if (!task || !workspace) throw new CodedError('not_found', '任务不存在');
    if (workspace.kind === 'personal') return '';
    if (modeOf(store, task) !== 'current') {
      const where = task.integrationBranch ? `任务分支 ${task.integrationBranch} ` : '任务自己的分支';
      return `登记改要求时：这个任务的改动在${where}上，不在你的工作区里，PalDock 没动它们；要不要这些改动，看合不合并那个分支。`;
    }
    const ctx: GitContext = { workspaceId: workspace.id, repo: workspace.rootPath, sessionId: null, taskId, tasks: [taskId], projectShared: workspace.workspaceMode === 'current' };
    const found = await this.attribution(ctx, { kind: 'task', label: `任务「${task.title}」`, taskIds: [taskId] });
    if (found.dirty === 0) return '登记改要求时：项目目录里没有还没提交的改动。';
    const mine = found.items.filter((h) => h.evidenced);
    const unclear = found.items.filter((h) => !h.evidenced);
    const names = (paths: readonly string[]) => {
      const unique = [...new Set(paths)];
      return `${unique.slice(0, 5).join('、')}${unique.length > 5 ? ` 等 ${unique.length} 个文件` : ''}`;
    };
    const lines = [
      '登记改要求时，项目目录里还没提交的改动分三类（只看这个任务）：',
      `1. 登记时工作区已有的差异：${found.earlier.length > 0 ? `${found.earlier.length} 个文件（${names(found.earlier)}），不是这个任务期间改的。PalDock 只能核实它们在，不说是谁写的` : '没有'}。`,
      `2. 助手所改：${mine.length > 0 ? `${mine.length} 块（${names(mine.map((h) => h.path))}），每一行都和助手的写入记录核对上` : '没有'}。`,
      `3. 归属不明：${unclear.length > 0 ? `${unclear.length} 块（${names(unclear.map((h) => h.path))}），这个任务期间改的，但核对不上助手的写入（脚本写的、你同时改的、二进制等）` : '没有'}。`,
      `「先别改」只管之后的操作，这些改动都没动。${mine.length > 0 ? '要撤回第 2 类，跟协调助手说「撤回助手的改动」；第 1、3 类和暂存区不会动。' : ''}`,
    ];
    return lines.join('\n');
  }

  /** 独立 worktree 的项目不出撤回卡片：说清助手的改动在哪个分支上。 */
  private worktreeRevertText(taskIds: string[]): string {
    const branches = taskIds.map((id) => this.deps.store.tasks.getTask(id)?.integrationBranch).filter((b): b is string => !!b);
    const where = branches.length > 0 ? `在任务分支 ${branches.join('、')} 上` : '在各任务自己的分支上';
    return `这个项目用独立 worktree：助手的改动${where}，不在你的工作区里，不出撤回卡片；不要这些改动的话不合并那个分支就行`;
  }

  /**
   * 正在项目目录里干活的 Run（快照还没结束、Run 还没结束）：返回「节点「X」」之类的说法，没有为 undefined。
   * 卡片所在对话的协调助手自己不算（它正在提出或替你转达确认）。
   */
  private writingRun(workspaceId: string, sessionId: string | null): string | undefined {
    const { store } = this.deps;
    for (const runId of store.git.writingRunIds(workspaceId)) {
      const run = store.runs.getRun(runId);
      if (!run) continue;
      const subtask = store.tasks.getSubtask(run.subtaskId);
      const task = subtask && store.tasks.getTask(subtask.taskId);
      if (task?.kind === 'conversation' && run.sessionId === sessionId) continue;
      return subtask?.planId ? `节点「${nodeTitle(store, subtask)}」` : task?.kind === 'conversation' ? '另一个对话的协调助手' : `任务「${task?.title ?? '?'}」`;
    }
    return undefined;
  }

  /**
   * 范围内还没提交的改动块和归属：范围内的 Run 改过、现在相对 HEAD 还有改动的文件，逐块、逐行看（见 attributeHunks）。
   * 不按时间截断：已经提交的块在 HEAD 里，自然不在差异里；提交了任务 B 之后，任务 A 还没提交的块照样在。
   */
  private async scopedHunks(ctx: GitContext, scope: CommitScope): Promise<{ head: string; items: CommitHunk[]; staged: string[]; committed: string[] }> {
    const found = await this.attribution(ctx, scope);
    if (found.dirty === 0) throw new CodedError('bad_request', '工作区相对 HEAD 没有改动');
    if (!found.touched) throw new CodedError('bad_request', `没有找到${scope.label}还没提交的改动`);
    if (found.items.length === 0) throw new CodedError('bad_request', `${scope.label}的改动现在相对 HEAD 已经没有了`);
    return found;
  }

  /**
   * scopedHunks 的底层，不抛错：dirty 是工作区相对 HEAD 有改动的文件数；touched 表示范围内有 Run 改过其中的文件；
   * earlier 是有改动、但不是范围内的 Run 期间改的文件（范围内的 Run 没碰过，或者只有不列出的块），改要求登记时算第 1 类（AU-10）。
   */
  private async attribution(
    ctx: GitContext,
    scope: CommitScope,
  ): Promise<{ head: string; dirty: number; touched: boolean; items: CommitHunk[]; staged: string[]; committed: string[]; earlier: string[] }> {
    const { head } = await branchAndHead(ctx.repo);
    const scratch = this.scratch();
    const nowTree = await snapshotTree(ctx.repo, scratch);
    const dirty = new Set(await treeChangedFiles(ctx.repo, head, nowTree));
    const none = { head, dirty: dirty.size, touched: false, items: [], staged: [], committed: [], earlier: [...dirty] };
    if (dirty.size === 0) return none;
    const all = this.deps.store.git.snapshotsOfWorkspace(ctx.workspaceId, SCOPE_LIMIT);
    const inScope = (taskId: string) => scope.kind === 'project' || scope.taskIds.includes(taskId);
    const { first, files, settled } = await scanScope(ctx.repo, all, inScope, dirty, nowTree);
    const committed = await committedSince(ctx.repo, settled, head);
    if (first < 0) return { ...none, committed };
    // 从范围内第一次相关的 Run 起，项目里所有的 Run 都进快照链（别的任务的改动才能认成别的任务的）
    const chain = all.slice(first);
    const writes = this.writesByRun(chain.map((s) => s.runId));
    const scopedRuns = new Set(chain.filter((s) => inScope(s.taskId)).map((s) => s.runId));
    const attributed = await attributeHunks(
      ctx.repo,
      scratch,
      head,
      nowTree,
      chain.map((s) => ({ runId: s.runId, startTree: s.startTree, endTree: s.endTree, writes: writes.get(s.runId) ?? [] })),
      [...files],
    );
    const staged = nul(await git(ctx.repo, ['diff', '--cached', '--no-renames', '--name-only', '-z']));
    const earlier = new Set([...dirty].filter((f) => !files.has(f)));
    const items = hunkItems(attributed, (id) => scopedRuns.has(id), new Set(staged), earlier);
    return { head, dirty: dirty.size, touched: true, items, staged, committed, earlier: [...earlier] };
  }

  /** 这些 Run 的写入记录，按 Run 分组。 */
  private writesByRun(runIds: string[]): Map<string, RunWriteRecord[]> {
    const writes = new Map<string, RunWriteRecord[]>();
    for (const w of this.deps.store.git.writesOfRuns(runIds)) {
      const list = writes.get(w.runId);
      if (list) list.push(w);
      else writes.set(w.runId, [w]);
    }
    return writes;
  }

  // ---- 推送 ----

  /**
   * 拟推送：推的是现在的 HEAD 这个提交；实际写入地址取 remote 的全部 pushurl；每个地址上这个分支现在的提交用 ls-remote 现查
   * （本地的 origin/分支 可能落后）。几个地址状态不一致、远端有本地没有的提交、不是快进，都直接说明，不提出卡片。
   */
  async proposePush(runId: string, remote?: string, remoteBranch?: string): Promise<GitOpRecord> {
    const ctx = this.contextOf(runId);
    const { branch, head } = await branchAndHead(ctx.repo);
    if (!branch) throw new CodedError('bad_request', '当前是分离 HEAD，没有可推送的分支');
    const upstream = (await git(ctx.repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).catch(() => '')).trim();
    const [upRemote, ...upBranch] = upstream ? upstream.split('/') : [];
    const target = remote ?? upRemote ?? 'origin';
    const targetBranch = remoteBranch ?? (upBranch.length > 0 ? upBranch.join('/') : branch);
    const urls = await pushUrls(ctx.repo, target).catch(() => {
      throw new CodedError('bad_request', `没有名为 ${target} 的远端`);
    });
    const targets: PushTarget[] = [];
    for (const url of urls) targets.push({ url, remoteSha: await lsRemote(ctx.repo, url, targetBranch) });
    if (new Set(targets.map((t) => t.remoteSha)).size > 1) {
      const states = targets.map((t) => `${t.url}：${t.remoteSha?.slice(0, 10) ?? '没有这个分支'}`).join('；');
      throw new CodedError('bad_request', `远端 ${target} 配了 ${targets.length} 个推送地址，它们上面 ${targetBranch} 的状态不一致（${states}），请先处理好再推送`);
    }
    const remoteSha = targets[0]?.remoteSha ?? null;
    if (remoteSha) {
      if (remoteSha === head) throw new CodedError('bad_request', `${target}/${targetBranch} 已经是 ${head.slice(0, 10)}，没有要推送的提交`);
      const known = await git(ctx.repo, ['cat-file', '-e', `${remoteSha}^{commit}`]).then(() => true, () => false);
      if (!known) throw new CodedError('bad_request', `${target}/${targetBranch} 上有本地没有的提交（${remoteSha.slice(0, 10)}），请先拉取（git fetch）再推送`);
      const fastForward = await git(ctx.repo, ['merge-base', '--is-ancestor', remoteSha, head]).then(() => true, () => false);
      if (!fastForward) throw new CodedError('bad_request', `${target}/${targetBranch} 上有当前分支没有的提交，推送不是快进；PalDock 不强推，请先合并或变基`);
    }
    const range = remoteSha ? [`${remoteSha}..${head}`] : [head, '--not', `--remotes=${target}`];
    const { commits, total } = await commitList(ctx.repo, range);
    return this.propose(ctx, runId, { kind: 'push', remote: target, targets, branch, remoteBranch: targetBranch, head, commits, totalCommits: total });
  }

  // ---- 合并 ----

  async proposeMerge(runId: string, source: string, target: string): Promise<GitOpRecord> {
    const ctx = this.contextOf(runId);
    const sha = async (name: string) =>
      (
        await git(ctx.repo, ['rev-parse', '--verify', '-q', `refs/heads/${name}`]).catch(() => {
          throw new CodedError('bad_request', `没有本地分支 ${name}`);
        })
      ).trim();
    const sourceSha = await sha(source);
    const targetSha = await sha(target);
    const { commits, total } = await commitList(ctx.repo, [`${targetSha}..${sourceSha}`]);
    if (total === 0) throw new CodedError('bad_request', `${source} 没有 ${target} 上没有的提交，不需要合并`);
    const fastForward = await git(ctx.repo, ['merge-base', '--is-ancestor', targetSha, sourceSha]).then(() => true, () => false);
    return this.propose(ctx, runId, { kind: 'merge', source, target, sourceSha, targetSha, commits, totalCommits: total, fastForward });
  }

  // ---- 暂存区保护 ----

  /** 这一轮里暂存区变了：暂停项目、提出一张「保留 / 恢复」卡片（由监管器在 Run 结束时调用）。 */
  proposeIndexChange(workspaceId: string, runId: string, before: string, after: string, paths: string[]): GitOpRecord {
    const { store } = this.deps;
    // 卡片放进项目最近活跃的会话（以前是最早建的那个，默认会话现在可以删）
    const session = landingSession(store, workspaceId, this.deps.publish);
    const files = `${paths.slice(0, 5).join('、')}${paths.length > 5 ? ` 等 ${paths.length} 个文件` : ''}`;
    this.deps.publish(store.tasks.setPaused(workspaceId, `${INDEX_PAUSE}（${files}），先暂停，请在对话里的暂存区卡片上选「保留」或「恢复」`).events);
    return this.propose({ workspaceId, sessionId: session.sessionId }, runId, { kind: 'index', runId, before, after, paths });
  }

  // ---- 你的决定 ----

  /** 确认或取消一张卡片（带版本，先到者为准）；确认时提交卡片要给出勾选的改动块。暂存区卡片：确认 = 恢复，取消 = 保留。 */
  async decide(opId: string, expectedVersion: number, decision: 'confirm' | 'cancel', hunkIds: readonly string[] = []): Promise<GitOpRecord> {
    const { store } = this.deps;
    const op = store.git.getOp(opId);
    if (!op) throw new CodedError('not_found', '卡片不存在');
    if (op.status !== 'proposed' || op.version !== expectedVersion) throw new CodedError('conflict', '这张卡片已经处理过，请刷新');
    if (op.confirmedAt) throw new CodedError('conflict', '这张卡片已经批准、正在执行，请等结果');
    const request = op.request;
    if (decision === 'cancel') {
      const cancelled = this.finish(op, 'cancelled', request.kind === 'index' ? '保留了现在的暂存区' : '你取消了');
      return request.kind === 'index' ? this.resumeAfterIndex(cancelled) : cancelled;
    }
    const repo = store.tasks.getWorkspace(op.workspaceId)!.rootPath;
    // 上次没退干净的执行器可能还在这个目录里写（P6-03）：卡片留着，等它停下再点。推送不碰工作区，照常
    const lock = request.kind === 'push' ? undefined : this.deps.oldRuns?.lockOn(repo);
    if (lock) throw new CodedError('conflict', `${oldRunText(lock)}。先到「待我处理」里看一下，它停下以后再点一次`);
    // 先记「已批准，正在执行」（AU-06 两层）：执行期间卡片不能再确认第二次，结束时用确认后的版本收尾
    const confirmed = store.git.confirmOp(op.id, op.version);
    this.deps.publish(confirmed.events);
    try {
      const result =
        request.kind === 'commit'
          ? await this.commit(repo, request, hunkIds)
          : request.kind === 'push'
            ? await this.push(repo, request)
            : request.kind === 'merge'
              ? await this.merge(repo, request)
              : request.kind === 'revert'
                ? await this.revert(op, repo, request, hunkIds)
                : await this.restoreIndex(repo, request);
      if (request.kind === 'commit' && result.status === 'done') this.deps.indexChanged?.(op.workspaceId);
      const finished = this.finish(confirmed.record, result.status, result.detail);
      return request.kind === 'index' && result.status === 'done' ? this.resumeAfterIndex(finished) : finished;
    } catch (error) {
      // 执行中出错（查不到远端、git 失败）都如实记在卡片上
      this.deps.log(`git op ${op.id} failed: ${errorText(error)}`);
      return this.finish(confirmed.record, 'failed', errorText(error, 1000));
    }
  }

  /**
   * 服务启动时：批准后还没执行完的卡片（执行中途 PalDock 退出了）如实记失败，不重做——
   * 推送、合并可能已经做了一半，结果要你到仓库里核对。
   */
  recoverUnfinished(): void {
    const { store } = this.deps;
    for (const op of store.git.unfinishedOps()) {
      this.finish(op, 'failed', `执行到一半 PalDock 退出了，不知道${GIT_DOING[op.request.kind]}有没有完成；请到仓库里核对后再决定要不要重新提出`);
      // 暂存区卡片没了按钮：项目还暂停着，换成在「项目」页继续的说法
      if (op.request.kind === 'index' && isIndexPause(store.tasks.getWorkspace(op.workspaceId)?.pausedReason)) {
        this.deps.publish(store.tasks.setPaused(op.workspaceId, `${INDEX_PAUSE}，恢复做到一半 PalDock 退出了：请先看一下暂存区，再到「项目」页点继续`).events);
      }
    }
  }

  private finish(op: GitOpRecord, status: 'done' | 'failed' | 'cancelled' | 'stale', detail: string): GitOpRecord {
    const { record, events } = this.deps.store.git.finishOp(op.id, op.version, status, detail);
    this.deps.store.audit.append('desktop', `git.${op.request.kind}`, op.id, `${status}: ${detail.slice(0, 300)}`);
    this.deps.publish(events);
    return record;
  }

  /**
   * 只提交勾选的块：临时索引里以 HEAD 为底打上这些块，写出提交树；再以新提交为底重打你原来的暂存差异，
   * 打不上（和你暂存的块重叠）就在推进分支之前停下。推进分支用带旧值核对的 update-ref；最后只更新这几个文件的索引项。
   */
  private async commit(repo: string, request: Extract<GitOpRequest, { kind: 'commit' }>, hunkIds: readonly string[]) {
    const { branch, head } = await branchAndHead(repo);
    if (branch !== request.branch || head !== request.head) {
      return { status: 'stale' as const, detail: `分支或 HEAD 变了（卡片：${request.branch}@${request.head.slice(0, 10)}，现在：${branch ?? '分离 HEAD'}@${head.slice(0, 10)}），这张卡片作废，请重新让助手提出` };
    }
    const chosen = new Set(hunkIds);
    // 块的路径用卡片里存的原始路径，不从补丁头的文本里解析（0.3.9）
    const selected: DiffHunk[] = request.hunks.filter((h) => chosen.has(h.id)).map((h) => hunkFromPatch(h.id, h.path, h.patch));
    if (selected.length === 0) return { status: 'cancelled' as const, detail: '没有勾选任何改动块' };
    const paths = [...new Set(selected.map((h) => h.path))];
    const dir = this.scratch();
    const id = randomUUID();
    const patchFile = join(dir, `commit-${id}.patch`);
    const stagedFile = join(dir, `staged-${id}.patch`);
    const commitIndex = join(dir, `index-commit-${id}`);
    const keepIndex = join(dir, `index-keep-${id}`);
    try {
      writeFileSync(patchFile, joinHunks(selected));
      // 1. 提交树：HEAD + 选中的块
      await git(repo, ['read-tree', head], 60_000, { GIT_INDEX_FILE: commitIndex });
      await git(repo, ['apply', '--cached', '--whitespace=nowarn', patchFile], 60_000, { GIT_INDEX_FILE: commitIndex });
      const tree = (await git(repo, ['write-tree'], 60_000, { GIT_INDEX_FILE: commitIndex })).trim();
      // 2. 先在临时索引里试：新提交为底，重打你在这些文件上的暂存差异；打不上就停下，分支不动
      const commit = (await gitInput(repo, ['commit-tree', tree, '-p', head], request.message)).trim();
      writeFileSync(stagedFile, await git(repo, ['diff', '--cached', '--no-renames', '--binary', head, '--', ...paths], 60_000, LITERAL));
      await git(repo, ['read-tree', commit], 60_000, { GIT_INDEX_FILE: keepIndex });
      const userStaged = nul(await git(repo, ['diff', '--cached', '--no-renames', '--name-only', '-z', head, '--', ...paths], 60_000, LITERAL)).join('\n');
      if (userStaged) {
        const ok = await git(repo, ['apply', '--cached', '--whitespace=nowarn', stagedFile], 60_000, { GIT_INDEX_FILE: keepIndex }).then(() => true, () => false);
        if (!ok) {
          return {
            status: 'failed' as const,
            detail: `这些文件里你暂存的改动和要提交的块重叠，没法安全保留，没有提交：${userStaged.split('\n').join('、')}。可以先提交或取消暂存你的改动，或者只勾选不重叠的块，再让助手重新提出`,
          };
        }
      }
      // 3. 推进分支（旧值核对：期间有人动过就失败）
      await git(repo, ['update-ref', `refs/heads/${branch}`, commit, head]);
      // 4. 只更新这几个文件的索引项：新提交的内容，加上你原来暂存的差异
      // 原始路径（-z）：中文等路径不加引号转义，带空格的也不会出错（0.3.9）
      const entries = nul(await git(repo, ['ls-files', '-s', '-z', '--', ...paths], 60_000, { GIT_INDEX_FILE: keepIndex, ...LITERAL }));
      const present = new Set(entries.map((e) => e.slice(e.indexOf('\t') + 1)));
      if (entries.length > 0) await gitInput(repo, ['update-index', '-z', '--index-info'], entries.map((e) => `${e}\0`).join(''), LITERAL);
      const gone = paths.filter((p) => !present.has(p));
      if (gone.length > 0) await git(repo, ['update-index', '--force-remove', '--', ...gone], 60_000, LITERAL);
      return { status: 'done' as const, detail: `已提交 ${commit.slice(0, 10)} 到 ${branch}（${selected.length} 个改动块，${paths.length} 个文件）` };
    } finally {
      for (const f of [patchFile, stagedFile, commitIndex, keepIndex]) rmSync(f, { force: true });
    }
  }

  /**
   * 撤回勾选的块（AU-10）：只在工作区里反向打上这些块（git apply -R，不带 --index、--cached），暂存区不动。
   * 作废、什么都不改的情况：HEAD 变了；有助手正在项目目录里干活；勾选的块里有提出之后被你暂存的；有一块打不上（提出之后文件又被改过）。
   * 动手之前先把要撤的内容存成补丁（数据目录，7 天），存不下就不撤；撤完之后 git apply 这个补丁就能恢复。
   */
  private async revert(op: GitOpRecord, repo: string, request: Extract<GitOpRequest, { kind: 'revert' }>, hunkIds: readonly string[]) {
    const { head } = await branchAndHead(repo);
    if (head !== request.head) return { status: 'stale' as const, detail: `HEAD 变了（卡片：${request.head.slice(0, 10)}，现在：${head.slice(0, 10)}），这张卡片作废，什么都没撤，请重新让助手提出` };
    const writing = this.writingRun(op.workspaceId, op.sessionId);
    if (writing) return { status: 'stale' as const, detail: `${writing}正在项目目录里干活，这张卡片作废，什么都没撤；等它这一轮结束再让助手重新提出` };
    const chosen = new Set(hunkIds);
    const picked = request.hunks.filter((h) => chosen.has(h.id));
    if (picked.length === 0) return { status: 'cancelled' as const, detail: '没有勾选任何改动块' };
    const staged = await stagedOverlap(repo, picked);
    if (staged.size > 0) {
      const paths = [...new Set(picked.filter((h) => staged.has(h.id)).map((h) => h.path))];
      return { status: 'stale' as const, detail: `提出之后你暂存了这些文件里的这几块，这张卡片作废，什么都没撤：${paths.join('、')}` };
    }
    const selected: DiffHunk[] = picked.map((h) => hunkFromPatch(h.id, h.path, h.patch));
    const paths = [...new Set(selected.map((h) => h.path))];
    const patch = joinHunks(selected);
    const patchFile = join(this.scratch(), `revert-${randomUUID()}.patch`);
    try {
      writeFileSync(patchFile, patch);
      const args = ['apply', '-R', '--whitespace=nowarn'];
      const fits = await git(repo, [...args, '--check', patchFile], 60_000, LITERAL).then(() => true, () => false);
      if (!fits) return { status: 'stale' as const, detail: `提出之后这些文件又被改过，勾选的块对不上了，什么都没撤：${paths.join('、')}。请重新让助手提出` };
      try {
        this.keepReverted(op.id, patch);
      } catch (error) {
        return { status: 'failed' as const, detail: `撤回的内容没能先留一份（${errorText(error, 200)}），什么都没撤` };
      }
      await git(repo, [...args, patchFile], 60_000, LITERAL);
      return {
        status: 'done' as const,
        // 不写绝对路径（含系统用户名，结果会经协调助手转到外部渠道）：桌面和工具结果同一句
        detail: `已在工作区撤回 ${selected.length} 个改动块（${paths.length} 个文件），暂存区没动。${revertKeptWhere(op.id)}`,
      };
    } finally {
      rmSync(patchFile, { force: true });
    }
  }

  /** 撤回前留底：数据目录 reverted/卡片编号.patch，存之前顺手清一次过期的。 */
  private keepReverted(opId: string, patch: string): void {
    const dir = join(this.deps.dataRoot, 'reverted');
    mkdirSync(dir, { recursive: true });
    this.pruneReverted();
    writeFileSync(revertedPatchFile(this.deps.dataRoot, opId), patch);
  }

  /**
   * 清掉超过 7 天的撤回留底（同工具输出的保留期）：服务启动时、之后每天一次、每次撤回前各清一次。返回删了几个。
   * 目录不存在或读不了不算错（留底只是为了能恢复，清理失败不影响别的）。
   */
  pruneReverted(now = Date.now()): number {
    const dir = join(this.deps.dataRoot, 'reverted');
    let removed = 0;
    try {
      for (const name of readdirSync(dir)) {
        const file = join(dir, name);
        if (statSync(file).mtimeMs < now - REVERT_KEEP_MS) rmSync(file, { force: true }), removed++;
      }
    } catch {
      // 还没撤回过
    }
    return removed;
  }

  /** 推送：只推预览时的那个提交；HEAD、推送地址、每个地址上分支的状态任一和预览时不同就作废。不强推（租约只用来核对远端没被别人动过）。 */
  private async push(repo: string, request: Extract<GitOpRequest, { kind: 'push' }>) {
    const { branch, head } = await branchAndHead(repo);
    if (branch !== request.branch || head !== request.head) {
      return {
        status: 'stale' as const,
        detail: `分支或 HEAD 变了（卡片：${request.branch}@${request.head.slice(0, 10)}，现在：${branch ?? '分离 HEAD'}@${head.slice(0, 10)}），只推你看过的提交，这张卡片作废，没有推送`,
      };
    }
    const urls = await pushUrls(repo, request.remote);
    if (urls.join('\n') !== request.targets.map((t) => t.url).join('\n')) {
      return { status: 'stale' as const, detail: `远端 ${request.remote} 的推送地址变了（现在是 ${urls.join('、')}），这张卡片作废，没有推送` };
    }
    for (const t of request.targets) {
      const now = await lsRemote(repo, t.url, request.remoteBranch);
      if (now !== t.remoteSha) {
        return {
          status: 'stale' as const,
          detail: `${t.url} 上的 ${request.remoteBranch} 变了（预览时 ${t.remoteSha?.slice(0, 10) ?? '没有这个分支'}，现在 ${now?.slice(0, 10) ?? '没有这个分支'}），这张卡片作废，没有推送`,
        };
      }
    }
    const ref = `refs/heads/${request.remoteBranch}`;
    const expect = request.targets[0]?.remoteSha ?? '';
    // 租约：远端这个分支必须还是预览时的样子（空值表示必须还不存在）；预览时已确认是快进，所以不会强推
    const out = await git(repo, ['push', '--porcelain', `--force-with-lease=${ref}:${expect}`, request.remote, `${request.head}:${ref}`], 300_000);
    const where = request.targets.map((t) => t.url).join('、');
    return { status: 'done' as const, detail: `已推送 ${request.head.slice(0, 10)}（${request.totalCommits} 个提交）到 ${where} 的 ${request.remoteBranch}${out.trim() ? `：${out.trim().slice(0, 300)}` : ''}` };
  }

  /** 本地合并：源和目标两边都还是预览时的提交才合并，合并的是那个源提交。 */
  private async merge(repo: string, request: Extract<GitOpRequest, { kind: 'merge' }>) {
    const now = async (name: string) => (await git(repo, ['rev-parse', '--verify', '-q', `refs/heads/${name}`]).catch(() => '')).trim();
    const sourceNow = await now(request.source);
    const targetNow = await now(request.target);
    if (sourceNow !== request.sourceSha || targetNow !== request.targetSha) {
      return {
        status: 'stale' as const,
        detail:
          `分支变了（预览时 ${request.source}@${request.sourceSha.slice(0, 10)} → ${request.target}@${request.targetSha.slice(0, 10)}，` +
          `现在 ${request.source}@${sourceNow.slice(0, 10) || '不存在'} → ${request.target}@${targetNow.slice(0, 10) || '不存在'}），这张卡片作废，没有合并`,
      };
    }
    const message = `Merge branch '${request.source}' into ${request.target}`;
    const { branch } = await branchAndHead(repo);
    if (branch === request.target) {
      // 合进当前分支：工作区要干净，否则会和你的改动搅在一起
      if ((await git(repo, ['status', '--porcelain'])).trim()) {
        return { status: 'failed' as const, detail: `目标分支 ${request.target} 就是当前分支，工作区里还有没提交的改动，没有合并；先提交或暂存后再试` };
      }
      const ok = await git(repo, ['merge', '--no-edit', '-m', message, request.sourceSha], 300_000).then(() => true, () => false);
      if (!ok) {
        const conflicts = nul(await git(repo, ['diff', '--name-only', '-z', '--diff-filter=U']).catch(() => '')).join('\n');
        await git(repo, ['merge', '--abort']).catch(() => {});
        return { status: 'failed' as const, detail: `合并冲突，已中止、没有改动：${conflicts.split('\n').join('、') || '（未知文件）'}` };
      }
      return { status: 'done' as const, detail: `已把 ${request.source}@${request.sourceSha.slice(0, 10)} 合进 ${request.target}（当前分支）` };
    }
    // 目标不是当前分支：在临时 worktree 里合并，成功后推进目标分支（旧值核对）
    const temp = join(this.scratch(), `merge-${randomUUID()}`);
    await withWorktreeLock(repo, () => git(repo, ['worktree', 'add', '--detach', temp, request.targetSha]));
    try {
      const ok = await git(temp, ['merge', '--no-edit', '-m', message, request.sourceSha], 300_000).then(() => true, () => false);
      if (!ok) {
        const conflicts = nul(await git(temp, ['diff', '--name-only', '-z', '--diff-filter=U']).catch(() => '')).join('\n');
        await git(temp, ['merge', '--abort']).catch(() => {});
        return { status: 'failed' as const, detail: `合并冲突，没有改动 ${request.target}：${conflicts.split('\n').join('、') || '（未知文件）'}` };
      }
      const merged = (await git(temp, ['rev-parse', 'HEAD'])).trim();
      await git(repo, ['update-ref', `refs/heads/${request.target}`, merged, request.targetSha]);
      return { status: 'done' as const, detail: `已把 ${request.source}@${request.sourceSha.slice(0, 10)} 合进 ${request.target}（${merged.slice(0, 10)}）` };
    } finally {
      await withWorktreeLock(repo, () => git(repo, ['worktree', 'remove', '--force', temp])).catch(() => rmSync(temp, { recursive: true, force: true }));
    }
  }

  /**
   * 恢复暂存区：先核对现在的暂存区还等于弹卡时的（之后你又暂存了就作废，不覆盖你刚做的）；
   * 再 read-tree 回这一轮开始前的 tree，只改索引，工作区文件不动；最后刷新一下文件状态缓存。
   */
  private async restoreIndex(repo: string, request: Extract<GitOpRequest, { kind: 'index' }>) {
    let now: string;
    try {
      now = await indexTree(repo, this.scratch());
    } catch (error) {
      return { status: 'failed' as const, detail: `${errorText(error)}，没有恢复` };
    }
    if (now !== request.after) {
      return { status: 'stale' as const, detail: '弹卡之后暂存区又变了（可能是你刚暂存或取消暂存了文件），这张卡片作废，没有恢复；现在的暂存区保持原样' };
    }
    await git(repo, ['read-tree', request.before]);
    await git(repo, ['update-index', '-q', '--refresh']).catch(() => {});
    return { status: 'done' as const, detail: `已把暂存区恢复到这一轮开始前（${request.paths.length} 个文件），工作区里的文件没动` };
  }

  /** 暂存区卡片处理完：项目还因为它暂停着就恢复写入。 */
  private resumeAfterIndex(op: GitOpRecord): GitOpRecord {
    const { store } = this.deps;
    if (isIndexPause(store.tasks.getWorkspace(op.workspaceId)?.pausedReason)) {
      this.deps.publish(store.tasks.setPaused(op.workspaceId, null).events);
      this.deps.kick?.();
    }
    this.deps.indexChanged?.(op.workspaceId);
    return op;
  }
}

/** remote 实际会写入的全部地址（配了 pushurl 时就是它们，可能有多个；没配时是 url）。 */
async function pushUrls(repo: string, remote: string): Promise<string[]> {
  return (await git(repo, ['remote', 'get-url', '--push', '--all', remote])).split('\n').map((l) => l.trim()).filter(Boolean);
}

/** 推送地址上这个分支现在的提交（ls-remote 现查；没有这个分支为 null）。 */
async function lsRemote(repo: string, url: string, branch: string): Promise<string | null> {
  const out = await git(repo, ['ls-remote', url, `refs/heads/${branch}`], 120_000).catch((error: unknown) => {
    throw new CodedError('bad_request', `查不到推送地址 ${url} 上的分支状态：${errorText(error, 300)}`);
  });
  const line = out.split('\n').find((l) => l.trim().endsWith(`refs/heads/${branch}`));
  return line ? line.split('\t')[0]!.trim() : null;
}

/** 要推 / 要合入的提交：最多列 50 条，另给总数。 */
async function commitList(repo: string, range: readonly string[]): Promise<{ commits: string[]; total: number }> {
  const total = Number((await git(repo, ['rev-list', '--count', ...range])).trim()) || 0;
  const commits = (await git(repo, ['log', '--oneline', '-n', '50', ...range])).trim().split('\n').filter(Boolean);
  return { commits, total };
}

/**
 * 逐个快照看范围内的 Run：first 是第一个改过现在还脏的文件的快照下标（没有是 -1），files 是这些文件；
 * settled 是范围内的 Run 改过、现在和 HEAD 一样的文件，记着改它的那次 Run 开始时的 HEAD。
 */
async function scanScope(
  repo: string,
  all: readonly TaskSnapshot[],
  inScope: (taskId: string) => boolean,
  dirty: ReadonlySet<string>,
  nowTree: string,
): Promise<{ first: number; files: Set<string>; settled: Map<string, string> }> {
  let first = -1;
  const files = new Set<string>();
  const settled = new Map<string, string>();
  for (const [i, s] of all.entries()) {
    if (!inScope(s.taskId)) continue;
    const end = s.endTree ?? all[i + 1]?.startTree ?? nowTree;
    const touched = await treeChangedFiles(repo, s.startTree, end);
    for (const f of touched) if (!dirty.has(f) && !settled.has(f)) settled.set(f, s.head);
    const changed = touched.filter((f) => dirty.has(f));
    if (changed.length === 0) continue;
    if (first < 0) first = i;
    for (const f of changed) files.add(f);
  }
  return { first, files, settled };
}

/** settled 里从那时的 HEAD 到现在的 HEAD 动过的文件：已经提交了（撤回卡片记个数）。同一个起点只算一次差异。 */
async function committedSince(repo: string, settled: ReadonlyMap<string, string>, head: string): Promise<string[]> {
  const since = new Map<string, Set<string>>();
  const committed: string[] = [];
  for (const [f, from] of settled) {
    if (from === head) continue;
    let changed = since.get(from);
    if (!changed) since.set(from, (changed = new Set(await treeChangedFiles(repo, from, head))));
    if (changed.has(f)) committed.push(f);
  }
  return committed;
}

/** 归属好的块变成卡片上的项；不列出的块所在的文件记进 earlier。 */
function hunkItems(attributed: readonly AttributedHunk[], scoped: (runId: string) => boolean, staged: ReadonlySet<string>, earlier: Set<string>): CommitHunk[] {
  return attributed.flatMap(({ hunk, owners, lineless, fileRuns }) => {
    const base = { id: hunk.id, path: hunk.path, patch: hunk.header + hunk.body, stagedByUser: staged.has(hunk.path) };
    if (lineless) {
      if (!fileRuns.some(scoped)) earlier.add(hunk.path);
      return fileRuns.some(scoped) ? [{ ...base, evidenced: false, note: '没有可以逐行核对的内容（二进制、改权限等），默认不勾' }] : [];
    }
    const { show, evidenced } = classifyHunk(owners, scoped);
    if (!show) {
      earlier.add(hunk.path);
      return [];
    }
    const mixed = owners.some((o) => o.kind === 'other' || !scoped(o.runId));
    const note = evidenced
      ? '助手写的（和它的写入记录逐行核对上了）'
      : mixed
        ? '和不属于这次的改动挨在一起（你在别的时候改的或别的任务的），默认不勾'
        : '这次任务期间发生、但核对不上助手的写入（你同时改的、命令写的或证据对不上），默认不勾';
    // 每一行都是范围内的 Run 期间变的、但不全核对得上：撤回卡片里单列「这一轮期间变的，来源不确定」（提交卡片不用这个标记）
    return [{ ...base, evidenced, note, ...(!evidenced && !mixed ? { uncertain: true } : {}) }];
  });
}

/** `-z` 输出 → 各项（NUL 分隔，去掉空项）。 */
function nul(out: string): string[] {
  return out.split('\0').filter((x) => x !== '');
}

/** 块头里旧文件一边的行范围 [起, 止]（插入时起止相同）；新建文件为 [0, 0]。 */
function oldRange(patch: string): [number, number] | undefined {
  const m = /^@@ -(\d+)(?:,(\d+))? /m.exec(patch);
  if (!m) return undefined;
  const start = Number(m[1]);
  const count = m[2] === undefined ? 1 : Number(m[2]);
  return [start, start + Math.max(count, 1) - 1];
}

/**
 * 基线是工作区相对暂存区（AU-10）：哪些块（HEAD 到工作区的）碰到了你已经暂存的改动（HEAD 到暂存区的块，旧文件一边的行范围有重叠）。
 * 碰到的整块算已暂存、不撤；没有 @@ 的整文件块（二进制等）只要这个文件有暂存就算。
 */
async function stagedOverlap(repo: string, hunks: readonly CommitHunk[]): Promise<Set<string>> {
  const out = new Set<string>();
  const paths = [...new Set(hunks.map((h) => h.path))];
  if (paths.length === 0) return out;
  const staged = new Set(nul(await git(repo, ['diff', '--cached', '--no-renames', '--name-only', '-z', '--', ...paths], 60_000, LITERAL)));
  for (const path of staged) {
    const ranges = (await git(repo, ['diff', '--cached', '--no-color', '--no-renames', '-U0', '--', path], 60_000, LITERAL))
      .split('\n')
      .map((l) => (l.startsWith('@@ ') ? oldRange(l) : undefined))
      .filter((r): r is [number, number] => !!r);
    for (const h of hunks) {
      if (h.path !== path) continue;
      const mine = oldRange(h.patch);
      if (!mine || ranges.length === 0 || ranges.some(([a, b]) => a <= mine[1] + 1 && mine[0] <= b + 1)) out.add(h.id);
    }
  }
  return out;
}

/** 整个文件的块：新建（撤回 = 删除）或删掉（撤回 = 恢复）。 */
function changeOf(patch: string): Pick<CommitHunk, 'change'> {
  if (/^new file mode /m.test(patch)) return { change: 'created' };
  if (/^deleted file mode /m.test(patch)) return { change: 'deleted' };
  return {};
}
