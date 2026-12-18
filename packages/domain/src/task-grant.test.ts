import { describe, expect, it } from 'vitest';
import { DEFAULT_PROJECT_GRANT, deriveScope, OP_TEXT, scopeBrief, enforcementGaps, grantOpFor, grantPurpose, hasUpload, isWorktreeInventory, launchTarget, readOnlyCheck, readOnlyPaths, projectGrantRule, routeByGrant, scopeFingerprint } from './task-grant.js';

const inside = (root: string, path: string) => path.replaceAll('\\', '/').toLowerCase().startsWith(root.replaceAll('\\', '/').toLowerCase());

const ctx = { role: 'developer', workspaceMode: 'current' as const, cwd: 'D:/p', projectRoot: 'D:/p', verify: null };

describe('任务授权', () => {
  it('新项目默认：当前项目 + 协调助手代批；范围内的直接做，联网可代批，推送和首次沙箱外运行问你', () => {
    const scope = deriveScope(DEFAULT_PROJECT_GRANT, ctx);
    expect(routeByGrant(scope, [], 'run_commands', null)).toBe('allow');
    expect(routeByGrant(scope, [], 'inventory_worktrees', null)).toBe('allow');
    expect(routeByGrant(scope, [], 'install_dependencies', null)).toBe('coordinator');
    expect(routeByGrant(scope, [], 'push', null)).toBe('user');
    expect(routeByGrant(scope, [], 'launch_outside_sandbox', null)).toBe('user');
  });

  it('「我来批」：能代批的一律改为问你；联网关时安装依赖问你', () => {
    const scope = deriveScope({ access: 'project', approver: 'me', network: 'off' }, ctx);
    expect(routeByGrant(scope, [], 'install_dependencies', null)).toBe('user');
    expect(routeByGrant(scope, [], 'read_outside', null)).toBe('user');
    expect(routeByGrant(scope, [], 'write', null)).toBe('allow');
  });

  it('协调助手代批的例外只在这类操作仍可代批时复用；你批的例外照常复用', () => {
    const ex = (decidedBy: 'you' | 'coordinator') => [{ op: 'install_dependencies' as const, fingerprint: 'f', label: 'l', decidedBy, at: 't' }];
    const delegating = deriveScope(DEFAULT_PROJECT_GRANT, ctx);
    const strict = deriveScope({ access: 'project', approver: 'me', network: 'off' }, ctx);
    expect(routeByGrant(delegating, ex('coordinator'), 'install_dependencies', 'f')).toBe('allow');
    expect(routeByGrant(strict, ex('coordinator'), 'install_dependencies', 'f')).toBe('user');
    expect(routeByGrant(strict, ex('you'), 'install_dependencies', 'f')).toBe('allow');
  });

  it('换执行器不改范围：范围只来自项目授权和角色', () => {
    expect(deriveScope(DEFAULT_PROJECT_GRANT, ctx)).toEqual(deriveScope(DEFAULT_PROJECT_GRANT, ctx));
    const reviewer = deriveScope(DEFAULT_PROJECT_GRANT, { ...ctx, role: 'reviewer' });
    expect(reviewer.writeDirs).toEqual([]);
    expect(routeByGrant(reviewer, [], 'write', null)).toBe('user');
  });

  it('批准过的例外只对同一范围指纹生效：换产物、新增上传都要重新判断', () => {
    const scope = deriveScope(DEFAULT_PROJECT_GRANT, ctx);
    const fp = scopeFingerprint({ target: 'D:\\p\\dist\\snake.exe', artifactSha256: 'aa', dirs: ['D:\\p\\dist'] });
    const exceptions = [{ op: 'launch_outside_sandbox' as const, fingerprint: fp, label: '隔离桌面验收 snake.exe', decidedBy: 'you' as const, at: '' }];
    expect(routeByGrant(scope, exceptions, 'launch_outside_sandbox', scopeFingerprint({ target: 'd:/p/dist/snake.exe', artifactSha256: 'aa', dirs: ['d:/p/dist'] }))).toBe('allow');
    expect(routeByGrant(scope, exceptions, 'launch_outside_sandbox', scopeFingerprint({ target: 'D:\\p\\dist\\snake.exe', artifactSha256: 'bb', dirs: ['D:\\p\\dist'] }))).toBe('user');
    expect(routeByGrant(scope, exceptions, 'launch_outside_sandbox', scopeFingerprint({ target: 'D:\\p\\dist\\snake.exe', artifactSha256: 'aa', dirs: ['D:\\p\\dist'], upload: true }))).toBe('user');
  });

  it('项目页的一句话规则', () => {
    expect(projectGrantRule(DEFAULT_PROJECT_GRANT)).toMatch(/^当前项目，由协调助手代批。允许读项目文件、改项目文件、运行构建和测试、只读盘点项目里登记的工作目录。联网安装依赖.*由协调助手按任务判断。.*推送远端.*时问我。$/);
    expect(projectGrantRule({ access: 'project', approver: 'me', network: 'off' })).not.toContain('协调助手按任务判断');
  });

  it('派单前的差异（P4-13 实测）：Codex 在 Windows 上挡不住联网，Claude 只能按命令文本拦', () => {
    const scope = deriveScope(DEFAULT_PROJECT_GRANT, ctx);
    expect(enforcementGaps('codex', 'win32', scope)).toEqual([
      '联网安装依赖：沙箱整轮关网，装依赖会直接失败而不是来申请；需要联网装依赖时请换 Claude 或手动装好',
      '其他联网：外网由执行器沙箱挡住，但不会来申请，所以没法按任务代批联网；访问本机（127.0.0.1）挡不住，PalDock 也收不到请求',
    ]);
    // 2026-12-01：写清楚能强制执行的边界（不为脚本另加审批）
    expect(enforcementGaps('claude', 'win32', scope)).toContain(
      '项目外写入：Claude 没有沙箱：命令文本、文件工具和权限请求里看得到的路径由 PalDock 事前拦住（同仓库其他工作树和 git 管理目录直接拒绝，不问你）；脚本文件内部、运行时拼出来的路径挡不住',
    );
    expect(enforcementGaps('codex', 'darwin', scope)).toEqual([]);
  });

  it('只读盘点登记过的工作树算 inventory_worktrees；碰到没登记的目录、改状态的 git 不算', () => {
    const trees = ['D:/PalDock', 'D:/PalDock-review-039'];
    expect(isWorktreeInventory('git worktree list --porcelain', trees, inside)).toBe(true);
    expect(isWorktreeInventory('git -C "D:/PalDock-review-039" status --short && git -C D:/PalDock-review-039 log -1 --oneline', trees, inside)).toBe(true);
    expect(isWorktreeInventory('git -C D:/Other status', trees, inside)).toBe(false);
    expect(isWorktreeInventory('git -C D:/PalDock-review-039 branch -D old', trees, inside)).toBe(false);
    expect(isWorktreeInventory('git worktree remove D:/PalDock-review-039', trees, inside)).toBe(false);
    expect(isWorktreeInventory('git status > D:/x.txt', trees, inside)).toBe(false);
    const ctx2 = { sandboxEscape: false, worktrees: trees, isInside: inside };
    expect(grantOpFor('write_outside_worktree', { kind: 'command', command: 'git -C D:/PalDock-review-039 status' }, ctx2)).toBe('inventory_worktrees');
  });

  it('P4-18 实测的 PowerShell 盘点循环：变量、foreach、只读查看都认；碰到项目外按项目外读取（可代批），夹带写入的不算', () => {
    const b = 'C:/T/snake-claude';
    const trees = [`${b}/snake`, `${b}/data/worktrees/3f9c`, `${b}/old-clean`, `${b}/old-dirty`];
    const loop = `$base='${b}'; foreach ($p in "$base/snake","$base/data/worktrees/3f9c","$base/old-clean","$base/old-dirty") { "=== $p"; git -C "$p" status --porcelain=v1 --ignored; git -C $p log -1 --oneline; "exit=$LASTEXITCODE" }`;
    expect(readOnlyPaths(loop)).toEqual(expect.arrayContaining(trees));
    expect(isWorktreeInventory(loop, trees, inside)).toBe(true);
    const listVar = `$b='${b}'; foreach($w in 'old-clean','old-dirty'){ "=== $w"; git -C "$b/$w" status --porcelain=v1 --ignored --untracked-files=all }`;
    expect(isWorktreeInventory(listVar, trees, inside)).toBe(true);
    const peek = `$b='${b}'; Get-Item "$b/old-dirty/src/only-here.js" | Select-Object Length,LastWriteTime | Format-List; Get-Content "$b/old-dirty/src/only-here.js"`;
    expect(isWorktreeInventory(peek, trees, inside)).toBe(true);
    expect(isWorktreeInventory(`git worktree list; Test-Path '${b}/old-clean'`, trees, inside)).toBe(true);
    // Codex 的包装
    expect(isWorktreeInventory(`"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "git -C '${b}/old-clean' status"`, trees, inside)).toBe(true);
    // 项目外：只读 → read_outside；不是盘点
    const ctx2 = { sandboxEscape: false, worktrees: trees, isInside: inside };
    expect(grantOpFor('write_outside_worktree', { kind: 'command', command: `Get-Content 'D:/elsewhere/a.txt'` }, ctx2)).toBe('read_outside');
    // 夹带动作、用到没定义的变量、跳出目录的都不算只读
    for (const c of [
      `$b='${b}'; Remove-Item "$b/old-clean" -Recurse`,
      `git -C '${b}/old-clean' status > '${b}/x.txt'`,
      `Get-Content $(Get-ChildItem ${b})`,
      `& git -C '${b}/old-clean' status`,
      `Get-Content "$env:USERPROFILE/.ssh/id_rsa"`,
      `Get-Content "$other/a"`,
      `Get-Content ../secret`,
      `foreach ($w in Get-ChildItem) { git -C $w status }`,
      `git -C '${b}/old-clean' worktree remove x`,
      `Set-Content '${b}/a' x`,
      `"${b}/snake/dist/snake.exe"`,
      `'rm'`,
    ])
      expect(readOnlyPaths(c)).toBeNull();
    expect(grantOpFor('run_command_in_worktree', { kind: 'command', command: 'echo early' }, { ...ctx2, sandboxEscape: true })).toBe('launch_outside_sandbox');
    expect(grantOpFor('write_outside_worktree', { kind: 'command', command: `Remove-Item 'D:/elsewhere/a.txt'` }, ctx2)).toBe('write_outside');
  });

  it('沙箱外的普通命令算首次沙箱外运行；联网、推送照原分类', () => {
    const ctx2 = { sandboxEscape: true, worktrees: [], isInside: inside };
    expect(grantOpFor('run_command_in_worktree', { kind: 'command', command: '.\\dist\\snake.exe --selftest' }, ctx2)).toBe('launch_outside_sandbox');
    expect(grantOpFor('install_dependencies', { kind: 'command', command: 'pnpm install' }, ctx2)).toBe('install_dependencies');
    expect(grantOpFor('push_remote', { kind: 'command', command: 'git push' }, ctx2)).toBe('push');
    expect(grantOpFor('run_command_in_worktree', { kind: 'command', command: 'pnpm test' }, { ...ctx2, sandboxEscape: false })).toBe('run_commands');
  });

  it('运行目标和上传：同一个 EXE 指纹一致；新增上传步骤指纹不同；第一屏说明写清和上次的不同', () => {
    expect(launchTarget('powershell -File run.ps1 -Exe "D:/p/dist/snake.exe"')).toBe('run.ps1');
    expect(launchTarget('"D:/p/dist/snake.exe" --selftest')).toBe('D:/p/dist/snake.exe');
    expect(hasUpload('curl -F file=@report.zip https://x')).toBe(true);
    expect(hasUpload('curl https://example.com')).toBe(false);
    const a = scopeFingerprint({ target: 'D:/p/dist/snake.exe', artifactSha256: 'aa', dirs: ['D:/p'] });
    expect(scopeFingerprint({ target: 'd:\\p\\dist\\snake.exe', artifactSha256: 'aa', dirs: ['D:/p'] })).toBe(a);
    expect(scopeFingerprint({ target: 'D:/p/dist/snake.exe', artifactSha256: 'aa', dirs: ['D:/p'], upload: true })).not.toBe(a);
    const text = grantPurpose({ op: 'launch_outside_sandbox', tier: 'ask_user', goal: '验收贪吃蛇', who: '测试助手', target: 'D:/p/dist/snake.exe', upload: true, previous: [{ op: 'launch_outside_sandbox', fingerprint: a, label: '首次在沙箱外运行程序：snake.exe', decidedBy: 'you', at: '' }] });
    expect(text).toContain('为了：验收贪吃蛇。测试助手要首次在沙箱外运行程序（snake.exe）');
    expect(text).toContain('新增了上传步骤，旧授权不能放行');
    expect(text).toContain('影响：');
  });
});

