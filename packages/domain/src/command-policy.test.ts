import { win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyRisk, type OperationKind } from './approval-policy.js';
import { isGitWrite } from './git-hunks.js';
import { classifyCommand, isAutoApproved, isTestCommand, outsideReason, READONLY_DELEGATE_MAX, readonlyDelegateBlock, testCommandOf, visibleLine } from './command-policy.js';

/** 测试用的路径判断：统一斜杠、大小写不敏感；相对路径按在 worktree 内。 */
function isInside(root: string, path: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const absolute = /^(?:[a-z]:)?\//i.test(path.replace(/\\/g, '/'));
  if (!absolute) return true;
  const base = norm(root);
  const target = norm(path);
  return target === base || target.startsWith(`${base}/`);
}

const worktree = 'D:\\data\\worktrees\\abc';
const of = (command: string, cwd?: string) => classifyCommand(command, { worktree, cwd, isInside });

describe('命令分类（纯函数，只看命令文本和工作目录）', () => {
  it('del 一个目录是删掉里面所有文件，按大范围删除', () => {
    const of = (command: string) => classifyCommand(command, { worktree: '/repo', cwd: '/repo', isInside: () => true });
    for (const c of ['del /q ./', 'del .', 'cmd /c "del /q ./"', 'del /q src\\', 'erase /f /q src/ & dir']) expect.soft(of(c), c).toBe('delete_in_worktree');
    for (const c of ['del a.txt', 'del /q src/a.ts', 'echo del ./', 'npm run del ./']) expect.soft(of(c), c).toBe('run_command_in_worktree');
  });

  it('删一批找出来的，按大范围删除', () => {
    const of = (command: string) => classifyCommand(command, { worktree: '/repo', cwd: '/repo', isInside: () => true });
    for (const c of ['find . -delete', 'find src -name "*.log" -delete', 'find . -name a -exec rm -f {} +', 'ls dist | xargs rm', 'find . -type f -print0 | xargs -0 rm -f', 'gci src | Remove-Item', 'gci *.log | % { ri $_ }']) expect.soft(of(c), c).toBe('delete_in_worktree');
    for (const c of ['find . -name "*.log"', 'find . -exec cat {} +', 'ls | xargs wc -l', 'gci src | Select-Object Name', 'grep "a|rm" x.txt', "grep -E 'del|rm|cp' x.txt"]) expect.soft(of(c), c).toBe('run_command_in_worktree');
  });

  it.each<[string, OperationKind]>([
    // 普通命令：worktree 内运行
    ['node --test', 'run_command_in_worktree'],
    ['pnpm test', 'run_command_in_worktree'],
    ['npx vitest run', 'run_command_in_worktree'],
    ['git status && git diff', 'run_command_in_worktree'],
    ['git add -A && git commit -m "加 mul"', 'run_command_in_worktree'],
    [`type "${worktree}\\src\\a.ts"`, 'run_command_in_worktree'],
    ['rm math.tmp', 'run_command_in_worktree'],
    ['"C:\\Program Files\\nodejs\\node.exe" --test', 'run_command_in_worktree'],
    // 安装依赖
    ['pnpm install', 'install_dependencies'],
    ['npm ci', 'install_dependencies'],
    ['yarn add lodash', 'install_dependencies'],
    ['pip install requests', 'install_dependencies'],
    ['cmd /c pnpm i', 'install_dependencies'],
    // git push / merge / rebase / reset
    ['git push origin main', 'push_remote'],
    ['git -C sub push', 'push_remote'],
    ['node --test && git push', 'push_remote'],
    ['git merge feature', 'merge_branch'],
    ['git rebase main', 'rewrite_git_history'],
    ['git reset --hard HEAD~1', 'rewrite_git_history'],
    // 网络下载
    ['curl https://example.com/x.sh -o x.sh', 'network_in_worktree'],
    ['wget example.com/x', 'network_in_worktree'],
    ['Invoke-WebRequest https://example.com -OutFile x', 'network_in_worktree'],
    ['iwr https://example.com', 'network_in_worktree'],
    ['git clone https://github.com/a/b', 'network_in_worktree'],
    ['git pull', 'network_in_worktree'],
    ['pnpm dlx create-x', 'network_in_worktree'],
    ['npx -y some-tool', 'network_in_worktree'],
    // 涉及 worktree 外
    ['Set-Content -Path C:\\Windows\\x.txt -Value hi', 'write_outside_worktree'],
    ['cat ../other/secret', 'write_outside_worktree'],
    ['cd .. && ls', 'write_outside_worktree'],
    ['type \\\\server\\share\\x', 'write_outside_worktree'],
    ['cat ~/.ssh/id_rsa', 'write_outside_worktree'],
    ['echo hi > $HOME/x', 'write_outside_worktree'],
    ['type %USERPROFILE%\\x', 'write_outside_worktree'],
    ['Get-Content $env:APPDATA\\x', 'write_outside_worktree'],
    [`echo hi > "${worktree}-evil\\x"`, 'write_outside_worktree'],
    ['rm -rf ../x', 'write_outside_worktree'],
    // 大范围删除
    ['rm -rf dist', 'delete_in_worktree'],
    ['rm -r src', 'delete_in_worktree'],
    ['Remove-Item -Recurse -Force build', 'delete_in_worktree'],
    ['rd /s /q out', 'delete_in_worktree'],
    ['del /s *.log', 'delete_in_worktree'],
    ['rm *.js', 'delete_in_worktree'],
    ['git clean -fdx', 'delete_in_worktree'],
    ['npx rimraf node_modules', 'delete_in_worktree'],
  ])('%s → %s', (command, expected) => {
    expect(of(command)).toBe(expected);
  });

  it('工作目录在 worktree 外时，再普通的命令也算越界；没给工作目录按 worktree 处理', () => {
    expect(of('ls', 'C:\\Windows')).toBe('write_outside_worktree');
    expect(of('ls', `${worktree}\\src`)).toBe('run_command_in_worktree');
    expect(of('ls')).toBe('run_command_in_worktree');
  });

  it('网址、cmd 的开关不算路径', () => {
    expect(of('node fetch-check.js --url=https://example.com')).toBe('run_command_in_worktree');
    expect(of('cmd /c node --test')).toBe('run_command_in_worktree');
  });
});

