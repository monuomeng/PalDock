import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
      'cat .env', 'head -5 .env', 'cat ./conf/.env.local', 'cat conf/server.key', 'cat .e*', 'cat .en[v]', 'cat .{env,x}', 'cat conf/.env*', 'cat < .env', 'cat .env | grep A', 'grep A .env', 'grep -e A .env',
      'cd conf && cat .env.local', 'cat ".env"', "cat '.e'nv", 'F=.env; cat $F', 'source .env && env', '. ./.env', 'export $(cat .env | xargs)', 'echo $(cat .env)', 'echo `cat .env`', 'ls .env | xargs cat',
      `node -e "console.log(require('fs').readFileSync('.env','utf8'))"`, `python3 -c "print(open('.env').read())"`, 'node --env-file=.env -p process.env.A', 'cp .env /tmp/x', 'cp .env copy.txt && cat copy.txt',
      'git diff --no-index /dev/null .env', 'git show HEAD:.env', 'base64 .env', 'awk 1 .env', "sed -n '1,5p' .env", 'npm test; cat .env', 'cat README.md\ncat .env', 'docker compose --env-file .env config',
    ];
    for (const c of list) expect(kind(c), c).toBe('read');
    for (const c of ['Get-Content .env', 'gc .env -Raw', 'Get-Content -Path:.env', 'type .env', 'Get-Content *', 'gci .env | gc', 'Select-String -Pattern A -Path .env', '[IO.File]::ReadAllText(".env")']) expect(kind(c, root, 'powershell'), c).toBe('read');
  });

  it('不知道执行器在哪个目录：项目里有同名的就算', () => {
    expect(credentialRead('cat server.key', { cwd: undefined, root, shell: 'posix', sensitive })?.kind).toBe('read');
    expect(credentialRead('cat other.key', { cwd: undefined, root, shell: 'posix', sensitive })).toBeNull();
  });

  it('只看名字、只写、样例、程序自己用、只是提到：不算', () => {
    const list = [
      'ls -la .env', 'test -f .env && echo yes', '[ -f .env ] || cp .env.example .env', 'cp .env.example .env', 'cat .env.example', 'diff .env.example README.md', 'git check-ignore .env', 'git status --short', 'git add .gitignore',
      'git commit -m "ignore .env files"', 'echo "A=1" >> .env', 'rm .env', 'node --env-file=.env server.js', 'docker compose --env-file .env up -d', 'grep -n ".env" .gitignore README.md', 'grep -rn "process.env" src', 'rg "\\.env" src',
      'npm test', 'cat *', 'cat src/*', "awk '{print $1}' README.md", "awk '{\nprint $1\n}' README.md", 'cat ".e*"', 'cat README.md', 'find . -name .env', 'find . -name "*.ts" | xargs cat', 'node -e "console.log(process.env.HOME, a.key)"', 'touch .env', 'cat no-such.pem',
    ];
    for (const c of list) expect(kind(c), c).toBeNull();
    for (const c of ['Test-Path .env', 'Get-ChildItem -Force', 'Get-Content README.md', 'Copy-Item .env.example .env']) expect(kind(c, root, 'powershell'), c).toBeNull();
  });

  it('递归搜索：会扫到又没排除的算，排除了、限定了文件、目录里没有的不算', () => {
    for (const c of ['grep -r A .', 'grep -rn "x"', 'grep -R x . | head', 'grep --recursive x conf', 'rg --hidden x', 'rg -uu x .', 'find . -type f | xargs cat', 'find . -type f -exec cat {} +', "grep -rn --exclude='.env' x .", 'cd conf && grep -r x .']) expect(kind(c), c).toBe('sweep');
    for (const c of ['Get-ChildItem -Recurse | Select-String x', 'gci . -r | gc']) expect(kind(c, root, 'powershell'), c).toBe('sweep');
    expect(kind('findstr /s /i x *.*', root, 'powershell')).toBe('sweep');
    for (const c of ['grep -rn x src', "grep -rn --include='*.ts' x .", 'grep -rn --include=*.{ts,tsx} x .', "grep -rn --exclude='.env*' --exclude='*.key' x .", 'grep -rn --exclude-dir=conf --exclude=.env x .', 'rg x', 'git grep x', "rg --hidden -g '*.ts' x", "rg --hidden -g '!.env*' -g '!*.key' x", 'findstr /s x *.ts']) expect(kind(c), c).toBeNull();
    expect(kind('Get-ChildItem -Recurse -Include *.ts | Select-String x', root, 'powershell')).toBeNull();
  });

  it('照提示加上排除项再来就放过', () => {
    for (const c of ['grep -rn x .', 'rg --hidden x .']) {
      const found = credentialRead(c, { cwd: root, root, shell: 'posix', sensitive });
      const options = found?.kind === 'sweep' ? found.hint.replace('加上 ', '') : '';
      expect(options, c).not.toBe('');
      expect(kind(`${c} ${options}`), c).toBeNull();
    }
  });

  it('读文件的工具：点名的算读，Grep 看内容才算扫', () => {
    const ask = (path: string, input: object) => toolRead({ nativeRequestId: 'x', kind: 'permissions', summary: '', detail: JSON.stringify(input), readPaths: [path] }, { cwd: root, root, sensitive })?.kind ?? null;
    expect(ask(join(root, '.env'), {})).toBe('read');
    expect(ask(join(root, '.env.example'), {})).toBeNull();
    expect(ask(root, { pattern: 'x', output_mode: 'content' })).toBe('sweep');
    expect(ask(root, { pattern: 'x' })).toBeNull();
    expect(ask(root, { pattern: 'x', output_mode: 'content', glob: '*.ts' })).toBeNull();
    expect(ask(join(root, 'src'), { pattern: 'x', output_mode: 'content' })).toBeNull();
  });
});

