/**
 * P4-17 工作树清理·「能恢复到清理前」的放行条件（2026-12-01 Willem 指定）。离线，真实 git 临时仓库 + 真实数据库文件。
 * 基线独立采集（不经过被测的清单代码）：git status --porcelain=v1 -z，加上直接遍历文件系统得到的全部文件（不含 .git）的相对路径和逐字节内容。
 * 往返：从清单里的原 HEAD 新建一个工作树（只在测试的临时仓库里），用 applyBackup 按清单放回 payload、执行删除项，再和基线比。
 * 1. 固定随机种子的状态组合生成器：白名单内的状态（未跟踪新增、已跟踪修改、已跟踪删除，含各种内容和文件名）逐个往返一致；
 *    白名单外的状态（暂存、重命名、嵌套仓库、符号链接、未合并冲突）断言被保留、原样不动。
 * 2. 运行时并发：复制中途、备份核对完之后、改名到隔离区之后，另一个进程改了工作树 → 保留并提示重新预览，原目录和登记都在。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { applyBackup, backupDirName, readBackupManifest, WorktreeCleanupService } from '@paldock/application';
import type { CleanupAction, CleanupRecord, MainSessionRecord } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

let root: string | undefined;
let store: Store | undefined;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' });
const commit = (cwd: string, message: string) => git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
const put = (path: string, data: string | Buffer) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, data);
};
const at = (...parts: string[]) => join(root!, ...parts);
const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();

/** 主仓库里已跟踪的文件（各种内容：空文件、CRLF、二进制、中文名、带空格、深目录）。 */
const TRACKED: Record<string, string | Buffer> = {
  'README.md': '# snake\n',
  'src/a.js': 'export const a = 1;\n',
  'src/b.js': 'export const b = 2;\r\nexport const c = 3;\r\n',
  'src/deep/one/two/c.txt': 'deep\n',
  'docs/说明 文档.md': '中文和空格\n',
  'empty.txt': '',
  'bin/blob.bin': Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]),
};

async function setup(hooks: { copyFile?: (from: string, to: string) => void; onStage?: (stage: 'backed-up' | 'quarantined', path: string) => void } = {}) {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'paldock-p4-clean-rt-')));
  const repo = at('snake');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  // 不让 autocrlf 改内容：往返比的是逐字节
  git(repo, 'config', 'core.autocrlf', 'false');
  put(join(repo, '.gitattributes'), '* -text\n');
  for (const [rel, data] of Object.entries(TRACKED)) put(join(repo, rel), data);
  git(repo, 'add', '-A');
  commit(repo, 'init');
  mkdirSync(at('data'));
  store = await openStore(at('data'));
  const workspaceId = store.tasks.ensureWorkspace('snake', repo).id;
  const session: MainSessionRecord = store.coordinator.createMainSession(workspaceId, '主会话').record;
  const cleanup = new WorktreeCleanupService({ store, dataRoot: at('data'), publish: () => {}, log: () => {}, ...hooks });
  const add = (name: string) => {
    git(repo, 'worktree', 'add', '-q', '-b', name, at(name), 'main');
    return at(name);
  };
  const propose = () => cleanup.propose({ workspaceId, sessionId: session.sessionId, runId: null });
  return { repo, cleanup, add, propose, session };
}

afterEach(() => {
  store?.close();
  store = undefined;
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  root = undefined;
});

/** 独立基线：git status 加上直接遍历文件系统（不含 .git）的全部文件内容（base64）。 */
function baseline(dir: string): { status: string; files: Record<string, string> } {
  const files: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const p = join(d, e.name);
      if (e.isSymbolicLink()) files[relative(dir, p).replace(/\\/g, '/')] = `link:${readlinkSync(p)}`;
      else if (e.isDirectory()) walk(p);
      else files[relative(dir, p).replace(/\\/g, '/')] = readFileSync(p).toString('base64');
    }
  };
  walk(dir);
  return { status: git(dir, 'status', '--porcelain=v1', '-z', '--untracked-files=all'), files: Object.fromEntries(Object.entries(files).sort(([x], [y]) => (x < y ? -1 : 1))) };
}

