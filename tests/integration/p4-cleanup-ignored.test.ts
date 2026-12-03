/**
 * P4-17 工作树清理·被忽略文件的保护（2026-11-30 Willem 定）。离线，真实 git 临时仓库 + 真实数据库文件。
 * 只有明确可以重建的产物（node_modules、dist、__pycache__ 之类）才跟着工作树一起删；
 * .env、本地配置、密钥、数据库，或无法判断用途的被忽略文件，在任何位置（包括被整体忽略的目录里、node_modules 里）
 * 出现一个就保留整个工作树，卡片列出相对路径和原因。
 * a) 只有被忽略的 .env 时不能自动删，归入保留并列出来；
 * b) 预览时只有构建产物、确认后新增被忽略的 .env，执行必须跳过并写明原因（指纹覆盖展开后的路径）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expandIgnored, IGNORED_SHOW_LIMIT, ignoredVerdict, reviewIgnored, scanWorktrees, WorktreeCleanupService } from '@paldock/application';
import type { CleanupItem, MainSessionRecord } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

let root: string | undefined;
let store: Store | undefined;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' });
const write = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};
const dir = (name: string) => join(root!, name);
const byName = (items: readonly CleanupItem[], name: string) => items.find((i) => i.path.replace(/\\/g, '/').endsWith(`/${name}`))!;

/** 主工作树 + 若干工作树；.gitignore 整体忽略 config/、node_modules/、dist/、__pycache__/，以及 .env、*.log。 */
function repoWith(names: readonly string[]) {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'paldock-p4-clean-ig-')));
  const repo = join(root, 'snake');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(join(repo, 'README.md'), '# snake\n');
  write(join(repo, '.gitignore'), 'config/\nnode_modules/\ndist/\n__pycache__/\n.env\n*.log\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  for (const name of names) git(repo, 'worktree', 'add', '-q', '-b', name, dir(name), 'main');
  return repo;
}

afterEach(() => {
  store?.close();
  store = undefined;
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  root = undefined;
});