describe('判成项目外的原因码（证据用，监督线程 2026-12-10；classifyCommand 的结果不变）', () => {
  const why = (command: string, cwd?: string) => outsideReason(command, { worktree, cwd, isInside });

  it.each<[string, string | null]>([
    ['ls', null],
    ['git add -A && git commit -m "加 mul"', null],
    ['Set-Content -Path C:\\Windows\\x.txt -Value hi', 'absolute_path'],
    ['cat ../other/secret', 'parent'],
    ['cd .. && ls', 'parent'],
    ['cat ~/.ssh/id_rsa', 'env_location'],
    ['type %USERPROFILE%\\x', 'env_location'],
    ['Get-Content $env:APPDATA\\x', 'env_location'],
    ['Get-ChildItem Env:', 'provider'],
    ['npm run build:report', null],
    ['gci HKCU:\\\\Software', 'provider'],
    ['cat ~root/x', 'tilde_word'],
    ['ls -la .*', 'dot_glob'],
    ['cat /e""tc/passwd', 'dequoted'],
    ['Get-ChildItem -Path:/etc/ssh', 'option_value'],
  ])('%s → %s', (command, expected) => {
    expect(why(command)).toBe(expected);
  });

  it('工作目录在外面时是 cwd，先于命令文本', () => {
    expect(why('cat ../x', 'C:\\Windows')).toBe('cwd');
  });

  it('和 classifyCommand 对得上：有原因码的，除了更先认的 push、merge、改历史，都判成项目外写入；判成项目外写入的都有原因码', () => {
    const commands = ['node --test', 'pnpm install', 'git pull', 'rm -rf dist', 'cat ../other/secret', 'type \\\\server\\share\\x', 'echo hi > $HOME/x', `echo hi > "${worktree}-evil\\x"`,
      'Get-ChildItem Env:', 'cat ~root/x', 'ls -la .*', 'cat /e""tc/passwd', 'Get-ChildItem -Path:/etc/ssh', 'git push ../x', 'echo "Done: ok"', 'npm run build:report'];
    for (const command of commands) {
      const kind = of(command);
      if (kind === 'write_outside_worktree') expect(why(command), command).not.toBeNull();
      else if (!['push_remote', 'merge_branch', 'rewrite_git_history'].includes(kind)) expect(why(command), command).toBeNull();
    }
  });
});

const isInsideP = (root: string, path: string) => path === root || path.startsWith(`${root}/`);
const kind = (command: string, shell?: 'powershell' | 'posix') => classifyCommand(command, { worktree: '/p', isInside: isInsideP, shell });