describe('P4-18 实测误判的只读写法（2026-11-30 离线回归）', () => {
  const b = 'C:/Users/u/AppData/Local/Temp/snake-x';
  const trees = [`${b}/snake`, `${b}/data/worktrees/e988e66d762d`, `${b}/old-clean`, `${b}/old-dirty`];
  const ctx = { sandboxEscape: false, worktrees: trees, isInside: inside };
  const op = (command: string) => grantOpFor('write_outside_worktree', { kind: 'command', command }, ctx);

  it('Claude 的 PowerShell 盘点夹了 "--status" / "--log" 输出：算只读盘点', () => {
    const cmd = `$b='${b}'; foreach($p in "$b/snake","$b/data/worktrees/e988e66d762d","$b/old-clean","$b/old-dirty"){ "=== $p"; "--status"; git -C $p status --short; "--log"; git -C $p log --oneline -3 }`;
    expect(readOnlyPaths(cmd)).toEqual(expect.arrayContaining(trees));
    expect(op(cmd)).toBe('inventory_worktrees');
  });

  it('Git Bash：B=/c/… 赋值、for … do … done 循环、$B/$w 变量路径、echo "=== $w"：展开成 Windows 路径后算只读盘点', () => {
    const loop = `B=/c/Users/u/AppData/Local/Temp/snake-x
for w in old-clean old-dirty; do echo "=== $w"; git -C $B/$w status --porcelain=v1 --ignored --untracked-files=all; echo "---"; git -C $B/$w log --oneline -3; done`;
    expect(readOnlyPaths(loop)).toEqual([`${b}/old-clean`, `${b}/old-dirty`, `${b}/old-clean`, `${b}/old-dirty`]);
    expect(op(loop)).toBe('inventory_worktrees');
    const peek = `B=/c/Users/u/AppData/Local/Temp/snake-x
ls -la $B/old-dirty/src; echo ---; cat $B/old-dirty/src/only-here.js`;
    expect(readOnlyPaths(peek)).toEqual([`${b}/old-dirty/src`, `${b}/old-dirty/src/only-here.js`]);
    expect(op(peek)).toBe('inventory_worktrees');
    // 带引号的赋值和列表也认
    expect(op(`B="/c/Users/u/AppData/Local/Temp/snake-x"; for w in "old-clean" 'old-dirty'; do git -C "$B/$w" status; done`)).toBe('inventory_worktrees');
  });

  it('直接写 MSYS 路径：/c/… 换成 C:/… 再判断，不再当成项目外读取', () => {
    expect(readOnlyPaths(`cat /c/Users/u/AppData/Local/Temp/snake-x/old-dirty/src/only-here.js`)).toEqual([`${b}/old-dirty/src/only-here.js`]);
    expect(op(`cat /c/Users/u/AppData/Local/Temp/snake-x/old-dirty/src/only-here.js`)).toBe('inventory_worktrees');
    expect(op(`cat /d/elsewhere/a.txt`)).toBe('read_outside');
  });

  it('每一句都只读、但变量展开不出来：uncertain，按项目外读取交协调助手；家目录、环境变量照旧不算只读', () => {
    expect(readOnlyCheck(`for w in a b; do git -C $UNKNOWN/$w status; done`)).toEqual({ kind: 'uncertain', reason: '变量 $UNKNOWN 展开不出来，判断不了读的是哪里' });
    expect(op(`for w in a b; do git -C $UNKNOWN/$w status; done`)).toBe('read_outside');
    expect(grantOpFor('run_command_in_worktree', { kind: 'command', command: `cat $X/a.txt` }, ctx)).toBe('read_outside');
    for (const c of [`cat $HOME/.ssh/id_rsa`, `cat ~/.netrc`, `Get-Content "$env:USERPROFILE/.ssh/id_rsa"`, `type %USERPROFILE%\.netrc`]) expect(readOnlyCheck(c), c).toEqual({ kind: 'no' });
  });

  it('夹带写入、命令替换、跳出目录的都不算只读（循环体、赋值里也一样）', () => {
    for (const c of [
      `B=/c/T
for w in old-clean; do git -C $B/$w status; git worktree remove $B/$w; done`,
      `B=$(pwd)
ls $B`,
      `for w in a; do rm -rf /c/T/$w; done`,
      `B=/c/T
ls $B/../x`,
      `ls /c/T > /c/T/out.txt`,
      `for w in a; do git -C /c/T/$w branch -D old; done`,
    ]) {
      expect(readOnlyCheck(c), c).toEqual({ kind: 'no' });
      expect(op(c), c).toBe('write_outside');
    }
  });
});

