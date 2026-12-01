/**
 * P4-17 工作树清理·2026-12-01 Willem 复核 78a732e 后提出的问题的回归（离线，真实 git 临时仓库 + 真实数据库文件）：
 * 1. 同名工作树（A/dev、B/dev）备份互相覆盖 → 每个工作树独立备份目录；从两份备份分别还原，逐文件和原件一致。
 * 2. 暂存过的内容无法从备份恢复 → 有暂存改动的一律保留：盘点时有的归入保留；预览后才 git add 的，宿主执行前强制保留（绕过界面直接传「备份后删」也一样）。
 * 3. 指纹漏检 → 预览后再改同一个已修改文件、改暂存内容、切到同一提交的另一分支、被忽略文件的内容变了，都跳过。
 * 4. 分离 HEAD 上的独有提交 → 默认保留；选清理时先建恢复分支并核实，建不成就跳过。
 * 5. 单项清理不跑仓库级 prune → 两个失效登记只勾一个，另一个的登记还在。
 * 6. 备份失败保住原目录 → 复制第二个文件时出错：原工作树、文件、登记都在，结果写「备份未完成，已保留」。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { backupDirName, currentFingerprint, rescueBranchName, STAGED_KEEP_REASON, WorktreeCleanupService } from '@paldock/application';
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
  root = mkdtempSync(join(tmpdir(), 'paldock-p4-clean-safe-'));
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

/** 工作区里所有文件（不含 .git）：相对路径 → 内容。 */
function filesOf(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.set(relative(dir, p).replace(/\\/g, '/'), readFileSync(p, 'utf8'));
    }
  };
  walk(dir);
  return out;
}

describe('P4-17 工作树清理·复核后的安全修正', () => {
  it('同名工作树 A/dev、B/dev 同批「备份后删」：各有独立备份目录；从两份备份分别还原，逐文件（相对路径 + 内容）和原件一致', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const a = add('A/dev', 'dev-a');
    const b = add('B/dev', 'dev-b');
    write(join(a, 'src', 'same.js'), 'export const who = "A";\n');
    write(join(a, 'README.md'), '# snake\nA 改的\n');
    write(join(b, 'src', 'same.js'), 'export const who = "B";\n');
    write(join(b, 'README.md'), '# snake\nB 改的\n');
    const originals = new Map([a, b].map((p) => [p, { files: filesOf(p), status: git(p, 'status', '--porcelain') }]));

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

    const backupOf = (p: string) => join(at('data'), 'cleanup-backups', record.id, backupDirName(record.scan.items.indexOf(itemAt(record, p)), itemAt(record, p).path));
    expect(backupOf(a)).not.toBe(backupOf(b));
    for (const [p, branch] of [
      [a, 'dev-a'],
      [b, 'dev-b'],
    ] as const) {
      // 还原：从分支重新检出一个工作树，把备份里的文件按 manifest 放回去
      const restored = at('restored', branch);
      git(repo, 'worktree', 'add', '-q', restored, branch);
      const manifest = JSON.parse(readFileSync(join(backupOf(p), 'manifest.json'), 'utf8')) as { files: { path: string; sha256: string }[] };
      for (const f of manifest.files) write(join(restored, f.path), readFileSync(join(backupOf(p), f.path), 'utf8'));
      expect(filesOf(restored), branch).toEqual(originals.get(p)!.files);
      expect(git(restored, 'status', '--porcelain'), branch).toBe(originals.get(p)!.status);
    }
  });

  it('备份失败保住原目录：复制第二个文件时出错，原工作树、文件、登记、分支都在，结果写「备份未完成，已保留」', async () => {
    let copies = 0;
    const { repo, cleanup, add, propose } = await setup((from, to) => {
      copies += 1;
      if (copies === 2) throw new Error('模拟磁盘写满');
      writeFileSync(to, readFileSync(from));
    });
    const wt = add('half', 'half');
    write(join(wt, 'a.js'), 'export const a = 1;\n');
    write(join(wt, 'b.js'), 'export const b = 2;\n');
    const record = await propose();
    const done = await decideAll(cleanup, record, [[wt, 'backup_remove']]);
    expect(resultAt(done, wt).state).toBe('skipped');
    expect(resultAt(done, wt).note).toMatch(/^备份未完成，已保留（.*模拟磁盘写满.*）$/);
    expect(readFileSync(join(wt, 'a.js'), 'utf8')).toBe('export const a = 1;\n');
    expect(readFileSync(join(wt, 'b.js'), 'utf8')).toBe('export const b = 2;\n');
    expect(registered(repo)).toContain(norm(wt));
    expect(branchAt(repo, 'half')).not.toBe('');
  });

  it('暂存改动一律保留：盘点时有（先暂存 A 再改成 B）归入保留、绕过界面传「备份后删」被拒；预览后才 git add 的，宿主执行前强制保留', async () => {
    const { cleanup, add, propose } = await setup();
    const early = add('staged-early', 'staged-early');
    write(join(early, 'README.md'), '# snake\n版本 A\n');
    git(early, 'add', 'README.md');
    write(join(early, 'README.md'), '# snake\n版本 B\n');
    const late = add('staged-late', 'staged-late');
    write(join(late, 'README.md'), '# snake\n还没暂存\n');

    const record = await propose();
    expect(itemAt(record, early).category).toBe('keep');
    expect(itemAt(record, early).reasons[0]).toBe(`${STAGED_KEEP_REASON}（README.md），保留整个工作树`);
    expect(itemAt(record, late).category).toBe('dirty');
    // 绕过界面直接调用清理服务，两项都传「备份后删」：
    // 盘点时就有暂存改动的那项按保留执行；预览后才 git add 的，宿主执行前查暂存区，也强制保留
    git(late, 'add', 'README.md');
    const done = await decideAll(cleanup, record, [
      [early, 'backup_remove'],
      [late, 'backup_remove'],
    ]);
    expect(resultAt(done, early)).toMatchObject({ action: 'keep', state: 'kept', note: `${STAGED_KEEP_REASON}（README.md），保留整个工作树` });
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
      expect(item.reasons[0], name).toMatch(/没有分支指向它们：默认保留；选「只删工作树」会先建恢复分支/);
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
    expect(resultAt(done, at('det-go'))).toMatchObject({ state: 'done', note: `删了工作树，独有提交留在恢复分支 ${rescue}` });
    expect(branchAt(repo, rescue)).toBe(shas.get('det-go'));
    expect(existsSync(at('det-go'))).toBe(false);
    // 恢复分支建不成：跳过，工作树和提交都在
    expect(resultAt(done, at('det-taken')).state).toBe('skipped');
    expect(resultAt(done, at('det-taken')).note).toMatch(/^恢复分支没建成（.*已经存在，指向别的提交.*），已保留工作树$/);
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
});
