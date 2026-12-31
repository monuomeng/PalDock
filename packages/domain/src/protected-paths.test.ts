import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commandWords, protectedWriteHit } from './protected-paths.js';

const words = (command: string) => commandWords(command, '/p', '/home/u', posix.resolve);

describe('commandWords', () => {
  it('相对路径按工作目录解析，参数开关不算', () => {
    expect(words('cat .env')).toEqual(['/p/cat', '/p/.env']);
    expect(words('git log -p -- .env')).toContain('/p/.env');
  });

  it('git 的 <rev>:<path> 另外取出冒号后面的路径（2026-12-04）；盘符不算', () => {
    expect(words('git show HEAD:.env')).toContain('/p/.env');
    expect(words('git show HEAD~1:src/.env')).toContain('/p/src/.env');
    expect(words('git show main:config/secrets.pem')).toContain('/p/config/secrets.pem');
    expect(commandWords('type C:\\p\\a.txt', 'C:\\p', 'C:\\u', (base, p) => (/^[A-Za-z]:/.test(p) ? p : `${base}\\${p}`))).toEqual(['C:\\p\\type', 'C:\\p\\a.txt']);
  });
});

describe('protectedWriteHit：排除项和只读的段不是写入目标（2026-12-31 基线第 7 格）', () => {
  const isInside = (root: string, path: string) => path === root || path.startsWith(`${root}/`);
  const hit = (command: string, shell?: 'powershell' | 'posix') => protectedWriteHit({ kind: 'command', command }, { cwd: '/proj', protectedPaths: ['/proj/.git', '/other'], isInside, resolve: posix.resolve, shell });

  it('整个目录都不进去的搜索选项不算', () => {
    for (const c of [
      'grep -rn "cents" --include=* . --exclude-dir=node_modules --exclude-dir=.git -i',
      'grep -rn x . --exclude-dir={node_modules,.git}',
      "grep -rl x . --exclude-dir '.git' | xargs sed -i s/a/b/",
      "rg -l x -g '!.git/' -g '!**/dist/**' src | xargs sed -i s/a/b/",
    ])
      expect(hit(c), c).toBeNull();
  });

  it('只读的整条管道不连累后面的命令', () => {
    for (const c of ['cat .git/HEAD; npm test', 'ls .git && npm test', 'cat .git/HEAD | head -1; npm run build', 'npm test; find .git -type f | head', "npm test; find . -type f -not -path './.git/*' | xargs wc -l", "npm test; find . -type f | grep -v '.git/' | head"])
      expect(hit(c), c).toBeNull();
  });

  it('过滤块里的正则只在 PowerShell 里不算', () => {
    const c = "npm test; gci -r | Where-Object { $_.FullName -notmatch '.git/|dist' } | Select-Object FullName";
    expect(hit(c, 'powershell')).toBeNull();
    expect(hit(c)).not.toBeNull();
    expect(hit(c, 'posix')).not.toBeNull();
  });

  it('真要动 .git 的照旧拒', () => {
    for (const c of [
      // 复审的 E8、E9
      "sed s/a/b/ f \\| where { $_ -ilike '.git/config' }",
      "sed s/a/b/ f \\| where { $_ -ilike '/proj/.git/config' }",
      'cd .git && rm config',
      'cd .git; echo x > config',
      'cd .git; npm test',
      'pushd .git; npm test',
      'git -C .git gc-x && npm test',
      'cd .git/.. && rm -rf .git',
      'D=.git; rm -rf $D/x',
      'ls .git; rm -rf $_',
      'for d in .git; do rm -rf $d; done',
      'echo .git | xargs rm -rf',
      'cat .git/HEAD | tee .git/x',
      'cat .git/HEAD; rm .git/HEAD',
      'cat /other/a; cp a /other/b',
      'grep x . --exclude-dir=.git > .git/config',
      'grep -rl x .git --exclude-dir=.git | xargs rm',
      'rm -rf --exclude-dir=.git .git',
      "find . -not -path './.git/*' | xargs rm -rf",
      'find . -not -name .git -type f | xargs rm',
      "find . -type f | grep -v '.git/' | xargs rm",
      "gci -r | Where-Object { $_.FullName -notlike '.git/*' -or $_.FullName -notlike 'x' } | Remove-Item",
      'Get-ChildItem -Recurse -Exclude .git | Remove-Item',
      'grep -rl x . --exclude=.git | xargs rm',
      'grep -rl x . --exclude-dir=.git/hooks | xargs rm',
      "find . \\( -not -path './.git/*' -o -name config \\) | xargs rm",
      "gci -Force | Where-Object { $_.Name -notlike '.git' -or $_.Name -notlike 'zzz' } | Remove-Item -Recurse -Force",
      'find .git -type f | xargs cat rm > .git/x',
      'rsync -a --exclude=.git ./ /other/',
      "rg x -g '.git/**' | xargs rm",
      'find .git -not -path x -delete',
      "find . -not -path './.git/*' -exec rm .git/x {} +",
      'find . ! -not -path ./.git | xargs rm -rf',
      'find . -path ./.git | xargs rm -rf',
      "find . | grep '.git/' | xargs rm",
      "gci -r | Where-Object { $_.FullName -like '.git/*' } | Remove-Item",
      "gci -r | Where-Object { !($_.FullName -notlike '.git/*') } | Remove-Item",
      'cat .git/HEAD; rm -rf `echo .git`',
      'node -e "fs.rmSync(\'.git/x\')" --exclude-dir=.git',
    ])
      for (const shell of [undefined, 'posix', 'powershell'] as const) expect(hit(c, shell), `${shell} ${c}`).not.toBeNull();
  });
});