describe('P4-17 被忽略文件的保护', () => {
  it('判定：白名单目录和文件可以重建；敏感名字在白名单目录里也要保护；其余按无法判断保护', () => {
    expect(ignoredVerdict('node_modules/pad/index.js')).toBeNull();
    expect(ignoredVerdict('packages/a/dist/app.js')).toBeNull();
    expect(ignoredVerdict('src/__pycache__/x.cpython-312.pyc')).toBeNull();
    expect(ignoredVerdict('tool.pyc')).toBeNull();
    expect(ignoredVerdict('.env')).toBe('环境变量文件，可能含密钥');
    expect(ignoredVerdict('config/.env.production')).toBe('环境变量文件，可能含密钥');
    expect(ignoredVerdict('node_modules/pkg/.env')).toBe('环境变量文件，可能含密钥');
    expect(ignoredVerdict('dist/app.db')).toBe('数据库文件');
    expect(ignoredVerdict('data/cache.sqlite-wal')).toBe('数据库文件');
    expect(ignoredVerdict('settings.local')).toBe('本地配置');
    expect(ignoredVerdict('config.local.json')).toBe('本地配置');
    expect(ignoredVerdict('certs/server.key')).toBe('证书或密钥');
    expect(ignoredVerdict('.npmrc')).toBe('凭据配置');
    // .venv 这类可能装了本地东西的不在白名单里
    expect(ignoredVerdict('.venv/lib/site.py')).toBe('无法判断用途，不能确定能否重建');
    expect(ignoredVerdict('debug.log')).toBe('无法判断用途，不能确定能否重建');
  });

  it('展开超过上限按无法判断；卡片最多列前 20 个，总数另给', () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'paldock-p4-clean-ig-')));
    const base = root;
    for (let i = 0; i < 5; i++) write(join(base, 'node_modules', `m${i}.js`), 'x');
    const over = expandIgnored(base, ['node_modules/'], 3);
    expect(over.truncated).toBe(true);
    const review = reviewIgnored(over);
    expect(review.total).toBeGreaterThan(0);
    expect(review.protect[0]!.reason).toMatch(/无法逐个判断/);
    const many = reviewIgnored({ files: Array.from({ length: 25 }, (_, i) => `config/.env.${String(i).padStart(2, '0')}`), truncated: false });
    expect(many.protect).toHaveLength(IGNORED_SHOW_LIMIT);
    expect(many.total).toBe(25);
    expect(many.rebuildable).toBe(0);
  });

  it('回归 a：被忽略的 .env（根目录 / 被整体忽略的 config/ 里 / node_modules 里）不能自动删，归入保留并列出；只有构建产物的照常可删', async () => {
    const repo = repoWith(['env-root', 'env-config', 'env-nm', 'build-only', 'log-only']);
    write(join(dir('env-root'), '.env'), 'TOKEN=abc\n');
    write(join(dir('env-config'), 'config', '.env'), 'TOKEN=abc\n');
    write(join(dir('env-nm'), 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    write(join(dir('env-nm'), 'node_modules', 'pkg', '.env'), 'TOKEN=abc\n');
    write(join(dir('build-only'), 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    write(join(dir('build-only'), 'dist', 'app.js'), 'x\n');
    write(join(dir('build-only'), '__pycache__', 'a.pyc'), 'x');
    write(join(dir('log-only'), 'debug.log'), 'x\n');

    const scan = await scanWorktrees(repo);
    for (const [name, path] of [
      ['env-root', '.env'],
      ['env-config', 'config/.env'],
      ['env-nm', 'node_modules/pkg/.env'],
    ] as const) {
      const it = byName(scan.items, name);
      expect(it.category, name).toBe('keep');
      expect(it.protectedIgnored, name).toEqual([{ path, reason: '环境变量文件，可能含密钥' }]);
      expect(it.protectedIgnoredTotal, name).toBe(1);
      expect(it.reasons[0], name).toBe(`有 1 个被忽略的文件不能确定能否重建（例如 ${path}：环境变量文件，可能含密钥），保留整个工作目录`);
    }
    expect(byName(scan.items, 'log-only')).toMatchObject({ category: 'keep', protectedIgnored: [{ path: 'debug.log', reason: '无法判断用途，不能确定能否重建' }] });
    const build = byName(scan.items, 'build-only');
    expect(build).toMatchObject({ category: 'clean', protectedIgnored: [], protectedIgnoredTotal: 0 });
    expect(build.reasons).toContain('只有 3 个可以重建的被忽略文件（依赖目录、构建产物、缓存），删工作目录时一并删掉');
  });

  it('回归 b：预览时只有构建产物，确认后新增被忽略的 .env（根目录 / config/ 里 / node_modules 里），执行跳过并写明原因，文件原样保住', async () => {
    const repo = repoWith(['late-root', 'late-config', 'late-nm', 'stays-clean']);
    for (const name of ['late-root', 'late-config', 'late-nm', 'stays-clean']) write(join(dir(name), 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    // config/ 预览时就在（整体被忽略，里面只有可以重建的缓存），git status 只看得到同一个目录
    write(join(dir('late-config'), 'config', '__pycache__', 'a.pyc'), 'x');

    mkdirSync(join(root!, 'data'));
    store = await openStore(join(root!, 'data'));
    const workspaceId = store.tasks.ensureWorkspace('snake', repo).id;
    const session: MainSessionRecord = store.coordinator.createMainSession(workspaceId, '主会话').record;
    const cleanup = new WorktreeCleanupService({ store, dataRoot: join(root!, 'data'), publish: () => {}, log: () => {} });
    const record = await cleanup.propose({ workspaceId, sessionId: session.sessionId, runId: null });
    for (const name of ['late-root', 'late-config', 'late-nm', 'stays-clean']) expect(byName(record.scan.items, name).category, name).toBe('clean');

    // 你确认之后、PalDock 执行之前，三个目录里出现了被忽略的 .env
    write(join(dir('late-root'), '.env'), 'TOKEN=abc\n');
    write(join(dir('late-config'), 'config', '.env'), 'TOKEN=abc\n');
    write(join(dir('late-nm'), 'node_modules', 'pkg', '.env'), 'TOKEN=abc\n');
    const done = await cleanup.decide(record.id, record.version, []);

    const result = (name: string) => done.results.find((r) => r.path.replace(/\\/g, '/').endsWith(`/${name}`))!;
    for (const [name, path] of [
      ['late-root', '.env'],
      ['late-config', 'config/.env'],
      ['late-nm', 'node_modules/pkg/.env'],
    ] as const) {
      expect(result(name), name).toMatchObject({ state: 'skipped' });
      expect(result(name).note, name).toContain(`确认后出现了不能确定能否重建的被忽略文件 ${path}（环境变量文件，可能含密钥）`);
      expect(result(name).note, name).toMatch(/为保护你的改动已跳过，可以重新扫描$/);
      expect(existsSync(join(dir(name), ...path.split('/'))), name).toBe(true);
      expect(git(repo, 'branch', '--list', name).trim(), name).not.toBe('');
    }
    // 其余照常
    expect(result('stays-clean')).toMatchObject({ state: 'done', note: '删了工作目录和分支 stays-clean' });
    expect(existsSync(dir('stays-clean'))).toBe(false);
  });
});