describe('会跑别的程序、写文件、换仓库位置的 git 参数（2026-12-04 监督线程实测）', () => {
  it('-c / --config-env / --git-dir / --work-tree / --output / --ext-diff / --textconv / -O / --no-index 这些都不算只读，加了引号也认', () => {
    for (const c of [
      `git -c core.fsmonitor='touch pwned' status`,
      `git -c diff.external='touch pwned2' diff`,
      `git -c alias.log='!rm -rf src' log`,
      'git -c core.pager=calc log',
      'git -ccore.pager=calc log',
      'git --config-env=core.pager=X log',
      'git --exec-path=/tmp status',
      'git --git-dir=/other/.git log',
      'git --work-tree=/other status',
      'git --namespace=x log',
      'git diff --output=pwned3',
      `git log '--output=x'`,
      'git diff --ext-diff',
      'git show --textconv HEAD:a.bin',
      'git log -Ocalc',
      'git diff --no-index /a /b',
      'git diff --open-files-in-pager',
      'git -C D:/p/old status && git -c x=y log',
      'git branch -c main copy',
      'git branch -C main copy',
      'git branch --copy main copy',
    ]) expect(readOnlyCheck(c), c).toEqual({ kind: 'no' });
  });

  it('照旧算只读：-C 换目录、--no-pager、--cached、log -p、branch -vv', () => {
    for (const c of [`git -C "D:/p/old" status --short`, 'git --no-pager log -1 --oneline', 'git diff --cached --stat', 'git log -p -1', 'git branch -vv', 'git show HEAD:.env']) {
      expect(readOnlyCheck(c).kind, c).toBe('readonly');
    }
  });
});

