import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { credentialRead, envNames, redactRemote, remoteLook, toolRead } from './credential-reads.js';
import { isSensitiveFor } from './sensitive-path.js';

let root: string;
const sensitive = (p: string) => isSensitiveFor(join(tmpdir(), 'no-such-data'), p);
const kind = (command: string, cwd: string | undefined = root, shell: 'posix' | 'powershell' = 'posix') => credentialRead(command, { cwd, root, shell, sensitive })?.kind ?? null;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'paldock-cred-'));
  for (const d of ['src', 'conf', 'node_modules/x']) mkdirSync(join(root, d), { recursive: true });
  const files = { '.env': 'A=1\n', '.env.example': 'A=\n', 'conf/.env.local': 'B=2\n', 'conf/server.key': 'k', 'src/a.ts': 'x', 'src/b.json': '{}', 'node_modules/x/test.pem': 'p', 'README.md': 'x' };
  for (const [f, text] of Object.entries(files)) writeFileSync(join(root, f), text);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('命令会不会把凭据读进来', () => {
  it('点名、通配、换写法、带目录、管道、内联脚本：都算读', () => {
    const list = [
      'cat .env', 'cat "$PWD/.env"', 'cat ${PWD}/.env', 'cat $(pwd)/.env', 'cd conf && cat "$PWD"/.env.local', 'head -5 .env', 'cat ./conf/.env.local', 'cat conf/server.key', 'cat .e*', 'cat .en[v]', 'cat .{env,x}', 'cat conf/.env*', 'cat < .env', 'cat .env | grep A', 'grep A .env', 'grep -e A .env',
      'cd conf && cat .env.local', 'cat ".env"', "cat '.e'nv", 'F=.env; cat $F', 'source .env && env', '. ./.env', 'export $(cat .env | xargs)', 'echo $(cat .env)', 'cd "$(cat .env)"', 'cd $(cat .env)', 'cd (cat .env)', 'Set-Location (gc .env)', 'Write-Output (gc .env)', 'echo `cat .env`', 'ls .env | xargs cat',
      `node -e "console.log(require('fs').readFileSync('.env','utf8'))"`, `python3 -c "print(open('.env').read())"`, 'node --env-file=.env -p process.env.A', 'cp .env /tmp/x', 'cp .env copy.txt && cat copy.txt',
      'git diff --no-index /dev/null .env', 'git show HEAD:.env', 'base64 .env', 'awk 1 .env', "sed -n '1,5p' .env", 'npm test; cat .env', 'cat README.md\ncat .env', 'docker compose --env-file .env config',
    ];
    for (const c of list) expect.soft(kind(c), c).toBe('read');
    for (const c of ['Get-Content .env', 'gc .env -Raw', 'Get-Content -Path:.env', 'type .env', 'Get-Content *', 'gci .env | gc', 'Select-String -Pattern A -Path .env', '[IO.File]::ReadAllText(".env")']) expect.soft(kind(c, root, 'powershell'), c).toBe('read');
  });

  it('外面套一层 bash -c、cmd /c：里面再加一层引号也认得，只看名字的还是不算', () => {
    for (const c of ['bash -c "cat .env"', 'bash -c "cat \\".env\\""', 'bash -c "grep KEY \\".env\\" | head -2"', 'bash -euo pipefail -c "cat ./\\".env\\""', 'npm test && sh -c "head -3 \\".env\\""', `bash -c "bash -c 'cat \\".env\\"'"`]) expect.soft(kind(c), c).toBe('read');
    for (const c of ['bash -c "ls -la \\".env\\""', 'bash -c "echo \\".env\\" >> .gitignore"', 'bash -c "cat \\"README.md\\""', 'bash -c "npm test 2>&1 | tail -5"', 'bash -c "ls -la \\"$DIR/.env\\""', 'bash -c "test -f \\"$DIR/.env\\" && echo yes"']) expect.soft(kind(c), c).toBeNull();
  });

  it('整行由 PowerShell 解析时反斜杠不是转义：字符串到 \\" 就结束，后面那句照样看', () => {
    for (const c of ['bash -c "echo \\"; cat .env; echo \\""', 'cmd /c "echo \\"; cat .env; echo \\""', 'bash -c "echo \\"; Get-Content .env; echo \\""']) expect.soft(kind(c, root, 'powershell'), c).toBe('read');
    // 外壳的字样自己就在一段引号里：引号没配好对，原文照旧看
    expect.soft(kind(`grep 'bash -c "' .env \\"x\\" "y"`)).toBe('read');
  });

  it('不知道执行器在哪个目录：项目里有同名的就算', () => {
    expect.soft(credentialRead('cat server.key', { cwd: undefined, root, shell: 'posix', sensitive })?.kind).toBe('read');
    expect.soft(credentialRead('cat other.key', { cwd: undefined, root, shell: 'posix', sensitive })).toBeNull();
  });

  it('只看名字、只写、样例、程序自己用、只是提到：不算', () => {
    const list = [
      'ls -la .env', 'test -f .env && echo yes', '[ -f .env ] || cp .env.example .env', 'cp .env.example .env', 'cat .env.example', 'diff .env.example README.md', 'git check-ignore .env', 'git status --short', 'git add .gitignore',
      'git commit -m "ignore .env files"', 'echo "A=1" >> .env', 'rm .env', 'node --env-file=.env server.js', 'docker compose --env-file .env up -d', 'grep -n ".env" .gitignore README.md', 'grep -rn "process.env" src', 'rg "\\.env" src',
      'npm test', 'cat *', 'cat src/*', "awk '{print $1}' README.md", "awk '{\nprint $1\n}' README.md", 'cat ".e*"', 'cat README.md', 'find . -name .env', 'find . -name "*.ts" | xargs cat', 'node -e "console.log(process.env.HOME, a.key)"', 'touch .env', 'cat no-such.pem',
    ];
    for (const c of list) expect.soft(kind(c), c).toBeNull();
    for (const c of ['Test-Path .env', 'Get-ChildItem -Force', 'Get-Content README.md', 'Copy-Item .env.example .env']) expect.soft(kind(c, root, 'powershell'), c).toBeNull();
  });

  it('递归搜索：会扫到又没排除的算，排除了、限定了文件、目录里没有的不算', () => {
    for (const c of ['grep -r A .', 'grep -rn "x"', 'grep -R x . | head', 'grep --recursive x conf', 'rg --hidden x', 'rg -uu x .', 'rg x', "rg --hidden -g '.en[v]' x", "rg --hidden -g '!*' -g '*' x", "grep -rn --include='.{env,txt}' x .", 'find . -type f | xargs cat', 'find . -type f -exec cat {} +', "grep -rn --exclude='.env' x .", 'cd conf && grep -r x .']) expect.soft(kind(c), c).toBe('sweep');
    for (const c of ['Get-ChildItem -Recurse | Select-String x', 'gci . -r | gc']) expect.soft(kind(c, root, 'powershell'), c).toBe('sweep');
    expect.soft(kind('findstr /s /i x *.*', root, 'powershell')).toBe('sweep');
    for (const c of ['grep -rn x src', "grep -rn --include='*.ts' x .", 'grep -rn --include=*.{ts,tsx} x .', "grep -rn --exclude='.env*' --exclude='*.key' x .", 'grep -rn --exclude-dir=conf --exclude=.env x .', 'rg x src', 'cat README.md | rg x', 'rg x README.md', 'rg --files --hidden', "rg --hidden -g '*.ts' x", "rg --hidden -g '!.env*' -g '!*.key' x", 'findstr /s x *.ts']) expect.soft(kind(c), c).toBeNull();
    expect.soft(kind('Get-ChildItem -Recurse -Include *.ts | Select-String x', root, 'powershell')).toBeNull();
  });

  it('照提示加上排除项再来就放过', () => {
    for (const c of ['grep -rn x .', 'rg --hidden x .']) {
      const found = credentialRead(c, { cwd: root, root, shell: 'posix', sensitive });
      const options = found?.kind === 'sweep' ? found.hint.replace('加上 ', '') : '';
      expect.soft(options, c).not.toBe('');
      expect.soft(kind(`${c} ${options}`), c).toBeNull();
    }
  });

  it('读文件的工具：点名的算读，Grep 看内容才算扫', () => {
    const ask = (path: string, input: object) => toolRead({ nativeRequestId: 'x', kind: 'permissions', summary: '', detail: JSON.stringify(input), readPaths: [path] }, { cwd: root, root, sensitive })?.kind ?? null;
    expect.soft(ask(join(root, '.env'), {})).toBe('read');
    expect.soft(ask(join(root, '.env.example'), {})).toBeNull();
    expect.soft(ask(root, { pattern: 'x', output_mode: 'content' })).toBe('sweep');
    expect.soft(ask(root, { pattern: 'x' })).toBeNull();
    expect.soft(ask(root, { pattern: 'x', output_mode: 'content', glob: '*.ts' })).toBeNull();
    expect.soft(ask(join(root, 'src'), { pattern: 'x', output_mode: 'content' })).toBeNull();
  });
});

