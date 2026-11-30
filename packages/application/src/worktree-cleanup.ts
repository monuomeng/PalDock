import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  CLEANUP_CHOICES,
  CodedError,
  type CleanupAction,
  type CleanupCategory,
  type CleanupFile,
  type CleanupItem,
  type CleanupRecord,
  type CleanupResult,
  type CleanupScan,
  type PersistentEvent,
  type StorePort,
} from '@paldock/contracts';
import { taskMachine } from '@paldock/domain';
import { git } from './git.js';
import { errorText } from './util.js';

/**
 * 工作树清理的只读盘点（P4-17，计划 docs/phases/p4-desktop-pet/p4-17-cleanup-plan.md）。
 * 全程只用只读的 git 命令，并且都带 --no-optional-locks（git status 默认会顺手刷新索引文件，这里连它也不写）：
 * 只问「哪些能清」时零审批、零改动（Willem 2026-11-30 的验收 A）。
 */

/** 只读：不刷新索引、不拿可选的锁。 */
const readGit = (cwd: string, args: readonly string[]) => git(cwd, ['--no-optional-locks', ...args]);

interface WorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
  locked: boolean;
  prunable: boolean;
}

/** `git worktree list --porcelain`：空行分隔的块，第一块是主工作树。 */
export function parseWorktreeList(out: string): WorktreeEntry[] {
  return out
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/).filter(Boolean))
    .filter((lines) => lines[0]?.startsWith('worktree '))
    .map((lines) => {
      const value = (key: string) => lines.find((l) => l === key || l.startsWith(`${key} `))?.slice(key.length + 1) ?? null;
      const branch = value('branch');
      return {
        path: value('worktree')!,
        head: value('HEAD'),
        branch: branch ? branch.replace(/^refs\/heads\//, '') : null,
        locked: lines.some((l) => l === 'locked' || l.startsWith('locked ')),
        prunable: lines.some((l) => l === 'prunable' || l.startsWith('prunable ')),
      };
    });
}

/** `git status --porcelain=v1 -z --untracked-files=all --ignored`：拆成已跟踪改动、未跟踪、被忽略。 */
export function parseStatus(out: string): { changed: { path: string; state: CleanupFile['state'] }[]; ignored: string[] } {
  const changed: { path: string; state: CleanupFile['state'] }[] = [];
  const ignored: string[] = [];
  const entries = out.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    if (code === '!!') ignored.push(path);
    else if (code === '??') changed.push({ path, state: 'untracked' });
    else changed.push({ path, state: code.includes('D') ? 'deleted' : 'modified' });
    // 重命名 / 复制后面跟着原路径
    if (code[0] === 'R' || code[0] === 'C') i++;
  }
  return { changed, ignored };
}

/** 一个 stash 属于哪个分支：消息形如「WIP on 分支: …」或「On 分支: …」。 */
export function stashBranches(out: string): string[] {
  return out
    .split(/\r?\n/)
    .map((line) => line.match(/^[^:]+:\s+(?:WIP on|On) ([^:]+):/)?.[1] ?? null)
    .filter((b): b is string => b !== null);
}

/**
 * 分类（纯函数，依据都写进 reasons）：保留 > 含未提交改动 > 有独有提交 > 可直接删。
 * keepReason 不为空就是「最终成果须保留」。
 */