describe('给执行器的脱敏结果', () => {
  it('变量名：不带值，跨行的值和整块私钥里的行不当成名字', () => {
    const file = join(root, '.env.names');
    writeFileSync(file, 'A=secret1\nexport B_2="x y"\n# C=1\n D = 3\nKEY="line1\nSECRETPART=abc\nend"\nPEM=-----BEGIN KEY-----\nMIIEabc=\n-----END KEY-----\nLAST=1\n1BAD=2\n');
    expect(envNames(file)).toEqual(['A', 'B_2', 'D', 'KEY', 'PEM', 'LAST']);
    rmSync(file);
  });

  it('远端地址：去掉用户名、口令和查询串，git@ 留着', () => {
    expect(redactRemote('origin\thttps://u:p@github.com/a/b.git (fetch)')).toBe('origin\thttps://github.com/a/b.git (fetch)');
    expect(redactRemote('https://ghp_x@github.com/a/b')).toBe('https://github.com/a/b');
    expect(redactRemote('https://h/a?token=1')).toBe('https://h/a');
    for (const same of ['git@github.com:a/b.git', 'ssh://git@github.com/a/b', 'https://github.com/a/b.git']) expect(redactRemote(same)).toBe(same);
  });

  it('git remote -v：没有凭据换成只列名字的；有凭据给脱敏结果；换目录、换写法的不认', () => {
    const repo = mkdtempSync(join(tmpdir(), 'paldock-remote-'));
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo });
    git('init', '-q');
    git('remote', 'add', 'origin', 'https://github.com/a/b.git');
    expect(remoteLook('git status && git remote -v', repo)).toEqual({ command: 'git status && git remote' });
    expect(remoteLook('git remote get-url origin', repo)).toEqual({ command: 'git remote' });
    for (const c of ['cd x && git remote -v', 'git -C x remote -v', 'GIT_DIR=x git remote -v', 'git config --list', 'git remote']) expect(remoteLook(c, repo), c).toBeNull();
    git('remote', 'set-url', 'origin', 'https://u:tok@github.com/a/b.git');
    const look = remoteLook('git remote -v', repo);
    expect(JSON.stringify(look)).toContain('https://github.com/a/b.git');
    expect(JSON.stringify(look)).not.toContain('tok');
    rmSync(repo, { recursive: true, force: true });
  });
});