describe('给执行器的脱敏结果', () => {
  it('变量名：不带值，跨行的值和整块私钥里的行不当成名字', () => {
    const file = join(root, '.env.names');
    writeFileSync(file, 'A=secret1\nexport B_2="x y"\n# C=1\n D = 3\nKEY="line1\nSECRETPART=abc\nend"\nPEM=-----BEGIN KEY-----\nMIIEabc=\n-----END KEY-----\nLAST=1\n1BAD=2\n');
    expect.soft(envNames(file)).toEqual(['A', 'B_2', 'D', 'KEY', 'PEM', 'LAST']);
    rmSync(file);
  });

  it('远端地址：去掉用户名、口令和查询串，git@ 留着', () => {
    expect.soft(redactRemote('origin\thttps://u:p@github.com/a/b.git (fetch)')).toBe('origin\thttps://github.com/a/b.git (fetch)');
    expect.soft(redactRemote('https://ghp_x@github.com/a/b')).toBe('https://github.com/a/b');
    expect.soft(redactRemote('https://h/a?token=1')).toBe('https://h/a');
    for (const same of ['git@github.com:a/b.git', 'ssh://git@github.com/a/b', 'https://github.com/a/b.git']) expect.soft(redactRemote(same)).toBe(same);
  });

  it('git remote -v：没有凭据换成只列名字的；有凭据给脱敏结果；换目录、换写法的不认', () => {
    const repo = mkdtempSync(join(tmpdir(), 'paldock-remote-'));
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo });
    git('init', '-q');
    git('remote', 'add', 'origin', 'https://github.com/a/b.git');
    expect.soft(remoteLook('git status && git remote -v', repo)).toEqual({ command: 'git status && git remote' });
    expect.soft(remoteLook('git remote get-url origin', repo)).toEqual({ command: 'git remote' });
    for (const c of ['cd x && git remote -v', 'git -C x remote -v', 'GIT_DIR=x git remote -v', 'git config --list', 'git remote']) expect.soft(remoteLook(c, repo), c).toBeNull();
    git('remote', 'set-url', 'origin', 'https://u:tok@github.com/a/b.git');
    const look = remoteLook('git remote -v', repo);
    expect.soft(JSON.stringify(look)).toContain('https://github.com/a/b.git');
    expect.soft(JSON.stringify(look)).not.toContain('tok');
    rmSync(repo, { recursive: true, force: true });
  });
});

