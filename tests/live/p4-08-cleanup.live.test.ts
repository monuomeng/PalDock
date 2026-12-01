/**
 * P4-08 实测·工作树清理（不耗额度：不起执行器，但走真实的本地服务进程，和装好的桌面版同一个入口）：
 *   pnpm build
 *   PALDOCK_LIVE_P4=1 pnpm exec vitest run tests/live/p4-08-cleanup.live.test.ts
 * 只在一次性仓库里做。证据写到 PALDOCK_LIVE_REPORT。
 *
 * 一次性仓库里搭一批工作树，经 IPC 的 cleanup.propose / cleanup.decide（和桌面卡片上点的是同一个命令）：
 * - 同名的 A/dev、B/dev 都有同名未提交文件，另一个工作树自带 manifest.json 和 paldock-backup.json，一个只删了文件：「备份后删」；
 * - 清理前独立记下基线（直接遍历文件系统 + git status -z，不经过 PalDock 的代码）；
 * - 按备份里的 paldock-backup.json 手工还原（从 head 用 git worktree add --detach 检出，把 payload/ 放回，删掉 deleted 项；不用 PalDock 的 applyBackup），
 *   和基线逐个比对相对路径、字节内容、git status；
 * - 只有被忽略的 .env、node_modules 是 junction、有暂存改动的：归入「必须保留」，原样不动；
 * - 预览后又改了的：「已跳过」并写原因；
 * - git worktree list 的条数只减不增。
 */
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CleanupRecord, CommandArgsOf, CommandName, CommandResultOf } from '@paldock/contracts';
import { IpcClient, createIpcPath, createToken } from '@paldock/platform';
import { afterEach, describe, expect, it } from 'vitest';

const MAIN = fileURLToPath(new URL('../../apps/local-service/dist/main.js', import.meta.url));
const REPORT = process.env.PALDOCK_LIVE_REPORT ?? join(tmpdir(), 'paldock-p4-08-cleanup.jsonl');

let root = '';
let child: ChildProcess | undefined;
let client: IpcClient | undefined;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' });
const put = (path: string, data: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
};
const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();

async function boot() {
  const dataRoot = join(root, 'data');
  const ipcPath = createIpcPath(dataRoot);
  const token = createToken();
  child = fork(MAIN, [], { env: process.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const log = join(root, 'service.log');
  child.stdout!.on('data', (d) => appendFileSync(log, d));
  child.stderr!.on('data', (d) => appendFileSync(log, d));
  await new Promise<void>((resolve, reject) => {
    child!.once('message', (m: { type: string; message?: string }) => (m.type === 'ready' ? resolve() : reject(new Error(m.message))));
    child!.once('exit', (code) => reject(new Error(`服务退出 ${code}`)));
    child!.send({ type: 'init', dataRoot, ipcPath, token });
  });
  client = new IpcClient(() => {});
  await client.connect(ipcPath, token);
}

const call = <N extends CommandName>(name: N, args: CommandArgsOf<N>) => client!.request(name, args) as Promise<CommandResultOf<N>>;

afterEach(async () => {
  await client?.close().catch(() => {});
  if (child) {
    await new Promise<void>((resolve) => {
      child!.once('exit', () => resolve());
      child!.send({ type: 'shutdown' });
      setTimeout(() => resolve(), 30_000);
    });
  }
  child = undefined;
  client = undefined;
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  root = '';
});

/** 独立基线：git status -z 加上直接遍历文件系统的全部文件（不含 .git），链接记目标。 */
function baseline(dir: string) {
  const files: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const p = join(d, e.name);
      const rel = p.slice(dir.length + 1).replace(/\\/g, '/');
      if (e.isSymbolicLink()) files[rel] = `link:${readlinkSync(p)}`;
      else if (e.isDirectory()) walk(p);
      else files[rel] = readFileSync(p).toString('base64');
    }
  };
  walk(dir);
  // 不是 git 目录（junction 指向的外部目录）就只比文件
  const status = existsSync(join(dir, '.git')) ? git(dir, 'status', '--porcelain=v1', '-z', '--untracked-files=all') : '';
  return { status, files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) };
}

