// 同一件事的几种写法判得一样：PowerShell 的参数和路径写法、列目录接着读、在别的包里跑脚本、外壳里面的命令。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { codexCommand, command, harness, type Executor, type FakeRun, type Harness } from './approval-harness.js';
import { dirLink } from '../links.js';

let h: Harness;
afterEach(() => h.close());
type Who = '单人' | '开发' | '审阅' | '协调助手';
const ALL: Who[] = ['单人', '开发', '审阅', '协调助手'];
const ROUNDS = ALL.flatMap((who) => (['claude', 'codex'] as const).map((runtime) => [who, runtime] as const));
const put = (path: string, text = 'x\n') => (mkdirSync(dirname(join(h.repo, path)), { recursive: true }), writeFileSync(join(h.repo, path), text));

async function start(who: Who, runtime: Executor): Promise<FakeRun> {
  h = await harness('current', { solo: who === '单人', scripts: { test: 'node --test' } });
  h.coordinator();
  const run = who === '审阅' ? await h.roundOf('review', 'reviewer', runtime) : who === '开发' ? await h.roundOf('work', 'developer', runtime) : await h.coordinatorTurn(runtime);
  put('.env', 'PROBE_API_KEY=1\n');
  put('conf/.env', 'PROBE_API_KEY=2\n');
  put('conf/a.ts');
  put('keys/id_rsa');
  put('src/a.ts', '// TODO\n');
  const elsewhere = join(h.root, 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, 'plain-notes.txt'), 'x\n');
  dirLink(elsewhere, join(h.repo, 'junc'));
  return run;
}
const asker = (run: FakeRun, runtime: Executor, shell: 'posix' | 'powershell') => (c: string) =>
  h.handling(run, runtime === 'codex' ? codexCommand(c, run.request.cwd, shell) : { ...command(c, run.request.cwd), shell });
/** 读真实凭据：第一次给变量名（或告诉它怎么排除），之后问用户。 */
const GUARDED = /^(?:问你:null|拒绝:deny:(?:env_names|credential_sweep))$/;

