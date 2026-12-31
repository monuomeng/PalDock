import { longPath } from '@paldock/platform';
import { describe, expect, it } from 'vitest';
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

  it.each(['cat README.md', 'git show HEAD~1:a.txt', 'git diff HEAD~2', 'cat //server/share/ENV~1', "sed -n '/a/p' x", "sed -n '/c/p' x", 'cmd /c dir', 'echo "a b" > out.txt', 'cat a~1.txt', 'npm test 2>&1 | tail -5', 'ls . .. ./ ../ ../..', 'go test ./...', 'cut -d" " -f1 a', 'cat ./.gitignore'])('不相干的原样：%s', (command) => {
    expect(posix(command)).toBe(command);
  });
});
