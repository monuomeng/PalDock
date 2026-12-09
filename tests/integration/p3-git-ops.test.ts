/**
 * 默认在当前仓库协作（2026-11-26 已定，0.3.6；0.3.7 收紧）：提交 / 推送 / 合并 / 暂存区卡片。离线，真实 git，临时仓库和临时裸远端。
 * - 只提交这次：按任务 / 对话、按块（不是按文件名）筛选；默认勾选要求每一行都能用助手自己的写入重放核对上。
 * - 只推送看过的：推预览时的提交，目标状态取实际推送地址（ls-remote），确认时再核对；合并锁定两边的提交。
 * - 暂存区：变了就暂停，你选保留或恢复；恢复前核对暂存区没被你再动过，只改索引不改工作区。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentDigest, GitOpsService, indexTree, snapshotTree } from '@paldock/application';
import type { GitOpRecord, PersistentEvent } from '@paldock/contracts';
import { gitOpStatusText, revertKeptText, toLf } from '@paldock/domain';
import { codexWrites } from '@paldock/runtime-codex';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' }).trim();

let root: string;
let repo: string;
let store: Store;
let ops: GitOpsService;
let workspaceId: string;
/** 两个对话（主会话）：各自的协调助手 Run。 */
let chat1: { runId: string; sessionId: string };
let chat2: { runId: string; sessionId: string };
const logs: string[] = [];