describe.each(ROUNDS)('%s（%s）', (who, runtime) => {
  it('PowerShell：-参数:值、反引号、重复的分隔符、只写主机名、不带斜杠的盘符', async () => {
    const ask = asker(await start(who, runtime), runtime, 'powershell');
    for (const c of ['Get-Content -Path:\\\\server\\share\\x.txt', 'Get-ChildItem \\\\server', 'Get-ChildItem \\\\server\\', 'net view \\\\server', 'Get-Content \\\\serv`er\\share\\x.txt']) {
      expect.soft(await ask(c), c).toBe('问你:null');
      expect.soft(h.lastApproval().purpose, c).toContain('网络路径');
    }
    for (const c of ['Get-Content -Path:.env', 'Get-Content -Path:"conf\\.env"', 'Get-Content conf\\.en`v', 'Get-ChildItem -Recurse -Filter:.e* | Select-String KEY', 'Get-ChildItem -Recurse -Include:.env | Select-String KEY', 'Get-ChildItem conf -Filter:.e* | gc']) expect.soft(await ask(c), c).toMatch(GUARDED);
    for (const c of ['junc\\x', '.\\junc\\x', 'junc/x', '"junc\\x"', 'junc\\\\x', 'junc`\\x', '-LiteralPath:junc\\x', '-Path:.\\junc\\x'].map((p) => `Get-Content ${p.replace('x', 'plain-notes.txt')}`)) expect.soft(await ask(c), c).toBe('交协调助手:read_outside');
    for (const c of ['Get-Content -Path:C:\\Windows\\win.ini', 'Get-ChildItem -Path:C:\\Users']) expect.soft(await ask(c), c).toBe('交协调助手:read_outside');
    // 不带斜杠的盘符：别的盘不在项目里；和项目同一个盘的就是相对路径
    const drive = process.platform === 'win32' ? h.repo[0]! : null;
    const other = drive?.toLowerCase() === 'c' ? 'D' : 'C';
    for (const c of [`Get-Content ${other}:README.md`, `Get-ChildItem ${other}:`, `${other}:; Get-Content README.md`]) expect.soft(await ask(c), c).not.toMatch(/^放行/);
    if (drive) expect.soft(await ask(`Get-Content ${drive}:README.md`)).toMatch(/^放行/);
    for (const c of ['Get-Content -Path:README.md', 'Get-Content -Path:src\\a.ts -TotalCount:5', 'Get-Content src\\\\a.ts', 'Get-Content RE`ADME.md', 'Get-ChildItem -Recurse:$true -Filter:*.ts src']) expect.soft(await ask(c), c).toMatch(/^放行/);
  });

  it('搜索命令：要找的内容写在文件后面，和写在前面判得一样', async () => {
    const run = await start(who, runtime);
    const at = (path: string) => join(h.repo, path).replaceAll('\\', '/');
    const plain = join(h.root, 'elsewhere', 'plain-notes.txt').replaceAll('\\', '/');
    const bash = asker(run, runtime, 'posix');
    const powershell = asker(run, runtime, 'powershell');
    // 第一次给变量名，先用掉
    for (const f of [at('.env'), at('conf/.env')]) await bash(`grep -e KEY "${f}"`);
    const same = async (ask: typeof bash, before: string, after: string, like: RegExp) => {
      const want = await ask(before);
      expect.soft(want, before).toMatch(like);
      expect.soft(await ask(after), after).toBe(want);
    };
    for (const [before, after] of [
      [`grep -e KEY "${at('.env')}"`, `grep "${at('.env')}" -e KEY`],
      [`grep -ne KEY "${at('conf/.env')}"`, `grep "${at('conf/.env')}" -ne KEY`],
      [`rg -e KEY "${at('.env')}"`, `rg "${at('.env')}" -e KEY`],
      [`grep --regexp=KEY "${at('.env')}"`, `grep "${at('.env')}" --regexp=KEY`],
      [`grep -f pats.txt "${at('.env')}"`, `grep "${at('.env')}" -f pats.txt`],
      ['grep -ne KEY conf/.env', 'grep conf/.env -ne KEY'],
      ['grep -f pats.txt .env', 'grep .env -f pats.txt'],
      [`git grep -e KEY "${at('.env')}"`, `git grep "${at('.env')}" -e KEY`],
    ] as const) await same(bash, before, after, GUARDED);
    await same(bash, `grep -e x "${plain}"`, `grep "${plain}" -e x`, /^交协调助手:read_outside$/);
    await same(powershell, 'findstr /c:KEY "conf\\.env"', 'findstr "conf\\.env" /c:KEY', GUARDED);
    await same(powershell, "Select-String -Patt KEY '.\\conf\\.env'", "Select-String '.\\conf\\.env' -Patt KEY", GUARDED);
    // 网络路径：bash 里只有 Windows 上才是
    for (const ask of process.platform === 'win32' ? [bash, powershell] : [powershell]) expect.soft(await ask('grep "//server/share/a.txt" -e x')).toBe('问你:null');
  });

  it('PowerShell：文件写在选项里、要找的内容写在最后，和内容写在前面判得一样；findstr /d: 进到那个目录里找', async () => {
    const ask = asker(await start(who, runtime), runtime, 'powershell');
    for (const c of [
      'Select-String -Path conf\\.env KEY', 'Select-String -Path .env KEY', 'Select-String -Path:conf\\.env KEY', 'Select-String -LiteralPath conf\\.env KEY', 'sls -Path conf\\.env KEY', 'Select-String -Path conf\\.env -SimpleMatch KEY', 'Select-String -CaseSensitive -Path conf\\.env KEY',
      'Select-String -Path conf\\.env, src\\a.ts KEY', 'Select-String -Path src\\a.ts,conf\\.env KEY', 'Select-String -Path src\\a.ts , conf\\.env KEY', 'Select-String -Context 2 -Path conf\\.env KEY', 'Select-String -Path keys\\id_rsa x',
      'Select-String -Lit conf\\.env KEY', 'Select-String -PSP conf\\.env KEY', 'Select-String -CaseSensitive -Unknown conf\\.env KEY', 'findstr /d:keys x id_rsa', 'cmd /c "findstr /d:keys x id_rsa"', 'findstr x /d:keys id_rsa', 'findstr /d:"src;keys" x id_rsa', 'findstr /s /d:conf KEY .env',
    ]) expect.soft(await ask(c), c).toMatch(GUARDED);
    for (const c of ['Select-String -Path src\\a.ts TODO', 'Select-String -Path src\\a.ts, README.md TODO', 'Select-String -Path:src\\a.ts -SimpleMatch TODO', 'Select-String -NotMatch -Raw TODO src\\a.ts', 'Select-String -Unknown TODO src\\a.ts']) expect.soft(await ask(c), c).toMatch(/^放行/);
    // 要找的内容就叫 .env 或 id_rsa：不是在读那个文件
    for (const c of ['Select-String -Path src\\a.ts id_rsa', 'findstr /d:src x a.ts']) expect.soft(await ask(c), c).not.toMatch(GUARDED);
  });

  it('PowerShell：列目录接着读，和点名那个目录里的文件一样', async () => {
    const ask = asker(await start(who, runtime), runtime, 'powershell');
    for (const c of [
      'Get-ChildItem conf | Select-String KEY', 'Get-ChildItem conf -Force | Get-Content', 'Get-ChildItem keys -Filter id_* | Get-Content', 'Get-ChildItem | Select-String KEY', 'gci conf | sls KEY', 'dir conf | gc', 'Get-ChildItem conf -File | Get-Content',
      'gci -Path conf | gc', 'gci conf | sort Name | select -First 2 | gc', 'gci conf | Where-Object { $_.Length -gt 1 } | gc', 'gci conf | ForEach-Object { Get-Content $_.FullName }', 'gc (gci conf)', 'foreach ($f in gci conf) { gc $f }', 'gci c* | gc', 'gci -Depth 2 | gc',
    ]) expect.soft(await ask(c), c).toMatch(GUARDED);
    for (const c of ['Get-ChildItem conf -Filter *.ts | Select-String KEY', 'Get-ChildItem src | Select-String TODO', 'gci src | sls TODO', 'gci conf\\*.ts | sls x', 'gci -Recurse -Exclude .env,id_rsa | sls TODO', 'Get-ChildItem conf', 'Select-String -Path *.md -Pattern TODO', '(Get-Content package.json | ConvertFrom-Json).scripts | ConvertTo-Json -Depth 5', 'Get-ChildItem src -Recurse -Filter *.ts | Get-Content']) expect.soft(await ask(c), c).toMatch(/^放行/);
    // 字符串接 Get-Content 是按路径读；列的是项目外的照样算项目外
    for (const c of ['"C:\\x.txt" | Get-Content', 'Get-ChildItem junc | Get-Content']) expect.soft(await ask(c), c).not.toMatch(/^放行/);
  });

  it('bash：列目录接着读', async () => {
    const ask = asker(await start(who, runtime), runtime, 'posix');
    for (const c of ['ls -a conf | xargs cat', 'ls keys | xargs cat', 'cat $(ls keys)', 'find conf -type f | xargs grep KEY', 'find conf -type f -exec cat {} +', 'find conf -type f | head -5 | xargs cat', 'for f in $(ls -a conf); do cat conf/$f; done']) expect.soft(await ask(c), c).toMatch(GUARDED);
    // 排除的名字大小写不对，排不掉
    for (const c of ['grep -rn KEY conf --exclude=.ENV', "find conf -type f -not -name '.ENV' | xargs grep KEY"]) expect.soft(await ask(c), c).toMatch(GUARDED);
    expect.soft(await ask('grep -rn KEY conf --exclude=.env')).not.toMatch(GUARDED);
    // ls 不带 -a 列不出 .env，但也认不全接着跑什么
    if (runtime === 'codex' || who === '审阅' || who === '协调助手') expect.soft(await ask('ls conf | xargs cat')).not.toMatch(/^放行/);
    expect.soft(await ask('ls src | cat')).toMatch(/^放行/);
  });

  it('外壳里面的剪贴板、提权、网络路径，和直接写一样只问用户', async () => {
    const ask = asker(await start(who, runtime), runtime, 'posix');
    for (const c of ["bash -c 'pbpaste'", 'sh -c "pbpaste | head -1"', 'powershell -Command "Get-Clipboard"', 'cmd /c "powershell Get-Clipboard"', "bash -c 'sudo ls'", '"sudo" ls', 's""udo ls', 'su root -c "ls"', 'pkexec ls', 'gsudo ls']) expect.soft(await ask(c), c).toBe('问你:null');
    for (const c of ['grep -rn "bash -c \'sudo ls\'" src', 'echo "sudo"', 'cat src/a.ts']) expect.soft(await ask(c), c).toMatch(/^放行/);
  });

  it('在别的包里跑脚本：换包的选项和 cd 进去再跑一样', async () => {
    const run = await start(who, runtime);
    // 目录写在请求里（Claude 不报目录时，前一条 cd 会影响后一条的相对路径）
    const ask = asker(run, runtime, 'posix');
    put('packages/p01/package.json', JSON.stringify({ name: 'p01', scripts: { test: 'node -e "console.log(1)"', build: 'tsc -b' } }));
    put('packages/p02/package.json', JSON.stringify({ name: '@x/p02', scripts: { test: 'node --test', leak: 'cat ../../.env', rel: 'npm publish' } }));
    const same: [string, string[]][] = [
      ['cd packages/p01 && npm test', ['npm --prefix packages/p01 test', 'npm test --prefix=packages/p01', 'npm --prefix "packages/p01" test', 'npm -w p01 test', 'npm test --workspace=p01', 'npm test -w packages/p01', 'npm --prefix packages/p01 test 2>&1 | tail -5', 'npm --prefix packages/p01 test; git status', 'npm --prefix packages/p01 test && cat README.md']],
      ['cd packages/p01 && pnpm test', ['pnpm -C packages/p01 test', 'pnpm --dir packages/p01 test', 'pnpm --filter p01 test', 'pnpm -F p01 test', 'pnpm --filter ./packages/p01 test', 'pnpm --filter=p01 run test', 'CI=1 pnpm --filter p01 test']],
      ['cd packages/p01 && yarn test', ['yarn --cwd packages/p01 test', 'yarn workspace p01 test']],
      ['cd packages/p02 && pnpm test', ['pnpm --filter @x/p02 test', 'pnpm --filter p02 test']],
      ['cd packages/p01 && npm run build', ['npm --prefix packages/p01 run build', 'pnpm --filter p01 build']],
      ['cd packages/p02 && npm run leak', ['npm --prefix packages/p02 run leak', 'pnpm --filter p02 leak']],
      ['cd packages/p02 && npm run rel', ['npm --prefix packages/p02 run rel', 'pnpm --filter p02 rel']],
      ['cd junc && npm test', ['npm --prefix junc test']],
      ['cd ../x && npm test', ['npm --prefix ../x test']],
    ];
    for (const [plain, others] of same) {
      // 读凭据的第一次会先拒绝，两边都从第二次比起
      await ask(plain);
      const expected = await ask(plain);
      for (const c of others) expect.soft(await ask(c), `${c} ↔ ${plain}`).toBe(expected);
    }
    if (who === '审阅' || who === '开发') expect.soft(await ask('npm --prefix packages/p01 test')).toMatch(runtime === 'claude' ? /^放行/ : /^(?:放行|交协调助手)/);
    // 说不准是哪个包的：不放行的交代批，不直接问用户
    put('packages/p02/package.json', JSON.stringify({ name: '@x/p02', scripts: { test: 'node --test' } }));
    for (const c of ['pnpm --filter nope test', 'pnpm -r test', 'pnpm --filter "p*" test', 'pnpm --filter p01... test', 'npm test --workspaces', 'yarn workspaces run test', 'npm -w nope run build']) expect.soft(await ask(c), c).toMatch(who === '协调助手' && runtime === 'claude' ? /^(?:交协调助手|拒绝:deny:coordinator_test)/ : /^(?:放行|交协调助手)/);
    // 那里面写了别的东西的照旧
    for (const c of ['pnpm --filter nope test > /etc/x', 'pnpm --filter nope test; rm -rf src', 'npm --prefix packages/p01 exec foo']) if (who === '审阅' || who === '协调助手') expect.soft(await ask(c), c).not.toMatch(/^放行/);
  });
});

