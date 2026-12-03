/**
 * P4-17 工作树清理·2026-12-01 Willem 复核 78a732e 后提出的问题的回归（离线，真实 git 临时仓库 + 真实数据库文件）：
 * 1. 同名工作树（A/dev、B/dev）备份互相覆盖 → 每个工作树独立备份目录；从两份备份分别还原，逐文件和原件一致。
 * 2. 暂存过的内容无法从备份恢复 → 有暂存改动的一律保留：盘点时有的归入保留；预览后才 git add 的，宿主执行前强制保留（绕过界面直接传「备份后删」也一样）。
 * 3. 指纹漏检 → 预览后再改同一个已修改文件、改暂存内容、切到同一提交的另一分支、被忽略文件的内容变了，都跳过。
 * 4. 分离 HEAD 上的独有提交 → 默认保留；选清理时先建恢复分支并核实，建不成就跳过。
 * 5. 单项清理不跑仓库级 prune → 两个失效登记只勾一个，另一个的登记还在。
 * 6. 备份失败保住原目录 → 复制第二个文件时出错：原工作树、文件、登记都在，结果写「备份未完成，已保留」。
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyBackup,
  BACKUP_MANIFEST,
  BACKUP_PAYLOAD,
  backupDirName,
  currentFingerprint,
  readBackupManifest,
  rescueBranchName,
  STAGED_KEEP_REASON,
  unsupportedChanges,
  windowsUnsafeName,
  WorktreeCleanupService,
} from '@paldock/application';
import type { CleanupAction, CleanupRecord, MainSessionRecord } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

let root: string | undefined;
let store: Store | undefined;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' });
const commit = (cwd: string, message: string, ...extra: string[]) => git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', ...extra, '-m', message);
const write = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};
const at = (...parts: string[]) => join(root!, ...parts);

/** 主工作树 snake；.gitignore 忽略 dist/ 和 .env。add(相对路径, 分支或 null=分离 HEAD) 加工作树。 */
async function setup(copyFile?: (from: string, to: string) => void) {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'paldock-p4-clean-safe-')));
  const repo = at('snake');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(join(repo, 'README.md'), '# snake\n');
  write(join(repo, '.gitignore'), 'dist/\n.env\n');
  git(repo, 'add', '-A');
  commit(repo, 'init');
  mkdirSync(at('data'));
  store = await openStore(at('data'));
  const workspaceId = store.tasks.ensureWorkspace('snake', repo).id;
  const session: MainSessionRecord = store.coordinator.createMainSession(workspaceId, '主会话').record;
  const cleanup = new WorktreeCleanupService({ store, dataRoot: at('data'), publish: () => {}, log: () => {}, ...(copyFile ? { copyFile } : {}) });
  const add = (rel: string, branch: string | null) => {
    git(repo, 'worktree', 'add', '-q', ...(branch ? ['-b', branch] : ['--detach']), at(rel), 'main');
    return at(rel);
  };
  const propose = () => cleanup.propose({ workspaceId, sessionId: session.sessionId, runId: null });
  return { repo, cleanup, add, propose, s: store };
}

afterEach(() => {
  store?.close();
  store = undefined;
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  root = undefined;
});

const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
const itemAt = (record: CleanupRecord, path: string) => record.scan.items.find((i) => norm(i.path) === norm(path))!;
const resultAt = (record: CleanupRecord, path: string) => record.results.find((r) => norm(r.path) === norm(path))!;
const registered = (repo: string) =>
  git(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => norm(l.slice('worktree '.length)));
const branchAt = (repo: string, name: string) => git(repo, 'for-each-ref', '--format=%(objectname)', `refs/heads/${name}`).trim();
const decideAll = (cleanup: WorktreeCleanupService, record: CleanupRecord, picks: [string, CleanupAction][]) =>
  cleanup.decide(record.id, record.version, picks.map(([path, action]) => ({ path: itemAt(record, path).path, action })));