export function classify(input: {
  keepReason: string | null;
  files: CleanupFile[];
  stashes: number;
  uniqueCommits: number;
  ignored: number;
  missing: boolean;
  branch: string | null;
}): { category: CleanupCategory; reasons: string[] } {
  const reasons: string[] = [];
  if (input.keepReason) return { category: 'keep', reasons: [input.keepReason] };
  if (input.missing) return { category: 'clean', reasons: ['目录已经不在了，git 里还登记着：只需清掉登记（worktree prune）'] };
  const unique = input.files.filter((f) => f.unique);
  if (input.files.length > 0 || input.stashes > 0) {
    if (unique.length > 0) reasons.push(`有 ${unique.length} 个未提交的文件在别处找不到（唯一一份）：${unique.slice(0, 5).map((f) => f.path).join('、')}${unique.length > 5 ? ' 等' : ''}`);
    const copies = input.files.filter((f) => !f.unique);
    if (copies.length > 0) reasons.push(`有 ${copies.length} 个未提交的文件，同样的内容在别处有：${copies.slice(0, 3).map((f) => `${f.path}（${f.foundIn}）`).join('、')}${copies.length > 3 ? ' 等' : ''}`);
    if (input.stashes > 0) reasons.push(`分支 ${input.branch} 有 ${input.stashes} 个 stash`);
    if (input.uniqueCommits > 0) reasons.push(`另外分支上有 ${input.uniqueCommits} 个别处没有的提交`);
    return { category: 'dirty', reasons };
  }
  if (input.uniqueCommits > 0) {
    return { category: 'commits', reasons: [`${input.branch ? `分支 ${input.branch}` : '分离的 HEAD'} 上有 ${input.uniqueCommits} 个提交在别的分支和远端都找不到：只能删工作树、留分支`] };
  }
  reasons.push('没有未提交的改动，也没有 stash');
  if (input.ignored > 0) reasons.push(`只有 ${input.ignored} 个被忽略的文件（例如依赖目录、构建产物），删工作树时一并删掉`);
  reasons.push(input.branch ? `分支 ${input.branch} 的提交在别的分支或远端都能找到` : '分离的 HEAD 的提交在别的分支或远端都能找到');
  return { category: 'clean', reasons };
}

/** 盘点时的指纹：HEAD、状态（含被忽略的文件）、这个分支的 stash。执行前重算，对不上就跳过（验收 B）。 */
export function fingerprintOf(head: string | null, status: string, stashes: readonly string[]): string {
  return createHash('sha256').update(`${head ?? ''}\n${status}\n${stashes.join('\n')}`).digest('hex').slice(0, 32);
}

