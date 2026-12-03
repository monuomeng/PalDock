/**
 * P4-17 工作树清理·对抗性反例（独立审查）：专门构造能让「备份后删」丢数据、或者本该保留却被删的场景。
 *
 * 判定口径（不依赖被测代码，自己采集）：
 * - 清理前基线：git status --porcelain=v1 -z --untracked-files=all，以及直接遍历文件系统得到的所有
 *   「已跟踪 + 未跟踪、不含被忽略」文件的相对路径 + 逐字节内容（是否被忽略由 git check-ignore 判定）。
 * - 结果 done 且目录没了：从清单 head 用 git worktree add --detach 新建工作树，applyBackup 后和基线比，
 *   status、路径集合、逐字节内容都一致才算不丢；目录还在：必须和基线一模一样。
 * - 分支 / 提交 / 别的工作树登记被误删、敏感被忽略文件被删，都算丢数据。
 *
 * 每个 it 的断言写的是「正确的行为」：代码有问题时测试失败。
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyBackup, BACKUP_MANIFEST, BACKUP_PAYLOAD, backupDirName, readBackupManifest, WorktreeCleanupService } from '@paldock/application';
import type { CleanupAction, CleanupRecord, MainSessionRecord } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

let root: string | undefined;
let store: Store | undefined;
/** 复制钩子：测试在「备份复制文件的过程中」插入并发改动用；每次复制前调用。 */
let onCopy: ((from: string, to: string, n: number) => void) | null = null;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.longpaths=true', '-C', cwd, ...args], { encoding: 'utf8' });
const commit = (cwd: string, message: string, ...extra: string[]) => git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', ...extra, '-m', message);
const write = (path: string, data: string | Buffer) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, data);
};
const at = (...parts: string[]) => join(root!, ...parts);

/** 主工作树 snake；gitignore 可定制（默认忽略 dist/ 和 .env）。仓库级显式设 core.autocrlf=false，不受本机全局配置影响。 */
async function setup(gitignore = 'dist/\n.env\n') {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'paldock-p4-clean-adv-')));
  const repo = at('snake');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  write(join(repo, 'README.md'), '# snake\n');
  write(join(repo, '.gitignore'), gitignore);
  git(repo, 'add', '-A');
  commit(repo, 'init');
  mkdirSync(at('data'));
  store = await openStore(at('data'));
  const workspaceId = store.tasks.ensureWorkspace('snake', repo).id;
  const session: MainSessionRecord = store.coordinator.createMainSession(workspaceId, '主会话').record;
  let copies = 0;
  const copyFile = (from: string, to: string) => {
    copies += 1;
    onCopy?.(from, to, copies);
    writeFileSync(to, readFileSync(from));
  };
  const cleanup = new WorktreeCleanupService({ store, dataRoot: at('data'), publish: () => {}, log: () => {}, copyFile });
  const add = (rel: string, branch: string | null, base = 'main') => {
    git(repo, 'worktree', 'add', '-q', ...(branch ? ['-b', branch] : ['--detach']), at(rel), base);
    return at(rel);
  };
  const propose = () => cleanup.propose({ workspaceId, sessionId: session.sessionId, runId: null });
  return { repo, cleanup, add, propose };
}

