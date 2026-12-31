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
  const hit = (command: string) => protectedWriteHit({ kind: 'command', command }, { cwd: '/proj', protectedPaths: ['/proj/.git', '/other'], isInside, resolve: posix.resolve });

  it('点名的排除项不算', () => {
    for (const c of [
      'grep -rn "cents" --include=* . --exclude-dir=node_modules --exclude-dir=.git -i',
      "grep -rn x . --exclude-dir={node_modules,.git}",
      "grep -rn x . --exclude-dir '.git' | head -20",
      "rg x -g '!.git/' src; npm test",
      "find . -type f -not -path './.git/*' | xargs wc -l",
      "find . ! -path './.git/*' -name '*.js' | xargs node --check",
      "find . -type f | grep -v '/.git/' | xargs wc -l",
      'Get-ChildItem -Recurse -Exclude .git, node_modules | ForEach-Object { node $_.FullName }',
      "gci -r | Where-Object { $_.FullName -notlike '.git/*' } | ForEach-Object { node $_ }",
    ])
      expect(hit(c), c).toBeNull();
  });

  it('只读的整条管道不连累后面的命令', () => {
    for (const c of ['cat .git/HEAD; npm test', 'ls .git && npm test', 'cat .git/HEAD | head -1; npm run build', 'npm test; find .git -type f | head'])
      expect(hit(c), c).toBeNull();
  });

  it('真要动 .git 的照旧拒', () => {
    for (const c of [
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
      expect(hit(c), c).not.toBeNull();
  });
});