async function setup(files: Record<string, string> = { 'a.txt': 'a\n', 'b.txt': 'b\n' }) {
  root = mkdtempSync(join(tmpdir(), 'paldock-gitops-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'feature');
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'config', 'user.name', 'tester');
  git(repo, 'config', 'user.email', 't@t');
  for (const [path, content] of Object.entries(files)) writeFileSync(join(repo, path), content);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  store = await openStore(':memory:');
  const ws = store.tasks.ensureWorkspace('repo', repo);
  workspaceId = store.tasks.setWorkspaceMode(ws.id, ws.version, 'current').record.id;
  chat1 = coordinator('c1');
  chat2 = coordinator('c2');
  ops = new GitOpsService({ store, dataRoot: join(root, 'data'), publish: (_: PersistentEvent[]) => {}, log: (m) => logs.push(m) });
}

function coordinator(key: string) {
  const c = store.tasks.createTask({ workspaceId, title: key, goal: 'g', role: 'coordinator', checkCommand: null, checkConfirmed: false, idempotencyKey: key }).record;
  return { runId: store.runs.createRun({ subtaskId: c.subtask.id, sessionId: c.session.id, runtime: 'claude' }).record.id, sessionId: c.session.id };
}

/** 对话 chat 里的协调助手提出并确认一个计划任务，返回它的任务和第一个子任务。 */
function planTask(chat: { runId: string; sessionId: string }, title: string, options: { shared?: boolean } = {}) {
  const plan = store.plans.propose({ workspaceId, title, goal: title, nodes: [{ key: 'n', role: 'developer', title, goal: title, paths: [], dependsOn: [] }], proposedByRunId: chat.runId }).record;
  // 开工预检里选了「这个任务改用共享当前分支」（AU-00）：确认时写进任务
  if (options.shared) store.plans.setPreflight(plan.id, 'issues', [{ path: 'tools/tree.cjs', problem: 'untracked' }]);
  const { created } = store.plans.confirm(plan.id, plan.version, null, 'desktop', options.shared ? 'shared' : undefined).record;
  return { taskId: plan.taskId, subtaskId: created[0]!.id, sessionId: chat.sessionId };
}

afterEach(() => {
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  logs.length = 0;
});

/**
 * 模拟一次助手的 Run：开始快照 → change()（助手写文件并留下写入记录，你也可能同时改别的）→ 结束快照。
 * 整文件写入的写入记录按监管器的做法带上写之前内容的摘要。
 */
async function assistantRun(task: { subtaskId: string; sessionId: string }, change: (w: Writer) => void): Promise<string> {
  const run = store.runs.createRun({ subtaskId: task.subtaskId, sessionId: task.sessionId, runtime: 'claude' }).record;
  const scratch = join(root, 'data', 'tmp');
  store.git.startSnapshot({ runId: run.id, workspaceId, branch: 'feature', head: git(repo, 'rev-parse', 'HEAD'), startTree: await snapshotTree(repo, scratch) });
  change({
    replace: (path, old, next) => {
      write(path, read(path).replace(old, next));
      store.git.addWrite({ runId: run.id, path, kind: 'replace', detail: JSON.stringify({ old, new: next }) });
    },
    remove: (path) => {
      // Codex 报告的删除（给的是删掉的全文）按适配器的做法记成写入证据
      for (const w of codexWrites([{ path, diff: read(path), kind: { type: 'delete' } }])) store.git.addWrite({ runId: run.id, path, kind: w.kind, detail: w.detail });
      rmSync(join(repo, path));
    },
    content: (path, content) => {
      let before = 'absent';
      try {
        before = contentDigest(toLf(read(path)));
      } catch {
        // 新文件
      }
      store.git.addWrite({ runId: run.id, path, kind: 'content', detail: content, beforeHash: before });
      write(path, content);
    },
  });
  store.git.endSnapshot(run.id, await snapshotTree(repo, scratch));
  return run.id;
}
interface Writer {
  replace(path: string, old: string, next: string): void;
  remove(path: string): void;
  content(path: string, content: string): void;
}

const write = (path: string, content: string) => writeFileSync(join(repo, path), content);
const read = (path: string) => readFileSync(join(repo, path), 'utf8');
const lines = (n: number, overrides: Record<number, string | null> = {}) =>
  Array.from({ length: n }, (_, i) => (i + 1 in overrides ? overrides[i + 1] : `line ${i + 1}`))
    .filter((l) => l !== null)
    .join('\n') + '\n';
const commitHunks = (card: GitOpRecord) => {
  if (card.request.kind !== 'commit') throw new Error('不是提交卡片');
  return card.request.hunks;
};
const summary = (card: GitOpRecord) => commitHunks(card).map((h) => [h.path, firstChange(h.patch), h.evidenced]);
const firstChange = (patch: string) => patch.split('\n').find((l) => /^[+-](?![+-]{2} )/.test(l)) ?? '';

describe('只提交这次：按任务 / 对话、按块', () => {
  it('助手改 A、你同时改 B：两处都列出，只有 A 默认勾选；按默认确认只提交 A，B 留在你的工作区', async () => {
    await setup();
    const task = planTask(chat1, '改 a');
    await assistantRun(task, (w) => {
      w.replace('a.txt', 'a\n', 'a\n助手加的\n');
      write('b.txt', 'b\n你加的\n'); // 你在 IDE 里同时改的
    });
    const card = await ops.proposeCommit(chat1.runId, '加一行');
    expect(summary(card)).toEqual([
      ['a.txt', '+助手加的', true],
      ['b.txt', '+你加的', false],
    ]);
    const done = await ops.decide(card.id, card.version, 'confirm', commitHunks(card).filter((h) => h.evidenced).map((h) => h.id));
    expect(done.status).toBe('done');
    expect(git(repo, 'show', '--name-only', '--format=', 'HEAD')).toBe('a.txt');
    expect(git(repo, 'status', '--porcelain')).toBe('M b.txt');
  });

  it('任务 A、B 改同一个文件的不同块，都没提交：在 B 的对话里提交只列 B 的块；提交 B 之后，在 A 的对话里提交 A 的块还在', async () => {
    await setup({ 'shared.txt': lines(40) });
    const a = planTask(chat1, '任务 A');
    const b = planTask(chat2, '任务 B');
    await assistantRun(a, (w) => w.replace('shared.txt', 'line 3\n', 'line 3 (A)\n'));
    await assistantRun(b, (w) => w.replace('shared.txt', 'line 30\n', 'line 30 (B)\n'));
    const cardB = await ops.proposeCommit(chat2.runId, 'B');
    expect(cardB.request.kind === 'commit' && cardB.request.scope).toMatchObject({ kind: 'session', taskIds: expect.arrayContaining([b.taskId]) });
    expect(summary(cardB)).toEqual([['shared.txt', '-line 30', true]]);
    expect((await ops.decide(cardB.id, cardB.version, 'confirm', commitHunks(cardB).map((h) => h.id))).status).toBe('done');
    expect(git(repo, 'show', 'HEAD:shared.txt')).toBe(lines(40, { 30: 'line 30 (B)' }).trimEnd());

    const cardA = await ops.proposeCommit(chat1.runId, 'A');
    expect(summary(cardA)).toEqual([['shared.txt', '-line 3', true]]);
    expect((await ops.decide(cardA.id, cardA.version, 'confirm', commitHunks(cardA).map((h) => h.id))).status).toBe('done');
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('同一个对话里两个任务：指定 taskId 只列这个任务的块；不是这个对话的任务不能指定；整个项目要明确要求', async () => {
    await setup({ 'shared.txt': lines(40) });
    const a = planTask(chat1, '任务 A');
    const b = planTask(chat1, '任务 B');
    await assistantRun(a, (w) => w.replace('shared.txt', 'line 3\n', 'line 3 (A)\n'));
    await assistantRun(b, (w) => w.replace('shared.txt', 'line 30\n', 'line 30 (B)\n'));
    const onlyB = await ops.proposeCommit(chat1.runId, 'B', { taskId: b.taskId });
    expect(onlyB.request.kind === 'commit' && onlyB.request.scope.label).toBe('任务「任务 B」');
    expect(summary(onlyB)).toEqual([['shared.txt', '-line 30', true]]);
    // 默认（这个对话）两个都在
    expect(summary(await ops.proposeCommit(chat1.runId, '都提'))).toHaveLength(2);
    // 别的对话的任务不能指定；在别的对话里默认看不到这两个任务的改动
    await expect(ops.proposeCommit(chat2.runId, 'x', { taskId: b.taskId })).rejects.toThrow(/不是这个对话发起的/);
    await expect(ops.proposeCommit(chat2.runId, 'x')).rejects.toThrow(/没有找到这个对话发起的任务还没提交的改动/);
    // 明确扩大到整个项目
    const whole = await ops.proposeCommit(chat2.runId, 'x', { wholeProject: true });
    expect(whole.request.kind === 'commit' && whole.request.scope.kind).toBe('project');
    expect(summary(whole)).toHaveLength(2);
  });

  it('你暂存了第 10 行（Run 之前），助手改了第 80 行：卡片只列第 80 行；提交后 git diff --cached 仍只有你的第 10 行，工作区两边的改动都在', async () => {
    await setup({ 'big.txt': lines(100) });
    write('big.txt', lines(100, { 10: 'line 10 (你)' }));
    git(repo, 'add', 'big.txt');
    const task = planTask(chat1, '改第 80 行');
    await assistantRun(task, (w) => w.replace('big.txt', 'line 80\n', 'line 80 (助手)\n'));
    const card = await ops.proposeCommit(chat1.runId, '改第 80 行');
    expect(commitHunks(card).map((h) => [firstChange(h.patch), h.evidenced, h.stagedByUser])).toEqual([['-line 80', true, true]]);
    expect((await ops.decide(card.id, card.version, 'confirm', commitHunks(card).map((h) => h.id))).status).toBe('done');
    const committed = git(repo, 'diff', 'HEAD~1', 'HEAD');
    expect(committed).toContain('+line 80 (助手)');
    expect(committed).not.toContain('line 10 (你)');
    const cached = git(repo, 'diff', '--cached');
    expect(cached).toContain('+line 10 (你)');
    expect(cached).not.toContain('line 80');
    expect(read('big.txt')).toBe(lines(100, { 10: 'line 10 (你)', 80: 'line 80 (助手)' }));
  });

  it('中文加空格的文件名（0.3.9）：块的路径是原始路径；只提交助手的块，你暂存的内容还在、没有变成删除，工作区不动', async () => {
    const zh = '中文 文件.txt';
    const sp = 'sp ace.txt';
    await setup({ [zh]: lines(20), [sp]: lines(20) });
    write(zh, lines(20, { 2: 'line 2 (你)' }));
    git(repo, 'add', '--', zh);
    const task = planTask(chat1, '改两个文件');
    await assistantRun(task, (w) => {
      w.replace(zh, 'line 15\n', 'line 15 (助手)\n');
      w.replace(sp, 'line 5\n', 'line 5 (助手)\n');
    });
    const card = await ops.proposeCommit(chat1.runId, '改两个文件');
    expect(commitHunks(card).map((h) => [h.path, h.evidenced])).toEqual([
      [sp, true],
      [zh, true],
    ]);
    expect((await ops.decide(card.id, card.version, 'confirm', commitHunks(card).map((h) => h.id))).status).toBe('done');
    const committed = execFileSync('git', ['-C', repo, 'show', '--name-only', '-z', '--format=', 'HEAD'], { encoding: 'utf8' }).split('\0').filter(Boolean);
    expect(committed.sort()).toEqual([sp, zh].sort());
    expect(execFileSync('git', ['-C', repo, 'show', `HEAD:${zh}`], { encoding: 'utf8' })).toBe(lines(20, { 15: 'line 15 (助手)' }));
    // 你暂存的第 2 行还是暂存状态（不是删除），只有这一处
    const cached = execFileSync('git', ['-C', repo, '-c', 'core.quotepath=false', 'diff', '--cached'], { encoding: 'utf8' });
    expect(cached).toContain('+line 2 (你)');
    expect(cached).not.toContain('deleted file');
    expect(cached).not.toContain('line 15');
    expect(execFileSync('git', ['-C', repo, 'diff', '--cached', '--name-only', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean)).toEqual([zh]);
    expect(read(zh)).toBe(lines(20, { 2: 'line 2 (你)', 15: 'line 15 (助手)' }));
  });

  it('你暂存的块和要提交的块重叠：推进分支之前停下，分支和暂存区都不动', async () => {
    await setup({ 'c.txt': lines(20) });
    write('c.txt', lines(20, { 5: 'line 5 (你暂存的)' }));
    git(repo, 'add', 'c.txt');
    const head = git(repo, 'rev-parse', 'HEAD');
    const cachedBefore = git(repo, 'diff', '--cached');
    const task = planTask(chat1, '改第 5 行');
    await assistantRun(task, (w) => w.replace('c.txt', 'line 5 (你暂存的)', 'line 5 (助手又改了)'));
    const card = await ops.proposeCommit(chat1.runId, '改第 5 行');
    const done = await ops.decide(card.id, card.version, 'confirm', commitHunks(card).map((h) => h.id));
    expect(done.status).toBe('failed');
    expect(done.result).toMatch(/重叠/);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(repo, 'diff', '--cached')).toBe(cachedBefore);
  });

  it('提出之后你切了分支或别人提交了：卡片作废，不提交', async () => {
    await setup();
    const task = planTask(chat1, 'x');
    await assistantRun(task, (w) => w.content('a.txt', 'a\nx\n'));
    const card = await ops.proposeCommit(chat1.runId, 'x');
    git(repo, 'checkout', '-q', '-b', 'other');
    const done = await ops.decide(card.id, card.version, 'confirm', commitHunks(card).map((h) => h.id));
    expect(done.status).toBe('stale');
    expect(git(repo, 'log', '--oneline').split('\n')).toHaveLength(1);
  });
});

describe('默认勾选要有对应到块的写入证据', () => {
  const FILE = lines(40);

  it('助手整文件写入后，你在同一轮结束前删了另一段：删除块列出但不勾，助手的块照常勾选', async () => {
    await setup({ 'f.txt': FILE });
    const task = planTask(chat1, '整文件写');
    await assistantRun(task, (w) => {
      w.content('f.txt', lines(40, { 5: 'line 5 (助手)' }));
      write('f.txt', lines(40, { 5: 'line 5 (助手)', 25: null, 26: null })); // 你在 Run 期间删了第 25、26 行
    });
    expect(summary(await ops.proposeCommit(chat1.runId, 'x'))).toEqual([
      ['f.txt', '-line 5', true],
      ['f.txt', '-line 25', false],
    ]);
  });

  it('助手整文件写入后，你在 Run 结束后删了另一段：这个删除块不属于这次，不列；助手的块照常勾选', async () => {
    await setup({ 'f.txt': FILE });
    const task = planTask(chat1, '整文件写');
    await assistantRun(task, (w) => w.content('f.txt', lines(40, { 5: 'line 5 (助手)' })));
    write('f.txt', lines(40, { 5: 'line 5 (助手)', 25: null, 26: null }));
    expect(summary(await ops.proposeCommit(chat1.runId, 'x'))).toEqual([['f.txt', '-line 5', true]]);
  });

  it('你在别处加了和助手相同的一行：Run 期间加的列出不勾，Run 之后加的不列', async () => {
    await setup({ 'f.txt': FILE });
    const task = planTask(chat1, '加括号');
    await assistantRun(task, (w) => {
      w.replace('f.txt', 'line 5\n', 'line 5\n}\n');
      write('f.txt', read('f.txt').replace('line 20\n', 'line 20\n}\n')); // Run 期间你也加了一个 }
    });
    write('f.txt', read('f.txt').replace('line 35\n', 'line 35\n}\n')); // Run 之后又加一个
    expect(summary(await ops.proposeCommit(chat1.runId, 'x'))).toEqual([
      ['f.txt', '+}', true],
      ['f.txt', '+}', false],
    ]);
  });

  it('助手整文件写入之前你已经改过这个文件（它写的内容里带着你的改动）：证据对不上，这个文件的块都不勾', async () => {
    await setup({ 'f.txt': FILE });
    const task = planTask(chat1, '整文件写');
    await assistantRun(task, (w) => {
      write('f.txt', lines(40, { 30: 'line 30 (你)' })); // 你先改了
      w.content('f.txt', lines(40, { 5: 'line 5 (助手)', 30: 'line 30 (你)' })); // 助手读到你的改动后整文件写回
    });
    const hunks = commitHunks(await ops.proposeCommit(chat1.runId, 'x'));
    expect(hunks).toHaveLength(2);
    expect(hunks.every((h) => !h.evidenced)).toBe(true);
  });
});

describe('推送与合并：只执行你预览过的', () => {
  /** 临时裸远端和另一份克隆（模拟别人）。 */
  function remotes() {
    const remote = join(root, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-q', '-u', 'origin', 'feature');
    const other = join(root, 'other');
    execFileSync('git', ['clone', '-q', '-b', 'feature', remote, other]);
    git(other, 'config', 'user.name', 'other');
    git(other, 'config', 'user.email', 'o@o');
    return { remote, other };
  }
  const commitIn = (cwd: string, file: string, text: string) => {
    writeFileSync(join(cwd, file), text);
    git(cwd, 'add', file);
    git(cwd, 'commit', '-q', '-m', text.trim());
  };
  const remoteSha = (remote: string, branch: string) => (execFileSync('git', ['-C', remote, 'rev-parse', '--verify', '-q', branch], { encoding: 'utf8' }).trim());

  it('推送：卡片写明实际推送地址和远端分支现在的提交、提交总数；确认后推的是预览时的提交', async () => {
    await setup();
    const { remote } = remotes();
    commitIn(repo, 'a.txt', 'a\n1\n');
    commitIn(repo, 'a.txt', 'a\n1\n2\n');
    const card = await ops.proposePush(chat1.runId);
    expect(card.request).toMatchObject({ kind: 'push', remote: 'origin', targets: [{ url: remote, remoteSha: remoteSha(remote, 'feature') }], remoteBranch: 'feature', totalCommits: 2 });
    expect((await ops.decide(card.id, card.version, 'confirm')).status).toBe('done');
    expect(remoteSha(remote, 'feature')).toBe(git(repo, 'rev-parse', 'HEAD'));
  });

  it('确认后先记「已批准，正在推送」（AU-06 两层）：执行期间不能再确认或取消；远端拒绝时卡片写「已批准，推送失败」和原因', async () => {
    await setup();
    const { remote } = remotes();
    // 远端的 pre-receive 钩子拒绝一切推送
    writeFileSync(join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho "PalDock 测试：这个远端不收推送" >&2\nexit 1\n', { mode: 0o755 });
    const before = remoteSha(remote, 'feature');
    commitIn(repo, 'a.txt', 'a\n1\n');
    const card = await ops.proposePush(chat1.runId);
    const pushing = ops.decide(card.id, card.version, 'confirm');
    const executing = store.git.getOp(card.id)!;
    expect(gitOpStatusText(executing)).toBe('已批准，正在推送');
    await expect(ops.decide(card.id, executing.version, 'confirm')).rejects.toThrow(/正在执行/);
    await expect(ops.decide(card.id, executing.version, 'cancel')).rejects.toThrow(/正在执行/);
    const failed = await pushing;
    expect(failed.status).toBe('failed');
    expect(gitOpStatusText(failed)).toMatch(/^已批准，推送失败：.*这个远端不收推送/s);
    expect(remoteSha(remote, 'feature')).toBe(before);
    expect(store.events.since(0, 10_000).filter((e) => e.aggregateId === card.id).map((e) => e.type)).toEqual(['git.proposed', 'git.confirmed', 'git.finished']);
  });

  it('批准后执行到一半服务退出：重启时如实记失败、要你到仓库核对，不重做', async () => {
    await setup();
    remotes();
    commitIn(repo, 'a.txt', 'a\n1\n');
    const card = await ops.proposePush(chat1.runId);
    store.git.confirmOp(card.id, card.version);
    ops.recoverUnfinished();
    const op = store.git.getOp(card.id)!;
    expect(op.status).toBe('failed');
    expect(op.result).toContain('不知道推送有没有完成');
    expect(store.git.unfinishedOps()).toEqual([]);
  });

  it('卡片生成后另一份克隆更新了远端（本地 origin/feature 还是旧的）：旧卡片作废，远端不动', async () => {
    await setup();
    const { remote, other } = remotes();
    commitIn(repo, 'a.txt', 'a\n我的\n');
    const card = await ops.proposePush(chat1.runId);
    commitIn(other, 'b.txt', 'b\n别人的\n');
    git(other, 'push', '-q', 'origin', 'feature');
    const theirs = remoteSha(remote, 'feature');
    const done = await ops.decide(card.id, card.version, 'confirm');
    expect(done.status).toBe('stale');
    expect(done.result).toMatch(/变了/);
    expect(remoteSha(remote, 'feature')).toBe(theirs);
  });

  it('新建远端分支：预览时不存在、确认前被别人抢先创建了，旧卡片作废', async () => {
    await setup();
    const { remote, other } = remotes();
    git(repo, 'checkout', '-q', '-b', 'topic');
    commitIn(repo, 'a.txt', 'a\ntopic\n');
    const card = await ops.proposePush(chat1.runId, 'origin', 'topic');
    expect(card.request.kind === 'push' && card.request.targets[0]!.remoteSha).toBeNull();
    git(other, 'push', '-q', 'origin', 'feature:topic');
    expect((await ops.decide(card.id, card.version, 'confirm')).status).toBe('stale');
    expect(remoteSha(remote, 'topic')).toBe(git(other, 'rev-parse', 'feature'));
  });

  it('看完卡片后你又提交了一次：旧卡片作废，不会把新提交推出去', async () => {
    await setup();
    const { remote } = remotes();
    commitIn(repo, 'a.txt', 'a\nA\n');
    const before = remoteSha(remote, 'feature');
    const card = await ops.proposePush(chat1.runId);
    commitIn(repo, 'a.txt', 'a\nA\nB\n');
    expect((await ops.decide(card.id, card.version, 'confirm')).status).toBe('stale');
    expect(remoteSha(remote, 'feature')).toBe(before);
  });

  it('配了独立 pushurl（和 url 不同）、多个推送地址：卡片列出实际写入的全部地址，确认后两个都推到', async () => {
    await setup();
    const { remote } = remotes();
    const pushA = join(root, 'push-a.git');
    const pushB = join(root, 'push-b.git');
    for (const r of [pushA, pushB]) execFileSync('git', ['clone', '-q', '--bare', remote, r]);
    git(repo, 'remote', 'set-url', '--push', 'origin', pushA);
    git(repo, 'remote', 'set-url', '--add', '--push', 'origin', pushB);
    commitIn(repo, 'a.txt', 'a\n推\n');
    const card = await ops.proposePush(chat1.runId);
    expect(card.request.kind === 'push' && card.request.targets.map((t) => t.url)).toEqual([pushA, pushB]);
    expect((await ops.decide(card.id, card.version, 'confirm')).status).toBe('done');
    const head = git(repo, 'rev-parse', 'HEAD');
    expect([remoteSha(pushA, 'feature'), remoteSha(pushB, 'feature')]).toEqual([head, head]);
    // 只配了 url 的那个地址没被写
    expect(remoteSha(remote, 'feature')).not.toBe(head);
  });

  it('本地合并：锁定源和目标两边的提交；看完卡片后源分支又有新提交，旧卡片作废', async () => {
    await setup();
    git(repo, 'branch', 'main');
    commitIn(repo, 'a.txt', 'a\nfeature 的改动\n');
    write('b.txt', 'b\n我还没提交的\n');
    const card = await ops.proposeMerge(chat1.runId, 'feature', 'main');
    expect(card.request).toMatchObject({ kind: 'merge', fastForward: true, totalCommits: 1, sourceSha: git(repo, 'rev-parse', 'feature'), targetSha: git(repo, 'rev-parse', 'main') });
    const main = git(repo, 'rev-parse', 'main');
    commitIn(repo, 'a.txt', 'a\nfeature 的改动\n又一个\n');
    expect((await ops.decide(card.id, card.version, 'confirm')).status).toBe('stale');
    expect(git(repo, 'rev-parse', 'main')).toBe(main);
    // 重新提出后合并成功，你的工作区不动
    const again = await ops.proposeMerge(chat1.runId, 'feature', 'main');
    expect((await ops.decide(again.id, again.version, 'confirm')).status).toBe('done');
    expect(git(repo, 'show', 'main:a.txt')).toContain('又一个');
    expect(git(repo, 'status', '--porcelain')).toBe('M b.txt');
  });

  it('独立 worktree 方式的项目不提供这些卡片', async () => {
    await setup();
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(ws.id, ws.version, 'worktree');
    await expect(ops.proposeCommit(chat1.runId, 'x')).rejects.toThrow(/独立 worktree/);
  });
});

describe('暂存区卡片：保留或恢复', () => {
  const scratch = () => join(root, 'data', 'tmp');

  async function changedIndex() {
    write('mine.txt', '我暂存的\n');
    git(repo, 'add', 'mine.txt');
    const before = await indexTree(repo, scratch());
    write('a.txt', 'a\n助手暂存的\n');
    git(repo, 'add', 'a.txt'); // 绕过拦截的 git add
    const after = await indexTree(repo, scratch());
    const card = ops.proposeIndexChange(workspaceId, chat1.runId, before, after, ['a.txt']);
    return { before, after, card };
  }

  it('恢复：暂存区回到这一轮开始前（你自己暂存的还在），工作区文件内容不动，项目恢复写入', async () => {
    await setup();
    const { before, card } = await changedIndex();
    expect(store.tasks.getWorkspace(workspaceId)!.pausedReason).toBe('这一轮里 git 暂存的改动变了（a.txt），先暂停，请在对话里的暂存区卡片上选「保留」或「恢复」');
    expect((await ops.decide(card.id, card.version, 'confirm')).status).toBe('done');
    expect(await indexTree(repo, scratch())).toBe(before);
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('mine.txt');
    expect(read('a.txt')).toBe('a\n助手暂存的\n');
    expect(store.tasks.getWorkspace(workspaceId)!.pausedReason).toBeNull();
  });

  it('弹卡之后你又暂存了文件：点恢复时卡片作废，不覆盖你刚做的', async () => {
    await setup();
    const { card } = await changedIndex();
    write('b.txt', 'b\n我刚暂存的\n');
    git(repo, 'add', 'b.txt');
    const done = await ops.decide(card.id, card.version, 'confirm');
    expect(done.status).toBe('stale');
    expect(git(repo, 'diff', '--cached', '--name-only').split('\n')).toEqual(['a.txt', 'b.txt', 'mine.txt']);
  });

  it('恢复做到一半 PalDock 退出了：重启时卡片记失败，项目仍暂停，说法换成到「项目」页继续（卡片已经没有按钮了）', async () => {
    await setup();
    const { card } = await changedIndex();
    store.git.confirmOp(card.id, card.version);
    ops.recoverUnfinished();
    expect(store.git.getOp(card.id)!.status).toBe('failed');
    expect(store.tasks.getWorkspace(workspaceId)!.pausedReason).toBe('这一轮里 git 暂存的改动变了，恢复做到一半 PalDock 退出了：请先看一下暂存区，再到「项目」页点继续');
  });

  it('保留：暂存区原样，项目恢复写入', async () => {
    await setup();
    const { after, card } = await changedIndex();
    expect((await ops.decide(card.id, card.version, 'cancel')).status).toBe('cancelled');
    expect(await indexTree(repo, scratch())).toBe(after);
    expect(store.tasks.getWorkspace(workspaceId)!.pausedReason).toBeNull();
  });

  it('已有未解决的合并冲突：git write-tree 失败时明确报错，不当成「暂存区没变」', async () => {
    await setup();
    git(repo, 'checkout', '-q', '-b', 'side');
    write('a.txt', 'side\n');
    git(repo, 'commit', '-q', '-am', 'side');
    git(repo, 'checkout', '-q', 'feature');
    write('a.txt', 'feature\n');
    git(repo, 'commit', '-q', '-am', 'feature');
    expect(() => git(repo, 'merge', 'side')).toThrow();
    await expect(indexTree(repo, scratch())).rejects.toThrow(/读不出暂存区（git write-tree 失败/);
  });
});

describe('撤回助手的改动（AU-10）：有写入证据的默认勾，这一轮期间变的单列「来源不确定」，只改工作区', () => {
  const revertOf = (card: GitOpRecord) => {
    if (card.request.kind !== 'revert') throw new Error('不是撤回卡片');
    return card.request;
  };

  it('你和助手改同一个文件的不同块、你另外暂存了一处：助手的块默认勾，你同时改的块进「来源不确定」不勾；只撤勾的，你的块和暂存区都在', async () => {
    await setup({ 'big.txt': lines(100) });
    // 你先暂存了第 10 行
    write('big.txt', lines(100, { 10: 'line 10 (你暂存的)' }));
    git(repo, 'add', 'big.txt');
    const task = planTask(chat1, '改第 50、80 行');
    await assistantRun(task, (w) => {
      w.replace('big.txt', 'line 80\n', 'line 80 (助手)\n');
      // 同一轮里你在第 30 行也改了一处（没有写入记录）
      write('big.txt', read('big.txt').replace('line 30\n', 'line 30 (你)\n'));
    });
    const cachedBefore = git(repo, 'diff', '--cached');
    const card = await ops.proposeRevert(chat1.runId);
    const request = revertOf(card);
    expect(request.hunks.map((h) => [firstChange(h.patch), h.evidenced, !!h.uncertain])).toEqual([
      ['-line 30', false, true],
      ['-line 80', true, false],
    ]);
    expect(request.kept).toEqual({ staged: 0, committed: 0, unattributed: 0 });
    expect(gitOpStatusText(card)).toBe('等你确认');
    const done = await ops.decide(card.id, card.version, 'confirm', request.hunks.filter((h) => h.evidenced).map((h) => h.id));
    expect(done.status).toBe('done');
    expect(gitOpStatusText(done)).toContain('已撤回');
    expect(read('big.txt')).toBe(lines(100, { 10: 'line 10 (你暂存的)', 30: 'line 30 (你)' }));
    expect(git(repo, 'diff', '--cached')).toBe(cachedBefore);
    expect(git(repo, 'rev-list', '--count', 'HEAD')).toBe('1');
  });

  it('提出之后助手改过的那几行你又改了：卡片作废，什么都不撤', async () => {
    await setup({ 'big.txt': lines(100) });
    const task = planTask(chat1, '改第 80 行');
    await assistantRun(task, (w) => w.replace('big.txt', 'line 80\n', 'line 80 (助手)\n'));
    const card = await ops.proposeRevert(chat1.runId);
    write('big.txt', read('big.txt').replace('line 80 (助手)\n', 'line 80 (你又改了)\n'));
    const done = await ops.decide(card.id, card.version, 'confirm', revertOf(card).hunks.map((h) => h.id));
    expect(done.status).toBe('stale');
    expect(done.result).toContain('什么都没撤');
    expect(read('big.txt')).toBe(lines(100, { 80: 'line 80 (你又改了)' }));
  });

  it('这一轮期间变的都没有写入记录（命令写的）：卡片照样出，只有「来源不确定」组；在这一轮之外改的不列，两组都空才报原因', async () => {
    await setup({ 'big.txt': lines(100), 'notes.txt': 'n\n' });
    const task = planTask(chat1, '用命令改');
    await assistantRun(task, () => write('big.txt', read('big.txt').replace('line 5\n', 'line 5 (命令)\n')));
    const first = await ops.proposeRevert(chat1.runId);
    expect(revertOf(first).hunks.map((h) => [firstChange(h.patch), h.evidenced, h.uncertain])).toEqual([['-line 5', false, true]]);
    // 这一轮之外你改的：不列；混在一块里的也不列，只记个数
    await ops.decide(first.id, first.version, 'cancel');
    write('notes.txt', 'n (你)\n');
    expect(revertOf(await ops.proposeRevert(chat1.runId)).hunks.map((h) => h.path)).toEqual(['big.txt']);
    write('big.txt', read('big.txt').replace('line 6\n', 'line 6 (你，之后)\n'));
    await expect(ops.proposeRevert(chat1.runId)).rejects.toThrow('这个对话发起的任务现在没有能撤回的改动块：不撤：1 块混了不是这一轮的改动（你在别的时候改的或别的任务的）或没法逐行核对（含二进制）。');
  });

  it('范围内没有这一轮期间的改动：报能转述的原因；独立 worktree 的项目不出，并说明改动在哪个分支上', async () => {
    await setup({ 'big.txt': lines(100) });
    const task = planTask(chat1, '没写');
    await assistantRun(task, () => {});
    write('big.txt', read('big.txt').replace('line 5\n', 'line 5 (你)\n'));
    await expect(ops.proposeRevert(chat1.runId)).rejects.toThrow('这个对话发起的任务没有还留在工作区里、这一轮期间的改动，没有要撤的');
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(ws.id, ws.version, 'worktree');
    const branch = 'paldock/task-gai-shuo-ming';
    store.tasks.setIntegration(task.taskId, branch, join(root, 'wt'), git(repo, 'rev-parse', 'HEAD'));
    await expect(ops.proposeRevert(chat1.runId)).rejects.toThrow(`这个项目用独立 worktree：助手的改动在任务分支 ${branch} 上，不在你的工作区里，不出撤回卡片`);
    await expect(ops.proposeRevert(chat2.runId)).rejects.toThrow(/独立 worktree：助手的改动在各任务自己的分支上/);
  });

  it('基线是工作区相对暂存区：助手的块被你暂存了就不撤（记「已暂存」），没暂存的照撤；已经提交的记「已提交」', async () => {
    await setup({ 'big.txt': lines(100), 'c.txt': 'c\n' });
    const task = planTask(chat1, '改三处');
    await assistantRun(task, (w) => {
      w.replace('big.txt', 'line 20\n', 'line 20 (助手)\n');
      w.replace('big.txt', 'line 80\n', 'line 80 (助手)\n');
      w.replace('c.txt', 'c\n', 'c (助手)\n');
    });
    // 你暂存了第 20 行那一块（git add -p 的效果），提交了 c.txt
    git(repo, 'commit', '-q', '-m', '你提交的 c', '--', 'c.txt');
    const staged = join(root, 'stage-20.txt');
    writeFileSync(staged, lines(100, { 20: 'line 20 (助手)' }));
    git(repo, 'update-index', '--cacheinfo', `100644,${git(repo, 'hash-object', '-w', staged)},big.txt`);
    const cachedBefore = git(repo, 'diff', '--cached');
    const card = await ops.proposeRevert(chat1.runId);
    const request = revertOf(card);
    expect(request.hunks.map((h) => firstChange(h.patch))).toEqual(['-line 80']);
    expect(request.kept).toEqual({ staged: 1, committed: 1, unattributed: 0 });
    expect(revertKeptText(request.kept)).toBe('不撤：1 块已暂存，1 个文件已提交。');
    expect((await ops.decide(card.id, card.version, 'confirm', request.hunks.map((h) => h.id))).status).toBe('done');
    expect(read('big.txt')).toBe(lines(100, { 20: 'line 20 (助手)' }));
    expect(git(repo, 'diff', '--cached')).toBe(cachedBefore);
    expect(read('c.txt')).toBe('c (助手)\n');
  });

  it('提出之后你把卡片上的块暂存了：确认时作废，什么都不撤', async () => {
    await setup({ 'big.txt': lines(100) });
    const task = planTask(chat1, '改第 80 行');
    await assistantRun(task, (w) => w.replace('big.txt', 'line 80\n', 'line 80 (助手)\n'));
    const card = await ops.proposeRevert(chat1.runId);
    git(repo, 'add', 'big.txt');
    const done = await ops.decide(card.id, card.version, 'confirm', revertOf(card).hunks.map((h) => h.id));
    expect(done.status).toBe('stale');
    expect(done.result).toContain('提出之后你暂存了');
    expect(read('big.txt')).toBe(lines(100, { 80: 'line 80 (助手)' }));
  });

  it('助手新建的文件（全文核对上、没暂存）单列为删除；助手删掉的文件单列为恢复；二进制不列；撤回后都回到原样', async () => {
    await setup({ 'a.txt': 'a\n', 'old.txt': '旧的第一行\n旧的第二行\n' });
    const task = planTask(chat1, '建一个、删一个');
    await assistantRun(task, (w) => {
      w.content('新建.txt', '助手新建的\n第二行\n');
      w.remove('old.txt');
      // 助手跑命令生成的二进制（没有写入记录）
      writeFileSync(join(repo, 'out.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
    });
    const card = await ops.proposeRevert(chat1.runId);
    const request = revertOf(card);
    expect(request.hunks.map((h) => [h.path, h.change])).toEqual([
      ['old.txt', 'deleted'],
      ['新建.txt', 'created'],
    ]);
    expect(request.kept.unattributed).toBe(1);
    expect((await ops.decide(card.id, card.version, 'confirm', request.hunks.map((h) => h.id))).status).toBe('done');
    expect(read('old.txt')).toBe('旧的第一行\n旧的第二行\n');
    expect(existsSync(join(repo, '新建.txt'))).toBe(false);
    expect(existsSync(join(repo, 'out.bin'))).toBe(true);
    expect(git(repo, 'status', '--porcelain')).toBe('?? out.bin');
  });

  it('新建的文件里混了这一轮里你加的一行：不算助手写的，进「来源不确定」组、默认不勾（只有全文都核对上才默认删）', async () => {
    await setup();
    const task = planTask(chat1, '建一个');
    await assistantRun(task, (w) => {
      w.content('new.txt', '助手的\n');
      write('new.txt', '助手的\n你加的\n');
    });
    const card = await ops.proposeRevert(chat1.runId);
    expect(revertOf(card).hunks.map((h) => [h.path, h.change, h.evidenced, h.uncertain])).toEqual([['new.txt', 'created', false, true]]);
    expect(read('new.txt')).toBe('助手的\n你加的\n');
  });

  it('命令改、建、删的文件（没有写入记录）：都在「来源不确定」组；勾上才撤，留底补丁也覆盖这组、能原样恢复；运行前没进 git 的文件被删只记个数', async () => {
    await setup({ 'a.txt': '原来的第一行\n第二行\n', 'old.txt': '第一行\n第二行\n' });
    writeFileSync(join(repo, 'scratch.txt'), '没进 git 的\n');
    const task = planTask(chat1, '用命令改三处');
    await assistantRun(task, () => {
      write('a.txt', 'changed\n第二行\n');
      write('new.txt', 'hello\n');
      rmSync(join(repo, 'old.txt'));
      rmSync(join(repo, 'scratch.txt'));
    });
    const after = { a: read('a.txt'), created: read('new.txt') };
    const card = await ops.proposeRevert(chat1.runId);
    const request = revertOf(card);
    expect(request.hunks.map((h) => [h.path, h.change ?? null, h.evidenced, h.uncertain])).toEqual([
      ['a.txt', null, false, true],
      ['new.txt', 'created', false, true],
      ['old.txt', 'deleted', false, true],
    ]);
    expect(request.kept).toEqual({ staged: 0, committed: 0, unattributed: 0, untrackedDeleted: 1 });
    expect(revertKeptText(request.kept)).toBe('不撤：1 个运行前没进 git 的文件被删了，PalDock 恢复不了。');
    const done = await ops.decide(card.id, card.version, 'confirm', request.hunks.map((h) => h.id));
    expect(done.status).toBe('done');
    expect(read('a.txt')).toBe('原来的第一行\n第二行\n');
    expect(read('old.txt')).toBe('第一行\n第二行\n');
    expect(existsSync(join(repo, 'new.txt'))).toBe(false);
    git(repo, 'apply', join(root, 'data', 'reverted', `${card.id}.patch`));
    expect({ a: read('a.txt'), created: read('new.txt') }).toEqual(after);
    expect(existsSync(join(repo, 'old.txt'))).toBe(false);
  });

  it('有助手正在项目目录里干活：不提卡片；提出之后才开始的，确认时作废', async () => {
    await setup({ 'big.txt': lines(100) });
    const task = planTask(chat1, '改第 80 行');
    await assistantRun(task, (w) => w.replace('big.txt', 'line 80\n', 'line 80 (助手)\n'));
    const card = await ops.proposeRevert(chat1.runId);
    // 另一个任务的一轮开始了（快照开着、Run 还没结束）
    const other = planTask(chat2, '别的任务');
    const live = store.runs.createRun({ subtaskId: other.subtaskId, sessionId: other.sessionId, runtime: 'claude' }).record;
    store.git.startSnapshot({ runId: live.id, workspaceId, branch: 'feature', head: git(repo, 'rev-parse', 'HEAD'), startTree: await snapshotTree(repo, join(root, 'data', 'tmp')) });
    const done = await ops.decide(card.id, card.version, 'confirm', revertOf(card).hunks.map((h) => h.id));
    expect(done.status).toBe('stale');
    expect(done.result).toBe('节点「别的任务」正在项目目录里干活，这张卡片作废，什么都没撤；等它这一轮结束再让助手重新提出');
    expect(read('big.txt')).toBe(lines(100, { 80: 'line 80 (助手)' }));
    await expect(ops.proposeRevert(chat1.runId)).rejects.toThrow('节点「别的任务」正在项目目录里干活');
  });

  it('提出之后 HEAD 变了：作废，什么都不撤', async () => {
    await setup({ 'big.txt': lines(100), 'b.txt': 'b\n' });
    const task = planTask(chat1, '改第 80 行');
    await assistantRun(task, (w) => w.replace('big.txt', 'line 80\n', 'line 80 (助手)\n'));
    const card = await ops.proposeRevert(chat1.runId);
    write('b.txt', 'b2\n');
    git(repo, 'commit', '-q', '-m', '你提交了别的', '--', 'b.txt');
    const done = await ops.decide(card.id, card.version, 'confirm', revertOf(card).hunks.map((h) => h.id));
    expect(done.status).toBe('stale');
    expect(done.result).toMatch(/^HEAD 变了.*什么都没撤/);
    expect(read('big.txt')).toBe(lines(100, { 80: 'line 80 (助手)' }));
  });

  it('撤之前留一份补丁在数据目录：git apply 它能把撤掉的改动原样恢复；7 天前的留底顺手清掉', async () => {
    await setup({ 'big.txt': lines(100) });
    const task = planTask(chat1, '改两处');
    await assistantRun(task, (w) => {
      w.replace('big.txt', 'line 10\n', 'line 10 (助手)\n');
      w.replace('big.txt', 'line 80\n', 'line 80 (助手)\n');
    });
    const keptDir = join(root, 'data', 'reverted');
    mkdirSync(keptDir, { recursive: true });
    const stale = join(keptDir, 'old.patch');
    writeFileSync(stale, 'x');
    const eightDays = (Date.now() - 8 * 24 * 3600_000) / 1000;
    utimesSync(stale, eightDays, eightDays);
    const before = read('big.txt');
    const card = await ops.proposeRevert(chat1.runId);
    const done = await ops.decide(card.id, card.version, 'confirm', revertOf(card).hunks.map((h) => h.id));
    const patch = join(keptDir, `${card.id}.patch`);
    expect(done.result).toContain(`留底在数据目录的 reverted 文件夹，文件名 ${card.id}.patch，保留 7 天`);
    // 不带绝对路径（含系统用户名，会经协调助手转到外部渠道）
    expect(done.result).not.toContain(root);
    expect(existsSync(stale)).toBe(false);
    expect(read('big.txt')).toBe(lines(100));
    git(repo, 'apply', patch);
    expect(read('big.txt')).toBe(before);
    // 不撤回也会清：服务启动时和之后每天调一次；7 天之内的留着
    expect(ops.pruneReverted()).toBe(0);
    expect(ops.pruneReverted(Date.now() + 8 * 24 * 3600_000)).toBe(1);
    expect(existsSync(patch)).toBe(false);
  });

  it('留底存不下：不撤，卡片记失败', async () => {
    await setup({ 'big.txt': lines(100) });
    const task = planTask(chat1, '改第 80 行');
    await assistantRun(task, (w) => w.replace('big.txt', 'line 80\n', 'line 80 (助手)\n'));
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'reverted'), '占住这个名字，目录建不出来');
    const card = await ops.proposeRevert(chat1.runId);
    const done = await ops.decide(card.id, card.version, 'confirm', revertOf(card).hunks.map((h) => h.id));
    expect(done.status).toBe('failed');
    expect(done.result).toMatch(/^撤回的内容没能先留一份.*什么都没撤$/);
    expect(read('big.txt')).toBe(lines(100, { 80: 'line 80 (助手)' }));
  });

  it('Windows 换行（用户目录的 git 配置 core.autocrlf=true，工作区是 CRLF）：apply -R 的检查和执行都过，只动勾选的那几行', async () => {
    const home = mkdtempSync(join(tmpdir(), 'paldock-crlf-home-'));
    writeFileSync(join(home, '.gitconfig'), '[core]\n\tautocrlf = true\n');
    const saved = process.env.HOME;
    process.env.HOME = home;
    try {
      await setup({ 'big.txt': lines(100) });
      // setup 固定了仓库级 autocrlf=false，这里去掉，让用户目录的 true 生效；再按 CRLF 重新检出
      git(repo, 'config', '--unset', 'core.autocrlf');
      expect(git(repo, 'config', 'core.autocrlf')).toBe('true');
      rmSync(join(repo, 'big.txt'));
      git(repo, 'checkout', '--', 'big.txt');
      const crlf = (text: string) => text.replace(/\n/g, '\r\n');
      expect(read('big.txt')).toBe(crlf(lines(100)));
      const task = planTask(chat1, '改两处');
      await assistantRun(task, (w) => {
        w.replace('big.txt', 'line 10\r\n', 'line 10 (助手)\r\n');
        w.replace('big.txt', 'line 80\r\n', 'line 80 (助手)\r\n');
      });
      // 你在第 50 行也改了一处
      write('big.txt', read('big.txt').replace('line 50\r\n', 'line 50 (你)\r\n'));
      const card = await ops.proposeRevert(chat1.runId);
      const request = revertOf(card);
      expect(request.hunks.map((h) => firstChange(h.patch))).toEqual(['-line 10', '-line 80']);
      // 只勾第 80 行那一块
      const done = await ops.decide(card.id, card.version, 'confirm', [request.hunks[1]!.id]);
      expect(done.status).toBe('done');
      expect(read('big.txt')).toBe(crlf(lines(100, { 10: 'line 10 (助手)', 50: 'line 50 (你)' })));
    } finally {
      if (saved === undefined) delete process.env.HOME;
      else process.env.HOME = saved;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('Windows 换行下命令改的块（没有写入记录）：进「来源不确定」组，勾上后撤回只动那几行', async () => {
    const home = mkdtempSync(join(tmpdir(), 'paldock-crlf-home-'));
    writeFileSync(join(home, '.gitconfig'), '[core]\n\tautocrlf = true\n');
    const saved = process.env.HOME;
    process.env.HOME = home;
    try {
      await setup({ 'big.txt': lines(100) });
      git(repo, 'config', '--unset', 'core.autocrlf');
      rmSync(join(repo, 'big.txt'));
      git(repo, 'checkout', '--', 'big.txt');
      const crlf = (text: string) => text.replace(/\n/g, '\r\n');
      const task = planTask(chat1, '用命令改两处');
      await assistantRun(task, (w) => {
        w.replace('big.txt', 'line 10\r\n', 'line 10 (助手)\r\n');
        write('big.txt', read('big.txt').replace('line 80\r\n', 'line 80 (命令)\r\n'));
      });
      const card = await ops.proposeRevert(chat1.runId);
      const request = revertOf(card);
      expect(request.hunks.map((h) => [firstChange(h.patch), h.evidenced, !!h.uncertain])).toEqual([
        ['-line 10', true, false],
        ['-line 80', false, true],
      ]);
      const done = await ops.decide(card.id, card.version, 'confirm', [request.hunks[1]!.id]);
      expect(done.status).toBe('done');
      expect(read('big.txt')).toBe(crlf(lines(100, { 10: 'line 10 (助手)' })));
    } finally {
      if (saved === undefined) delete process.env.HOME;
      else process.env.HOME = saved;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('中文带空格的文件名：照常列出、撤回', async () => {
    await setup({ '需求 说明.txt': lines(20) });
    const task = planTask(chat1, '改说明');
    await assistantRun(task, (w) => w.replace('需求 说明.txt', 'line 5\n', 'line 5 (助手)\n'));
    const card = await ops.proposeRevert(chat1.runId);
    expect(revertOf(card).hunks.map((h) => h.path)).toEqual(['需求 说明.txt']);
    expect((await ops.decide(card.id, card.version, 'confirm', revertOf(card).hunks.map((h) => h.id))).status).toBe('done');
    expect(read('需求 说明.txt')).toBe(lines(20));
  });
});

describe('改要求登记时的三类差异（AU-10）', () => {
  it('登记前就有的、助手写的、这个任务期间核对不上的分开列；只看这个任务，别的任务的改动算第 1 类', async () => {
    await setup({ 'big.txt': lines(100), 'notes.txt': 'n\n', 'other.txt': 'o\n' });
    // 开工前你已经改了 notes.txt
    write('notes.txt', 'n\n你开工前改的\n');
    const other = planTask(chat2, '别的任务');
    await assistantRun(other, (w) => w.replace('other.txt', 'o\n', 'o\n别的任务的\n'));
    const task = planTask(chat1, '改第 80 行');
    await assistantRun(task, (w) => {
      w.replace('big.txt', 'line 80\n', 'line 80 (助手)\n');
      // 同一轮里第 20 行也变了，没有写入记录（脚本写的或你同时改的）
      write('big.txt', read('big.txt').replace('line 20\n', 'line 20 (没有记录)\n'));
    });
    const text = await ops.requirementDiffs(task.taskId);
    expect(text.split('\n')).toEqual([
      '登记改要求时，项目目录里还没提交的改动分三类（只看这个任务）：',
      '1. 登记时工作区已有的差异：2 个文件（notes.txt、other.txt），不是这个任务期间改的。PalDock 只能核实它们在，不说是谁写的。',
      '2. 助手所改：1 块（big.txt），每一行都和助手的写入记录核对上。',
      '3. 归属不明：1 块（big.txt），这个任务期间改的，但核对不上助手的写入（脚本写的、你同时改的、二进制等）。',
      '「先别改」只管之后的操作，这些改动都没动。要撤回第 2 类，跟协调助手说「撤回助手的改动」；第 1、3 类和暂存区不会动。',
    ]);
    // 只是列出来：文件一个字没动
    expect(read('big.txt')).toBe(lines(100, { 20: 'line 20 (没有记录)', 80: 'line 80 (助手)' }));
  });

  it('没有改动时说没有；独立 worktree 的任务说改动在它的分支上', async () => {
    await setup();
    const task = planTask(chat1, '还没写');
    expect(await ops.requirementDiffs(task.taskId)).toBe('登记改要求时：项目目录里没有还没提交的改动。');
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(ws.id, ws.version, 'worktree');
    store.tasks.setIntegration(task.taskId, 'paldock/task-x', join(root, 'wt'), git(repo, 'rev-parse', 'HEAD'));
    expect(await ops.requirementDiffs(task.taskId)).toBe('登记改要求时：这个任务的改动在任务分支 paldock/task-x 上，不在你的工作区里，PalDock 没动它们；要不要这些改动，看合不合并那个分支。');
  });
});

describe('AU-00：项目用独立 worktree、这个任务改用共享当前分支', () => {
  it('这个对话里有改用共享的任务：提交、推送卡片照常；别的对话（没有这样的任务）仍然说项目用独立 worktree', async () => {
    await setup();
    const ws = store.tasks.getWorkspace(workspaceId)!;
    store.tasks.setWorkspaceMode(workspaceId, ws.version, 'worktree');
    const task = planTask(chat1, '改 a', { shared: true });
    expect(store.tasks.getTask(task.taskId)!.workspaceMode).toBe('current');
    await assistantRun(task, (w) => w.replace('a.txt', 'a\n', 'a\n助手加的\n'));
    const card = await ops.proposeCommit(chat1.runId, '加一行');
    expect(summary(card)).toEqual([['a.txt', '+助手加的', true]]);
    await expect(ops.proposeCommit(chat2.runId, '别的对话')).rejects.toThrow(/独立 worktree/);
    await expect(ops.proposePush(chat2.runId)).rejects.toThrow(/独立 worktree/);
    // 项目本身用独立 worktree：不能按整个项目提交，也不能指定这个对话里没改用共享的任务（协调助手自己的）
    await expect(ops.proposeCommit(chat1.runId, '全部', { wholeProject: true })).rejects.toThrow(/不能按整个项目提交/);
    const own = store.tasks.getSubtask(store.runs.getRun(chat1.runId)!.subtaskId)!.taskId;
    await expect(ops.proposeCommit(chat1.runId, '协调助手的', { taskId: own })).rejects.toThrow(/不在项目目录里干活/);
    // 推送：这个对话可以提（这里没有远端，走到「没有名为 origin 的远端」说明过了工作区方式这一关）
    await expect(ops.proposePush(chat1.runId)).rejects.toThrow(/没有名为 origin 的远端/);
  });
});