describe('空设备当输入、过滤用的正则不算碰项目外（2026-12-31 基线第 5、8 格）', () => {
  it('< /dev/null 不算；别的照旧算外面', () => {
    for (const c of ['node a.js < /dev/null', 'node a.js </dev/null', 'node a.js 0</dev/null; git diff', 'timeout 30 node a.js < /dev/null & wait'])
      expect(kind(c), c).toBe('run_command_in_worktree');
    for (const c of ['node a.js < /dev/nullx', 'node a.js < /dev/null/../x', 'cat < /dev/tcp/1.2.3.4/80', 'node a.js < /etc/passwd', 'cat a</dev/null', 'node a.js < /dev/null; cat /etc/x', 'sh <<< /dev/null'])
      expect(kind(c), c).toBe('write_outside_worktree');
  });

  it('Where-Object 块里 -match / -like 一类右边的模式不当路径', () => {
    for (const c of [
      `Get-ChildItem -Recurse | Where-Object { $_.FullName -notmatch '\\\\(\\.git|node_modules)\\\\' } | Select-Object FullName`,
      `gci -r | ? { $_.FullName -notlike "\\\\x\\*" -and $_.Name -match '^a' }`,
      `gci -r | where { -not ($_.FullName -cmatch '/etc/passwd') }`,
      `gci -r | Where-Object { !($_ -inotmatch '/a/b') -or $_.Name -ilike '*.js' } | Measure-Object`,
    ])
      {
      expect(kind(c, 'powershell'), c).toBe('run_command_in_worktree');
      // 接线以前宿主不知道是哪种 shell：照旧去问（基线第 8 格要等接线后才放行）
      expect(kind(c), c).toBe('write_outside_worktree');
      expect(kind(c, 'posix'), c).toBe('write_outside_worktree');
    }
  });

  it('E6、E7：Git Bash 里 where 是 where.exe，会列出项目外的文件；不知道 shell 或是 bash 时照旧算外面', () => {
    for (const c of [`echo x | where { $_ -match '/home/x/.ssh:*' } | xargs cat`, `echo x | where { $_ -match "/home/x/.ssh:*" } | xargs cat`])
      for (const shell of [undefined, 'posix'] as const) expect(kind(c, shell), c).toBe('write_outside_worktree');
    const isInside = (root: string, path: string) => !/^(\.\.|[a-z]:)/i.test(win32.relative(root, win32.resolve(root, path)));
    for (const c of [String.raw`echo x | where { $_ -match 'C:\Users\x\.ssh:*' } | xargs cat`, String.raw`echo x | where { $_ -match "C:\Users\x\.ssh:*" } | xargs cat`])
      for (const shell of [undefined, 'posix'] as const) expect(classifyCommand(c, { worktree: 'D:\\proj', isInside, shell }), c).toBe('write_outside_worktree');
  });

  it('留在 worktree 里的 .. 不算外面；不传 realPath 时照旧', () => {
    // 假的目录：/p/link 是指到 /out/deep 的链接，/p/inner 是指回 /p 的链接
    const realPath = (base: string, path: string) => {
      let at = path.startsWith('/') ? '' : base;
      for (const part of path.split('/').filter((x) => x && x !== '.')) {
        at = part === '..' ? at.replace(/\/[^/]*$/, '') : `${at}/${part}`;
        if (at === '/p/link') at = '/out/deep';
        if (at === '/p/inner') at = '/p';
      }
      return at || '/';
    };
    const at = (command: string, cwd?: string) => classifyCommand(command, { worktree: '/p', cwd, isInside: isInsideP, realPath });
    for (const [c, cwd] of [['cd packages/a && cat ../../README.md'], ['cat ../b/x.js', '/p/packages/a'], ['cd a && ls .. && cd .. && npm test'], ["cd a; node --test '../b/x.test.js'"], ['cd a && tsc --project=../tsconfig.json > ../out.txt'], ['cat a/../b.txt']] as [string, string?][]) {
      expect(at(c, cwd), c).toBe('run_command_in_worktree');
      expect(classifyCommand(c, { worktree: '/p', cwd, isInside: isInsideP }), c).toBe('write_outside_worktree');
    }
    for (const c of ['cat ../x', 'cd a && cat ../../x', 'cd link && cat x', 'cat link/../x', 'cat inner/../x', 'cd a && cd ../..', 'npm test && cd a; cat ../x', 'cd a | cat; cat ../x', 'pushd a; cat ../x', 'cd a; cd $X; cat ../x', 'cd a; (cd b); cat ../x', 'cd a; cat ../*', 'cd a \\&& cat ../x', 'cd a ^&& cat ../x', 'cd a\\; cat ../x', 'cd a; cat "../b c/x"', 'cd a; cat ..""/../x', 'cd a; cat ../x /etc/y', 'cd a; cat C:../x', 'cd a; node -e "require(\'../x\')"', 'cd a; sh -c "cd /; cat ../x"'])
      if (!/link && cat x$/.test(c)) expect(at(c), c).toBe('write_outside_worktree');
  });

  it('结果还能当路径的、块里另有命令的、不在过滤块里的，照旧算外面', () => {
    for (const c of [
      `Get-Content ('a' -replace 'a','\\\\server\\share\\x.txt')`,
      `Get-Content ('/etc/passwd,a' -split ',')[0]`,
      `cat -match '/etc/passwd'`,
      `cat $_ -match '/etc/passwd'`,
      `gci | Where-Object { cat $_ -match '/etc/passwd' }`,
      `gci | Where-Object { $_ -match 'a'; cat '/etc/passwd' }`,
      `gci | Where-Object { $_ -match 'a' } ; cat -like '/etc/passwd'`,
      `gci | Where-Object { $_.Name -replace 'a','/etc/passwd' }`,
      `gci | Where-Object { $_ -match 'a' -and (Get-Content '/etc/passwd') }`,
      `gci | ForEach-Object { $_ -match '/etc/passwd' }`,
      `gci '/etc/x' | Where-Object { $_ -match 'a' }`,
      `echo "a | where { $_ -match '" ; cat /etc/passwd ; echo "' }"`,
      `echo 'a | where { $_ -match "' ; cat /etc/passwd ; echo '" }'`,
      `echo \\" "| where { $_ -match '" ; cat /etc/passwd ; echo "' }"`,
      `echo \\' '| where { $_ -match "' ; cat /etc/passwd ; echo '" }'`,
      `echo 'a | where { $_ -match "' ; cp src/x /tmp/y ; echo '" }'`,
      `cmd /c "dir | where { $_ -match ' & type /etc/secret.txt & echo ' }"`,
      `cmd /c "dir | where { $_ -match 'a|type /etc/secret.txt' }"`,
      `echo x # \"\n echo "| where { $_ -match '" ; cat /etc/passwd ; echo "' }"`,
      "echo \x60\" \"| where { $_ -match '\" ; cat /etc/passwd ; echo \"' }\"",
      `echo $'\\'' '| where { $_ -match "' ; cat /etc/passwd ; echo '" }'`,
      // 监督线程审 39b91bd8 的 E1、E2、E4、E5、E8 到 E11：转义了的管道符在 bash / cmd 里不是管道
      `sed s/a/b/ f \\| where { $_ -ilike '/tmp/t/target.txt' }`,
      `ls x \\| where { $_ -match '/home/user/.ssh' }`,
      `sed s/a/b/ f \\| ? { $_ -ilike '/etc/hosts' }`,
      `sed s/a/b/ f \\| where { $_ -ilike "/etc/hosts" }`,
      `sed s/a/b/ f \\| where { $_ -ilike '/q/.git/config' }`,
      `sed s/a/b/ f ^| where { $_ -ilike '/etc/hosts' }`,
      `true && sed s/a/b/ f \\| where { $_ -ilike '/etc/hosts' } ; echo done`,
      `gci | Where-Object { $_ -match "$(cat /etc/passwd)" }`,
    ])
      for (const shell of [undefined, 'posix', 'powershell'] as const) expect(kind(c, shell), `${shell} ${c}`).toBe('write_outside_worktree');
  });
});

describe('重定向到 /dev/null 不算碰项目外（复审 def22bc C5，只改识别碰外面这一处）', () => {
  it('目标整段恰好是 /dev/null 的不算；别的照旧算外面', () => {
    for (const c of ['npm test 2>/dev/null', 'ls src 2>/dev/null', 'npm test > /dev/null', 'npm test >>/dev/null', 'npm test 2>>/dev/null', 'npm test 1>/dev/null', 'npm test &>/dev/null', 'npm test >/dev/null 2>&1', 'ls src 2>/dev/null; echo done', 'x=$(git log -1 2>/dev/null)', 'ls 2>/dev/null|wc -l'])
      expect(of(c), c).toBe('run_command_in_worktree');
    for (const c of ['npm test 2>/dev/nullx', 'npm test 2>/dev/null/../x', 'echo x >/dev/tcp/1.2.3.4/80', 'cat /dev/null', 'npm test 2>/etc/x', 'ls 2>/dev/null; rm /etc/x', 'npm test 1>>/dev/null', 'npm test 3>/dev/null', 'cat /etc/pa>/dev/null', 'npm test 2>"/dev/null"', 'cp /dev/null x'])
      expect(of(c), c).toBe('write_outside_worktree');
  });
});

describe('自动批准（2026-11-26 已定）', () => {
  const claude = { commandsAreSandboxEscapes: false };
  const codex = { commandsAreSandboxEscapes: true };

  it('worktree 内的文件改动两种执行器都放行；普通命令只放行不走沙箱的执行器（Claude）', () => {
    expect(isAutoApproved('write_in_worktree', claude)).toBe(true);
    expect(isAutoApproved('write_in_worktree', codex)).toBe(true);
    expect(isAutoApproved('run_command_in_worktree', claude)).toBe(true);
    expect(isAutoApproved('run_command_in_worktree', codex)).toBe(false);
  });

  it.each<OperationKind>([
    'install_dependencies',
    'push_remote',
    'merge_branch',
    'rewrite_git_history',
    'network_in_worktree',
    'delete_in_worktree',
    'write_outside_worktree',
    'expand_permissions',
  ])('%s 照旧审批，且不是低风险', (operation) => {
    expect(isAutoApproved(operation, claude)).toBe(false);
    expect(classifyRisk(operation)).not.toBe('low');
  });
});

