/**
 * P4-17 工作树清理·第二步：确认与执行（2026-11-30 Willem 批准）。离线，临时仓库 + 真实数据库文件。
 * 验收 A：协调助手经 propose_cleanup 只盘点时零审批、零改动；专业助手不能用这个工具。
 * 验收 B：确认后、执行前某个目录有了变化（新增未提交文件、改了已跟踪的文件、新增 stash、HEAD 变了），
 * PalDock 保住它（不删工作树、不删分支、不动文件），这一项「已跳过」并写明原因，其余照常；对话里的结果摘要也写着原因。
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { BACKUP_PAYLOAD, backupDirName, McpGateway, WorktreeCleanupService } from '@paldock/application';
import type { CleanupAction, CleanupRecord, MainSessionRecord, PersistentEvent } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

let root: string;
let store: Store | undefined;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' });
const commit = (cwd: string, message: string, ...extra: string[]) => git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', ...extra, '-m', message);
const write = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};
const dir = (name: string) => join(root, name);

const NAMES = ['clean-a', 'clean-b', 'clean-c', 'clean-d', 'old-ignored', 'old-unique', 'old-commits', 'old-active'];

/** 主工作树 + 八个工作树：四个干净的（clean-a…d）、只有被忽略文件的、唯一一份源码的、有独有提交的、还没结束的任务在用的。 */
async function setup() {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'paldock-p4-clean-x-')));
  const repo = join(root, 'snake');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(join(repo, 'README.md'), '# snake\n');
  write(join(repo, '.gitignore'), 'node_modules/\n');
  git(repo, 'add', '-A');
  commit(repo, 'init');
  for (const name of NAMES) git(repo, 'worktree', 'add', '-q', '-b', name, dir(name), 'main');
  write(join(dir('old-ignored'), 'node_modules', 'pad', 'index.js'), 'module.exports = 1;\n');
  write(join(dir('old-unique'), 'src', 'only-here.js'), 'export const secretSauce = 42;\n');
  write(join(dir('old-commits'), 'ai.js'), 'export const ai = 1;\n');
  git(dir('old-commits'), 'add', '-A');
  commit(dir('old-commits'), 'ai');

  mkdirSync(join(root, 'data'));
  store = await openStore(join(root, 'data'));
  const events: PersistentEvent[] = [];
  const publish = (batch: PersistentEvent[]) => void events.push(...batch);
  const workspaceId = store.tasks.ensureWorkspace('snake', repo).id;
  const session: MainSessionRecord = store.coordinator.createMainSession(workspaceId, '主会话').record;
  const cleanup = new WorktreeCleanupService({ store, dataRoot: join(root, 'data'), publish, log: () => {} });
  const gateway = new McpGateway({ store, publish, cleanup: () => cleanup });
  const runId = store.runs.createRun({ subtaskId: session.subtaskId, sessionId: session.sessionId, runtime: 'claude' }).record.id;
  const coordinator = gateway.authenticate(gateway.issue(runId, 'coordinator', 60_000))!;
  const developer = gateway.authenticate(gateway.issue(runId, 'developer', 60_000))!;
  return { repo, workspaceId, session, cleanup, gateway, coordinator, developer, events, s: store };
}

afterEach(() => {
  store?.close();
  store = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const approvals = (s: Store) => s.db.get<{ n: number }>(`SELECT count(*) AS n FROM approvals`)!.n;
const worktrees = (repo: string) => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
const branches = (repo: string) => git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(Boolean).sort();
const item = (record: CleanupRecord, name: string) => record.scan.items.find((i) => i.path.replace(/\\/g, '/').endsWith(`/${name}`))!;
const result = (record: CleanupRecord, name: string) => record.results.find((r) => r.path.replace(/\\/g, '/').endsWith(`/${name}`))!;

function fileState(): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (relative(root, p).startsWith('data')) continue;
      if (e.isDirectory()) walk(p);
      else out.push(`${relative(root, p)} ${statSync(p).mtimeMs} ${createHash('sha1').update(readFileSync(p)).digest('hex')}`);
    }
  };
  walk(root);
  return out.sort().join('\n');
}

