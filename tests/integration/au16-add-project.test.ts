/**
 * AU-16 添加项目（离线）：三种方式各一条；普通文件夹确认后才初始化，取消不留下任何改动；
 * 系统目录、和数据目录重叠照旧拒绝；报错写「怎么办」。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { TaskService } from '@paldock/application';
import { FIRST_COMMIT_MESSAGE } from '@paldock/domain';
import { systemDirectories } from '@paldock/platform';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let root: string;
let dataRoot: string;
let store: Store;
let tasks: TaskService;

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'paldock-au16-')));
  dataRoot = join(root, 'data');
  mkdirSync(dataRoot);
  store = await openStore(':memory:');
  tasks = new TaskService({ store, supervisor: {} as never, dataRoot, publish: () => {} } as ConstructorParameters<typeof TaskService>[0]);
});

afterEach(() => {
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
const folder = (name: string, files: Record<string, string> = {}) => {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
};
const listing = (dir: string) => readdirSync(dir).sort();

describe('添加项目（AU-16）', () => {
  it('选已有的 git 仓库：看一下是「可以直接添加」、没有要做的事；添加后登记成项目', async () => {
    const dir = folder('ready', { 'a.txt': 'a\n' });
    git(dir, 'init', '-q');
    git(dir, 'add', '-A');
    git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
    expect(await tasks.inspectFolder(dir)).toEqual({ path: dir, state: 'repo', steps: [], ignore: [], fileCount: 0 });
    const ws = await tasks.addWorkspace(dir);
    expect(ws).toMatchObject({ rootPath: dir, name: 'ready' });
  });

  it('选普通文件夹：先说要做什么（初始化、.gitignore、第一次提交）；不确认就什么都不改；确认后初始化并登记', async () => {
    const dir = folder('plain', { 'package.json': '{}\n', 'src/index.js': 'console.log(1)\n', 'node_modules/x/index.js': 'x\n', '.env': 'TOKEN=1\n' });
    const before = listing(dir);
    const view = await tasks.inspectFolder(dir);
    expect(view.state).toBe('folder');
    expect(view.ignore).toEqual(expect.arrayContaining(['node_modules/', '.env']));
    // node_modules 不数；.env 会被 .gitignore 挡掉，但数文件时还在（数的是文件夹里有的）
    expect(view.fileCount).toBe(3);
    expect(view.steps[0]).toContain('初始化 git');
    expect(view.steps.join('\n')).toContain(`把现有的 3 个文件做第一次提交，说明写「${FIRST_COMMIT_MESSAGE}」`);
    // 取消 = 不调用初始化：看一下不留下任何改动
    expect(listing(dir)).toEqual(before);
    await expect(tasks.addWorkspace(dir)).rejects.toThrow(/还不是 git 仓库.*帮你初始化/);

    const ws = await tasks.initializeProject(dir, view);
    expect(ws.rootPath).toBe(dir);
    expect(git(dir, 'log', '--format=%s')).toBe(FIRST_COMMIT_MESSAGE);
    expect(git(dir, 'ls-files').split('\n').sort()).toEqual(['.gitignore', 'package.json', 'src/index.js']);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('node_modules/');
    // 你确认时看到的是「普通文件夹」，现在已经是仓库了：再点一次不重做
    await expect(tasks.initializeProject(dir, view)).rejects.toThrow(/和你确认时不一样/);
  });

  it('确认后文件有变化：要做的事和你看到的不一样，不做', async () => {
    const dir = folder('changed', { 'a.txt': 'a\n' });
    const view = await tasks.inspectFolder(dir);
    writeFileSync(join(dir, 'b.txt'), 'b\n');
    await expect(tasks.initializeProject(dir, view)).rejects.toThrow(/和你确认时不一样/);
    expect(existsSync(join(dir, '.git'))).toBe(false);
  });

  it('已有 .gitignore 但没挡 .env：只在末尾补上密钥规则，原有内容不动', async () => {
    const dir = folder('secret', { '.gitignore': 'dist/', '.env': 'TOKEN=1\n', 'dist/out.js': 'x\n', 'a.txt': 'a\n' });
    const view = await tasks.inspectFolder(dir);
    expect(view.ignore).toEqual(['.env']);
    expect(view.fileCount).toBe(3); // .gitignore、.env、a.txt；dist/ 按已有规则不数
    expect(view.steps.join('\n')).toContain('在已有的 .gitignore 末尾补上');
    await tasks.initializeProject(dir, view);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('dist/\n.env\n');
    expect(git(dir, 'ls-files').split('\n').sort()).toEqual(['.gitignore', 'a.txt']);
  });

  it('第一次提交失败：撤掉补的 .gitignore 和暂存区，仓库回到原样', async () => {
    const dir = folder('hooked', { '.gitignore': 'x/\n', '.env': 'k\n', 'a.txt': 'a\n' });
    git(dir, 'init', '-q');
    writeFileSync(join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const view = await tasks.inspectFolder(dir);
    await expect(tasks.initializeProject(dir, view)).rejects.toThrow(/已撤掉这次的改动/);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('x/\n');
    expect(git(dir, 'ls-files')).toBe('');
    expect(existsSync(join(dir, '.git'))).toBe(true);
  });

  it('还没提交过的仓库：只做第一次提交（已有 .gitignore 不动）', async () => {
    const dir = folder('nocommit', { 'a.txt': 'a\n', '.gitignore': 'secret/\n', 'secret/key': 'k\n' });
    git(dir, 'init', '-q');
    await expect(tasks.addWorkspace(dir)).rejects.toThrow(/还没有任何提交.*第一次提交/);
    const view = await tasks.inspectFolder(dir);
    expect(view).toMatchObject({ state: 'no_commit', ignore: [] });
    expect(view.steps.some((s) => s.includes('初始化 git'))).toBe(false);
    await tasks.initializeProject(dir, view);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('secret/\n');
    expect(git(dir, 'ls-files').split('\n').sort()).toEqual(['.gitignore', 'a.txt']);
  });

  it('新建空项目：建文件夹、README、.gitignore，初始化并做第一次提交，登记；名字不合法或已存在时说怎么办，不建任何东西', async () => {
    const parent = folder('projects');
    const ws = await tasks.createProject(parent, ' 贪吃蛇 ');
    const dir = join(parent, '贪吃蛇');
    expect(ws).toMatchObject({ rootPath: dir, name: '贪吃蛇' });
    expect(git(dir, 'ls-files').split('\n').sort()).toEqual(['.gitignore', 'README.md']);
    expect(git(dir, 'log', '--format=%s')).toBe(FIRST_COMMIT_MESSAGE);
    await expect(tasks.createProject(parent, '贪吃蛇')).rejects.toThrow(/已经存在了.*换个名字/);
    await expect(tasks.createProject(parent, 'a/b')).rejects.toThrow(/不能有/);
    await expect(tasks.createProject(parent, 'con')).rejects.toThrow(/保留的设备名/);
    await expect(tasks.createProject(parent, '.git')).rejects.toThrow(/不能叫 .git/);
    await expect(tasks.createProject(parent, '-x')).rejects.toThrow(/不能以「-」开头/);
    expect(listing(parent)).toEqual(['贪吃蛇']);
    // 父文件夹包着数据目录可以（只看新文件夹本身），新文件夹落进数据目录不行
    expect((await tasks.createProject(root, 'beside-data')).rootPath).toBe(join(root, 'beside-data'));
    await expect(tasks.createProject(dataRoot, 'inside')).rejects.toThrow(/数据目录重叠/);
    expect(existsSync(join(dataRoot, 'inside'))).toBe(false);
  });

  it('照旧拒绝：系统目录、和数据目录重叠、仓库里的子文件夹、整个磁盘根；报错写怎么办', async () => {
    const system = systemDirectories().find((d) => existsSync(d))!;
    await expect(tasks.inspectFolder(system)).rejects.toThrow(/系统文件夹.*请选你自己的项目文件夹/);
    await expect(tasks.inspectFolder(dataRoot)).rejects.toThrow(/数据目录重叠/);
    await expect(tasks.inspectFolder(root)).rejects.toThrow(/数据目录重叠/);
    await expect(tasks.inspectFolder(join(root, 'missing'))).rejects.toThrow(/找不到这个文件夹.*新建项目/);
    const repo = folder('outer', { 'sub/a.txt': 'a\n' });
    git(repo, 'init', '-q');
    await expect(tasks.inspectFolder(join(repo, 'sub'))).rejects.toThrow(/仓库里的子文件夹.*仓库根目录/);
    const disk = parse(root).root;
    if (!systemDirectories().some((d) => d === disk)) await expect(tasks.inspectFolder(disk)).rejects.toThrow(/磁盘根目录|数据目录重叠/);
  });
});
