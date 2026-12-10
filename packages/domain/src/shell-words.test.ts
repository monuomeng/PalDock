import { describe, expect, it } from 'vitest';
import { classifyCommand } from './command-policy.js';
import { commandWords } from './protected-paths.js';
import { optionValue, shellWords, touchesProvider } from './shell-words.js';

const posix = (base: string, path: string) => (path.startsWith('/') ? path : `${base}/${path}`).replace(/\/\.\//g, '/');

describe('shellWords（2026-12-04 监督线程探测）', () => {
  it('相邻的引号段和裸段拼成一个词，引号去掉；反斜杠两种读法都给', () => {
    expect(shellWords('cat /e""tc/passwd').words).toEqual(['cat', '/etc/passwd']);
    expect(shellWords("cat .''./other/secret").words).toEqual(['cat', '../other/secret']);
    expect(shellWords('cat .e\\nv').words).toEqual(['cat', '.env', '.e\\nv']);
    expect(shellWords('git show HEAD:.e""nv').words).toEqual(['git', 'show', 'HEAD:.env']);
    expect(shellWords('echo "a b" c').words).toEqual(['echo', 'a b', 'c']);
    expect(shellWords('cat C:\\Users\\x').words).toContain('C:\\Users\\x');
    expect(shellWords('a;b|c&&d>e').words).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('不在引号里的通配符、~ 开头不是 ~ 或 ~/、$\'…\'、反引号、没闭合的引号：说不准', () => {
    for (const c of ['cat .en*', 'cat .e[n]v', 'cat *', 'cat ?EADME.md', 'cat /{etc,x}/passwd', 'cat ~-/x', 'cat ~root/x', "cat $'/etc/passwd'", 'cat `x`', 'cat "a']) {
      expect(shellWords(c).uncertain, c).toBe(true);
    }
    for (const c of ['cat README.md', 'cat ~/x', 'cat ~', 'cat "*.md"', "cat '~-'", 'git diff HEAD~1 --stat', 'git log --format=%h']) {
      expect(shellWords(c).uncertain, c).toBe(false);
    }
  });
});

describe('commandWords 按 shell 规则取路径', () => {
  it('引号拼接、反斜杠转义后的路径也取出来', () => {
    const words = (c: string) => commandWords(c, '/repo', '/home/u', posix);
    expect(words('cat /e""tc/passwd')).toContain('/etc/passwd');
    expect(words('cat .e""nv')).toContain('/repo/.env');
    expect(words('cat .e\\nv')).toContain('/repo/.env');
    expect(words('git show HEAD:.e""nv')).toContain('/repo/.env');
  });
});

describe('classifyCommand 不被引号骗', () => {
  const isInside = (root: string, path: string) => !path.startsWith('/') || path === root || path.startsWith(`${root}/`);
  const of = (c: string) => classifyCommand(c, { worktree: '/repo', isInside });
  it.each(['cat /e""tc/passwd', "cat /e''tc/passwd", "cat .''./other/secret", "git -C .''./other log", 'cat ~-/x', 'cat .*/secret', 'cat .?/secret'])('%s 算工作目录外', (c) => {
    expect(of(c)).toBe('write_outside_worktree');
  });
  it.each(['cat README.md', 'git status', 'ls src', 'cat ./src/a.ts', 'rm *.log'])('%s 照旧在工作目录里', (c) => {
    expect(of(c)).not.toBe('write_outside_worktree');
  });
});

describe('readOnlyCheck 去引号后再看一遍', () => {
  it('拼出来的上级、~-、能通配到 .. 的写法不算只读；拼出来的绝对路径并进碰到的路径', async () => {
    const { readOnlyCheck } = await import('./task-grant.js');
    for (const c of ["git -C .''./other log", "cat .''./x", 'cat ~-/x', 'cat .*/x']) expect(readOnlyCheck(c).kind, c).toBe('no');
    const check = readOnlyCheck('cat /e""tc/passwd');
    expect(check.kind === 'readonly' && check.paths).toContain('/etc/passwd');
    expect(readOnlyCheck('git status').kind).toBe('readonly');
  });
});

describe('第二轮探测（监督线程 11:40Z）', () => {
  it('特殊变量、$""、^ 转义记说不准，另给去掉它们的读法；git 的 ^ 不算', () => {
    for (const c of ['cat .e$@nv', 'cat .e"$@"nv', 'cat .e$""nv', 'cat $_', 'cat .e$#nv', 'cat .e$-nv', 'cat .e^nv', 'type .e^^nv']) expect(shellWords(c).uncertain, c).toBe(true);
    expect(shellWords('cat .e$@nv').words).toContain('.env');
    expect(shellWords('cat .e$""nv').words).toContain('.env');
    expect(shellWords('cat .$@./x').words).toContain('../x');
    expect(shellWords('cat .e^nv').words).toContain('.env');
    for (const c of ['git show HEAD^', 'git log HEAD^2', 'git diff HEAD^^', 'git log HEAD^@', 'cat $HOME', 'echo $x']) expect(shellWords(c).uncertain, c).toBe(false);
  });

  it('commandWords：冒号后面每一段都当路径；/e 两种读法都给', () => {
    const words = (c: string) => commandWords(c, '/repo', '/home/u', posix);
    expect(words('git show :.env')).toContain('/repo/.env');
    expect(words('git show :0:.env')).toContain('/repo/.env');
    expect(words('git show origin/main:.env')).toContain('/repo/.env');
    // /e：Windows 上按 Git Bash 的盘符（E: 盘根目录），别处按根目录下的 /e；两种都不会跑进工作目录
    expect(commandWords('cat /e', '/repo', '/home/u', posix, false)).toContain('/e');
    expect(commandWords('cat /e', 'C:\\repo', 'C:\\u', (base, p) => (/^[A-Za-z]:/.test(p) ? p : `${base}\\${p}`), true)).toContain('E:');
  });
});

describe('第三轮探测（监督线程 11:50Z）', () => {
  const isInside = (root: string, path: string) => !path.startsWith('/') || path === root || path.startsWith(`${root}/`);
  const of = (c: string) => classifyCommand(c, { worktree: '/repo', isInside });

  it('^ 全去掉的读法；-参数:值 的值；PowerShell 驱动器（git 的句子不算）', () => {
    expect(shellWords('type .env^').words).toContain('.env');
    expect(optionValue('-Path:.env')).toBe('.env');
    expect(optionValue('--output=x')).toBe('x');
    expect(optionValue('-l')).toBeNull();
    for (const c of ['Get-ChildItem Env:', 'gci env:', 'ls HKCU:\\Software', 'Get-ChildItem -Path:Cert:\\', 'git status; dir env:']) expect(touchesProvider(c), c).toBe(true);
    for (const c of ['git show HEAD:README.md', 'git show main:a.ts', 'cat C:\\x', 'type .env:', 'curl https://x/y']) expect(touchesProvider(c), c).toBe(false);
  });

  it('commandWords 取 -参数:值 的值、去掉 ^ 的读法', () => {
    const words = (c: string) => commandWords(c, '/repo', '/home/u', posix);
    expect(words('Get-Content -Path:.env')).toContain('/repo/.env');
    expect(words('type .env^')).toContain('/repo/.env');
  });

  it('classifyCommand：驱动器、-参数:值 的项目外路径算工作目录外', () => {
    for (const c of ['Get-ChildItem Env:', 'gci env:', 'Get-ChildItem -Path:/etc/ssh', 'Get-Content -Path:~/x']) expect(of(c), c).toBe('write_outside_worktree');
    for (const c of ['git show main:README.md', 'Get-Content -Path:src/a.ts']) expect(of(c), c).not.toBe('write_outside_worktree');
  });

  it('readOnlyCheck：驱动器、参数位置的 (、拼在词里的 $ 都不算只读；-参数:值 的绝对路径并进碰到的路径', async () => {
    const { readOnlyCheck } = await import('./task-grant.js');
    const no = [
      'Get-ChildItem Env:', 'dir env:', 'Get-Content (Get-PSReadLineOption).HistorySavePath', "Get-Content ('.e'+'nv')", "gc (-join('.e','nv'))",
      'gc .e$null""nv', 'gc .e$true', 'cat a$x',
    ];
    for (const c of no) expect(readOnlyCheck(c).kind, c).toBe('no');
    const check = readOnlyCheck('Get-ChildItem -Path:/etc/ssh');
    expect(check.kind === 'readonly' && check.paths).toContain('/etc/ssh');
    for (const c of ["git for-each-ref --format='%(refname:short)'", 'git log --format="(%h) %s"', `$b='C:/T'; foreach ($w in 'a','b') { git -C "$b/$w" status }`]) expect(readOnlyCheck(c).kind, c).toBe('readonly');
  });
});

describe('第四轮探测（监督线程 12:05Z）', () => {
  it('readOnlyCheck：git branch 只认列表形态；tail -f、Get-Content -Wait、不带参数的 cat 不算只读', async () => {
    const { readOnlyCheck } = await import('./task-grant.js');
    const no = [
      'git branch -f main HEAD~3', 'git branch --force main HEAD~3', 'git branch newname', 'git branch -u origin/x', 'git branch --unset-upstream', 'git branch --edit-description',
      'git branch -d x', 'git branch -M x', 'git branch --set-upstream-to=origin/x', 'git branch -a newname',
      'tail -f log.txt', 'tail --follow=name log.txt', 'tail -5f log.txt', 'Get-Content log.txt -Wait', 'gc -Wait log.txt', 'cat', 'cat; git status', 'git log | tail -f',
    ];
    for (const c of no) expect(readOnlyCheck(c).kind, c).toBe('no');
    const yes = [
      'git branch', 'git branch -a', 'git branch -vv', 'git branch -av', 'git branch --list', 'git branch --show-current', 'git branch -r --no-color',
      'git branch --contains', 'git branch --contains HEAD~1', 'git branch --merged main', 'git branch --no-merged=origin/main', 'git branch --points-at HEAD',
      'git branch --sort=-committerdate', 'git branch --format="%(refname:short)"', 'git -C /c/p/wt branch -a', 'tail -n 5 log.txt', 'cat README.md', 'git log | cat', 'git diff | type',
    ];
    for (const c of yes) expect(readOnlyCheck(c).kind, c).toBe('readonly');
  });

  it('isSensitivePath：项目里的凭据文件、凭据目录、.git 下任何一层的配置', async () => {
    const { isSensitivePath } = await import('./read-access.js');
    const yes = [
      '/repo/.npmrc', '/repo/.yarnrc', '/repo/.yarnrc.yml', '/repo/.pypirc', '/repo/.pgpass', '/repo/.htpasswd', '/repo/.dockercfg', '/repo/secrets.json', '/repo/config/Credentials.yml',
      '/repo/secret', '/repo/credentials', '/repo/secrets.toml', '/repo/secret.env', '/repo/a/app.jks', '/repo/x.keystore', '/repo/.aws/credentials', '/repo/.ssh/config', '/repo/.docker/config.json', '/repo/.kube/config', '/repo/.gnupg/x', '/repo/.azure/x',
      '/repo/.git/FETCH_HEAD', '/repo/.git/modules/x/config', '/repo/.git/worktrees/x/config.worktree', '/repo/.git/config', 'C:\\repo\\.git\\modules\\x\\config',
    ];
    for (const p of yes) expect(isSensitivePath(p, '/home/u'), p).toBe(true);
    // 收尾（监督线程 12:15Z）：源码 credentials.ts、.docker/ 下的 Dockerfile 不算
    for (const p of ['/repo/README.md', '/repo/.git/packed-refs', '/repo/.git/logs/HEAD', '/repo/src/config.ts', '/repo/docs/secrets-guide.md', '/repo/config/app.yml',
      '/repo/packages/platform/src/credentials.ts', '/repo/secrets.md', '/repo/secret.py', '/repo/.docker/Dockerfile', '/repo/.docker/compose.yml']) expect(isSensitivePath(p, '/home/u'), p).toBe(false);
  });
});

describe('PowerShell 驱动器写法收窄（2026-12-10 监督线程定，开关外面的宿主规则）', () => {
  it('第三轮探测的 8 条照样拦住', () => {
    for (const c of ['Get-ChildItem Env:', 'gci env:', 'dir env:', 'ls env:', 'git status; dir env:', 'Get-ChildItem -Path:HKCU:\\Software', 'ls HKCU:\\Software', 'Get-ChildItem -Path:Cert:\\'])
      expect(touchesProvider(c), c).toBe(true);
  });

  it('另比的 11 条、模块带的驱动器、新建驱动器也拦住', () => {
    for (const c of [
      'Get-Item Env:\\HOME', 'Get-Content Variable:PSHOME', 'dir Function:', 'gci Alias:', 'gci WSMan:\\localhost', 'gci Temp:', 'gci HKLM:\\SOFTWARE',
      'gci Registry::HKEY_CURRENT_USER', 'gci Proj:\\sub', 'Set-Location Env:; ls', 'cd HKCU: ; gci',
      'cd AD:', 'gci IIS:\\Sites', 'cd SQLSERVER:', 'gci Microsoft.PowerShell.Core\\FileSystem::x', 'gci Proj:/sub',
      'New-PSDrive -Name P -PSProvider FileSystem -Root .', 'ndr P FileSystem .', 'git status; New-PSDrive -Name P',
    ])
      expect(touchesProvider(c), c).toBe(true);
  });

  it('以前会误判的放过了：npm 脚本名、文本里的冒号、搜索词；git 的 rev 写法和网址照旧不算', () => {
    for (const c of ['npm run build:report', 'pnpm test:unit', 'echo "Done: x"', 'Write-Host "Note: ok"', 'Select-String -Pattern "rate:" data.txt', 'grep -n "TODO:" src/a.ts', 'git show HEAD:README.md', 'curl https://x/y', 'type .env:'])
      expect(touchesProvider(c), c).toBe(false);
  });

  it('漏掉的（已知）：事先建好、只写名字加冒号的自定义驱动器', () => {
    expect(touchesProvider('gci Proj:')).toBe(false);
  });

  it('readOnlyCheck 跟着变：这类命令重新算只读，驱动器照样不算', async () => {
    const { readOnlyCheck } = await import('./task-grant.js');
    // grep、rg 本来就不在只读名单里，不受这条影响
    for (const c of ['Select-String -Pattern "rate:" data.txt', 'Get-Content data.txt | Select-String "rate:"', 'echo Done: ok']) expect(readOnlyCheck(c).kind, c).toBe('readonly');
    for (const c of ['Get-ChildItem Env:', 'cat Temp:\\x']) expect(readOnlyCheck(c).kind, c).toBe('no');
  });
});