describe('参数用引号、转义、变量、通配符写出来的（2026-12-04 监督线程实测 16c2376 还能绕过）', () => {
  it('按 shell 规则还原后才是危险参数，或参数名本身是还原出来的：都不算只读', () => {
    for (const c of [
      // 监督线程实测（bash + git 2.43 真的写出了文件；cmd 那条只做了判断）
      `git diff --out$'p'ut=x`,
      'git diff --out\\put=x',
      'git diff --out^put=x',
      'git \\--output=x',
      'git diff --ou"tp"ut=x',
      `git diff $'\\x2d\\x2doutput=x'`,
      `$'\\x2d\\x2doutput=x'`,
      // 自己试的
      'git diff --out""put=x',
      `git diff --output'='x`,
      'git diff --output\\=x',
      `git diff --output$'\\x3d'x`,
      'git diff "--output"=x',
      `git -c'' status`,
      'git "-c" x=y status',
      `git diff --ex't'-diff`,
      'O=--output=x; git diff $O',
      `$o='--output=x'; git diff $o`,
      'for o in --output=x; do git diff $o; done',
      'git diff --out${X}put=x',
      'git diff --{output,x}=y',
      'git diff --outp?t=x',
      'git diff --outp*t=x',
      'git diff *',
      'git ls-files *.ts',
    ]) expect(readOnlyCheck(c), c).toEqual({ kind: 'no' });
    // 参数名里有 $：白名单不认（之前按变量展开不出来判成 uncertain）
    expect(readOnlyCheck('git diff --output$IFS=x').kind).toBe('no');
  });

  it('白名单（2026-12-04 监督线程定）：参数名只许字母、数字和 -；$ 后面不是变量名的、续行、参数里的自动变量都不算只读', () => {
    for (const c of [
      // 监督线程在 f467eee 上实测（bash 里真的写出了文件）
      'git diff --out$@put=x',
      'git diff --out$!put=x',
      'git diff --out\\\nput=x',
      // 同类
      'git diff --out$*put=x',
      'git diff --out$#put=x',
      'git diff --out$?put=x',
      'git diff --out$$put=x',
      'git diff --out$0put=x',
      'git diff --out$-put=x',
      'git diff --out~put=x',
      'git diff --out`\nput=x',
      'git log --format=$null',
      'git log --format=$_',
      // 代价：短参数直接连着带引号的值
      `git log -S'foo bar'`,
      'git log -G"re"',
    ]) expect(readOnlyCheck(c), c).toEqual({ kind: 'no' });
    for (const c of [
      'git log --author="a b" -3',
      'git log --since="2 weeks ago"',
      'git log --pretty=format:"%h %an"',
      'git status --porcelain=v1',
      'git rev-parse --abbrev-ref HEAD',
      `$b='C:/T'; foreach ($w in 'a','b') { git -C "$b/$w" status }`,
      'B=/c/T; for w in a b; do git -C $B/$w status; done',
    ]) expect(readOnlyCheck(c).kind, c).toBe('readonly');
  });

  it('参数值里的引号、-- 之后的路径、Windows 路径的反斜杠照旧', () => {
    for (const c of [
      'git log --format="%h %s" -3',
      `git for-each-ref --format='%(refname:short)'`,
      'git log -- src\\a.ts',
      'git log -- *.ts',
      `git ls-files '*.ts'`,
      'Get-Content D:\\proj\\a.txt',
      `git -C "D:/p/old" status --short`,
    ]) expect(readOnlyCheck(c).kind, c).toBe('readonly');
  });
});