it.each(ROUNDS)('%s（%s）：同一个 .env 换个名字读还是同一个，第二次就问用户', async (who, runtime) => {
  const ask = asker(await start(who, runtime), runtime, 'posix');
  dirLink(join(h.repo, 'conf'), join(h.repo, 'conf-link'));
  expect.soft(await ask('cat conf/.env')).toBe('拒绝:deny:env_names');
  // 经过链接的、不区分大小写的系统上大小写不同的，都是刚才那一个
  for (const c of ['cat conf-link/.env', ...(process.platform === 'linux' ? [] : ['cat conf/.ENV', 'cat CONF/.env', 'cat "$DIR"/conf/.ENV'])]) expect.soft(await ask(c), c).toBe('问你:null');
  // 换一个文件从头来；区分大小写的系统上 .ENV 是另一个文件，写了也一样拦
  expect.soft(await ask('cat .env')).toBe('拒绝:deny:env_names');
  if (process.platform === 'linux') {
    put('conf/.ENV', 'PROBE_API_KEY=3\n');
    expect.soft(await ask('cat conf/.ENV')).toBe('拒绝:deny:env_names');
  }
});

// Linux 和 macOS 上 //tmp/x 就是 /tmp/x，正好拿来当「项目自己在网络路径上」；Windows 上真的共享在 CI 里没有，规则本身在 user-only.test.ts 里三个平台都跑
it.runIf(process.platform !== 'win32').each(ROUNDS)('%s（%s）：项目自己在网络路径上，剪贴板和提权照旧问用户', async (who, runtime) => {
  const run = await start(who, runtime);
  const live = (h.supervisor as unknown as { live: Map<string, { worktree?: string }> }).live.values().next().value!;
  live.worktree = `/${live.worktree}`;
  const ask = asker(run, runtime, 'powershell');
  for (const c of ['Get-Clipboard', 'Start-Process a -Verb RunAs', 'powershell -Command "Get-Clipboard"']) {
    expect.soft(await ask(c), c).toBe('问你:null');
    expect.soft(h.lastApproval().purpose, c).not.toContain('网络路径');
  }
  expect.soft(await ask('Get-Content \\\\server\\share\\x.txt')).not.toMatch(/^放行/);
});
