import { longPath } from '@paldock/platform';
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { windowsWords } from './windows-words.js';

const REAL: Record<string, string> = { 'RUNNER~1': 'runneradmin', 'ENV~1': '.env', 'SSH~1': '.ssh', 'MYDOCU~1': 'My Documents' };
const long: typeof longPath = (path, base) => longPath(path, base, (p) => REAL[/[^\\/]+$/.exec(p)![0]]);
const exists = (path: string) => path === 'c:/Users';
const posix = (c: string) => windowsWords(c, 'posix', ['C:/repo'], long, exists);
const powershell = (c: string) => windowsWords(c, 'powershell', ['C:/repo'], long, exists);

describe('Windows 上同一个文件的几种写法', () => {
  it.each([
    ['cat ENV~1', 'cat .env'],
    ['cat "SSH~1/id_rsa" | head', 'cat ".ssh/id_rsa" | head'],
    ['cat .env::$DATA', 'cat .env'],
    ['cd /c/Users/RUNNER~1/repo && ls', 'cd C:/Users/runneradmin/repo && ls'],
    ['cat C:/MYDOCU~1/a.txt', 'cat "C:/My Documents/a.txt"'],
    ['cat < ENV~1', 'cat < .env'],
    ['x=ENV~1; cat $x', 'x=.env; cat $x'],
    ['cat .env. && cat conf./.env..', 'cat .env && cat conf/.env'],
    ['cat ".env " ".ENV. ."', 'cat ".env" ".ENV"'],
    ['cat ENV~1.', 'cat .env'],
  ])('bash：%s', (command, plain) => {
    expect(posix(command)).toBe(plain);
  });

  it.each([
    ['Get-Content ENV~1', 'Get-Content .env'],
    ["Get-Content 'C:/Users/RUNNER~1/a.txt'", "Get-Content 'C:/Users/runneradmin/a.txt'"],
    ['Get-Content .env::$DATA', 'Get-Content .env'],
  ])('PowerShell：%s', (command, plain) => {
    expect(powershell(command)).toBe(plain);
  });

  it.each(['pnpm --filter pa... rel', 'pnpm -F "pa..." rel', 'pnpm --filter=pa... rel', 'pnpm "--filter=pa..." rel', 'pnpm "--filter" pa^... rel', 'pnpm --filter "{packages/pa}..." rel', 'pnpm --filter {./packages/pa}... rel', 'pnpm --filter-prod pa... rel', 'cat a.txt && pnpm --filter pa... rel', 'pnpm -r --filter pa... --filter "@x/pb..." run rel'])('选包的写法原样：%s', (command) => {
    expect(posix(command)).toBe(command);
    expect(powershell(command)).toBe(command);
  });

  it.each(['cmd /c "findstr /d:keys x id_rsa"', 'cmd /c "type a.txt & rd /s /q src"', 'bash -c "cat README.md /etc/hosts"', "bash -c 'rm -rf src /x'", 'node -e "f(1) / 2"', "node <<'EOF'\nx('rm -rf ..')\nEOF", "x('cat ./.env ../a')", "x('git add .')", "x('/bin/rm -rf ../*')", 'node -e "x(\'rm -rf ../a\')"'])('整条命令写在引号里：词和词之间的空格不动：%s', (command) => {
    expect(posix(command)).toBe(command);
    expect(powershell(command)).toBe(command);
  });

  it.each([
    ['cmd /c "type ENV~1"', 'cmd /c "type .env"'],
    ['cmd /c "type .env::$DATA & dir"', 'cmd /c "type .env & dir"'],
    ["bash -c 'cat ENV~1. README.md'", "bash -c 'cat .env README.md'"],
    ['bash -c "cat \'.env::$DATA\'"', 'bash -c "cat \'.env\'"'],
    ['powershell -Command "gc ENV~1 | select -first 1"', 'powershell -Command "gc .env | select -first 1"'],
    ['cmd /c "type C:/MYDOCU~1/a.txt"', 'cmd /c "type \'C:/My Documents/a.txt\'"'],
  ])('整条命令写在引号里：里面的词照样换：%s', (command, plain) => {
    expect(posix(command).replace(/\\"/g, "'")).toBe(plain);
    expect(powershell(command)).toBe(plain);
  });

  it.each([
    ['bash -c "cat /c/Users/RUNNER~1/.aws/credentials"', 'bash -c "cat C:/Users/runneradmin/.aws/credentials"'],
    ['bash -c "cat \\"ENV~1\\" $X"', 'bash -c "cat \\".env\\" $X"'],
    ['eval "cat ENV~1"', 'eval "cat .env"'],
    [`bash -c "bash -c 'cat ENV~1'"`, `bash -c "bash -c 'cat .env'"`],
  ])('整条命令写在引号里（bash）：%s', (command, plain) => {
    expect(posix(command)).toBe(plain);
  });

  it.each(['Get-Content .en`v', 'powershell -Command "Get-Content .en`v"', 'echo `npm run x`', 'cmd /c "echo a@b!c x§y"'])('没换的词不加引号：%s', (command) => {
    expect(posix(command)).toBe(command);
    expect(powershell(command)).toBe(command);
  });

  it('整条命令写在引号里：里面 cd 去的目录也找', () => {
    const at: typeof longPath = (path, base) => (base === resolve('/repo/conf') ? path.replace('ENV~1', '.env') : path);
    expect(windowsWords('bash -c "cd conf && cat ENV~1"', 'posix', ['/repo'], at, () => false)).toBe('bash -c "cd conf && cat .env"');
  });

  it.each(['bash -c "pnpm --filter pa... rel"', "bash -c 'pnpm -F \"pa...\" rel'", 'bash -c "pnpm -F \\"pa...\\" rel"', 'cmd /c "pnpm --filter=pa... run rel"'])('整条命令写在引号里：选包的写法原样：%s', (command) => {
    expect(posix(command)).toBe(command);
  });

  it('目录名末尾的空格：去掉以后真有这个文件才去', () => {
    const at = (c: string) => windowsWords(c, 'powershell', ['/repo'], long, (path) => /[\\/]repo[\\/]conf[\\/]\.env$/.test(path));
    expect(at('Get-Content "conf /.env"')).toBe('Get-Content "conf/.env"');
    expect(at('Get-Content "conf. /.env. "')).toBe('Get-Content "conf/.env"');
    expect(at('Get-Content "docs /.env"')).toBe('Get-Content "docs /.env"');
  });

  it.each([['grep -e KEY -F .env...', 'grep -e KEY -F .env'], ['pnpm exec grep -e KEY -F conf/.env.', 'pnpm exec grep -e KEY -F conf/.env'], ['cat --filter pa... .env...', 'cat --filter pa .env'], ['pnpm shx -F .env...', 'pnpm shx -F .env'], ['pnpm -r bat -F conf/.env...', 'pnpm -r bat -F conf/.env'], ['pnpm run m --filter .env...', 'pnpm run m --filter .env'], ['pnpm --filter pa... rel; cat -F .env...', 'pnpm --filter pa... rel; cat -F .env']])('写在后面的凭据文件照样去掉：%s', (command, plain) => {
    expect(posix(command)).toBe(plain);
  });

  it.each(['cat README.md', 'git show HEAD~1:a.txt', 'git diff HEAD~2', 'cat //server/share/ENV~1', "sed -n '/a/p' x", "sed -n '/c/p' x", 'cmd /c dir', 'echo "a b" > out.txt', 'cat a~1.txt', 'npm test 2>&1 | tail -5', 'ls . .. ./ ../ ../..', 'go test ./...', 'cut -d" " -f1 a', 'cat ./.gitignore', 'cat {./a,./b}/x', 'x --dir=../a', 'x "--dir=./a"', 'make -C./a', 'curl -d @./a x', 'bash -c "cat <./a"'])('不相干的原样：%s', (command) => {
    expect(posix(command)).toBe(command);
  });
});