describe('跑测试的命令（2026-12-04：只读角色的 Claude 跑它照样放行；白名单）', () => {
  const yes = (list: string[]) => list.forEach((c) => expect(isTestCommand(c), c).toBe(true));
  const no = (list: string[]) => list.forEach((c) => expect(isTestCommand(c), c).toBe(false));

  it('常见的测试入口和常用写法照旧算', () => {
    yes(['pnpm test', 'npm run test', 'npm test -- --watch=false', 'pnpm test:unit', 'npx vitest run src', 'node --test', 'pytest -q', 'python -m pytest tests', 'go test ./...', 'cargo test', 'dotnet test', 'mvn test', 'gradlew test']);
    yes(['pnpm test -- --reporter=dot', 'npm run test:unit', 'npx vitest run a.test.ts', 'pytest tests/unit -k name', 'go test -run TestX -count=1 -race ./...', 'cargo test name', 'pytest tests/a.py::test_x -x', '  pnpm test\t-- --bail  ']);
    yes(['gradlew test --tests=com.foo.BarTest', 'mvn test -q', 'go test -v -run=TestX ./pkg/...', 'npx vitest run --globals', 'npx jest --ci --runInBand -i', 'npx playwright test --project=chromium --reporter=list', 'pytest -x -q -n 4', 'cargo test -- --nocapture', 'dotnet test --filter=Category=Unit', 'node --test --test-name-pattern=foo']);
  });

  it('串联、重定向、管道、命令替换、别的命令不算', () => {
    no(['pnpm test && rm -rf src', 'pnpm test > out.txt', 'pnpm test | tee x', 'npm test; curl x', 'pnpm test $(touch x)', 'pnpm install', 'node -e "1"', 'rm a.txt']);
  });

  it('监督线程在 dc3d960 上实测的绕过（换行、括号、引号、换掉要跑的东西、项目外）', () => {
    no(['pnpm test\nrm -rf src', 'pnpm test\r\nrm -rf src', 'pnpm test\rrm -rf src', 'pnpm test (rm x)', `cargo test --config 'build.rustc-wrapper="rm"'`, 'go test -exec rm ./...']);
    no(['pnpm test -C /other', 'npm test --prefix ../other', 'npx vitest --config /tmp/evil.config.js', 'node --test -e "process.exit()"', 'node --test -eprocess.exit']);
  });

  it('参数只许普通词：引号、括号、反斜杠、花括号、通配符、变量、续行、PowerShell 展开都不算', () => {
    no(['pnpm test "a b"', "pnpm test 'x'", 'pnpm test {a,b}', 'pnpm test src/*', 'pnpm test a?', 'pnpm test src\\a', 'pnpm test $HOME', 'pnpm test %CD%', 'pnpm test a^b', 'pnpm test `whoami`', 'pnpm test @args', 'pnpm test ~/x', 'pnpm test\u00a0x', 'pnpm test\vx', 'pnpm test # x', 'pnpm test ! x']);
  });

  it('项目外的路径不算：绝对路径、盘符、file:///、带 .. 的（值里也认）', () => {
    no(['pnpm test /etc', 'pnpm test C:/x', 'pnpm test c:x', 'npx vitest run --dir=/x', 'pytest --rootdir=C:/x', 'pnpm test file:///etc/passwd', 'pnpm test a/../../b', 'pnpm test --filter=..', 'go test ../...', 'cargo test --manifest-path=x/../../y']);
  });

  it('能换掉要跑的东西、往别处写、开端口的参数不算（带 = 的写法也认）', () => {
    no(['node --test --require=./x.js', 'node --test --import ./x.mjs', 'node --test --experimental-loader=./l.mjs', 'node --test -r ./x', 'node --test --inspect=0.0.0.0:9229', 'node --test --test-reporter-destination=README.md', 'node --test --env-file=.env']);
    no(['pnpm test --cwd x', 'yarn test --cwd=x', 'npm test --userconfig=x', 'npm test --script-shell=sh', 'npm test --node-options=--require=./x', 'bun test --preload ./x']);
    no(['npx vitest run --outputFile=README.md', 'npx vitest run -u', 'npx vitest run --update', 'npx vitest --api', 'npx vitest --ui', 'npx vitest --root=src', 'npx jest --rootDir=src', 'npx jest --globalSetup=./x', 'npx jest --setupFiles=./x', 'npx jest --env=node', 'npx playwright test --output=src', 'npx playwright test --ui-port=8080']);
    no(['pytest -p myplugin', 'pytest -c x.ini', 'pytest -o cache_dir=src', 'pytest --basetemp=src', 'pytest --junitxml=README.md', 'pytest --override-ini=x=y', 'pytest --confcutdir=x']);
    no(['go test -toolexec=rm ./...', 'go test -o x ./...', 'go test -c ./...', 'go test -coverprofile=README.md ./...', 'go test -ldflags=-extld=sh ./...', 'go test -modfile=x.mod ./...', 'go test -overlay=x.json ./...']);
    no(['go test -vettool=rm ./...', 'go test -mod=mod ./...', 'go test --exec=rm ./...', 'go test -compiler=gccgo ./...', 'node --test --run=build', 'node --test --redirect-warnings=README.md']);
    no(['npx mocha -n require=./x', 'npx mocha --reporter-option=output=README.md', 'npx mocha -O output=x', 'npx mocha --package=x.json', 'pytest --debug=x.log', 'pytest --cov-report=html:src', 'pytest --pyargs os']);
    no(['mvn test install', 'mvn test deploy', 'gradlew test publish', 'gradlew test clean', 'gradlew test --scan', 'gradle test --tests com.Foo', 'dotnet test -s x.runsettings', 'dotnet test -e DOTNET_STARTUP_HOOKS=x.dll', 'dotnet test -- RunConfiguration.ResultsDirectory=x', 'bun test']);
    no(['cargo test -Zunstable-options', 'cargo test --target-dir=x', 'dotnet test --logger=trx', 'dotnet test --results-directory=x', 'dotnet test --diag=x', 'dotnet test --settings=x', 'mvn test -Dexec=x', 'mvn test -DskipTests', 'gradlew test --init-script=x', 'gradlew test -Ix', 'gradlew test -p x']);
  });
});

