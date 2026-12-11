import { describe, expect, it } from 'vitest';
import { classifyRisk, type OperationKind } from './approval-policy.js';
import { classifyCommand, isAutoApproved, isTestCommand, outsideReason, testCommandOf } from './command-policy.js';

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