// 期望来自真的工具（2026-12-31：ripgrep 14.1、git、Claude Code 2.1.358 的 Grep 工具，对着同样的文件跑一遍看读到了谁）
describe('搜索会不会扫到凭据，和各工具真的读得到的范围一致', () => {
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  const put = (f: string, text = 'KEY=1\n') => (mkdirSync(join(repo, f, '..'), { recursive: true }), writeFileSync(join(repo, f), text));
  /** 给出来的是这个系统上的真实路径（后面要拿去读、去比），比对时统一写成 / 。 */
  const shown = (f: string) => f.slice(repo.length + 1).replaceAll('\\', '/');
  const files = (command: string, cwd = repo) => {
    const found = credentialRead(command, { cwd, root: repo, shell: 'posix', sensitive });
    return (found?.files ?? []).map((f) => shown(f)).sort();
  };
  const grep = (input: object = {}, dir = '') => {
    const found = toolRead({ nativeRequestId: 'r', kind: 'permissions', summary: '', readPaths: [join(repo, dir)], detail: JSON.stringify({ pattern: 'KEY', output_mode: 'content', ...input }) }, { cwd: repo, root: repo, sensitive });
    return { files: (found?.files ?? []).map((f) => shown(f)).sort(), hint: found?.kind === 'sweep' ? found.hint : '' };
  };
  const ALL = ['.env', '.hidden/server.key', 'server.key', 'sub/.env'];
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'paldock-reach-'));
    git('init', '-q');
    for (const f of [...ALL, 'plain.txt', 'sub/a.ts']) put(f);
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));
  const ignore = () => put('.gitignore', '.env\nserver.key\n');

  it('被忽略的：rg、git grep、Grep 工具读不到，不拦；grep -r 和放开忽略的写法照旧拦', () => {
    ignore();
    for (const c of ['rg KEY', 'rg KEY .', 'rg KEY sub', 'rg --hidden KEY', 'rg -. KEY', 'git grep KEY', 'git grep --untracked KEY', 'rg -n KEY | head']) expect.soft(files(c), c).toEqual([]);
    expect.soft(files('rg --no-ignore KEY')).toEqual(['server.key']);
    expect.soft(files('rg -u KEY')).toEqual(['server.key']);
    for (const c of ['rg -uu KEY', 'rg --hidden --no-ignore KEY .', 'grep -r KEY .', 'git grep --no-index KEY', "rg -g '**/*' KEY", "rg -g '*' KEY"]) expect.soft(files(c), c).toEqual(ALL);
    // 写明要搜的 glob 盖过忽略规则和点开头
    expect.soft(files("rg -g '*.key' KEY")).toEqual(['.hidden/server.key', 'server.key']);
    expect.soft(files("rg -g '.env' KEY")).toEqual(['.env', 'sub/.env']);
    expect.soft(files("rg -g 'sub/**' KEY")).toEqual(['sub/.env']);
    expect.soft(files("rg -g '*.ts' KEY")).toEqual([]);
    // 搜索工具自己的忽略文件里写了「不忽略」：说不准，按会读算
    put('.rgignore', '!server.key\n');
    expect.soft(files('rg KEY')).toEqual(['server.key']);
  });

  it('没忽略的：rg 只跳过点开头的，git grep 只看已跟踪的', () => {
    expect.soft(files('rg KEY')).toEqual(['server.key']);
    expect.soft(files('rg --hidden KEY')).toEqual(ALL);
    expect.soft(files('git grep KEY')).toEqual([]);
    expect.soft(files('git grep --untracked KEY')).toEqual(ALL);
    git('add', '-f', '.env');
    expect.soft(files('git grep KEY')).toEqual(['.env']);
    expect.soft(files("git grep KEY -- '*.ts'")).toEqual([]);
    expect.soft(files('git grep KEY sub')).toEqual([]);
  });

  it('Grep 工具：点开头的也读；从子目录搜时上级的忽略规则不管用；照说明改 glob 就放过', () => {
    expect.soft(grep().files).toEqual(ALL);
    expect.soft(grep({ glob: '*.txt' }).files).toEqual([]);
    for (const glob of [undefined, '*.{txt,key}']) {
      const { hint } = grep(glob ? { glob } : {});
      const add = /加上 (.+)$/.exec(hint)![1]!;
      expect.soft(grep({ glob: glob ? `${glob} ${add}` : add }).files, hint).toEqual([]);
    }
    // 排除写在前面、后面又写了要搜的：后面的算数
    expect.soft(grep({ glob: '!.env *' }).files).toEqual(ALL);
    ignore();
    expect.soft(grep().files).toEqual([]);
    expect.soft(grep({ glob: '!*.txt' }).files).toEqual([]);
    expect.soft(grep({ glob: '*.{txt,key}' }).files).toEqual(['.hidden/server.key', 'server.key']);
    expect.soft(grep({}, 'sub').files).toEqual(['sub/.env']);
    put('sub/.gitignore', '.env\n');
    expect.soft(grep({}, 'sub').files).toEqual([]);
    expect.soft(grep({ output_mode: 'files_with_matches' }, 'sub').files).toEqual([]);
  });

  it('照说明加上排除项再来就放过（命令行）', () => {
    git('add', '-f', '.');
    for (const c of ['git grep KEY', 'git grep KEY -- .', 'rg --hidden KEY', 'grep -r KEY .', "rg -g '*.key' KEY"]) {
      const found = credentialRead(c, { cwd: repo, root: repo, shell: 'posix', sensitive });
      const add = /加上 (.+)$/.exec(found?.kind === 'sweep' ? found.hint : '')![1]!;
      expect.soft(files(`${c} ${add}`), `${c} ${add}`).toEqual([]);
    }
  });
});

it('变量名：没加引号折成多行的密钥，哪一行都不说出去', () => {
  const file = join(root, 'keys.env');
  writeFileSync(file, ['A_KEY=QUJDREVGR0hJSktM', 'TU5PUFFSU1RVVldY', 'WVoxMjM0NTY3ODk=', 'zmfrzxlubw==', 'Mixed=', 'URL=x', 'EMPTY=', 'lower='].join('\n'));
  expect.soft(envNames(file)).toEqual(['A_KEY', 'URL', 'EMPTY', 'lower']);
});