/** 照着备份清单手工还原（不用 PalDock 的代码）：从 head 检出、放回 payload、删掉 deleted 项。 */
function restoreByHand(repo: string, backupDir: string, target: string) {
  const manifest = JSON.parse(readFileSync(join(backupDir, 'paldock-backup.json'), 'utf8')) as { head: string; entries: { path: string; state: string }[] };
  git(repo, 'worktree', 'add', '-q', '--detach', target, manifest.head);
  for (const e of manifest.entries) {
    const to = join(target, ...e.path.split('/'));
    if (e.state === 'deleted') rmSync(to, { force: true });
    else {
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(join(backupDir, 'payload', ...e.path.split('/')), to);
    }
  }
  return manifest;
}

const report = (record: Record<string, unknown>) => appendFileSync(REPORT, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);

describe.skipIf(process.env.PALDOCK_LIVE_P4 !== '1')('P4-08 工作树清理（一次性仓库）', () => {
  it('备份后删 → 照清单手工还原 → 和清理前逐项比对；该保留的原样保留；预览后又改的跳过', { timeout: 10 * 60_000 }, async () => {
    root = mkdtempSync(join(process.env.PALDOCK_LIVE_OUTSIDE_BASE ?? homedir(), '.paldock-p4-08-cleanup-'));
    const repo = join(root, 'repo');
    mkdirSync(repo);
    mkdirSync(join(root, 'data'));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'core.autocrlf', 'false');
    put(join(repo, 'README.md'), '# 清理实测\n');
    put(join(repo, 'src', 'a.js'), 'export const a = 1;\n');
    put(join(repo, '.gitignore'), '.env\nnode_modules\ndist/\n');
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
    const at = (rel: string) => join(root, ...rel.split('/'));
    const add = (rel: string, branch: string) => {
      git(repo, 'worktree', 'add', '-q', '-b', branch, at(rel), 'main');
      return at(rel);
    };
    // 要「备份后删」的
    const aDev = add('A/dev', 'a-dev');
    put(join(aDev, 'notes/same.md'), 'A 的笔记\n');
    put(join(aDev, 'README.md'), '# 清理实测\nA 改的\n');
    const bDev = add('B/dev', 'b-dev');
    put(join(bDev, 'notes/same.md'), 'B 的笔记\n');
    put(join(bDev, 'README.md'), '# 清理实测\nB 改的\n');
    const names = add('names', 'names');
    put(join(names, 'manifest.json'), '{ "mine": true }\n');
    put(join(names, 'paldock-backup.json'), '{ "mine": "也是我的" }\n');
    const onlyDelete = add('only-delete', 'only-delete');
    rmSync(join(onlyDelete, 'src', 'a.js'));
    // 要保留的
    const envOnly = add('env-only', 'env-only');
    put(join(envOnly, '.env'), 'FAKE_TOKEN=not-a-real-value\n');
    const junction = add('junction', 'junction');
    const shared = at('shared-store');
    put(join(shared, 'precious.txt'), '共享依赖目录里的文件\n');
    symlinkSync(shared, join(junction, 'node_modules'), 'junction');
    const staged = add('staged', 'staged');
    put(join(staged, 'README.md'), '# 暂存的版本\n');
    git(staged, 'add', 'README.md');
    put(join(staged, 'README.md'), '# 暂存后又改了\n');
    // 预览后又改的、只有构建产物的
    const later = add('later', 'later');
    put(join(later, 'src', 'a.js'), 'export const a = 2;\n');
    const built = add('built', 'built');
    put(join(built, 'dist', 'app.js'), 'console.log(1);\n');

    const backupTargets = { 'A/dev': aDev, 'B/dev': bDev, names, 'only-delete': onlyDelete };
    const keepTargets = { 'env-only': envOnly, junction, staged };
    const before = Object.fromEntries(Object.entries({ ...backupTargets, ...keepTargets }).map(([k, p]) => [k, baseline(p)]));
    const sharedBefore = baseline(shared);
    const worktreesBefore = git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;

    await boot();
    const workspace = await call('workspace.add', { rootPath: repo });
    const record = await call('cleanup.propose', { workspaceId: workspace.id });
    const item = (p: string) => record.scan.items.find((i) => norm(i.path) === norm(p))!;
    const scanView = record.scan.items.map((i) => ({ path: i.path.replace(root, '<root>'), category: i.category, reasons: i.reasons, protectedIgnored: i.protectedIgnored }));

    // 预览后又改了 later
    put(join(later, 'src', 'a.js'), 'export const a = 3;\n');
    const actions = [...Object.values(backupTargets).map((p) => ({ path: item(p).path, action: 'backup_remove' as const })), { path: item(later).path, action: 'backup_remove' as const }, { path: item(built).path, action: 'remove' as const }];
    const done: CleanupRecord = await call('cleanup.decide', { cleanupId: record.id, expectedVersion: record.version, decision: 'confirm', actions });
    const result = (p: string) => done.results.find((r) => norm(r.path) === norm(p))!;

    // 手工还原并比对
    const backupsRoot = join(root, 'data', 'cleanup-backups', record.id);
    const backupDirs = existsSync(backupsRoot) ? readdirSync(backupsRoot) : [];
    const restored: Record<string, { same: boolean; layout: string[] }> = {};
    for (const [name, path] of Object.entries(backupTargets)) {
      const dir = backupDirs.map((d) => join(backupsRoot, d)).find((d) => (JSON.parse(readFileSync(join(d, 'paldock-backup.json'), 'utf8')) as { worktree: string }).worktree.replace(/\\/g, '/').toLowerCase() === norm(path));
      expect(dir, `${name} 的备份`).toBeDefined();
      const target = at(`restored/${name.replace('/', '-')}`);
      restoreByHand(repo, dir!, target);
      const after = baseline(target);
      restored[name] = { same: JSON.stringify(after) === JSON.stringify(before[name]), layout: readdirSync(dir!).sort() };
      expect(after.files, `${name} 文件`).toEqual(before[name]!.files);
      expect(after.status, `${name} git status`).toBe(before[name]!.status);
    }
    const keptSame = Object.fromEntries(Object.entries(keepTargets).map(([k, p]) => [k, JSON.stringify(baseline(p)) === JSON.stringify(before[k])]));
    const worktreesAfter = git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
    report({
      name: 'p4-08-cleanup',
      scan: scanView,
      results: done.results.map((r) => ({ path: r.path.replace(root, '<root>'), action: r.action, state: r.state, note: r.note?.replace(root, '<root>') ?? null })),
      backupDirs,
      restored,
      keptSame,
      sharedStoreSame: JSON.stringify(baseline(shared)) === JSON.stringify(sharedBefore),
      worktreesBefore,
      worktreesAfter,
    });

    // 备份后删的：都删了，两份同名的各自独立
    for (const p of Object.values(backupTargets)) expect(result(p).state, p).toBe('done');
    expect(new Set(backupDirs).size).toBe(Object.keys(backupTargets).length);
    for (const r of Object.values(restored)) expect(r.layout).toEqual(['paldock-backup.json', 'payload']);
    // 该保留的：归入必须保留，原样不动；junction 指向的外部目录没动
    for (const [k, p] of Object.entries(keepTargets)) {
      expect(item(p).category, k).toBe('keep');
      expect(keptSame[k], k).toBe(true);
    }
    expect(item(envOnly).protectedIgnored[0]?.path).toBe('.env');
    expect(item(junction).reasons[0]).toMatch(/junction|符号链接/);
    expect(item(staged).reasons[0]).toMatch(/暂存改动/);
    expect(JSON.stringify(baseline(shared))).toBe(JSON.stringify(sharedBefore));
    // 预览后又改的：跳过并写原因；只有构建产物的照常删
    expect(result(later)).toMatchObject({ state: 'skipped' });
    expect(result(later).note).toMatch(/确认后又改了 src\/a\.js 的内容/);
    expect(result(built).state).toBe('done');
    expect(worktreesAfter).toBeLessThanOrEqual(worktreesBefore + Object.keys(backupTargets).length); // 还原时手工加的 4 个除外
  });
});