const itemAt = (record: CleanupRecord, path: string) => record.scan.items.find((i) => norm(i.path) === norm(path))!;
const resultAt = (record: CleanupRecord, path: string) => record.results.find((r) => norm(r.path) === norm(path))!;
const backupOf = (record: CleanupRecord, path: string) =>
  join(at('data'), 'cleanup-backups', record.id, backupDirName(record.scan.items.indexOf(itemAt(record, path)), itemAt(record, path).path));
const registered = (repo: string) =>
  git(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => norm(l.slice('worktree '.length)));

/** 往返：从清单的 HEAD 新建工作树 + 最终备份，和基线比。 */
function roundTrip(repo: string, backupDir: string, before: ReturnType<typeof baseline>, label: string) {
  const head = readBackupManifest(backupDir).head!;
  const target = at('restored', label);
  git(repo, 'worktree', 'add', '-q', '--detach', target, head);
  applyBackup(backupDir, target);
  const after = baseline(target);
  expect(Object.keys(after.files), label).toEqual(Object.keys(before.files));
  expect(after.files, label).toEqual(before.files);
  expect(after.status, label).toBe(before.status);
}

/** 固定种子的伪随机（mulberry32）：失败时用同一个种子能复现。 */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEED = 20261201;
const NAMES = ['新文件.txt', 'with space.md', 'x.js', 'manifest.json', 'paldock-backup.json', 'payload/inner.txt', 'deep/a/b/c/d.txt', '.hidden', 'UPPER.TXT', 'n.bin'];

/** 白名单内的一组随机改动：修改（各种内容）、删除、未跟踪新增。返回写了什么（便于复现时看）。 */
function mutate(dir: string, rand: () => number): string[] {
  const done: string[] = [];
  const pick = <T,>(list: readonly T[]) => list[Math.floor(rand() * list.length)]!;
  const content = (): string | Buffer => {
    const k = Math.floor(rand() * 5);
    if (k === 0) return '';
    if (k === 1) return Buffer.from(Array.from({ length: 1 + Math.floor(rand() * 64) }, () => Math.floor(rand() * 256)));
    if (k === 2) return `crlf ${rand()}\r\nline2\r\n`;
    if (k === 3) return `中文 ${rand()}\n`;
    return `x${rand()}`.repeat(1 + Math.floor(rand() * 200));
  };
  const tracked = Object.keys(TRACKED);
  const ops = 1 + Math.floor(rand() * 5);
  for (let i = 0; i < ops; i++) {
    const kind = Math.floor(rand() * 3);
    if (kind === 0) {
      const rel = pick(tracked);
      if (!existsSync(join(dir, rel))) continue;
      put(join(dir, rel), content());
      done.push(`modify ${rel}`);
    } else if (kind === 1) {
      const rel = pick(tracked);
      if (!existsSync(join(dir, rel))) continue;
      rmSync(join(dir, rel));
      done.push(`delete ${rel}`);
    } else {
      const rel = `new/${pick(NAMES)}`;
      put(join(dir, rel), content());
      done.push(`add ${rel}`);
    }
  }
  return done;
}