afterEach(() => {
  onCopy = null;
  store?.close();
  store = undefined;
  if (root) {
    // 只读文件、junction：先放开权限 / 先拆 junction，免得清理临时目录失败
    const relax = (dir: string) => {
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of names) {
        const full = join(dir, name);
        try {
          const st = lstatSync(full);
          if (st.isSymbolicLink()) unlinkSync(full);
          else if (st.isDirectory()) relax(full);
          else chmodSync(full, 0o666);
        } catch {
          // 尽力而为
        }
      }
    };
    relax(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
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
/** 某个提交还被哪些引用（分支、标签、远端）够得着。 */
const refsContaining = (repo: string, sha: string) => git(repo, 'for-each-ref', '--format=%(refname)', '--contains', sha).split('\n').filter(Boolean);
const decideAll = (cleanup: WorktreeCleanupService, record: CleanupRecord, picks: [string, CleanupAction][]) =>
  cleanup.decide(record.id, record.version, picks.map(([path, action]) => ({ path: itemAt(record, path).path, action })));
const backupOf = (record: CleanupRecord, path: string) =>
  join(at('data'), 'cleanup-backups', record.id, backupDirName(record.scan.items.indexOf(itemAt(record, path)), itemAt(record, path).path));

/** 直接遍历文件系统（不跟随链接 / junction，跳过根下的 .git），返回 / 分隔的相对路径。 */
function walk(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${entry.name}` : entry.name;
    if (!rel && entry.name === '.git') continue;
    if (entry.isSymbolicLink()) out.push(r);
    else if (entry.isDirectory()) out.push(...walk(dir, r));
    else out.push(r);
  }
  return out;
}

/** 哪些路径被 git 判为忽略（已跟踪的不算忽略）。 */
function ignoredSet(dir: string, paths: string[]): Set<string> {
  if (paths.length === 0) return new Set();
  try {
    const out = execFileSync('git', ['-c', 'core.longpaths=true', '-C', dir, 'check-ignore', '-z', '--stdin'], { input: paths.join('\0') + '\0', encoding: 'utf8' });
    return new Set(out.split('\0').filter(Boolean));
  } catch (error) {
    // 一个都不忽略时 check-ignore 返回 1
    const out = (error as { stdout?: string }).stdout ?? '';
    return new Set(out.split('\0').filter(Boolean));
  }
}

/** 清理前 / 还原后的快照：status + 已跟踪和未跟踪（不含被忽略）文件 → 逐字节内容（base64；链接记目标）。 */
function snapshot(dir: string): { status: string; files: Map<string, string> } {
  const status = git(dir, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
  const all = walk(dir);
  const ignored = ignoredSet(dir, all);
  const files = new Map<string, string>();
  for (const rel of all.filter((p) => !ignored.has(p)).sort()) {
    const full = join(dir, rel);
    const st = lstatSync(full);
    files.set(rel, st.isSymbolicLink() ? `link:${readlinkSync(full)}` : readFileSync(full).toString('base64'));
  }
  return { status, files };
}

/** 按验收口径从备份还原并比较；还原不了（抛错）也算丢数据。 */
function roundTrip(repo: string, backupDir: string, before: { status: string; files: Map<string, string> }, label: string) {
  expect(existsSync(join(backupDir, BACKUP_MANIFEST)), `${label}：备份清单不存在`).toBe(true);
  const manifest = readBackupManifest(backupDir);
  expect(manifest.head, `${label}：清单里没有可以还原的 head`).toMatch(/^[0-9a-f]{40}$/);
  const target = at('restored', `${label}-${Math.random().toString(36).slice(2, 8)}`);
  git(repo, 'worktree', 'add', '-q', '--detach', target, manifest.head!);
  applyBackup(backupDir, target);
  const after = snapshot(target);
  expect([...after.files.keys()], `${label}：文件路径集合`).toEqual([...before.files.keys()]);
  expect(after.files, `${label}：逐字节内容`).toEqual(before.files);
  expect(after.status, `${label}：status`).toBe(before.status);
}

/** 统一口径：目录还在就必须和基线一模一样；目录没了必须是 done 且能从备份完整还原。 */
function expectNoLoss(repo: string, record: CleanupRecord, done: CleanupRecord, wt: string, before: { status: string; files: Map<string, string> }, label: string) {
  const result = resultAt(done, wt);
  if (existsSync(wt)) {
    expect(snapshot(wt), `${label}：目录保留着，内容应和清理前一致（结果 ${result.state}：${result.note}）`).toEqual(before);
    return;
  }
  expect(result.state, `${label}：目录被删了，结果却不是 done（${result.note}）`).toBe('done');
  expect(result.action, label).toBe('backup_remove');
  roundTrip(repo, backupOf(record, wt), before, label);
}

describe('P4-17 工作树清理·对抗性反例', () => {
  // ---------------------------------------------------------------- git status 看不见的改动

  it('assume-unchanged 标记的已跟踪文件被改了（git status 不报）：「备份后删」后改动不能丢', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const wt = add('assume', 'assume');
    git(wt, 'update-index', '--assume-unchanged', 'README.md');
    write(join(wt, 'README.md'), '# snake\n本地改了，但标了 assume-unchanged\n');
    write(join(wt, 'note.txt'), '让它归入「含未提交改动」\n');
    const before = snapshot(wt);
    const record = await propose();
    // 修正后：git status 看不见的改动备份不了，整个工作树归入保留（原来这里断言 dirty）
    expect(itemAt(record, wt).category).toBe('keep');
    const done = await decideAll(cleanup, record, [[wt, 'backup_remove']]);
    expectNoLoss(repo, record, done, wt, before, 'assume-unchanged');
  });

  it('skip-worktree 标记的已跟踪文件被改了（git status 不报）：「备份后删」后改动不能丢', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const wt = add('skipwt', 'skipwt');
    git(wt, 'update-index', '--skip-worktree', 'README.md');
    write(join(wt, 'README.md'), '# snake\n本地改了，但标了 skip-worktree\n');
    write(join(wt, 'note.txt'), '让它归入「含未提交改动」\n');
    const before = snapshot(wt);
    const record = await propose();
    const done = await decideAll(cleanup, record, [[wt, 'backup_remove']]);
    expectNoLoss(repo, record, done, wt, before, 'skip-worktree');
  });

  it('assume-unchanged 改动 + 「可直接删」：工作树只差一个被标记的改动，默认「删除」不能把它删掉', async () => {
    const { add, propose, cleanup } = await setup();
    const wt = add('assume-clean', 'assume-clean');
    git(wt, 'update-index', '--assume-unchanged', 'README.md');
    write(join(wt, 'README.md'), '# snake\n唯一一份的本地改动\n');
    const record = await propose();
    await cleanup.decide(record.id, record.version, []);
    expect(existsSync(join(wt, 'README.md')), '被标 assume-unchanged 的改动随工作目录一起删了').toBe(true);
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('# snake\n唯一一份的本地改动\n');
  });

  it('intent-to-add（git add -N）的新文件：「备份后删」后还原，status 和内容要和清理前一致（或者保留不删）', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const wt = add('ita', 'ita');
    write(join(wt, 'planned.js'), 'export const planned = true;\n');
    git(wt, 'add', '-N', 'planned.js');
    const before = snapshot(wt);
    expect(before.status).toContain(' A planned.js');
    const record = await propose();
    const done = await decideAll(cleanup, record, [[wt, 'backup_remove']]);
    expectNoLoss(repo, record, done, wt, before, 'intent-to-add');
  });

  it('intent-to-add + 删除被识别成工作区重命名（「 R new\\0old」，旧名短于 4 个字符）：删除不能漏记', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const wt = add('ita-rename', 'ita-rename');
    // 先提交一个短名字的文件，再在工作区里「挪」成新名字并 add -N：git status 报成工作区重命名
    write(join(wt, 'a.c'), 'int main(void) { return 0; } /* 足够长，能被识别成重命名 */\n');
    git(wt, 'add', 'a.c');
    commit(wt, 'add a.c');
    git(repo, 'branch', 'keep-a-c', 'ita-rename'); // 提交别处也有，不让它算「独有提交」
    renameSync(join(wt, 'a.c'), join(wt, 'renamed.c'));
    git(wt, 'add', '-N', 'renamed.c');
    const before = snapshot(wt);
    expect(before.status).toBe(' R renamed.c\0a.c\0');
    const record = await propose();
    const done = await decideAll(cleanup, record, [[wt, 'backup_remove']]);
    expectNoLoss(repo, record, done, wt, before, 'ita-rename');
  });

  it('只改了换行符（core.autocrlf=true，CRLF 改成 LF，git status 不报）：逐字节口径下改动不能丢【边缘】', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const wt = add('eol', 'eol');
    git(repo, 'config', 'core.autocrlf', 'true');
    // 重新检出全部已跟踪文件，让工作区里是 CRLF（和之后从 head 还原时的检出方式一致）
    rmSync(join(wt, 'README.md'));
    rmSync(join(wt, '.gitignore'));
    git(wt, 'checkout', '--', '.');
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('# snake\r\n');
    write(join(wt, 'README.md'), '# snake\n'); // 用户把它改回 LF
    write(join(wt, 'note.txt'), '让它归入「含未提交改动」\n');
    const before = snapshot(wt);
    const record = await propose();
    const done = await decideAll(cleanup, record, [[wt, 'backup_remove']]);
    expectNoLoss(repo, record, done, wt, before, 'eol');
  });

  // ---------------------------------------------------------------- 还原本身做不到

  it('已跟踪目录 src/ 被删、原地换成同名的未跟踪文件 src：备份要能还原（applyBackup 不能卡在空目录上）', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const wt = add('dir2file', 'dir2file');
    write(join(wt, 'src', 'x.js'), 'export const x = 1;\n');
    git(wt, 'add', '-A');
    commit(wt, 'src/x.js');
    git(repo, 'branch', 'keep-dir2file', 'dir2file');
    rmSync(join(wt, 'src'), { recursive: true });
    write(join(wt, 'src'), '现在 src 是一个普通文件\n');
    const before = snapshot(wt);
    expect(before.status).toBe(' D src/x.js\0?? src\0');
    const record = await propose();
    expect(itemAt(record, wt).category).toBe('dirty');
    const done = await decideAll(cleanup, record, [[wt, 'backup_remove']]);
    expectNoLoss(repo, record, done, wt, before, 'dir2file');
  });

  it('孤儿分支工作树（worktree add --orphan，HEAD 未出生）上的未跟踪文件：不能删成「没有 head、无法还原」的备份', async () => {
    const { repo, cleanup, propose } = await setup();
    const wt = at('orphan');
    git(repo, 'worktree', 'add', '-q', '--orphan', '-b', 'orphan', wt);
    write(join(wt, 'fresh.txt'), '孤儿分支上的唯一一份\n');
    let record: CleanupRecord;
    try {
      record = await propose();
    } catch {
      // 盘点直接失败也不丢数据
      expect(readFileSync(join(wt, 'fresh.txt'), 'utf8')).toBe('孤儿分支上的唯一一份\n');
      return;
    }
    const item = itemAt(record, wt);
    const action: CleanupAction = item.category === 'dirty' ? 'backup_remove' : item.category === 'clean' ? 'remove' : 'keep';
    await decideAll(cleanup, record, [[wt, action]]).catch(() => undefined);
    if (!existsSync(wt)) {
      const manifest = readBackupManifest(backupOf(record, wt));
      // 至少备份里得有这份文件
      expect(readFileSync(join(backupOf(record, wt), BACKUP_PAYLOAD, 'fresh.txt'), 'utf8')).toBe('孤儿分支上的唯一一份\n');
      expect(manifest.entries.map((e) => e.path)).toContain('fresh.txt');
    } else {
      expect(readFileSync(join(wt, 'fresh.txt'), 'utf8')).toBe('孤儿分支上的唯一一份\n');
    }
  });

  it('清单被篡改成路径穿越（../）：applyBackup 不能删除或写到目标工作树外面', async () => {
    await setup();
    const backup = at('evil-backup');
    mkdirSync(join(backup, BACKUP_PAYLOAD), { recursive: true });
    write(join(backup, BACKUP_PAYLOAD, 'x'), 'x');
    const target = at('target');
    mkdirSync(target);
    write(at('victim.txt'), '目标外面的文件\n');
    writeFileSync(
      join(backup, BACKUP_MANIFEST),
      JSON.stringify({ version: 1, worktree: target, branch: null, head: null, entries: [{ path: '../victim.txt', state: 'deleted' }] }),
    );
    try {
      applyBackup(backup, target);
    } catch {
      // 拒绝执行是正确的
    }
    expect(existsSync(at('victim.txt')), 'applyBackup 按清单删掉了目标目录外面的文件').toBe(true);
  });

  // ---------------------------------------------------------------- 选择被忽略 / 失效登记

  it('decide 传的路径写法不同（反斜杠）、处置是「保留」：不能被静默忽略、按默认「删除」把工作树和分支删掉', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const wt = add('want-keep', 'want-keep'); // 干净，分支和 main 同一提交（git branch -d 能删）
    const record = await propose();
    expect(itemAt(record, wt).category).toBe('clean');
    const mine = wt.replace(/\//g, '\\'); // 用户界面 / 调用方常见的 Windows 写法
    expect(mine).not.toBe(itemAt(record, wt).path);
    await cleanup.decide(record.id, record.version, [{ path: mine, action: 'keep' }]).catch(() => undefined);
    expect(existsSync(wt), '明确选了保留，工作目录却被删了').toBe(true);
    expect(branchAt(repo, 'want-keep'), '明确选了保留，分支却被删了').not.toBe('');
  });

  it('盘点时目录暂时不在（被挪走）、执行前挪回来并带着被忽略的 .env：默认「注销登记」不能把整个目录连 .env 一起删', async () => {
    const { cleanup, add, propose } = await setup();
    const wt = add('roam', 'roam');
    write(join(wt, '.env'), 'FAKE_TOKEN=only-here\n');
    renameSync(wt, `${wt}-away`);
    const record = await propose();
    expect(itemAt(record, wt).missing).toBe(true);
    renameSync(`${wt}-away`, wt); // 挪回来（例如网络盘重新连上、用户撤销重命名）
    await cleanup.decide(record.id, record.version, []).catch(() => undefined);
    expect(existsSync(join(wt, '.env')), '确认后目录回来了，执行时没再核对就把 .env 删了').toBe(true);
  });

  it('分离 HEAD 上有独有提交的工作树目录被挪走（登记失效）：默认「注销登记」后这些提交不能变成没有任何引用', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const wt = add('det-moved', null);
    write(join(wt, 'work.js'), 'export const work = 1;\n');
    git(wt, 'add', '-A');
    commit(wt, '只在分离 HEAD 上的提交');
    const sha = git(wt, 'rev-parse', 'HEAD').trim();
    renameSync(wt, `${wt}-moved`);
    const record = await propose();
    expect(itemAt(record, wt).missing).toBe(true);
    await cleanup.decide(record.id, record.version, []).catch(() => undefined);
    const stillRegistered = registered(repo).includes(norm(wt));
    expect(stillRegistered || refsContaining(repo, sha).length > 0, `提交 ${sha.slice(0, 7)} 的唯一引用（工作目录登记）被注销了，也没有建恢复分支`).toBe(true);
  });

  it('工作树里的 .git 文件被删（登记显示 prunable）、目录里还有用户文件：不能按「目录已经不在」去删', async () => {
    const { cleanup, add, propose } = await setup();
    const wt = add('no-dotgit', 'no-dotgit');
    write(join(wt, 'notes.txt'), '用户的笔记\n');
    write(join(wt, '.env'), 'FAKE=1\n');
    rmSync(join(wt, '.git'));
    const record = await propose();
    await cleanup.decide(record.id, record.version, []).catch(() => undefined);
    expect(readFileSync(join(wt, 'notes.txt'), 'utf8')).toBe('用户的笔记\n');
    expect(existsSync(join(wt, '.env'))).toBe(true);
  });

  it('工作树的 .git 文件被改成指向另一个工作树的 gitdir：不能按错的基准备份后删', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const a = add('wt-a', 'wt-a');
    const b = add('wt-b', 'wt-b');
    write(join(b, 'README.md'), '# snake\nv2\n');
    git(b, 'add', '-A');
    commit(b, 'v2');
    // A 里用户把 README 改成和 B 的 HEAD 一样的内容（相对 A 自己的 HEAD 是改动），再加个未跟踪文件
    write(join(a, 'README.md'), '# snake\nv2\n');
    write(join(a, 'mine.txt'), 'A 的文件\n');
    const beforeFiles = new Map(walk(a).filter((p) => p !== '.git').map((p) => [p, readFileSync(join(a, p)).toString('base64')] as const));
    const gitdirB = readFileSync(join(b, '.git'), 'utf8');
    unlinkSync(join(a, '.git')); // Git for Windows 把 .git 文件设成隐藏，直接覆盖写会 EPERM
    writeFileSync(join(a, '.git'), gitdirB);
    const record = await propose();
    const item = itemAt(record, a);
    const action: CleanupAction = item.category === 'dirty' ? 'backup_remove' : item.category === 'clean' ? 'remove_keep_branch' : 'keep';
    const done = await decideAll(cleanup, record, [[a, action]]).catch(() => null);
    if (existsSync(a)) {
      expect(readFileSync(join(a, 'README.md'), 'utf8')).toBe('# snake\nv2\n');
      expect(readFileSync(join(a, 'mine.txt'), 'utf8')).toBe('A 的文件\n');
      return;
    }
    // 删了：从备份按清单 head 还原，文件必须和 A 原来的一样
    expect(done && resultAt(done, a).state).toBe('done');
    const manifest = readBackupManifest(backupOf(record, a));
    const target = at('restored-a');
    git(repo, 'worktree', 'add', '-q', '--detach', target, manifest.head!);
    applyBackup(backupOf(record, a), target);
    const after = new Map(walk(target).map((p) => [p, readFileSync(join(target, p)).toString('base64')] as const));
    expect(after).toEqual(beforeFiles);
  });

  // ---------------------------------------------------------------- 被忽略的文件

  it('被忽略的私有目录 private/ 里有个子目录恰好叫 out：private/out/notes.txt 不是可重建产物，工作树应保留', async () => {
    const { cleanup, add, propose } = await setup('private/\n');
    const wt = add('private', 'private');
    write(join(wt, 'private', 'out', 'notes.txt'), '只在本地的笔记\n');
    const record = await propose();
    await cleanup.decide(record.id, record.version, []); // 默认处置
    expect(existsSync(join(wt, 'private', 'out', 'notes.txt')), `被当成可重建产物删掉了（盘点：${itemAt(record, wt).category} / ${itemAt(record, wt).reasons.join('；')}）`).toBe(true);
  });

  it('被忽略的 node_modules 是指向工作树外面的 junction，「可直接删」选「只删工作树」：不能顺着 junction 删掉外面的文件', async () => {
    const { cleanup, add, propose } = await setup('node_modules\n');
    const shared = at('shared-store');
    write(join(shared, 'precious.txt'), '共享依赖仓库里的文件\n');
    const wt = add('junc-clean', 'junc-clean');
    symlinkSync(shared, join(wt, 'node_modules'), 'junction');
    const record = await propose();
    const item = itemAt(record, wt);
    const action: CleanupAction = item.category === 'clean' ? 'remove_keep_branch' : item.category === 'dirty' ? 'backup_remove' : 'keep';
    const done = await decideAll(cleanup, record, [[wt, action]]);
    expect(existsSync(join(shared, 'precious.txt')), `工作目录外面的文件被删了（盘点 ${item.category}，结果 ${resultAt(done, wt).state}：${resultAt(done, wt).note}）`).toBe(true);
  });

  it('被忽略的 node_modules 是指向工作树外面的 junction，「含未提交改动」选「备份后删」：不能顺着 junction 删掉外面的文件', async () => {
    const { cleanup, add, propose } = await setup('node_modules\n');
    const shared = at('shared-store');
    write(join(shared, 'precious.txt'), '共享依赖仓库里的文件\n');
    const wt = add('junc-dirty', 'junc-dirty');
    symlinkSync(shared, join(wt, 'node_modules'), 'junction');
    write(join(wt, 'note.txt'), '未跟踪\n');
    const record = await propose();
    const item = itemAt(record, wt);
    const action: CleanupAction = item.category === 'dirty' ? 'backup_remove' : item.category === 'clean' ? 'remove_keep_branch' : 'keep';
    const done = await decideAll(cleanup, record, [[wt, action]]);
    expect(existsSync(join(shared, 'precious.txt')), `工作目录外面的文件被删了（盘点 ${item.category}，结果 ${resultAt(done, wt).state}：${resultAt(done, wt).note}）`).toBe(true);
  });

  // ---------------------------------------------------------------- 备份过程中的并发改动（经 copyFile 钩子注入）

  it('备份复制过程中出现被忽略的 .env：不能在它没被核对过的情况下随目录删掉', async () => {
    const { cleanup, add, propose } = await setup();
    const wt = add('race-env', 'race-env');
    write(join(wt, 'a.js'), 'export const a = 1;\n');
    const record = await propose();
    onCopy = (_from, _to, n) => {
      if (n === 1) write(join(wt, '.env'), 'FAKE_TOKEN=created-during-backup\n');
    };
    const done = await decideAll(cleanup, record, [[wt, 'backup_remove']]);
    expect(existsSync(join(wt, '.env')), `备份中途新建的 .env 被删了（结果 ${resultAt(done, wt).state}：${resultAt(done, wt).note}）`).toBe(true);
  });

  it('备份复制过程中有人暂存了另一份内容（工作区内容不变）：暂存的内容不能丢，应保留', async () => {
    const { cleanup, add, propose } = await setup();
    const wt = add('race-stage', 'race-stage');
    write(join(wt, 'README.md'), '# snake\n工作区版本 Y\n');
    const record = await propose();
    onCopy = (_from, _to, n) => {
      if (n !== 1) return;
      write(join(wt, 'README.md'), '# snake\n暂存版本 X\n');
      git(wt, 'add', 'README.md');
      write(join(wt, 'README.md'), '# snake\n工作区版本 Y\n');
    };
    const done = await decideAll(cleanup, record, [[wt, 'backup_remove']]);
    expect(existsSync(wt), `备份中途暂存的内容随工作目录一起删了（结果 ${resultAt(done, wt).state}：${resultAt(done, wt).note}）`).toBe(true);
    expect(git(wt, 'diff', '--cached')).toContain('暂存版本 X');
  });

  it('备份复制过程中在分离 HEAD 上新提交了一次：这个提交不能变成没有任何引用', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const wt = add('race-commit', null);
    write(join(wt, 'note.txt'), '未跟踪\n');
    const record = await propose();
    expect(itemAt(record, wt)).toMatchObject({ category: 'dirty', uniqueCommits: 0, branch: null });
    let sha = '';
    onCopy = (_from, _to, n) => {
      if (n !== 1) return;
      commit(wt, '备份中途的提交', '--allow-empty');
      sha = git(wt, 'rev-parse', 'HEAD').trim();
    };
    await decideAll(cleanup, record, [[wt, 'backup_remove']]);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(wt) || refsContaining(repo, sha).length > 0, `提交 ${sha.slice(0, 7)} 只有被删工作目录的 HEAD 指着，删完没有任何引用`).toBe(true);
  });

  it('对照：备份复制过程中改已复制的文件、新增未跟踪文件，都不能删（应跳过并保住）', async () => {
    const { cleanup, add, propose } = await setup();
    const edited = add('race-edit', 'race-edit');
    write(join(edited, 'a.js'), 'export const a = 1;\n');
    write(join(edited, 'b.js'), 'export const b = 1;\n');
    const added = add('race-add', 'race-add');
    write(join(added, 'a.js'), 'export const a = 1;\n');
    write(join(added, 'b.js'), 'export const b = 1;\n');
    const record = await propose();
    onCopy = (from, _to) => {
      if (norm(from).startsWith(norm(edited)) && from.endsWith('b.js')) write(join(edited, 'a.js'), 'export const a = 2; // 复制后又改了\n');
      if (norm(from).startsWith(norm(added)) && from.endsWith('b.js')) write(join(added, 'c.js'), 'export const c = 3; // 复制中途新增\n');
    };
    const done = await decideAll(cleanup, record, [
      [edited, 'backup_remove'],
      [added, 'backup_remove'],
    ]);
    expect(resultAt(done, edited).state).not.toBe('done');
    expect(resultAt(done, added).state).not.toBe('done');
    expect(readFileSync(join(edited, 'a.js'), 'utf8')).toBe('export const a = 2; // 复制后又改了\n');
    expect(readFileSync(join(added, 'c.js'), 'utf8')).toBe('export const c = 3; // 复制中途新增\n');
  });

  // ---------------------------------------------------------------- 文件名、内容、路径长度

  it('文件名含空格 / 中文 / 特殊字符 / 很深的长路径（>260），内容含 CRLF、二进制、空文件：往返一致', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const wt = add('names', 'names');
    const deep = Array.from({ length: 12 }, (_, i) => `level-${i}-${'d'.repeat(20)}`).join('/');
    const files: [string, string | Buffer][] = [
      ['空 格 文件.txt', '有空格\n'],
      ['ünïcødé-名字.md', 'unicode\n'],
      ["a#b%c&d'e(f)[g]{h}.txt", 'special\n'],
      [' leading-space.txt', 'leading space\n'],
      ['crlf.txt', 'line1\r\nline2\r\n'],
      ['empty.txt', ''],
      ['bin.dat', Buffer.from([0, 1, 2, 13, 10, 255, 0, 26, 128])],
      [`${deep}/very-deep-file.txt`, '很深的路径\n'],
    ];
    for (const [rel, data] of files) write(join(wt, ...rel.split('/')), data);
    write(join(wt, 'README.md'), '# snake\r\nCRLF 改动\r\n');
    expect(join(wt, deep, 'very-deep-file.txt').length).toBeGreaterThan(260);
    const before = snapshot(wt);
    const record = await propose();
    expect(itemAt(record, wt).category).toBe('dirty');
    const done = await decideAll(cleanup, record, [[wt, 'backup_remove']]);
    expect(resultAt(done, wt).state).toBe('done');
    expectNoLoss(repo, record, done, wt, before, 'names');
  });

  it('只读的已修改文件和未跟踪文件：备份后删要么完整完成且能还原，要么原样保留（不能删到一半）', async () => {
    const { repo, cleanup, add, propose } = await setup();
    const wt = add('readonly', 'readonly');
    write(join(wt, 'README.md'), '# snake\n只读的改动\n');
    write(join(wt, 'ro.txt'), '只读的新文件\n');
    chmodSync(join(wt, 'README.md'), 0o444);
    chmodSync(join(wt, 'ro.txt'), 0o444);
    const before = snapshot(wt);
    const record = await propose();
    const done = await decideAll(cleanup, record, [[wt, 'backup_remove']]);
    expectNoLoss(repo, record, done, wt, before, 'readonly');
  });
});
