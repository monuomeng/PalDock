import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { LOCK_FILE } from '@paldock/platform';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { credentialNames, removeData, surveyData } from './remove-data.js';

let dir: string;
let root: string;
let repo: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
const put = (path: string, text = 'x') => (mkdirSync(join(path, '..'), { recursive: true }), writeFileSync(path, text));
const link = (target: string, path: string) => symlinkSync(target, path, 'junction');
const names = (paths: readonly string[]) => paths.map((path) => basename(path)).sort();
const kinds = async () => Object.fromEntries((await surveyData(root)).items.map((item) => [basename(item.path), item.kind]));
const worktree = (name: string) => (git(repo, 'worktree', 'add', '-q', '-b', `paldock/${name}`, join(root, 'worktrees', name)), join(root, 'worktrees', name));

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pd-remove-')));
  root = join(dir, 'data');
  repo = join(dir, 'repo');
  mkdirSync(root);
  put(join(repo, '.gitignore'), 'node_modules/\nprivate/\n.env\n');
  git(repo, 'init', '-q');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  for (const name of ['paldock.db', 'paldock.db-wal', 'logs/service-2026-12-24.log', 'artifacts/checks/a.log', 'memory/proj-1.db', 'upgrade-attempt.json']) put(join(root, name));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

describe('卸载时一起删数据', () => {
  it('只认 PalDock 自己放的名字；个人空间、清理时的备份、不认得的都留着', async () => {
    for (const name of ['manual-2026-12-01T01-02-03-004Z/paldock.db', 'manual-2026-12-02T01-02-03-004Z.partial/paldock.db', 'paldock-v66-2026-12-03T01-02-03-004Z.db', 'before-restore-2026-12-04T01-02-03-004Z/paldock.db', '.removing-before-rebuild-2026-12-05T01-02-03-004Z/paldock.db', '我自己拷的.db']) put(join(root, 'backups', name));
    for (const name of ['personal/笔记.md', 'cleanup-backups/1/a.txt', '合同.docx', 'paldock-old-2026-12-06T01-02-03-004Z/paldock.db']) put(join(root, name));
    const survey = await surveyData(root);
    expect(survey.items.filter((item) => item.kind === 'manual_backup')).toHaveLength(1);
    expect(survey.items.filter((item) => item.kind === 'backup')).toHaveLength(4);
    expect(survey.items.at(-1)!.kind).toBe('database');
    expect(survey).toMatchObject({ personal: join(root, 'personal'), cleanupBackups: join(root, 'cleanup-backups') });
    expect(names(survey.others)).toEqual(['合同.docx', '我自己拷的.db'].sort());

    expect(await removeData(root, survey)).toEqual({ done: true, left: [], databaseGone: true });
    expect(readdirSync(root).sort()).toEqual(['backups', 'cleanup-backups', 'personal', '合同.docx'].sort());
    expect(readdirSync(join(root, 'backups'))).toEqual(['我自己拷的.db']);
    expect(existsSync(join(root, 'personal', '笔记.md'))).toBe(true);
  });

  it('和 PalDock 同名的文件夹里他自己的东西留着：只删里面认得的', async () => {
    const mine = ['logs/我公司的日志.txt', 'logs/service.log', 'artifacts/设计稿.psd', 'memory/回忆录.docx', 'memory/notes.db'];
    for (const name of [...mine, 'logs/hosted/h1.log', 'logs/desktop-2026-12-24.log', 'artifacts/outputs/t1/a.md', 'memory/proj-1.db-wal', 'memory/engine-version', 'memory/memshim.pid', 'memory/backups/x/proj-1.db']) put(join(root, name));
    const survey = await surveyData(root);
    expect(names(survey.others)).toEqual(names(mine));
    expect(await removeData(root, survey)).toEqual({ done: true, left: [], databaseGone: true });
    expect(readdirSync(root, { recursive: true, encoding: 'utf8' }).map((path) => path.replaceAll('\\', '/')).sort()).toEqual(['artifacts', 'logs', 'memory', ...mine].sort());
  });

  it('不是数据目录的文件夹：里面的名字再像，也一样都不列、不删', async () => {
    rmSync(root, { recursive: true });
    const mine = ['logs/service-2026-12-24.log', 'logs/我公司的日志.txt', 'artifacts/checks/a.log', 'memory/proj-1.db', 'backups/全家福.zip', 'upgrade-attempt.json', '别的.txt'];
    for (const name of mine) put(join(root, name));
    worktree('clean');
    const survey = await surveyData(root);
    expect(survey.items).toEqual([]);
    expect(await removeData(root, { ...survey, items: survey.others.map((path) => ({ kind: 'logs', path, bytes: 1 })) })).toMatchObject({ done: true });
    for (const name of [...mine, 'worktrees/clean/.gitignore']) expect(existsSync(join(root, name))).toBe(true);
  });

  it.each(['paldock-old-2026-12-06T01-02-03-004Z/paldock.db', 'backups/before-restore-2026-12-04T01-02-03-004Z/paldock.db'])('数据库不在了，但还有 %s：仍然是数据目录', async (name) => {
    for (const db of ['paldock.db', 'paldock.db-wal']) rmSync(join(root, db));
    put(join(root, name));
    expect((await surveyData(root)).items.map(({ kind }) => kind)).toEqual(expect.arrayContaining(['memory', 'artifacts', 'logs']));
  });

  it('什么都没留下时，数据文件夹也删掉', async () => {
    mkdirSync(join(root, 'personal'));
    await removeData(root, await surveyData(root));
    expect(existsSync(root)).toBe(false);
  });

  it('工作目录：有改动、有新文件、有说不准的被忽略文件、没在分支上、不是工作目录的都留着', async () => {
    const clean = worktree('clean');
    put(join(clean, 'node_modules', 'a', 'index.js'));
    writeFileSync(join(worktree('changed'), '.gitignore'), 'node_modules/\n');
    put(join(worktree('added'), 'new.txt'));
    put(join(worktree('env'), '.env'));
    put(join(worktree('private'), 'private', 'out', 'a.txt'));
    git(worktree('detached'), 'checkout', '-q', '--detach');
    mkdirSync(join(root, 'worktrees', 'plain'));
    const survey = await surveyData(root);
    expect(survey.items.filter((item) => item.kind === 'worktree').map((item) => item.path)).toEqual([clean]);
    expect(names(survey.worktrees)).toEqual(['added', 'changed', 'detached', 'env', 'plain', 'private']);

    expect(await removeData(root, survey)).toMatchObject({ left: [], databaseGone: true });
    expect(readdirSync(join(root, 'worktrees')).sort()).toEqual(['added', 'changed', 'detached', 'env', 'plain', 'private']);
    // 仓库里那条登记也没了，分支还在
    expect(git(repo, 'worktree', 'list')).not.toContain('clean');
    expect(git(repo, 'branch', '--list', 'paldock/clean')).toContain('paldock/clean');
  });

  it('让 git 别看的文件改过，status 里看不出：工作目录留着', async () => {
    for (const flag of ['skip-worktree', 'assume-unchanged']) {
      const at = worktree(flag);
      git(at, 'update-index', `--${flag}`, '.gitignore');
      writeFileSync(join(at, '.gitignore'), '他改的\n');
      expect(git(at, 'status', '--porcelain')).toBe('');
    }
    expect(names((await surveyData(root)).worktrees)).toEqual(['assume-unchanged', 'skip-worktree']);
  });

  it('看和删都不跑仓库里配的监视程序', async () => {
    worktree('clean');
    const ran = join(dir, 'ran');
    const hook = join(dir, 'monitor.sh');
    writeFileSync(hook, `#!/bin/sh\necho x >> '${ran.replaceAll('\\', '/')}'\n`, { mode: 0o755 });
    git(repo, 'config', 'core.fsmonitor', hook.replaceAll('\\', '/'));
    // 先看平时的 git 会跑它，不然这条测试什么都没量到
    git(join(root, 'worktrees', 'clean'), 'add', '-A');
    expect(existsSync(ran)).toBe(true);
    rmSync(ran);
    expect(await removeData(root, await surveyData(root))).toMatchObject({ left: [] });
    expect([existsSync(join(root, 'worktrees')), existsSync(ran)]).toEqual([false, false]);
  });

  it('项目仓库不在了：查不了，工作目录留着', async () => {
    worktree('orphan');
    renameSync(repo, `${repo}-moved`);
    expect(names((await surveyData(root)).worktrees)).toEqual(['orphan']);
  });

  it('不跟着链接走：同名的链接、里面连到外面的都留着；数据目录自己是链接时只删里面的', async () => {
    const outside = join(dir, 'outside');
    put(join(outside, 'keep.txt'));
    rmSync(join(root, 'memory'), { recursive: true });
    link(outside, join(root, 'memory'));
    link(outside, join(root, 'artifacts', 'elsewhere'));
    link(outside, join(root, 'artifacts', 'checks', 'deep'));
    const linked = join(dir, 'linked');
    link(root, linked);
    const survey = await surveyData(linked);
    expect(names(survey.others)).toEqual(['checks', 'elsewhere', 'memory']);
    expect(await removeData(linked, survey)).toMatchObject({ left: [], databaseGone: true });
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
    expect(existsSync(linked)).toBe(true);
    expect(readdirSync(root).sort()).toEqual(['artifacts', 'memory']);
  });

  it('另一个 PalDock 正用着：一样都不删', async () => {
    const survey = await surveyData(root);
    // 测试进程的父进程还活着，拿它当占着的那个。只写进程号（旧版本的写法）：带上启动时间的话，写的是测试进程自己的，
    // 整套跑到一分钟以后和父进程对不上，会被当成号让别的程序占了
    writeFileSync(join(root, LOCK_FILE), String(process.ppid));
    expect(await removeData(root, survey)).toEqual({ done: false });
    expect(await kinds()).toMatchObject({ 'paldock.db': 'database', 'proj-1.db': 'memory', 'service-2026-12-24.log': 'logs' });
  });

  it('看过以后又有改动的、删到一半失败的，都说出来，别的照删', async () => {
    const path = worktree('busy');
    const survey = await surveyData(root);
    put(join(path, 'new.txt'));
    const result = await removeData(root, survey, async (item) => {
      if (item.kind === 'memory') throw new Error('EBUSY');
      rmSync(item.path, { recursive: true });
    });
    expect(result).toEqual({ done: true, left: [path, join(root, 'memory', 'proj-1.db')], databaseGone: true });
    expect(existsSync(join(path, 'new.txt'))).toBe(true);
    expect(existsSync(join(root, 'artifacts'))).toBe(false);
  });

  it('凭据的名字：库读不了也有飞书和 Telegram 那两项', () => {
    expect(credentialNames(root)).toEqual(['paldock/feishu', 'paldock/telegram']);
  });
});