describe('P4-17 工作树清理·往返校验（能恢复到清理前）', () => {
  it(`白名单内状态组合生成器（种子 ${SEED}，12 个工作树）：「备份后删」后从原 HEAD + 备份重建，和独立基线逐字节一致`, async () => {
    const { repo, cleanup, add, propose } = await setup();
    const rand = rng(SEED);
    const cases: { path: string; ops: string[]; before: ReturnType<typeof baseline> }[] = [];
    for (let i = 0; i < 12; i++) {
      const wt = add(`gen-${i}`);
      let ops = mutate(wt, rand);
      if (git(wt, 'status', '--porcelain').trim() === '') {
        put(join(wt, 'new', `fallback-${i}.txt`), `${i}\n`);
        ops = [...ops, `add new/fallback-${i}.txt`];
      }
      cases.push({ path: wt, ops, before: baseline(wt) });
    }
    const record = await propose();
    for (const c of cases) expect(itemAt(record, c.path).category, `${c.path} ${c.ops.join('; ')}`).toBe('dirty');
    const done = await cleanup.decide(
      record.id,
      record.version,
      cases.map((c) => ({ path: itemAt(record, c.path).path, action: 'backup_remove' as CleanupAction })),
    );
    for (const [i, c] of cases.entries()) {
      const label = `gen-${i}（${c.ops.join('; ')}）`;
      expect(resultAt(done, c.path).state, label).toBe('done');
      expect(existsSync(c.path), label).toBe(false);
      roundTrip(repo, backupOf(record, c.path), c.before, `gen-${i}`);
    }
  }, 180_000);

  it(`白名单外状态（种子 ${SEED}）：暂存、重命名、嵌套仓库、符号链接、未合并冲突，和白名单内改动混在一起也一律保留、原样不动`, async () => {
    const { repo, cleanup, add, propose } = await setup();
    const rand = rng(SEED + 1);
    const outside: [string, (dir: string) => void][] = [
      [
        'staged',
        (d) => {
          put(join(d, 'README.md'), '# 暂存的版本\n');
          git(d, 'add', 'README.md');
        },
      ],
      ['renamed', (d) => git(d, 'mv', 'src/a.js', 'src/a2.js')],
      ['nested', (d) => git(d, 'init', '-q', 'new/inner')],
      [
        'conflict',
        (d) => {
          put(join(d, 'README.md'), '# 分支这边\n');
          git(d, 'add', '-A');
          commit(d, 'ours');
          try {
            git(d, '-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', 'theirs');
          } catch {
            // 冲突
          }
        },
      ],
    ];
    try {
      symlinkSync(join(tmpdir()), join(tmpdir(), `paldock-link-probe-${process.pid}`));
      rmSync(join(tmpdir(), `paldock-link-probe-${process.pid}`), { force: true, recursive: false });
      outside.push(['symlink', (d) => symlinkSync(join(d, 'README.md'), join(d, 'new-link.md'))]);
    } catch {
      // 这台机器不能建符号链接：跳过这一种（构造输入的单测里有）
    }
    // 冲突用的另一边：theirs 分支改 README.md
    git(repo, 'branch', 'theirs', 'main');
    const theirs = at('theirs-wt');
    git(repo, 'worktree', 'add', '-q', theirs, 'theirs');
    put(join(theirs, 'README.md'), '# theirs 那边\n');
    git(theirs, 'add', '-A');
    commit(theirs, 'theirs');
    git(repo, 'worktree', 'remove', theirs);

    const cases: { path: string; kind: string; before: ReturnType<typeof baseline> }[] = [];
    for (const [kind, apply] of outside) {
      const wt = add(`out-${kind}`);
      apply(wt);
      mutate(wt, rand); // 白名单内的改动混在一起（先做白名单外的那一步，免得随机删掉了它要用的文件）
      cases.push({ path: wt, kind, before: baseline(wt) });
    }
    const record = await propose();
    for (const c of cases) expect(itemAt(record, c.path).category, c.kind).toBe('keep');
    const done = await cleanup.decide(
      record.id,
      record.version,
      cases.map((c) => ({ path: itemAt(record, c.path).path, action: 'backup_remove' as CleanupAction })),
    );
    for (const c of cases) {
      expect(resultAt(done, c.path).state, c.kind).toBe('kept');
      expect(baseline(c.path), c.kind).toEqual(c.before);
      expect(registered(repo), c.kind).toContain(norm(c.path));
    }
  }, 120_000);

  it('并发：复制中途另一个进程改了别的文件 → 保留并提示重新预览，原目录、登记都在', async () => {
    let wt = '';
    let copies = 0;
    const { repo, cleanup, add, propose } = await setup({
      copyFile: (from, to) => {
        copies += 1;
        if (copies === 1) put(join(wt, 'src', 'b.js'), '复制中途被改了\n');
        writeFileSync(to, readFileSync(from));
      },
    });
    wt = add('race-copy');
    put(join(wt, 'src', 'a.js'), 'export const a = 100;\n');
    put(join(wt, 'new', 'n.txt'), 'n\n');
    const record = await propose();
    const done = await cleanup.decide(record.id, record.version, [{ path: itemAt(record, wt).path, action: 'backup_remove' }]);
    expect(resultAt(done, wt).state).toBe('skipped');
    expect(resultAt(done, wt).note).toMatch(/^备份期间工作目录又有变化（.*src\/b\.js.*），已保留，请重新预览$/);
    expect(readFileSync(join(wt, 'src', 'b.js'), 'utf8')).toBe('复制中途被改了\n');
    expect(readFileSync(join(wt, 'src', 'a.js'), 'utf8')).toBe('export const a = 100;\n');
    expect(registered(repo)).toContain(norm(wt));
  });

  it('并发：备份核对完、删除前另一个进程新增了文件 → 删除前整树复核发现，保留并提示重新预览', async () => {
    const { repo, cleanup, add, propose } = await setup({
      onStage: (stage, path) => {
        if (stage === 'backed-up') put(join(path, 'late.txt'), '备份完才写的\n');
      },
    });
    const wt = add('race-late');
    put(join(wt, 'src', 'a.js'), 'export const a = 7;\n');
    const record = await propose();
    const done = await cleanup.decide(record.id, record.version, [{ path: itemAt(record, wt).path, action: 'backup_remove' }]);
    expect(resultAt(done, wt)).toMatchObject({ state: 'skipped', note: '备份期间工作目录又有变化（确认后新增未提交文件 late.txt），已保留，请重新预览' });
    expect(readFileSync(join(wt, 'late.txt'), 'utf8')).toBe('备份完才写的\n');
    expect(registered(repo)).toContain(norm(wt));
  });

  it('并发：已改名到隔离区后又有写入 → 再核对发现，改回原名、保留，文件都在', async () => {
    const { repo, cleanup, add, propose } = await setup({
      onStage: (stage, path) => {
        if (stage === 'quarantined') put(join(path, 'src', 'a.js'), '隔离后才改的\n');
      },
    });
    const wt = add('race-quarantine');
    put(join(wt, 'src', 'a.js'), 'export const a = 8;\n');
    const record = await propose();
    const done = await cleanup.decide(record.id, record.version, [{ path: itemAt(record, wt).path, action: 'backup_remove' }]);
    expect(resultAt(done, wt).state).toBe('skipped');
    expect(resultAt(done, wt).note).toMatch(/^备份期间工作目录又有变化（确认后又改了 src\/a\.js 的内容），已保留，请重新预览$/);
    expect(readFileSync(join(wt, 'src', 'a.js'), 'utf8')).toBe('隔离后才改的\n');
    expect(readdirSync(root!).some((n) => n.includes('.paldock-removing-'))).toBe(false);
    expect(registered(repo)).toContain(norm(wt));
  });

  it('清理到一半进程退出：启动时照盘上看到的收尾，不接着删；备份后改了名的写清在哪、备份在哪', async () => {
    const { repo, cleanup, add, propose, session } = await setup();
    const [gone, moved, untouched] = [add('gone'), add('moved'), add('untouched')];
    const record = await propose();
    store!.cleanups.start(record.id, record.version, record.scan.items.map((i) => ({ path: i.path, action: i.path === itemAt(record, untouched).path ? 'remove' : i.category === 'keep' ? 'keep' : 'backup_remove', state: 'pending', note: null })));
    rmSync(gone, { recursive: true });
    const aside = `${itemAt(record, moved).path}.paldock-removing-${record.id.slice(-8)}`;
    renameSync(moved, aside);

    cleanup.recoverUnfinished();
    const done = store!.cleanups.get(record.id)!;
    expect(done.status).toBe('done');
    expect([gone, moved, untouched].map((path) => resultAt(done, path).state)).toEqual(['done', 'failed', 'skipped']);
    expect(resultAt(done, moved).note).toContain(aside);
    expect(existsSync(join(aside, 'README.md'))).toBe(true);
    expect(registered(repo)).toContain(norm(untouched));
    expect(store!.db.get<{ body: string }>(`SELECT body FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT 1`, session.sessionId)?.body).toContain('清理到一半 PalDock 退出了');
    // 收过尾的不再收第二遍
    expect(store!.cleanups.running()).toEqual([]);
  });
});