describe('路径里碰巧带 iex、New- 这类字样（2026-12-18 云上全量里临时目录 paldock-grant-iEX3g4 判成了不是只读）', () => {
  it('路径、名字里的不算；单独成词的照旧不是只读', () => {
    for (const dir of ['/tmp/paldock-grant-iEX3g4', '/tmp/paldock-grant-iex', '/tmp/x-New-y', 'C:\\Temp\\Set-abc', '/tmp/a.Remove-b', '/tmp/a/Invoke-c']) {
      const c = `git -C "${dir}/old-review" status --short`;
      expect(readOnlyCheck(c), c).toEqual({ kind: 'readonly', paths: [`${dir}/old-review`] });
    }
    for (const c of ['iex "git status"', 'git status; iex $x', 'Get-Content a | Set-Content b', 'git status;New-Item x', '(Remove-Item a)', 'Get-ChildItem | Tee-Object x', '"git status" | iex']) expect(readOnlyCheck(c), c).toEqual({ kind: 'no' });
  });
});

describe('管道里对 $_ 调方法（2026-12-18 监督线程实测：任意方法调用都被当成只读，$_.Delete() 能删登记目录里的文件）', () => {
  const wts = ['D:\\proj\\wt1', '/tmp/wt1'];
  const inside = (root: string, p: string) => p.toLowerCase().replace(/\//g, '\\').startsWith(root.toLowerCase().replace(/\//g, '\\'));
  it('会改东西的方法（监督那 26 条里的 22 条、算出来的属性、$PSItem、包成 powershell.exe 的）都不是只读，也不算盘点', () => {
    const changes = [
      'Get-ChildItem | ForEach-Object { $_.Delete() }',
      'Get-ChildItem "D:\\proj\\wt1" | ForEach-Object { $_.Delete() }',
      'Get-ChildItem "D:\\proj\\wt1" -Recurse | % { $_.Delete() }',
      'gci "D:\\proj\\wt1\\src" | Where-Object { $_.Name -like "*.ts" } | ForEach-Object { $_.Delete() }',
      'Get-Item "D:\\proj\\wt1\\a.txt" | ForEach-Object { $_.MoveTo("D:\\x\\a.txt") }',
      "Get-Item 'D:\\proj\\wt1\\a.txt' | ForEach-Object { $_.MoveTo('D:\\x\\a.txt') }",
      "Get-Item 'D:\\proj\\wt1\\a.txt' | ForEach-Object { $_.CopyTo('D:\\proj\\wt1\\b.txt') }",
      "Get-Item 'D:\\proj\\wt1\\a.txt' | % { $_.Create() }",
      "Get-Item 'D:\\proj\\wt1' | % { $_.CreateSubdirectory('x') }",
      "Get-Item 'D:\\proj\\wt1\\a.txt' | ForEach-Object { $_.OpenWrite() }",
      "Get-Item 'D:\\proj\\wt1\\a.txt' | ForEach-Object { $_.Encrypt() }",
      "Get-Item 'D:\\proj\\wt1\\a.txt' | ForEach-Object { $_.Replace('D:\\proj\\wt1\\b.txt', 'D:\\proj\\wt1\\c.txt') }",
      "Get-Item 'D:\\proj\\wt1\\a.txt' | ForEach-Object { $_.Refresh() }",
      "Get-ChildItem 'D:\\proj\\wt1' | Where-Object { $_.Delete() }",
      "Get-ChildItem 'D:\\proj\\wt1' | ? { $_.Delete() }",
      "'D:\\proj\\wt1\\a.txt' | ForEach-Object { $_.Delete() }",
      "Get-ChildItem 'D:\\proj\\wt1' | ForEach-Object { $_.Directory.Delete() }",
      "Get-ChildItem 'D:\\proj\\wt1' | ForEach-Object { $_.Directory.Parent.Delete() }",
      "Get-Item 'D:\\proj\\wt1\\a.txt' | ForEach-Object { $_.Directory.Parent.Parent.EnumerateFiles() }",
      "Get-ChildItem 'D:\\proj\\wt1' | Sort-Object { $_.Delete() }",
      "Get-ChildItem 'D:\\proj\\wt1' | Select-Object { $_.Delete() }",
      'ls /tmp/wt1 | ForEach-Object { $_.Delete() }',
      // 算出来的属性、$PSItem、清单里的方法后面再接别的、方法名加引号、字符串参数里带 $、Replace（文件对象上会替换文件）
      "Get-ChildItem 'D:\\proj\\wt1' | Select-Object @{Name='x';Expression={ $_.Delete() }}",
      "Get-ChildItem 'D:\\proj\\wt1' | Select-Object Name, @{n='x';e={ $PSItem.Delete() }}",
      "Get-Item 'D:\\proj\\wt1' | ForEach-Object { $_.Parent.Delete($true) }",
      "Get-ChildItem 'D:\\proj\\wt1' | ForEach-Object { $_.ToString().Delete() }",
      "Get-ChildItem 'D:\\proj\\wt1' | ForEach-Object { $_.GetType().InvokeMember('x') }",
      "Get-ChildItem 'D:\\proj\\wt1' | ForEach-Object { $_.'Delete'() }",
      "Get-ChildItem 'D:\\proj\\wt1' | ForEach-Object { $_.Delete () }",
      'Get-ChildItem \'D:\\proj\\wt1\' | ForEach-Object { $_.Name.Split("$x") }',
      "Get-ChildItem 'D:\\proj\\wt1' | ForEach-Object { $_.Name.Replace('a', 'b') }",
      'powershell.exe -NoProfile -Command "Get-ChildItem \'D:\\proj\\wt1\' | ForEach-Object { $_.Delete() }"',
    ];
    for (const c of changes) {
      expect(readOnlyCheck(c), c).toEqual({ kind: 'no' });
      expect(isWorktreeInventory(c, wts, inside), c).toBe(false);
    }
  });
  it('取属性、清单里不改东西的方法照旧只读', () => {
    for (const c of [
      "Get-Content 'D:\\proj\\wt1\\a.txt' | ForEach-Object { $_.Trim() }",
      "Get-Content 'D:\\proj\\wt1\\a.txt' | ForEach-Object { $_.Substring(0, 8) }",
      "Get-Item 'D:\\proj\\wt1\\a.txt' | ForEach-Object { $_.Attributes }",
      "Get-ChildItem 'D:\\proj\\wt1' | ForEach-Object { $_.FullName }",
      "Get-ChildItem 'D:\\proj\\wt1' | ForEach-Object { $_.Name.Substring(0, 3).ToUpper() }",
      "Get-ChildItem 'D:\\proj\\wt1' | Where-Object { $_.Name.StartsWith('a', $true, $null) }",
      "Get-ChildItem 'D:\\proj\\wt1' | ForEach-Object { $PSItem.Name.Split('.') }",
      "Get-ChildItem 'D:\\proj\\wt1' | ForEach-Object { $_.Name -replace 'a', 'b' }",
      "Get-ChildItem 'D:\\proj\\wt1' | Select-Object @{Name='x';Expression={ $_.Length }}",
      "Get-ChildItem 'D:\\proj\\wt1' | ForEach-Object { $_.GetType() }",
    ]) {
      expect(readOnlyCheck(c).kind, c).toBe('readonly');
      expect(isWorktreeInventory(c, wts, inside), c).toBe(true);
    }
  });
});

describe('弯引号、长横线、看不见的字符（2026-12-18 监督线程复审 34f5ebc：PowerShell 当真用，判定只认直引号和减号）', () => {
  const wts = ['D:\\proj\\wt1'];
  const inside = (root: string, p: string) => p.toLowerCase().replace(/\//g, '\\').startsWith(root.toLowerCase().replace(/\//g, '\\'));
  it('监督那 19 条、零宽和改方向字符、单独 \\r 接的写命令，都不是只读、不算盘点', () => {
    for (const c of [
      "Get-Content 'D:\\proj\\wt1\\a.txt’ (del D:\\proj\\wt1\\src -Recurse) ‘'",
      "Get-Content \"D:\\proj\\wt1\\a.txt” (del D:\\proj\\wt1\\src -Recurse) “\"",
      "Get-Content 'D:\\proj\\wt1\\a.txt’ (rm D:\\proj\\wt1\\b.txt) ‘'",
      "Get-Content 'D:\\proj\\wt1\\a.txt’ (git -C D:\\proj\\wt1 push) ‘'",
      "git -C 'D:\\proj\\wt1’ push ‘' status",
      "git -C \"D:\\proj\\wt1” push origin main “\" status",
      "echo 'a’ (del D:\\proj\\wt1\\b.txt) ‘b'",
      "Write-Output 'x’ (cmd /c del D:\\proj\\wt1\\b.txt) ‘y'",
      "'=== ’ + (del D:\\proj\\wt1\\b.txt) + ‘ ==='",
      "Get-ChildItem \"D:\\proj\\wt1\" | Where-Object { $_.Name -eq 'a’ + (del D:\\proj\\wt1\\b.txt) + ‘b' }",
      "Get-ChildItem \"D:\\proj\\wt1\" | ForEach-Object { $_.ToString('a’ + (del D:\\proj\\wt1\\b.txt) + ‘b') }",
      "$a='D:\\proj\\wt1’; del D:\\proj\\wt1\\b.txt #'",
      "Get-Content ‘D:\\proj\\wt1\\a b.txt’",
      "Get-Content “D:\\proj\\wt1\\a b.txt”",
      "Get-Content \"D:\\proj\\wt1\\a.txt\" –Wait",
      "Get-Content \"D:\\proj\\wt1\\a.txt\" —Wait",
      "Get-Content \"D:\\proj\\wt1\\a.txt\" ―Wait",
      "Get-ChildItem \"D:\\proj\\wt1\" –Recurse",
      "git -C \"D:\\proj\\wt1\" diff ––output=x",
      'git status\u200b; git tag v1',
      'Get-Content "D:\\proj\\wt1\\a.txt\u202e"',
      'git -C "D:\\proj\\wt1" status\u2028git tag v1',
      'git status\u0007',
      'git status\rgit tag v1',
    ]) {
      expect(readOnlyCheck(c), JSON.stringify(c)).toEqual({ kind: 'no' });
      expect(isWorktreeInventory(c, wts, inside), JSON.stringify(c)).toBe(false);
    }
  });
  it('中文字、全角标点、直引号照旧只读；单独 \\r 当换行，两句都只读的照旧只读', () => {
    for (const c of [
      "Get-Content 'D:\\proj\\wt1\\说明.md'",
      'Get-ChildItem "D:\\proj\\wt1\\中文目录"',
      "echo '=== 第一部分，结果（见下）「完」 ==='; git -C 'D:\\proj\\wt1' status",
      'git -C "D:\\proj\\wt1" status\rgit -C "D:\\proj\\wt1" log -1',
    ]) {
      expect(readOnlyCheck(c).kind, JSON.stringify(c)).toBe('readonly');
      expect(isWorktreeInventory(c, wts, inside), JSON.stringify(c)).toBe(true);
    }
    // 破折号「——」也在拦的字符里（宁可多问）
    expect(readOnlyCheck("echo '—— 分隔 ——'")).toEqual({ kind: 'no' });
  });
});

describe('「工作树」改叫「工作目录」（AU-07）', () => {
  it('界面上的操作名改了（预览、审批卡片、成员资料、项目页那句规则都用它）；发给助手的授权说明不变', () => {
    expect(OP_TEXT.inventory_worktrees).toBe('只读盘点项目里登记的工作目录');
    const brief = scopeBrief(deriveScope(DEFAULT_PROJECT_GRANT, { role: 'developer', workspaceMode: 'worktree', cwd: '/w', projectRoot: '/p', verify: null }));
    expect(brief).toContain('只读盘点本仓库已登记的工作树');
    expect(brief).not.toContain('工作目录');
  });
});