/** 清理前的工作树快照：git status --porcelain=v1 -z，以及所有已跟踪和未跟踪（不含被忽略）文件的相对路径 → 逐字节内容。 */
function treeOf(dir: string): { status: string; files: Map<string, string> } {
  const status = git(dir, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
  const files = new Map<string, string>();
  for (const rel of git(dir, 'ls-files', '-z', '-c', '-o', '--exclude-standard').split('\0').filter(Boolean)) {
    const full = join(dir, rel);
    if (existsSync(full) && statSync(full).isFile()) files.set(rel, readFileSync(full).toString('base64'));
  }
  return { status, files: new Map([...files].sort(([x], [y]) => (x < y ? -1 : 1))) };
}

/**
 * 往返校验（Willem 指定的验收口径）：从备份清单里的原 HEAD 新建一个工作树（只在测试的临时仓库里），
 * 按清单把 payload 覆盖回去、执行删除项，再和清理前的快照比：status 一致，文件路径集合和逐字节内容一致。
 */
function roundTrip(repo: string, backupDir: string, before: { status: string; files: Map<string, string> }, label: string) {
  const manifest = readBackupManifest(backupDir);
  expect(manifest.head, label).toMatch(/^[0-9a-f]{40}$/);
  const target = at('restored', `${label}-${Math.random().toString(36).slice(2, 8)}`);
  git(repo, 'worktree', 'add', '-q', '--detach', target, manifest.head!);
  applyBackup(backupDir, target);
  const after = treeOf(target);
  expect([...after.files.keys()], label).toEqual([...before.files.keys()]);
  expect(after.files, label).toEqual(before.files);
  expect(after.status, label).toBe(before.status);
}

const backupOf = (record: CleanupRecord, path: string) =>
  join(at('data'), 'cleanup-backups', record.id, backupDirName(record.scan.items.indexOf(itemAt(record, path)), itemAt(record, path).path));

/** 这台机器能不能建符号链接（Windows 没开开发者模式时不能）。 */
const canSymlink = (() => {
  const d = mkdtempSync(join(tmpdir(), 'paldock-link-'));
  try {
    writeFileSync(join(d, 'a'), 'a');
    symlinkSync(join(d, 'a'), join(d, 'b'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
})();

describe('P4-17 工作树清理·复核后的安全修正', () => {
  it('同名工作树 A/dev、B/dev 同批「备份后删」：各有独立备份目录；往返校验——从原 HEAD 和各自备份重建，和清理前一致', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const a = add('A/dev', 'dev-a');
    const b = add('B/dev', 'dev-b');
    write(join(a, 'src', 'same.js'), 'export const who = "A";\n');
    write(join(a, 'README.md'), '# snake\nA 改的\n');
    write(join(b, 'src', 'same.js'), 'export const who = "B";\n');
    write(join(b, 'README.md'), '# snake\nB 改的\n');
    const before = new Map([a, b].map((p) => [p, treeOf(p)]));

    const record = await propose();
    expect(itemAt(record, a).category).toBe('dirty');
    expect(itemAt(record, b).category).toBe('dirty');
    const done = await decideAll(cleanup, record, [
      [a, 'backup_remove'],
      [b, 'backup_remove'],
    ]);
    expect(resultAt(done, a).state).toBe('done');
    expect(resultAt(done, b).state).toBe('done');
    expect(existsSync(a) || existsSync(b)).toBe(false);
    expect(backupOf(record, a)).not.toBe(backupOf(record, b));
    roundTrip(repo, backupOf(record, a), before.get(a)!, 'A-dev');
    roundTrip(repo, backupOf(record, b), before.get(b)!, 'B-dev');
  });

  it('用户自己有 manifest.json 和 paldock-backup.json：放在 payload/ 里原样保住，清单在同级不覆盖；往返校验一致', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const wt = add('names', 'names');
    write(join(wt, 'manifest.json'), '{ "mine": true, "note": "用户自己的清单" }\n');
    write(join(wt, 'paldock-backup.json'), '{ "mine": "也是用户的" }\n');
    write(join(wt, 'payload', 'x.txt'), '用户自己的 payload 目录\n');
    write(join(wt, 'README.md'), '# snake\n改了\n');
    const before = treeOf(wt);
    const record = await propose();
    const done = await decideAll(cleanup, record, [[wt, 'backup_remove']]);
    expect(resultAt(done, wt).state).toBe('done');
    const dir = backupOf(record, wt);
    expect(readFileSync(join(dir, BACKUP_PAYLOAD, 'manifest.json'), 'utf8')).toBe('{ "mine": true, "note": "用户自己的清单" }\n');
    expect(readFileSync(join(dir, BACKUP_PAYLOAD, 'paldock-backup.json'), 'utf8')).toBe('{ "mine": "也是用户的" }\n');
    expect(readBackupManifest(dir).version).toBe(1);
    expect(readdirSync(dir).sort()).toEqual([BACKUP_MANIFEST, BACKUP_PAYLOAD].sort());
    roundTrip(repo, dir, before, 'names');
  });

  it('只删除文件、删除与修改与新增并存：清单逐项记 added / modified / deleted，只有删除也照常备份；往返校验一致（删掉的不会重新出现）', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const only = add('only-delete', 'only-delete');
    rmSync(join(only, 'README.md'));
    const mixed = add('mixed', 'mixed');
    rmSync(join(mixed, '.gitignore'));
    write(join(mixed, 'README.md'), '# snake\n改了\n');
    write(join(mixed, 'src', 'new.js'), 'export const fresh = 1;\n');
    const before = new Map([only, mixed].map((p) => [p, treeOf(p)]));
    const record = await propose();
    expect(itemAt(record, only).category).toBe('dirty');
    const done = await decideAll(cleanup, record, [
      [only, 'backup_remove'],
      [mixed, 'backup_remove'],
    ]);
    expect(resultAt(done, only).state).toBe('done');
    expect(resultAt(done, mixed).state).toBe('done');
    expect(readBackupManifest(backupOf(record, only)).entries).toEqual([{ path: 'README.md', state: 'deleted' }]);
    const entries = readBackupManifest(backupOf(record, mixed)).entries.map((e) => `${e.path}:${e.state}`).sort();
    expect(entries).toEqual(['.gitignore:deleted', 'README.md:modified', 'src/new.js:added']);
    roundTrip(repo, backupOf(record, only), before.get(only)!, 'only-delete');
    roundTrip(repo, backupOf(record, mixed), before.get(mixed)!, 'mixed');
  });

  it('备份失败保住原目录：复制第二个文件时出错，原工作树和清理前一致、登记和分支都在，结果写「备份未完成，已保留」', async () => {
    let copies = 0;
    const { repo, cleanup, add, propose } = await setup((from, to) => {
      copies += 1;
      if (copies === 2) throw new Error('模拟磁盘写满');
      writeFileSync(to, readFileSync(from));
    });
    const wt = add('half', 'half');
    write(join(wt, 'a.js'), 'export const a = 1;\n');
    write(join(wt, 'b.js'), 'export const b = 2;\n');
    const before = treeOf(wt);
    const record = await propose();
    const done = await decideAll(cleanup, record, [[wt, 'backup_remove']]);
    expect(resultAt(done, wt).state).toBe('skipped');
    expect(resultAt(done, wt).note).toMatch(/^备份未完成，已保留（.*模拟磁盘写满.*）$/);
    expect(treeOf(wt)).toEqual(before);
    expect(registered(repo)).toContain(norm(wt));
    expect(branchAt(repo, 'half')).not.toBe('');
  });

  it('白名单外的状态一律保留（真实仓库）：未合并冲突、重命名、子模块改动、嵌套仓库目录、符号链接；直接传「备份后删」也保留', async () => {
    const { repo, cleanup, add, propose } = await setup();
    // 未合并冲突：两边都改 README.md
    const conflict = add('conflict', 'conflict');
    write(join(conflict, 'README.md'), '# snake\n分支这边\n');
    git(conflict, 'add', '-A');
    commit(conflict, 'ours');
    write(join(repo, 'README.md'), '# snake\nmain 那边\n');
    git(repo, 'add', '-A');
    commit(repo, 'theirs');
    try {
      git(conflict, '-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', 'main');
    } catch {
      // 冲突：merge 返回非零是预期的
    }
    // 重命名（git mv）
    const renamed = add('renamed', 'renamed');
    git(renamed, 'mv', 'README.md', 'README2.md');
    // 子模块改动：子模块里的已跟踪文件改了
    const lib = at('lib-src');
    mkdirSync(lib);
    git(lib, 'init', '-q', '-b', 'main');
    write(join(lib, 'lib.txt'), 'v1\n');
    git(lib, 'add', '-A');
    commit(lib, 'lib');
    const withSub = add('with-sub', 'with-sub');
    git(withSub, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib');
    commit(withSub, 'add lib');
    write(join(withSub, 'lib', 'lib.txt'), 'v2\n');
    // 嵌套的仓库目录（未跟踪）
    const nested = add('nested', 'nested');
    git(join(nested), 'init', '-q', 'inner');
    write(join(nested, 'inner', 'x.txt'), 'x\n');
    // 符号链接（机器支持时）
    const linked = canSymlink ? add('linked', 'linked') : null;
    if (linked) symlinkSync(join(linked, 'README.md'), join(linked, 'link.md'));

    const record = await propose();
    const expectKeep = (wt: string, reason: RegExp) => {
      const item = itemAt(record, wt);
      expect(item.category, wt).toBe('keep');
      expect(item.reasons[0], wt).toMatch(/^有 \d+ 处改动的状态本版备份不支持（/);
      expect(item.reasons[0], wt).toMatch(reason);
    };
    expectKeep(conflict, /README\.md：未合并的冲突/);
    expectKeep(renamed, /重命名或复制/);
    expectKeep(withSub, /lib：(子模块改动|不是普通文件)/);
    expectKeep(nested, /inner\/：不是普通文件/);
    if (linked) expectKeep(linked, /link\.md：符号链接/);

    const all = [conflict, renamed, withSub, nested, ...(linked ? [linked] : [])];
    const before = new Map(all.map((wt) => [wt, treeOf(wt)]));
    const done = await decideAll(cleanup, record, all.map((wt) => [wt, 'backup_remove'] as [string, CleanupAction]));
    for (const wt of all) {
      expect(resultAt(done, wt).state, wt).toBe('kept');
      expect(treeOf(wt), wt).toEqual(before.get(wt));
    }
  });

  it('白名单外的状态（构造输入）：类型变化、权限变化、子模块、符号链接、不是普通文件、无法读取、未合并、重命名都识别出来；白名单内的不报', () => {
    const status = ['UU conflict.txt', 'AA both.txt', ' T typed', 'R  new.txt', 'old.txt', ' M exec.sh', ' M sub', ' M plain.txt', '?? added.txt', ' D gone.txt', ''].join('\0');
    const raw = [':100644 100755 aaa bbb M', 'exec.sh', ':160000 160000 ccc ddd M', 'sub', ':100644 100644 eee fff M', 'plain.txt', ':100644 120000 ggg hhh T', 'typed', ''].join('\0');
    const contents = new Map<string, string | null>([
      ['plain.txt', 'f'.repeat(64)],
      ['added.txt', 'e'.repeat(64)],
      ['gone.txt', null],
      ['link.md', 'link:README.md'],
      ['dir/', 'not-a-file'],
      ['locked.bin', 'unreadable'],
    ]);
    const found = Object.fromEntries(unsupportedChanges(status, raw, contents).map((u) => [u.path, u.reason]));
    expect(found).toEqual({
      'conflict.txt': '未合并的冲突',
      'both.txt': '未合并的冲突',
      typed: '类型变化（例如文件和符号链接互换）',
      'new.txt': '重命名或复制',
      'exec.sh': '权限变化（100644 → 100755，例如可执行位）',
      sub: '子模块改动',
      'link.md': '符号链接',
      'dir/': '不是普通文件（目录或嵌套的仓库）',
      'locked.bin': '无法读取',
    });
  });

  it('暂存改动一律保留：盘点时有（先暂存 A 再改成 B）归入保留、绕过界面直接传「备份后删」也保留；预览后才 git add 的，宿主执行前强制保留', async () => {
    const { cleanup, add, propose } = await setup();
    const early = add('staged-early', 'staged-early');
    write(join(early, 'README.md'), '# snake\n版本 A\n');
    git(early, 'add', 'README.md');
    write(join(early, 'README.md'), '# snake\n版本 B\n');
    const late = add('staged-late', 'staged-late');
    write(join(late, 'README.md'), '# snake\n还没暂存\n');

    const record = await propose();
    expect(itemAt(record, early).category).toBe('keep');
    expect(itemAt(record, early).reasons[0]).toBe(`${STAGED_KEEP_REASON}（README.md），保留整个工作目录`);
    expect(itemAt(record, late).category).toBe('dirty');
    // 绕过界面直接调用清理服务，两项都传「备份后删」：
    // 盘点时就有暂存改动的那项按保留执行；预览后才 git add 的，宿主执行前查暂存区，也强制保留
    git(late, 'add', 'README.md');
    const done = await decideAll(cleanup, record, [
      [early, 'backup_remove'],
      [late, 'backup_remove'],
    ]);
    expect(resultAt(done, early)).toMatchObject({ action: 'keep', state: 'kept', note: `${STAGED_KEEP_REASON}（README.md），保留整个工作目录` });
    expect(resultAt(done, late)).toMatchObject({ state: 'kept', note: `${STAGED_KEEP_REASON}（README.md），已保留` });
    for (const wt of [early, late]) expect(existsSync(join(wt, 'README.md')), wt).toBe(true);
    expect(git(early, 'diff', '--cached')).toContain('版本 A');
    expect(readFileSync(join(early, 'README.md'), 'utf8')).toBe('# snake\n版本 B\n');
  });

  it('指纹：预览后再改同一个已修改文件、切到同一提交的另一分支、被忽略文件的内容变了，都跳过并写明原因', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const again = add('edit-again', 'edit-again');
    write(join(again, 'README.md'), '# snake\n第一次改\n');
    const swap = add('swap', 'swap-a');
    git(repo, 'branch', 'swap-b', 'swap-a');
    const built = add('built', 'built');
    write(join(built, 'dist', 'app.js'), 'console.log(1);\n');

    const record = await propose();
    expect(itemAt(record, swap).category).toBe('clean');
    expect(itemAt(record, built).category).toBe('clean');
    write(join(again, 'README.md'), '# snake\n第二次改\n'); // 状态还是 M，只是内容变了
    git(swap, 'switch', '-q', 'swap-b'); // 同一个提交，HEAD 的 SHA 没变
    write(join(built, 'dist', 'app.js'), 'console.log(22);\n'); // 被忽略的构建产物内容变了

    const done = await decideAll(cleanup, record, [[again, 'backup_remove']]);
    expect(resultAt(done, again)).toMatchObject({ state: 'skipped', note: '确认后又改了 README.md 的内容，为保护你的改动已跳过，可以重新扫描' });
    expect(resultAt(done, swap)).toMatchObject({ state: 'skipped', note: '确认后检出的分支变了（swap-a → swap-b），为保护你的改动已跳过，可以重新扫描' });
    expect(resultAt(done, built)).toMatchObject({ state: 'skipped', note: '确认后被忽略的文件有变化，为保护你的改动已跳过，可以重新扫描' });
    expect(readFileSync(join(again, 'README.md'), 'utf8')).toBe('# snake\n第二次改\n');
    for (const wt of [again, swap, built]) expect(existsSync(wt), wt).toBe(true);
    expect(branchAt(repo, 'swap-a')).not.toBe('');
    expect(branchAt(repo, 'swap-b')).not.toBe('');
  });

  it('指纹：改暂存内容会变；被忽略的 .env 只改内容（大小、修改时间都不变）也会变；结果里不出现配置值', async () => {
    const { add } = await setup();
    const wt = add('fp', 'fp');
    write(join(wt, 'README.md'), '# snake\n改了\n');
    const before = await currentFingerprint(wt, 'fp');
    git(wt, 'add', 'README.md');
    const staged = await currentFingerprint(wt, 'fp');
    expect(staged).not.toBe(before);

    // 虚构的配置值，长度相同
    write(join(wt, '.env'), 'FAKE_TOKEN=aaaa1111\n');
    const { mtime, atime } = statSync(join(wt, '.env'));
    const withEnv = await currentFingerprint(wt, 'fp');
    write(join(wt, '.env'), 'FAKE_TOKEN=bbbb2222\n');
    utimesSync(join(wt, '.env'), atime, mtime);
    expect(await currentFingerprint(wt, 'fp')).not.toBe(withEnv);
  });

  it('分离 HEAD 上的独有提交：默认保留；选「只删工作树」先建恢复分支并核实再删；恢复分支名被占用（指向别处）就跳过', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const shas = new Map<string, string>();
    for (const name of ['det-keep', 'det-go', 'det-taken']) {
      const wt = add(name, null);
      write(join(wt, `${name}.js`), `export const n = '${name}';\n`);
      git(wt, 'add', '-A');
      commit(wt, name);
      shas.set(name, git(wt, 'rev-parse', 'HEAD').trim());
    }
    const record = await propose();
    for (const name of ['det-keep', 'det-go', 'det-taken']) {
      const item = itemAt(record, at(name));
      expect(item, name).toMatchObject({ category: 'commits', branch: null, uniqueCommits: 1 });
      expect(item.reasons[0], name).toMatch(/没有分支指向它们：默认保留；选「只删工作目录」会先建恢复分支/);
    }
    // 恢复分支名先被占了，指向 main
    git(repo, 'branch', rescueBranchName(at('det-taken'), shas.get('det-taken')!), 'main');

    const done = await decideAll(cleanup, record, [
      [at('det-go'), 'remove_keep_branch'],
      [at('det-taken'), 'remove_keep_branch'],
    ]);
    // 默认保留
    expect(resultAt(done, at('det-keep')).state).toBe('kept');
    expect(existsSync(at('det-keep'))).toBe(true);
    expect(branchAt(repo, rescueBranchName(at('det-keep'), shas.get('det-keep')!))).toBe('');
    // 选了清理：恢复分支指向那个提交，工作树删了
    const rescue = rescueBranchName(at('det-go'), shas.get('det-go')!);
    expect(rescue).toBe(`paldock/rescue/det-go-${shas.get('det-go')!.slice(0, 7)}`);
    expect(resultAt(done, at('det-go'))).toMatchObject({ state: 'done', note: `删了工作目录，独有提交留在恢复分支 ${rescue}` });
    expect(branchAt(repo, rescue)).toBe(shas.get('det-go'));
    expect(existsSync(at('det-go'))).toBe(false);
    // 恢复分支建不成：跳过，工作树和提交都在
    expect(resultAt(done, at('det-taken')).state).toBe('skipped');
    expect(resultAt(done, at('det-taken')).note).toMatch(/^恢复分支没建成（.*已经存在，指向别的提交.*），已保留工作目录$/);
    expect(existsSync(at('det-taken'))).toBe(true);
  });

  it('单项清理不跑仓库级 prune：两个目录都不在了，只勾一个，另一个的（失效）登记还在', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const gone1 = add('gone-1', 'gone-1');
    const gone2 = add('gone-2', 'gone-2');
    rmSync(gone1, { recursive: true, force: true });
    rmSync(gone2, { recursive: true, force: true });
    const record = await propose();
    expect(itemAt(record, gone1).missing).toBe(true);
    expect(itemAt(record, gone2).missing).toBe(true);
    const done = await decideAll(cleanup, record, [
      [gone1, 'remove'],
      [gone2, 'keep'],
    ]);
    expect(resultAt(done, gone1)).toMatchObject({ state: 'done', note: '目录已经不在了，注销了 git 里这一条登记' });
    expect(resultAt(done, gone2).state).toBe('kept');
    expect(registered(repo)).not.toContain(norm(gone1));
    expect(registered(repo)).toContain(norm(gone2));
  });

  it('文件名结尾带点或空格：只在 Windows 上算不安全，. 和 .. 不算', () => {
    expect(windowsUnsafeName('notes.', 'win32')).toBe(true);
    expect(windowsUnsafeName('dist/cache ', 'win32')).toBe(true);
    expect(windowsUnsafeName('dir./x.js', 'win32')).toBe(true);
    expect(windowsUnsafeName('./a/../b.txt', 'win32')).toBe(false);
    expect(windowsUnsafeName('.env', 'win32')).toBe(false);
    expect(windowsUnsafeName('notes.', 'linux')).toBe(false);
  });

  it.runIf(process.platform === 'win32')(
    'Windows 上结尾带点或空格的文件名（未跟踪 / 被忽略 / 预览后才出现）：这个工作树归入保留并写原因，其他工作树照常盘点，整次盘点不报错',
    async () => {
      const { cleanup, add, propose } = await setup();
      // 普通 API 建不出这种名字，用 \\?\ 前缀绕过 Win32 路径规整
      const raw = (path: string, text: string) => writeFileSync(`\\\\?\\${path}`, text);
      const dot = add('dot-untracked', 'dot-untracked');
      raw(join(dot, 'notes.'), '结尾带点\n');
      const space = add('space-ignored', 'space-ignored');
      mkdirSync(join(space, 'dist'));
      raw(join(space, 'dist', 'cache '), '结尾带空格\n');
      const late = add('late-dot', 'late-dot');
      const normal = add('normal', 'normal');
      write(join(normal, 'src', 'ok.js'), 'export const ok = 1;\n');

      const record = await propose();
      expect(itemAt(record, dot)).toMatchObject({ category: 'keep', reasons: ['含 Windows 无法安全读取的文件名（notes.），保留整个工作目录'] });
      expect(itemAt(record, space)).toMatchObject({ category: 'keep', reasons: ['含 Windows 无法安全读取的文件名（dist/cache ），保留整个工作目录'] });
      expect(itemAt(record, late).category).toBe('clean');
      expect(itemAt(record, normal).category).toBe('dirty');

      // 预览后才出现：执行前查到，保留
      raw(join(late, 'late.'), '预览后才出现\n');
      const done = await decideAll(cleanup, record, [
        [dot, 'backup_remove'],
        [space, 'remove'],
        [late, 'remove'],
        [normal, 'keep'],
      ]);
      expect(resultAt(done, dot).state).toBe('kept');
      expect(resultAt(done, space).state).toBe('kept');
      expect(resultAt(done, late)).toMatchObject({ state: 'kept', note: '有 1 处改动的状态本版备份不支持（late.：Windows 无法安全读取的文件名（结尾带点或空格）），已保留' });
      for (const wt of [dot, space, late]) expect(existsSync(wt), wt).toBe(true);
      expect(readdirSync(dot)).toContain('notes.');
      expect(readdirSync(join(space, 'dist'))).toContain('cache ');
    },
  );

  it('引用变化 a）分离 HEAD 预览时靠临时分支保住，确认前删掉临时分支：执行时重新核实引用，跳过并要求重新预览', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const wt = add('det-tmp', null);
    write(join(wt, 'x.js'), 'x\n');
    git(wt, 'add', '-A');
    commit(wt, 'only here');
    const sha = git(wt, 'rev-parse', 'HEAD').trim();
    git(repo, 'branch', 'tmp', sha);
    const record = await propose();
    expect(itemAt(record, wt)).toMatchObject({ category: 'clean', uniqueCommits: 0 });
    git(repo, 'branch', '-D', 'tmp');
    const done = await decideAll(cleanup, record, [[wt, 'remove']]);
    expect(resultAt(done, wt)).toMatchObject({ state: 'skipped' });
    expect(resultAt(done, wt).note).toBe('预览后能保住这些提交的引用变了（预览时有 0 个提交别处到达不了，现在 1 个），已保留，请重新预览');
    expect(existsSync(wt)).toBe(true);
    expect(registered(repo)).toContain(norm(wt));
  });

  it('引用变化 b）可直接删的分支，提交只在另一个分支上，确认前删掉那个分支：不删工作树也不删分支，写明原因', async () => {
    const { repo, cleanup, add, propose } = await setup();
    git(repo, 'branch', 'other', 'main');
    const holder = add('holder', 'other-wt');
    git(holder, 'switch', '-q', 'other');
    git(holder, 'branch', '-D', 'other-wt');
    write(join(holder, 'y.js'), 'y\n');
    git(holder, 'add', '-A');
    commit(holder, 'on other');
    git(holder, 'switch', '-q', '--detach');
    const feat = join(root!, 'feat');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat', feat, 'other');
    const record = await propose();
    expect(itemAt(record, feat)).toMatchObject({ category: 'clean', uniqueCommits: 0 });
    git(repo, 'branch', '-D', 'other');
    const done = await decideAll(cleanup, record, [
      [feat, 'remove'],
      [holder, 'keep'],
    ]);
    expect(resultAt(done, feat)).toMatchObject({ state: 'skipped' });
    expect(resultAt(done, feat).note).toMatch(/^预览后能保住这些提交的引用变了（预览时有 0 个提交别处到达不了，现在 1 个），已保留，请重新预览$/);
    expect(existsSync(feat)).toBe(true);
    expect(branchAt(repo, 'feat')).not.toBe('');
  });

  it('引用变化 c）目录已经不在、只剩登记的分离 HEAD，预览时靠临时分支保住，确认前删掉：不注销登记', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const wt = add('det-gone', null);
    write(join(wt, 'z.js'), 'z\n');
    git(wt, 'add', '-A');
    commit(wt, 'only here');
    git(repo, 'branch', 'tmp2', git(wt, 'rev-parse', 'HEAD').trim());
    rmSync(wt, { recursive: true, force: true });
    const record = await propose();
    expect(itemAt(record, wt)).toMatchObject({ category: 'clean', missing: true, uniqueCommits: 0 });
    git(repo, 'branch', '-D', 'tmp2');
    const done = await decideAll(cleanup, record, [[wt, 'remove']]);
    expect(resultAt(done, wt)).toMatchObject({ state: 'skipped' });
    expect(resultAt(done, wt).note).toMatch(/^预览后能保住这些提交的引用变了/);
    expect(registered(repo)).toContain(norm(wt));
  });

  it('恢复中途失败：清单最后一项缺失或损坏时，整份拒绝，目标目录逐字节保持原样（删除项也没执行）', async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'paldock-p4-clean-safe-')));
    const make = (name: string, last: 'missing' | 'corrupt') => {
      const dir = at(name, 'backup');
      write(join(dir, BACKUP_PAYLOAD, 'a.txt'), 'A\n');
      write(join(dir, BACKUP_PAYLOAD, 'b.txt'), last === 'corrupt' ? '被改坏了\n' : '');
      if (last === 'missing') rmSync(join(dir, BACKUP_PAYLOAD, 'b.txt'));
      const sha = (text: string) => createHash('sha256').update(text).digest('hex');
      writeFileSync(
        join(dir, BACKUP_MANIFEST),
        JSON.stringify({
          version: 1,
          worktree: 'x',
          branch: 'x',
          head: 'x',
          entries: [
            { path: 'old.txt', state: 'deleted' },
            { path: 'a.txt', state: 'added', sha256: sha('A\n') },
            { path: 'b.txt', state: 'modified', sha256: sha('B\n') },
          ],
        }),
      );
      const target = at(name, 'target');
      write(join(target, 'old.txt'), '要删的旧文件\n');
      write(join(target, 'b.txt'), '原来的 b\n');
      return { dir, target };
    };
    for (const last of ['missing', 'corrupt'] as const) {
      const { dir, target } = make(last, last);
      const before = Object.fromEntries(readdirSync(target).map((n) => [n, readFileSync(join(target, n)).toString('base64')]));
      expect(() => applyBackup(dir, target), last).toThrow(/b\.txt 缺失或和清单记的哈希对不上/);
      expect(Object.fromEntries(readdirSync(target).map((n) => [n, readFileSync(join(target, n)).toString('base64')])), last).toEqual(before);
    }
  });
});