/** 一个工作树现在的指纹（只读）。 */
export async function currentFingerprint(path: string, branch: string | null): Promise<string> {
  if (!existsSync(path)) return 'missing';
  const [head, status, stashOut] = await Promise.all([
    readGit(path, ['rev-parse', '--verify', '--quiet', 'HEAD']).then((h) => h.trim(), () => null),
    readGit(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored']),
    readGit(path, ['stash', 'list']).catch(() => ''),
  ]);
  return fingerprintOf(head, status, stashLinesOf(stashOut, branch));
}

const stashLinesOf = (out: string, branch: string | null) => (branch ? out.split(/\r?\n/).filter((l) => stashBranches(l)[0] === branch) : []);

/**
 * 只读盘点：列出本仓库登记的工作树，逐个看未提交改动、stash、独有提交，按四类分好并写明依据。
 * keep：PalDock 自己知道必须保留的目录（还没结束的任务正在用的工作树、你标了保留的），值是原因。
 */
export async function scanWorktrees(repo: string, keep: ReadonlyMap<string, string> = new Map(), now = () => new Date()): Promise<CleanupScan> {
  const entries = parseWorktreeList(await readGit(repo, ['worktree', 'list', '--porcelain']));
  const stashOut = await readGit(repo, ['stash', 'list']).catch(() => '');
  const refs = (await readGit(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'])).split(/\r?\n/).filter(Boolean);
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const keepOf = (path: string) => [...keep.entries()].find(([p]) => norm(p) === norm(path))?.[1] ?? null;
  const main = entries[0];
  // 先把每个工作树的状态读出来（后面判断「别处有没有同样的内容」要用到别的工作树）
  const states = await Promise.all(
    entries.map(async (entry) => {
      const missing = entry.prunable || !existsSync(entry.path);
      const status = missing ? '' : await readGit(entry.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored']);
      return { entry, missing, status, parsed: parseStatus(status) };
    }),
  );
  const items: CleanupItem[] = [];
  for (const { entry, missing, status, parsed } of states) {
    const stashes = stashLinesOf(stashOut, entry.branch);
    const fingerprint = missing ? 'missing' : fingerprintOf(entry.head, status, stashes);
    const keepReason =
      entry === main
        ? '主工作树（项目目录本身）'
        : (keepOf(entry.path) ?? (entry.locked ? 'git 里标了锁定（worktree lock）' : null));
    const files = keepReason || missing ? [] : await Promise.all(parsed.changed.map((f) => fileInfo(repo, entry, f, states, refs)));
    const uniqueCommits = keepReason || missing ? 0 : await uniqueCommitCount(repo, entry, refs);
    const { category, reasons } = classify({ keepReason, files, stashes: stashes.length, uniqueCommits, ignored: parsed.ignored.length, missing, branch: entry.branch });
    items.push({
      path: entry.path,
      branch: entry.branch,
      head: entry.head,
      category,
      reasons,
      files,
      uniqueCommits,
      stashes: stashes.length,
      ignoredOnly: parsed.changed.length === 0 && parsed.ignored.length > 0,
      missing,
      fingerprint,
    });
  }
  return { repo, scannedAt: now().toISOString(), items };
}

/** 分支上别处到达不了的提交数：从别的分支和远端分支都到不了（分离 HEAD 按 HEAD 算）。 */
async function uniqueCommitCount(repo: string, entry: WorktreeEntry, refs: readonly string[]): Promise<number> {
  const self = entry.branch ? `refs/heads/${entry.branch}` : entry.head;
  if (!self) return 0;
  const others = refs.filter((r) => r !== self);
  if (others.length === 0) return 0;
  const out = await readGit(repo, ['rev-list', '--count', self, '--not', ...others]);
  return Number(out.trim()) || 0;
}

/** 一个未提交文件：大小，以及同一路径、同一内容在别的工作树或任何分支里有没有（有就不是唯一一份）。 */
async function fileInfo(
  repo: string,
  entry: WorktreeEntry,
  file: { path: string; state: CleanupFile['state'] },
  states: readonly { entry: WorktreeEntry; missing: boolean }[],
  refs: readonly string[],
): Promise<CleanupFile> {
  const full = join(entry.path, file.path);
  if (file.state === 'deleted' || !existsSync(full)) return { path: file.path, state: file.state, size: null, unique: false, foundIn: '已跟踪的版本还在提交里' };
  const size = statSync(full).size;
  // 只算哈希、不写对象库（不带 -w）
  const blob = (await readGit(entry.path, ['hash-object', '--', file.path])).trim();
  for (const other of states) {
    if (other.entry === entry || other.missing) continue;
    const there = join(other.entry.path, file.path);
    if (!existsSync(there)) continue;
    const otherBlob = await readGit(other.entry.path, ['hash-object', '--', file.path]).then((b) => b.trim(), () => null);
    if (otherBlob === blob) return { path: file.path, state: file.state, size, unique: false, foundIn: `工作树 ${other.entry.path}` };
  }
  for (const ref of refs) {
    const inRef = await readGit(repo, ['rev-parse', '--verify', '--quiet', `${ref}:${file.path}`]).then((b) => b.trim(), () => null);
    if (inRef === blob) return { path: file.path, state: file.state, size, unique: false, foundIn: ref.replace(/^refs\/(heads|remotes)\//, (_, k: string) => (k === 'heads' ? '分支 ' : '远端分支 ')) };
  }
  return { path: file.path, state: file.state, size, unique: true, foundIn: null };
}

// ---- 确认与执行（第二步）----

export interface CleanupDeps {
  store: StorePort;
  dataRoot: string;
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
}

export const CLEANUP_STATE_LABEL: Record<CleanupResult['state'], string> = { pending: '等待', done: '已处理', kept: '保留', skipped: '已跳过', failed: '出错' };

/** 执行前和盘点时比，变了什么（给你看的一句话）。 */
async function describeChange(item: CleanupItem): Promise<string> {
  if (!existsSync(item.path)) return '确认后目录不见了';
  const parts: string[] = [];
  const head = await readGit(item.path, ['rev-parse', '--verify', '--quiet', 'HEAD']).then((h) => h.trim(), () => null);
  const status = parseStatus(await readGit(item.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored']));
  const known = new Map(item.files.map((f) => [f.path, f]));
  const added = status.changed.filter((f) => f.state === 'untracked' && !known.has(f.path)).map((f) => f.path);
  const edited = status.changed.filter((f) => f.state !== 'untracked' && !known.has(f.path)).map((f) => f.path);
  const list = (paths: string[]) => `${paths.slice(0, 5).join('、')}${paths.length > 5 ? ` 等 ${paths.length} 个` : ''}`;
  if (added.length > 0) parts.push(`确认后新增未提交文件 ${list(added)}`);
  if (edited.length > 0) parts.push(`确认后改动了已跟踪的文件 ${list(edited)}`);
  const stashes = stashLinesOf(await readGit(item.path, ['stash', 'list']).catch(() => ''), item.branch).length;
  if (stashes > item.stashes) parts.push(`确认后新增了 ${stashes - item.stashes} 个 stash`);
  if (head !== item.head) parts.push(`确认后 HEAD 变了（${item.head?.slice(0, 7) ?? '无'} → ${head?.slice(0, 7) ?? '无'}）`);
  return parts.length > 0 ? parts.join('；') : '确认后工作树里的文件有变化';
}

/**
 * 工作树清理（P4-17）：盘点只读；你在桌面确认后由宿主执行。执行前逐项重算指纹，对不上就跳过这一项并写明原因
 * （验收 B：确认后新增了未提交源码，PalDock 保住它），其余照常。清理不新建工作树，不用 --force、不用 -D。
 */
export class WorktreeCleanupService {
  constructor(private readonly deps: CleanupDeps) {}

  /** 必须保留的目录：还没结束的任务在用的工作树和集成工作树、你上次清理时选了保留的。值是原因。 */
  keepMap(workspaceId: string): Map<string, string> {
    const { store } = this.deps;
    const keep = new Map<string, string>();
    for (const { task } of store.tasks.listTasksOfWorkspace(workspaceId, 500)) {
      if (taskMachine.isTerminal(task.status)) continue;
      if (task.integrationWorktree) keep.set(task.integrationWorktree, `还没结束的任务「${task.title}」的集成工作树`);
      for (const s of store.tasks.listSubtasks(task.id)) if (s.worktreePath) keep.set(s.worktreePath, `还没结束的任务「${task.title}」正在用`);
    }
    for (const record of store.cleanups.ofWorkspace(workspaceId, 10)) {
      for (const r of record.results) {
        const item = record.scan.items.find((i) => i.path === r.path);
        if (r.state === 'kept' && item && item.category !== 'keep' && !keep.has(r.path)) keep.set(r.path, `你上次清理时选了保留（${record.decidedAt?.slice(0, 10) ?? ''}）`);
      }
    }
    return keep;
  }

  /** 只读盘点（项目页「工作树」一节）：不写库、不写 git。 */
  async scan(workspaceId: string): Promise<CleanupScan> {
    const workspace = this.deps.store.tasks.getWorkspace(workspaceId);
    if (!workspace) throw new CodedError('not_found', '项目不存在');
    return scanWorktrees(workspace.rootPath, this.keepMap(workspaceId));
  }

  /** 提出一张清理卡片：盘点后存下来，在对话里等你确认。不写 git。 */
  async propose(input: { workspaceId: string; sessionId: string | null; runId: string | null }): Promise<CleanupRecord> {
    const scan = await this.scan(input.workspaceId);
    const { record, events } = this.deps.store.cleanups.propose({ ...input, scan });
    this.deps.publish(events);
    return record;
  }

  /** 协调助手经 propose_cleanup 提出（只协调助手能用）：卡片出在它所在的对话里。 */
  proposeFromRun(runId: string): Promise<CleanupRecord> {
    const { store } = this.deps;
    const run = store.runs.getRun(runId);
    const subtask = run && store.tasks.getSubtask(run.subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    if (!task || !run) throw new CodedError('not_found', '找不到这次 Run 所在的项目');
    return this.propose({ workspaceId: task.workspaceId, sessionId: run.sessionId, runId });
  }

  /**
   * 你在桌面上确认（或取消）。decisions 缺的项按默认处置；处置必须是这一类允许的。
   * 逐项执行：保留的不动；其余先重算指纹，对不上就跳过（写明变了什么），对得上才动手。
   */
  async decide(id: string, expectedVersion: number, decisions: readonly { path: string; action: CleanupAction }[] | 'cancel'): Promise<CleanupRecord> {
    const { store } = this.deps;
    const record = store.cleanups.get(id);
    if (!record) throw new CodedError('not_found', '清理卡片不存在');
    if (record.status !== 'proposed' || record.version !== expectedVersion) throw new CodedError('conflict', '这张清理卡片已经处理过或已被修改，请重新扫描');
    if (decisions === 'cancel') {
      const { record: done, events } = store.cleanups.finish(id, 'cancelled', []);
      this.deps.publish(events);
      return done;
    }
    const chosen = new Map(decisions.map((d) => [d.path, d.action]));
    const results: CleanupResult[] = record.scan.items.map((item) => {
      const action = chosen.get(item.path) ?? CLEANUP_CHOICES[item.category].default;
      if (!CLEANUP_CHOICES[item.category].actions.includes(action)) throw new CodedError('bad_request', `「${item.path}」不能选这个处置`);
      return { path: item.path, action, state: 'pending', note: null };
    });
    const started = store.cleanups.start(id, expectedVersion, results);
    this.deps.publish(started.events);
    const repo = record.scan.repo;
    for (const [i, item] of record.scan.items.entries()) {
      const result = results[i]!;
      try {
        Object.assign(result, await this.execute(id, repo, item, result.action));
      } catch (error) {
        Object.assign(result, { state: 'failed', note: `出错了，没有处理完：${errorText(error)}` });
      }
    }
    const { record: done, events } = store.cleanups.finish(id, 'done', results);
    this.deps.publish(events);
    this.report(done);
    return done;
  }

  /** 执行一项。保留的不动；指纹对不上就跳过，原样保住目录、分支和文件。 */
  private async execute(id: string, repo: string, item: CleanupItem, action: CleanupAction): Promise<Pick<CleanupResult, 'state' | 'note'>> {
    if (action === 'keep') return { state: 'kept', note: item.category === 'keep' ? (item.reasons[0] ?? null) : '按你的选择保留' };
    if (item.missing) {
      await git(repo, ['worktree', 'prune']);
      return { state: 'done', note: '目录已经不在了，清掉了 git 里的登记' };
    }
    if ((await currentFingerprint(item.path, item.branch)) !== item.fingerprint) {
      return { state: 'skipped', note: `${await describeChange(item)}，为保护你的改动已跳过，可以重新扫描` };
    }
    if (action === 'backup_remove') {
      const dir = join(this.deps.dataRoot, 'cleanup-backups', id, basename(item.path));
      for (const f of item.files.filter((f) => f.state !== 'deleted')) {
        mkdirSync(dirname(join(dir, f.path)), { recursive: true });
        copyFileSync(join(item.path, f.path), join(dir, f.path));
      }
      // 改动已经备份：删掉目录再清登记（不用 worktree remove --force）；分支和它的提交都留着
      rmSync(item.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      await git(repo, ['worktree', 'prune']);
      return { state: 'done', note: `未提交的 ${item.files.length} 个文件已备份到 ${dir}；删了工作树${item.branch ? `，分支 ${item.branch} 保留` : ''}` };
    }
    // 干净的工作树：不加 --force（有改动 git 会拒绝，等于再兜一层底）；被忽略的文件随目录一起删
    await git(repo, ['worktree', 'remove', item.path]);
    if (action === 'remove_keep_branch' || !item.branch) return { state: 'done', note: `删了工作树${item.branch ? `，分支 ${item.branch} 保留` : ''}` };
    const branchGone = await git(repo, ['branch', '-d', item.branch]).then(() => true, () => false);
    return { state: 'done', note: branchGone ? `删了工作树和分支 ${item.branch}` : `删了工作树；分支 ${item.branch} 没删：git 认为它还没合进当前分支（不用 -D）` };
  }

  /** 执行完在对话里留一句（桌面对话页和外部渠道都看得到），跳过的写明原因。 */
  private report(record: CleanupRecord): void {
    if (!record.sessionId) return;
    const lines = record.results
      .filter((r) => r.state !== 'kept' || record.scan.items.find((i) => i.path === r.path)?.category !== 'keep')
      .map((r) => `- ${basename(r.path)}：${CLEANUP_STATE_LABEL[r.state]}${r.note ? `，${r.note}` : ''}`);
    const count = (s: CleanupResult['state']) => record.results.filter((r) => r.state === s).length;
    const head = `工作树清理完成：处理了 ${count('done')} 项，保留 ${count('kept')} 项${count('skipped') > 0 ? `，跳过 ${count('skipped')} 项（执行前内容变了）` : ''}${count('failed') > 0 ? `，${count('failed')} 项出错` : ''}。`;
    this.deps.publish(this.deps.store.messages.append(record.sessionId, 'system', [head, ...lines].join('\n'), null, null, 'paldock').events);
  }
}