describe('P4-17 工作树清理·确认与执行', () => {
  it('验收 A：协调助手 propose_cleanup 只盘点——零审批、git 和文件零改动；专业助手不能用', async () => {
    const { repo, s, gateway, coordinator, developer } = await setup();
    for (const d of [repo, ...NAMES.map(dir)]) git(d, 'status', '--porcelain');
    const before = [git(repo, 'worktree', 'list', '--porcelain'), git(repo, 'branch', '-avv'), git(repo, 'stash', 'list'), fileState()].join('\n--\n');
    const card = (await gateway.call(coordinator, 'propose_cleanup', { reason: '清理没用的工作树' })) as { cardId: string; counts: Record<string, number> };
    // 这里没有任务在用 old-active，它也算可直接删；保留的只有主工作树
    expect(card.counts).toEqual({ clean: 6, dirty: 1, commits: 1, keep: 1 });
    expect(approvals(s)).toBe(0);
    expect([git(repo, 'worktree', 'list', '--porcelain'), git(repo, 'branch', '-avv'), git(repo, 'stash', 'list'), fileState()].join('\n--\n')).toBe(before);
    expect(() => gateway.call(developer, 'propose_cleanup', {})).toThrow();
    expect(s.cleanups.get(card.cardId)).toMatchObject({ status: 'proposed', results: [] });
  });

  it('验收 B：确认后、执行前有变化的目录被保住（新增未提交文件 / 改了已跟踪文件 / 新增 stash / HEAD 变了），写明原因；其余照常执行', async () => {
    const { repo, workspaceId, session, cleanup, s } = await setup();
    // 还没结束的任务在用 old-active：盘点归「必须保留」
    const task = s.tasks.createTask({ workspaceId, title: '贪吃蛇打包', goal: 'g', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k1' }).record;
    s.db.run(`UPDATE subtasks SET worktree_path = ?, status = 'running' WHERE id = ?`, dir('old-active'), task.subtask.id);
    const record = await cleanup.propose({ workspaceId, sessionId: session.sessionId, runId: null });
    expect(item(record, 'old-active')).toMatchObject({ category: 'keep', reasons: ['还没结束的任务「贪吃蛇打包」正在用'] });
    const worktreesBefore = worktrees(repo);
    const branchesBefore = branches(repo);

    // 你确认之后、PalDock 执行之前，四个目录有了变化
    write(join(dir('clean-a'), 'src', 'x.ts'), 'export const fresh = true;\n'); // 新增未提交源码
    write(join(dir('clean-b'), 'README.md'), '# snake\n改了\n'); // 改了已跟踪的文件
    write(join(dir('old-commits'), 'ai.js'), 'export const ai = 2;\n');
    git(dir('old-commits'), 'stash', 'push', '-q', '-m', 'draft'); // 新增 stash（工作区又干净了）
    commit(dir('clean-c'), 'empty', '--allow-empty'); // HEAD 变了
    const actions: { path: string; action: CleanupAction }[] = [
      { path: item(record, 'old-unique').path, action: 'backup_remove' },
      { path: item(record, 'old-commits').path, action: 'remove_keep_branch' },
    ];
    const done = await cleanup.decide(record.id, record.version, actions);

    expect(done.status).toBe('done');
    expect(result(done, 'clean-a')).toMatchObject({ state: 'skipped', note: '确认后新增未提交文件 src/x.ts，为保护你的改动已跳过，可以重新扫描' });
    expect(result(done, 'clean-b')).toMatchObject({ state: 'skipped', note: '确认后改动了已跟踪的文件 README.md，为保护你的改动已跳过，可以重新扫描' });
    expect(result(done, 'old-commits')).toMatchObject({ state: 'skipped', note: '确认后新增了 1 个 stash，为保护你的改动已跳过，可以重新扫描' });
    expect(result(done, 'clean-c').state).toBe('skipped');
    expect(result(done, 'clean-c').note).toMatch(/^确认后 HEAD 变了（[0-9a-f]{7} → [0-9a-f]{7}），为保护你的改动已跳过/);
    // 跳过的原样保住：目录、文件、分支都在
    expect(readFileSync(join(dir('clean-a'), 'src', 'x.ts'), 'utf8')).toBe('export const fresh = true;\n');
    expect(readFileSync(join(dir('clean-b'), 'README.md'), 'utf8')).toBe('# snake\n改了\n');
    for (const name of ['clean-a', 'clean-b', 'clean-c', 'old-commits']) expect(existsSync(dir(name)), name).toBe(true);

    // 其余照常：干净的删了工作树和分支；只有被忽略文件的一起删；唯一一份先备份再删、分支留着；保留的不动
    expect(result(done, 'clean-d')).toMatchObject({ state: 'done', note: '删了工作目录和分支 clean-d' });
    expect(result(done, 'old-ignored').state).toBe('done');
    expect(existsSync(dir('clean-d'))).toBe(false);
    expect(existsSync(dir('old-ignored'))).toBe(false);
    const unique = result(done, 'old-unique');
    expect(unique.state).toBe('done');
    const index = record.scan.items.indexOf(item(record, 'old-unique'));
    const backup = join(root, 'data', 'cleanup-backups', record.id, backupDirName(index, item(record, 'old-unique').path), BACKUP_PAYLOAD, 'src', 'only-here.js');
    expect(readFileSync(backup, 'utf8')).toBe('export const secretSauce = 42;\n');
    expect(unique.note).toContain('已备份到');
    expect(existsSync(dir('old-unique'))).toBe(false);
    expect(result(done, 'old-active')).toMatchObject({ state: 'kept' });
    expect(existsSync(dir('old-active'))).toBe(true);

    // 不新建工作树、不新建分支；删掉的分支只有 clean-d 和 old-ignored（-d 能删的）
    expect(worktrees(repo)).toBe(worktreesBefore - 3);
    expect(branches(repo)).toEqual(branchesBefore.filter((b) => b !== 'clean-d' && b !== 'old-ignored'));
    expect(approvals(s)).toBe(0);

    // 对话里的结果摘要（外部渠道转发同一条）写着跳过的原因
    const summary = s.coordinator.recentMessages(session.sessionId, 5).at(-1)!.body;
    expect(summary).toMatch(/^工作目录清理完成：处理了 3 项，保留 \d+ 项，跳过 4 项（执行前内容变了）。/);
    expect(summary).toContain('clean-a：已跳过，确认后新增未提交文件 src/x.ts，为保护你的改动已跳过，可以重新扫描');
    // 重新扫描：变了的目录按现状重新分类（clean-a 现在含未提交改动，src/x.ts 是唯一一份）
    const rescan = await cleanup.scan(workspaceId);
    expect(item({ ...record, scan: rescan }, 'clean-a')).toMatchObject({ category: 'dirty', files: [expect.objectContaining({ path: 'src/x.ts', unique: true })] });
  });

  it('处置必须是这一类允许的；卡片先到者为准；取消不动任何东西', async () => {
    const { workspaceId, session, cleanup, repo } = await setup();
    const record = await cleanup.propose({ workspaceId, sessionId: session.sessionId, runId: null });
    await expect(cleanup.decide(record.id, record.version, [{ path: item(record, 'old-unique').path, action: 'remove' }])).rejects.toThrow(/不能选这个处置/);
    await expect(cleanup.decide(record.id, record.version, [{ path: item(record, 'old-commits').path, action: 'remove' }])).rejects.toThrow(/不能选这个处置/);
    const before = worktrees(repo);
    const cancelled = await cleanup.decide(record.id, record.version, 'cancel');
    expect(cancelled.status).toBe('cancelled');
    expect(worktrees(repo)).toBe(before);
    await expect(cleanup.decide(record.id, record.version, [])).rejects.toThrow(/已经处理过/);
  });
});