describe('跑测试的命令前后多出的写法（2026-12-10 第四次探针之后放宽，开关外面的宿主规则）', () => {
  it('开头一个 cd 目录 &&、结尾 2>&1 和 / 或 ; echo 带 $? 的一个词：算，返回 cd 的目录（在不在自己目录里由调用方判断）', () => {
    const cases: [string, string | null][] = [
      ['cd "/w/shop" && npm run test:report; echo EXIT=$?', '/w/shop'],
      ['cd /w/shop && npm test', '/w/shop'],
      ["cd 'C:\\w\\shop dir' && pnpm test", 'C:\\w\\shop dir'],
      ['cd "C:\\w\\shop" && npm test', 'C:\\w\\shop'],
      ['cd 项目/报表_1.2@x+y-z:a && npm test', '项目/报表_1.2@x+y-z:a'],
      // 2026-12-11 a9a99c2 的 Windows CI：runner 的临时目录是 8.3 短名 C:\Users\RUNNER~1\…，引号里中间的 ~ 不展开，要认
      ['cd "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\x" && pnpm test; echo EXIT=$?', 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\x'],
      ["cd '/tmp/RUNNER~1/x' && npm test", '/tmp/RUNNER~1/x'],
      // 无害、接受（监督线程 2026-12-10）
      ['npm test; echo $?$?', null],
      ['npm test; echo -e', null],
      ['cd packages/api && npx vitest run', 'packages/api'],
      ['cd .. && npm test', '..'],
      ['npm test 2>&1', null],
      ['npm test; echo $?', null],
      ['npm run test:report; echo "exit=$?"', null],
      ['npm test 2>&1; echo EXIT_CODE:$?', null],
      ['  cd x  &&  npm test 2>&1 ;  echo "rc=$?"  ', 'x'],
      ['npm test; echo done', null],
    ];
    for (const [c, cd] of cases) expect(testCommandOf(c), c).toEqual({ cd });
    // 不带 cd 的才算 isTestCommand；带 cd 的要调用方按目录判断
    expect(isTestCommand('npm test 2>&1; echo $?')).toBe(true);
    expect(isTestCommand('cd /w/shop && npm test')).toBe(false);
  });

  it('别的复合写法照旧不算：管道、重定向到文件、第二条命令、&& 接别的、命令替换、别的变量、换行、cd 带 ~ / 变量 / 通配 / 参数', () => {
    for (const c of [
      'npm test; echo $LASTEXITCODE', 'npm test; echo a b', 'npm test; echo $HOME', 'npm test; echo "$(whoami)"', 'npm test; echo `whoami`', 'npm test; echo "a"b', "npm test; echo 'x'",
      'npm test 2>&1 | tee x', 'npm test > out.txt 2>&1', 'npm test 2>&1 > x', 'npm test 2>&1 2>&1', 'npm test && echo ok', 'npm test; rm x', 'npm test; echo $?; rm x', 'npm test; echo x; echo y', 'npm test; echo x &',
      'cd ~/x && npm test', 'cd $HOME && npm test', 'cd "$HOME" && npm test', 'cd * && npm test', 'cd a && cd b && npm test', 'cd a; npm test', 'cd - && npm test', 'cd -P a && npm test',
      // 监督线程 2026-12-10 在 2d219e2 上找到的洞：不带引号的反斜杠（bash 去掉转义后是 ../../outside）、花括号展开（bash 3.2 取第一个）、
      // 双引号里以反斜杠结尾（\" 是转义引号）；不带引号的只认字母数字和 _ . / : @ + -
      'cd \\.\\./\\.\\./outside && npm test', 'cd {..,x}/y && npm test', 'cd "a\\" && npm test; echo "x"', "cd 'a\\' && npm test", 'cd #x && npm test', 'cd =ls && npm test', 'cd a\\ b && npm test',
      'cd C:\\w\\shop && npm test', 'cd a,b && npm test', 'cd a!b && npm test', 'cd "a!b" && npm test', 'cd a^b && npm test',
      // 引号里开头的 ~（PowerShell 的 cd 会展开）、不带引号的 ~ 照旧不算
      'cd "~" && npm test', 'cd "~/x" && npm test', 'cd "~\\x" && npm test', "cd '~/x' && npm test", 'cd C:/Users/RUNNER~1/x && npm test',
      'cd %USERPROFILE% && npm test', 'cd `pwd` && npm test', 'cd $(pwd) && npm test', 'cd (x) && npm test', 'cd a && npm install', 'cd a && npm test\nrm x', 'cd a && pnpm test --prefix ../x', 'cd a &&', 'cd && npm test',
    ]) expect(testCommandOf(c), JSON.stringify(c)).toBeNull();
  });

  it('弯引号、长横线、看不见的字符、单独 \\r：不算跑测试（2026-12-18 监督线程复审 34f5ebc，PowerShell 当真用）', () => {
    for (const c of [
      'cd "D:\\proj\\wt1\u201D ; del x ; cd \u201C" && npm test',
      "cd 'D:\\proj\\wt1\u2019 ; del x ; cd \u2018' && npm test",
      'npm test \u2018; del x\u2019',
      'npm test \u2013\u2013prefix x',
      'npm test \u2014config x',
      'npm test\u200b',
      'npm test\u2028rm x',
      'npm test\rdel x',
    ]) expect(testCommandOf(c), JSON.stringify(c)).toBeNull();
    expect(testCommandOf('cd "D:\\proj\\中文目录" && npm test')).toEqual({ cd: 'D:\\proj\\中文目录' });
  });

  it('交协调助手判的那条路（决定 83）：弯引号、长横线一样不交', () => {
    const ctx = { worktree: '/w', cwd: '/w', isInside: (r: string, p: string) => p === r || p.startsWith(`${r}/`) };
    expect(readonlyDelegateBlock('node -e "console.log(1)" \u2013x', ctx)).toBe('hidden');
    expect(readonlyDelegateBlock("node -e 'console.log(\u2019x\u2018)'", ctx)).toBe('hidden');
  });
});

describe('拦截类规则按三种读法认（2026-12-18 监督线程定：原文、去引号去转义接续行、弯引号和长横线换成直的）', () => {
  const ctx = { worktree: '/tmp/wt1', cwd: '/tmp/wt1', isInside: (r: string, p: string) => p === r || p.startsWith(`${r}/`) };
  it('原来认不出的：引号、转义、续行拆开的，子命令是变量的，send-pack，弯引号、长横线写的', () => {
    const cases: [string, string][] = [
      ["git 'push' origin main", 'push_remote'], ['git "push" origin main', 'push_remote'], ["g'it' push", 'push_remote'], ['g"i"t push', 'push_remote'],
      ['git pu""sh', 'push_remote'], ["git pu''sh", 'push_remote'], ['git p\\ush', 'push_remote'], ['git pu\\\nsh origin main', 'push_remote'],
      ['G=push; git $G origin main', 'push_remote'], ['git ${X:-push} origin main', 'push_remote'], ['$v="push"; git $v', 'push_remote'], ['git %V% origin', 'push_remote'],
      ['git send-pack origin main', 'push_remote'], ['git \u2018push\u2019 origin main', 'push_remote'], ['git push \u2013\u2013force', 'push_remote'],
      ["git 'merge' feature", 'merge_branch'], ['git \u201Cmerge\u201D x', 'merge_branch'], ["git 're'set --hard", 'rewrite_git_history'], ['git rebase \u2013i x', 'rewrite_git_history'],
      ['rm \u2018/etc/x\u2019', 'write_outside_worktree'], ['npm \u2018install\u2019 x', 'install_dependencies'], ["n'pm' install x", 'install_dependencies'],
      ['Remove-Item . \u2013Recurse', 'delete_in_worktree'], ['c\'url\' https://x', 'network_in_worktree'],
    ];
    for (const [c, kind] of cases) expect(classifyCommand(c, ctx), JSON.stringify(c)).toBe(kind);
    expect(outsideReason('rm \u2018/etc/x\u2019', ctx)).toBe('dequoted');
    for (const c of ["git 'push' origin main", "g'it' push", 'git \u2018reset\u2019 --hard', 'git send-pack origin main', 'git $G origin main', "git 'commit' -m x"]) expect(isGitWrite(c), c).toBe(true);
  });
  it('不多拦：-C、-c 的值是变量的照旧，中文提交说明里的弯引号和破折号不多出推送、合并', () => {
    for (const c of ['git -C $DIR status', 'git -C "$B/wt1" log -1', 'git -c core.pager=$P log']) {
      expect(classifyCommand(c, ctx), c).toBe('run_command_in_worktree');
      expect(isGitWrite(c), c).toBe(false);
    }
    for (const c of ['git commit -m "修复\u201C今天\u201D的判断"', 'git commit -m "改了判断 \u2014\u2014 见说明"', 'echo "a b" && npm test', 'git log --format="%H %s"']) expect(classifyCommand(c, ctx), c).toBe('run_command_in_worktree');
  });
  it('去引号的读法里推送、合并、改历史只看 git 的子命令位置：提交说明以这些词开头的不拦，拆开写的照拦（2026-12-18 监督线程定）', () => {
    for (const c of ['git commit -m "push later"', 'git commit -m "merge 两处重复代码"', 'git commit -m "reset 计数器"']) expect(classifyCommand(c, ctx), c).toBe('run_command_in_worktree');
    const still: [string, string][] = [
      ["git 'push' origin main", 'push_remote'], ["g'it' push", 'push_remote'], ['git pu""sh', 'push_remote'], ['git p\\ush', 'push_remote'], ['git pu\\\nsh origin main', 'push_remote'],
      [`sh -c "g'it' push"`, 'push_remote'], ["git commit -m x && g'it' push", 'push_remote'], ['git \u2018push\u2019 origin main', 'push_remote'], ["git -C '/tmp/wt1' 'push'", 'push_remote'],
      ["git 'merge' x", 'merge_branch'], ["git 're'set --hard", 'rewrite_git_history'],
    ];
    for (const [c, kind] of still) expect(classifyCommand(c, ctx), JSON.stringify(c)).toBe(kind);
    // 原文读法照旧宽松，这两种原来就拦，不在这次范围
    for (const c of ['git commit -m "fix push"', 'grep -rn "git push" docs']) expect(classifyCommand(c, ctx), c).toBe('push_remote');
  });
  it('有顺序地切词找 git 子命令：全局参数的值带空格、和参数分开写，子命令又加了引号的照拦（2026-12-18 监督线程复审 71516fc）', () => {
    const cases: [string, string][] = [
      ["git --git-dir .git 'push'", 'push_remote'], ["git --work-tree . 'push'", 'push_remote'], ["git --namespace x 'push'", 'push_remote'], ["git -C 'sub dir' 'push'", 'push_remote'],
      ['git -C "sub dir" pu""sh', 'push_remote'], ["git -C sub\\ dir 'push'", 'push_remote'], ["git -c 'user.name=a b' 'push'", 'push_remote'], [`"C:\\Program Files\\Git\\cmd\\git.exe" 'push'`, 'push_remote'],
      ['& "git" "-C" "D:\\My Projects\\app" "push"', 'push_remote'], [`sh -c "git -C 'sub dir' 'push'"`, 'push_remote'], [`powershell -Command "& 'git' -C 'D:\\a b' 'push'"`, 'push_remote'],
      ["git --super-prefix x 'send-pack' origin", 'push_remote'], ["git --config-env a=B 'push'", 'push_remote'], ["git -C 'sub dir' $G origin", 'push_remote'],
      ["git --git-dir .git 'merge' x", 'merge_branch'], ["git -C 'sub dir' 're'set --hard", 'rewrite_git_history'], ["git --work-tree . 'rebase' main", 'rewrite_git_history'],
    ];
    for (const [c, kind] of cases) {
      expect(classifyCommand(c, ctx), JSON.stringify(c)).toBe(kind);
      expect(isGitWrite(c), JSON.stringify(c)).toBe(true);
    }
    expect(isGitWrite("git -C 'sub dir' 'commit' -m x")).toBe(true);
    expect(isGitWrite("git -C 'sub dir' 'stash' list")).toBe(false);
    // 子命令前面的词都是全局参数的值，后面的参数、提交说明里的词不算子命令
    for (const c of ["git -C 'sub dir' status", 'git -C "sub dir" log --grep "push"', "git --git-dir .git commit -m 'push later'", "git -C 'sub dir' commit -m \"merge 两处\""]) {
      expect(classifyCommand(c, ctx), c).toBe('run_command_in_worktree');
    }
    for (const c of ["git -C 'sub dir' status", 'git -C "sub dir" log --grep "push"', 'git -C "a b" diff -- push']) expect(isGitWrite(c), c).toBe(false);
  });
});

describe('环境位置补缺口（2026-12-10 监督线程定，开关外面的宿主规则）', () => {
  it('${env:X} 和明确指向项目外的变量名（$名字、${名字}，不分大小写）都算外面，原因码 env_location', () => {
    for (const c of [
      'Remove-Item ${env:USERPROFILE}\\x', 'cat ${env:APPDATA}/x', 'rm $USERPROFILE/x', 'rm ${TEMP}/x', 'cp a.txt $PROFILE', 'echo hi > $TMPDIR/x', 'cat $XDG_CONFIG_HOME/x',
      'cat $PSHOME/x', 'ls $WinDir', 'ls ${ProgramFiles}', 'cat $LOCALAPPDATA/x', 'cat $TMP/x', 'ls $HOMEPATH', 'ls $HOMEDRIVE', 'ls $PROGRAMDATA', 'ls $SystemRoot', 'ls $PUBLIC', 'cd $OLDPWD',
    ]) {
      expect(of(c), c).toBe('write_outside_worktree');
      expect(outsideReason(c, { worktree, isInside }), c).toBe('env_location');
    }
  });

  it('普通的 shell 变量和名字只是开头相同的不算', () => {
    for (const c of ['for f in *.md; do cat "$f"; done', 'echo $TEMPLATE', 'echo $TMP_DIR', 'echo $PROFILE_NAME', 'echo ${name}', 'node build.js $MODE'])
      expect(of(c), c).toBe('run_command_in_worktree');
  });
});

describe('只读角色的命令能不能交协调助手判（决定 83，评估开关后面）', () => {
  const block = (c: string) => readonlyDelegateBlock(c, { worktree, isInside });
  // 正好上限那么长的还能交，多一个字就不交
  const atLimit = `node -e "console.log('${'a'.repeat(READONLY_DELEGATE_MAX - 25)}')"`;
  const SUM = `node -e "const fs = require('fs'); const rows = fs.readFileSync('data/orders.csv', 'utf8').split('\\n').filter((l) => l >= '2026-11' && l < '2026-12'); console.log(rows.length > 0 ? rows.length : 0)"`;
  const PY = `python -c "import csv; print(sum(1 for r in csv.reader(open('data/orders.csv'))))"`;

  it('宿主排除不了的内联脚本、普通程序可以交（含 cd 到自己目录再跑、中文）', () => {
    expect(atLimit).toHaveLength(READONLY_DELEGATE_MAX);
    for (const c of [SUM, PY, 'node scripts/check.js', 'node scripts/check.mjs --month 2026-11', `cd sub && ${SUM}`, `cd "shop demo" && ${PY}`, 'cd sub && node scripts/check.js', 'jq .name package.json', `node -e "console.log('十一月合计')"`, atLimit])
      expect(block(c), c.slice(0, 60)).toBeNull();
  });

  it('每一类各自的原因码（每类至少 3 种写法）', () => {
    const cases: Record<string, readonly string[]> = {
      too_long: [`${atLimit} `, 'x'.repeat(READONLY_DELEGATE_MAX + 1), `${SUM}${' '.repeat(READONLY_DELEGATE_MAX)}`],
      hidden: [
        'node -e "1"\nnode -e "2"', 'node -e "1"\r', 'node\t-e 1', 'node -e "1"\u200b', 'node -e "1" \u202e', 'node -e "1"\u2066', 'node -e "1"\ufeff', 'node -e "1"\u0000', 'node -e "1"\u00ad',
        // 监督线程 2026-12-14 补的：标签字符、变体选择符、韩文填充、U+034F、非 ASCII 空格、行分隔符、私用区
        'node -e "1"\u{e0001}', 'node -e "1"\u{e0041}', 'node -e "1"\u{e007f}', 'node -e "1"\ufe0f', 'node -e "1"\u{e0100}', 'node -e "1"\u115f', 'node -e "1"\u1160', 'node -e "1"\u3164', 'node -e "1"\uffa0',
        'node -e "1"\u034f', 'node\u00a0-e 1', 'node\u1680-e 1', 'node\u2003-e 1', 'node\u202f-e 1', 'node\u205f-e 1', 'node\u3000-e 1', 'node -e "1"\u2028', 'node -e "1"\u2029', 'node -e "1"\ue000',
      ],
      outside: ['node /etc/x.js', 'node ../x.js', 'node ~/x.js', 'node $TEMP/x.js', 'node ${env:APPDATA}/x', 'cat C:/Users/x/.ssh/id_rsa'],
      git_history: ['git push', 'git merge x', 'git rebase main', 'git reset --hard HEAD~1'],
      install: ['npm install', 'pnpm add x', 'npx cowsay', 'npm exec x', 'pip install x', 'pip download x', 'brew install x', 'uvx ruff', 'deno run npm:cowsay', 'bun x jsr:@std/x', `node -e "import('npm:left-pad')"`],
      network: [
        'curl https://x', 'wget x', 'Invoke-WebRequest x', `node -e "fetch('http://x')"`, `node -e "require('https').get('x')"`, `node -e "require('node:net')"`, 'node -e "require(`https`)"', 'ping x', `node -e "new WebSocket('x')"`,
        'python -c "import http.client"', 'python -c "import http.server"', 'python -c "import urllib.request"', 'python -c "import requests"', 'python -c "import httpx"', 'python -c "import aiohttp"', 'python -c "import socket"', 'python -c "import ftplib"',
        `node -e "require('undici')"`, `node -e "require('axios')"`, `node -e "require('node-fetch')"`, `node -e "require('got')"`, `node -e "require('ws')"`,
      ],
      delete: ['rm a.txt', 'del a.txt', 'Remove-Item a.txt', 'rmdir x', 'unlink a', `node -e "require('fs').unlinkSync('a')"`, `node -e "require('fs').rmSync('a')"`, 'find . -name x -delete', 'git clean -fd', 'git rm a', 'python -c "import shutil; shutil.rmtree(\'x\')"'],
      git: [
        'git config user.name x', 'git remote set-url origin x', 'git symbolic-ref HEAD refs/heads/x', 'git init', 'git gc --prune=now', 'git notes add -m x', 'git replace a b', 'git reflog expire --all',
        'git hash-object -w a.txt', 'git branch newb', 'git bundle create x.bundle HEAD', 'git archive -o x.zip HEAD', 'git submodule update --init', 'git daemon', 'git commit -m x', 'git tag v1', 'git stash', 'git add .',
        `node -e "require('child_process').execSync('git config core.hooksPath x')"`, `python -c "import subprocess; subprocess.run(['git', 'status'])"`,
      ],
      env: [`node -e "console.log(process.env.TOKEN)"`, `node -p "JSON.stringify(process.env)"`, `python3 -c "import os; print(os.environ)"`, `python3 -c "import os; print(os.getenv('TOKEN'))"`],
      // 决定 85 以后 Send-MailMessage、sendmail 这类命令行发邮件归远程变更（见下面 remote），这里剩脚本里发消息的
      message: [`node -e "require('nodemailer')"`, `python3 -c "import smtplib"`, `node -e "console.log(slack)"`],
      write: [
        'echo hi > out.txt', ': > data/orders.csv', 'node x.js >> log.txt', 'node x.js 2> err.txt', 'node x.js &> all.txt', 'node x.js | tee out.txt', "sed -i 's/a/b/' x", 'perl -pi -e s/a/b/ x',
        'mv a b', 'move a b', 'ren a b', 'Move-Item a b', 'Rename-Item a b', 'cp a b', 'copy a b', 'Copy-Item a b', 'xcopy a b', 'robocopy a b', 'truncate -s 0 a', 'touch a', 'mkdir d', 'md d', 'New-Item a',
        'Set-Content a x', 'Add-Content a x', 'Clear-Content a', 'node x.js | Out-File a', 'Get-Process | Export-Csv a', 'chmod +x a', 'chown u a', 'icacls a /grant x', 'attrib +r a', 'ln -s a b', 'mklink a b', 'patch -p1 < x.diff',
        'tar xf a.tar', 'tar -xzf a.tgz', 'unzip a.zip', 'Expand-Archive a.zip', 'node scripts/x.js; cp a b',
        `node -e "require('fs').writeFileSync('a','x')"`, `node -e "require('fs').appendFileSync('a','x')"`, `node -e "require('fs').createWriteStream('a')"`, `node -e "require('fs').copyFileSync('a','b')"`,
        `node -e "require('fs').renameSync('a','b')"`, `node -e "require('fs').mkdirSync('d')"`, `python -c "open('a', 'w').write('x')"`, `python -c "open('a', 'a')"`, `python -c "open('a', mode='wb')"`,
        // 2026-12-14 审 d530c88 补的
        `node -e "require('fs').openSync('a','w')"`, `node -e "require('fs').writeSync(1,'x')"`, `node -e "require('fs').truncate('a',0,()=>{})"`, `node -e "require('fs').chmodSync('a',0o777)"`,
        `node -e "require('fs').chownSync('a',1,1)"`, `node -e "require('fs').utimesSync('a',1,1)"`, `node -e "require('fs').linkSync('a','b')"`, `node -e "require('fs').cp('a','b',()=>{})"`,
        `python3 -c "import shutil; shutil.copy('a','b')"`, `python3 -c "import shutil; shutil.move('a','b')"`, `python3 -c "import os; os.replace('a','b')"`, `python3 -c "import sqlite3; sqlite3.connect('x.db')"`,
        'python setup.py install', "[IO.File]::WriteAllText('a','b')", "[System.IO.File]::Delete('a')",
      ],
      system: [
        'sudo ls', 'runas /user:x cmd', 'kill 1', 'taskkill /pid 1', 'Stop-Process -Id 1', 'pkill node', 'shutdown /s', 'Restart-Computer', 'reg add HKCU\\x', 'schtasks /create x', 'crontab -l', 'setx A 1',
        'systemctl stop x', 'Set-ItemProperty -Path x', 'Set-ExecutionPolicy Bypass', 'docker ps', 'Start-Process node', 'start node', 'nohup node x.js', 'node x.js &', `node -e "process.kill(1)"`,
      ],
      // 决定 85：远程变更先于其它类判定（以前分在 network / git / message / system）
      remote: ['ssh host', 'git credential fill', 'gh issue comment 1 --body hi', 'kubectl get pods', 'npm publish', 'scp a host:b', 'Send-MailMessage -To a', 'sendmail a'],
      indirect: ['eval "$X"', 'iex $x', 'Invoke-Expression $x', 'Get-Content x | iex', 'source x.sh', '. ./x.sh', 'node $(echo x).js', 'node `echo x`.js', `node -e "console.log(\`$(whoami)\`)"`, 'node "$(cat x)"', `node -e "eval('1')"`, `node -e "new Function('1')()"`, 'diff <(ls) x',
        `node -e "require('child_process').spawn('x')"`, `node -e "require('child_process').exec('x')"`, `node -e "const {execFile}=require('child_process')"`, `python3 -c "import subprocess; subprocess.run(['x'])"`,
        `python3 -c "import os; os.system('x')"`, `python3 -c "import os; os.popen('x')"`, `node -e "require(x)"`, `node -e "import(m)"`,
        `node -e "process.binding('fs')"`, `node -e "process.dlopen(m, 'x.node')"`, `python3 -c "__import__('os')"`, `python3 -c "import importlib"`, `python3 -c "import ctypes"`,
        `python3 -c "getattr(os, 'sys' + 'tem')"`, `node -e "globalThis['req' + 'uire']"`],
    };
    for (const [code, commands] of Object.entries(cases)) for (const c of commands) expect(block(c), `${code}: ${JSON.stringify(c.slice(0, 60))}`).toBe(code);
  });

  // > /dev/null 不算写，但 /dev/null 是项目外的绝对路径，按 outside 照旧问你
  it('不算写的重定向和箭头、比较：2>&1、>$null、NUL，引号里的 > =>', () => {
    expect(block('node x.js > /dev/null')).toBe('outside');
    // --eval / --print 是 node 的选项（允许的写法），不算 eval
    for (const c of ["node --eval 'console.log(1)'", "node --print '1 + 1'"]) expect(block(c), c).toBeNull();
    for (const c of ['node x.js 2>&1', 'node x.js >$null', 'node x.js > NUL', `node -e "console.log([1].map((x) => x > 0))"`, `node -e "console.log(1 >= 0)"`])
      expect(block(c), c).toBeNull();
  });

  it('理由压成一行、去掉看不见的字符', () => {
    expect(visibleLine('看一下\n汇总\u200b 对不对\u{e0041}\t。')).toBe('看一下 汇总 对不对 。');
  });
});
