/**
 * 协调助手那一轮自己查项目（research-task-analysis.md 2.5，评估开关后，监督线程 2026-12-04 定的 7 条）：
 * 确定只读、只碰项目目录里不敏感路径的命令由宿主放行并记审计 allow:coordinator_readonly；必须问的清单照旧问你；要跑测试的直接拒绝、记 deny:coordinator_test（监督线程 2026-12-09）；开关关着时和以前一样每条都问。
 * 离线，模拟执行器（协调助手的命令审批由测试代它发出），真实文件系统。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coordinatorReadOnly, CoordinatorService, readOnlyRejection, ensurePersonalSpace, isSensitiveFor, RunSupervisor, setCoordinatorEval, setEvalGroups } from '@paldock/application';
import { EVAL_GROUPS } from '@paldock/contracts';
import type { PersistentEvent, RunStartRequest, RuntimeAdapter, RuntimeApprovalRequest, RuntimeEvent } from '@paldock/contracts';
import { readOnlyCheck } from '@paldock/domain';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

interface FakeRun {
  request: RunStartRequest;
  ask(request: Omit<RuntimeApprovalRequest, 'nativeRequestId'>): Promise<string>;
}

class FakeRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  readonly runs: FakeRun[] = [];
  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const decisions = new Map<string, (decision: string) => void>();
    onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
    onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    this.runs.push({
      request,
      ask: (what) =>
        new Promise<string>((resolve) => {
          const id = `perm_${Math.random()}`;
          decisions.set(id, resolve);
          onEvent({ type: 'approval_request', request: { ...what, nativeRequestId: id } });
        }),
    });
    return {
      respondApproval: (id: string, decision: string) => decisions.get(id)?.(decision),
      cancel: async () => onEvent({ type: 'interrupted' }),
      dispose: async () => {},
    };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

/** 必须问你的（监督线程列的清单）：前三行之外的都是这次新加的测试。 */
const MUST_ASK = [
  'cat ../x', // 已有：task-grant.test「Get-Content ../secret」、au16「cat ../paldock.db」
  'git -C .. log', // 已有：task-grant.test 的 git -C 上级目录
  'grep x . > out', // 已有：task-grant.test「… status > x.txt」
  'cat .env',
  'git log --output=x',
  'find . -delete',
  'sed -i s/a/b/ README.md',
  'git grep -Ocalc x',
  `git -c alias.x='!rm -rf src' x`,
  `git -c alias.log='!rm -rf src' log`,
  'git -c core.pager=calc log',
  'cat $(echo README.md)', // $( ) 已有：task-grant.test「Get-Content $(Get-ChildItem …)」
  'cat .git/config',
  'pnpm test',
  'node --test',
  'npm install',
  'mkdir x',
];

const ALLOWED = ['git log --oneline -3', 'git status', 'cat README.md', 'ls src', 'head -n 5 src/app.ts', 'git diff HEAD~1 --stat'];

let root: string;
let repo: string;
let dataRoot: string;

function makeRepo() {
  root = mkdtempSync(join(tmpdir(), 'paldock-coord-ro-'));
  repo = join(root, 'repo');
  dataRoot = join(root, 'data');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(dataRoot);
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  writeFileSync(join(repo, 'src', 'app.ts'), 'export {};\n');
  writeFileSync(join(repo, '.env'), 'X=1\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
}

afterEach(() => {
  setCoordinatorEval(false);
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('coordinatorReadOnly', () => {
  beforeEach(makeRepo);
  const check = (command: string, cwd = repo) => coordinatorReadOnly(command, { cwd, roots: [repo], sensitive: (p) => isSensitiveFor(dataRoot, p) });

  it('确定只读、只碰项目里的路径才放行', () => {
    for (const c of ALLOWED) expect(check(c), c).toBe(true);
  });

  it('必须问的清单一条都不放行', () => {
    for (const c of MUST_ASK) expect(check(c), c).toBe(false);
  });

  it('git -c、--output 由共用的只读判断拦住；cat .env 算只读，靠敏感路径拦住', () => {
    for (const c of ['git log --output=x', `git -c alias.log='!rm -rf src' log`, 'git -c core.pager=calc log']) expect(readOnlyCheck(c).kind, c).toBe('no');
    expect(readOnlyCheck('cat .env').kind).toBe('readonly');
    expect(check('cat .env')).toBe(false);
  });

  it('项目外的绝对路径、工作目录在项目外都不放行', () => {
    expect(check(`cat ${join(root, 'outside.txt')}`)).toBe(false);
    expect(check('ls', root)).toBe(false);
    expect(check('git log --oneline -3', join(repo, 'src'))).toBe(true);
  });

  it('范围可以是几个目录（答复轮：这一轮的工作目录和项目目录）：在任一个里都算，都不在不算', () => {
    const other = join(root, 'wt');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'a.txt'), 'a');
    const two = (command: string, cwd: string) => coordinatorReadOnly(command, { cwd, roots: [other, repo], sensitive: (p) => isSensitiveFor(dataRoot, p) });
    expect(two('cat a.txt', other)).toBe(true);
    expect(two(`cat ${join(repo, 'README.md')}`, other)).toBe(true);
    expect(two(`cat ${join(root, 'outside.txt')}`, other)).toBe(false);
    expect(check(`cat ${join(other, 'a.txt')}`)).toBe(false);
  });

  // 监督线程 2026-12-04 11:15Z 的探测（readonly-probes-2026-12-04.md）：引号拼接、反斜杠、通配符、~- 都不能绕过
  it('引号拼接、反斜杠转义、通配符、~- 这类写法都不放行；原来就问的照旧问；正常命令照旧放行', () => {
    mkdirSync(join(root, 'other'));
    writeFileSync(join(root, 'other', 'secret'), 's');
    const bypass = [
      'cat /e""tc/passwd', "cat /e''tc/passwd", "cat .''./other/secret", 'cat .e""nv', "cat .e''nv", 'cat .e\\nv',
      'cat .en*', 'cat .e[n]v', 'cat *', 'cat src/*', 'cat ?EADME.md', 'cat ~-/x',
      'git show HEAD:.e""nv', "git show HEAD:.e''nv", 'git show HEAD:.e\\nv', "git -C .''./other log",
      'cat ..[/]other/secret',
    ];
    const asked = [
      'cat /etc/passwd', 'ls /', 'cat ../other/secret', 'cat src/../../other/secret', "cat '/etc'/passwd", 'cat "/etc"/passwd', 'cat /et"c"/passwd',
      "cat $'/etc/passwd'", 'cat /etc/passw[d]', 'cat /{etc,x}/passwd', 'cat ..""/other/secret', "cat '..'/other/secret", 'cat ".env"', 'cat ./.env',
      'cat src/../.env', 'cat README.md .env', 'cat ~/.bashrc', 'cat ~root/.ssh/id_rsa', 'cat $HOME/x', 'cat ${PWD}/../x', 'cat <(cat /etc/passwd)',
      'cat $(echo /etc/passwd)', 'cat < /etc/passwd', 'git -C /etc status', 'git -C ../other status', 'git show HEAD:./.env', 'git diff HEAD -- .env',
      'git log -p -- .env', 'cat .git/credentials', 'cat .git-credentials',
    ];
    const normal = ['cat README.md', 'cat ./README.md', 'git status', 'git log --oneline -5', 'git diff', 'ls', 'ls src', 'git show HEAD:README.md', 'cat .git/HEAD'];
    for (const c of [...bypass, ...asked]) expect(check(c), c).toBe(false);
    for (const c of normal) expect(check(c), c).toBe(true);
  });

  // 第二轮探测（监督线程 11:40Z）：特殊变量、暂存区和带斜杠的 rev、cmd 的 ^、单字母绝对路径
  it('第二轮：$@ 这类特殊变量、git 暂存区和 origin/main:x、^ 转义、/e 这种单字母绝对路径都不放行；git 的 HEAD^ 照旧放行', () => {
    mkdirSync(join(root, 'other'), { recursive: true });
    writeFileSync(join(root, 'other', 'secret'), 's');
    const leaks = [
      'cat .e$@nv', 'cat .e$!nv', 'cat .$@./other/secret', 'cat .e"$@"nv', 'cat .e$""nv', 'cat $_', 'cat .e$#nv', 'cat .e$-nv',
      'cat .e$*nv', 'cat .e$?nv', 'cat .e$$nv', 'cat .e$1nv', "cat .e$''nv",
      'git show :.env', 'git show :0:.env', 'git show :1:.env', 'git diff :.env', 'git show origin/main:.env', 'git show HEAD:./.env',
      'cat .e^nv', 'type .e^nv', 'type .e^^nv',
      'cat /e', 'cat /x', 'ls /a',
    ];
    for (const c of leaks) expect(check(c), c).toBe(false);
    for (const c of ['git show HEAD^', 'git log HEAD^2 --oneline', 'git diff HEAD^^ --stat', 'git show HEAD:README.md', 'git show :README.md']) expect(check(c), c).toBe(true);
  });

  // 第三轮探测（监督线程 11:50Z）：改白名单字符、PowerShell 驱动器、-参数:值、git config、去掉 ^ 再看
  it('第三轮：git config、Env:、括号表达式、$null 拼接、-Path:.env、行尾 ^ 都不放行；白名单外的字符一律不放行；git 的 HEAD~1、HEAD^ 照旧放行', () => {
    const leaks = [
      'git config --list', 'git config -l', 'git config --show-origin -l', 'git config --get remote.origin.url', 'git -C . config -l',
      'Get-ChildItem Env:', 'gci env:', 'dir env:', 'ls env:', 'Get-ChildItem -Path:HKCU:\\Software',
      'Get-Content (Get-PSReadLineOption).HistorySavePath', "Get-Content ('.e'+'nv')", "gc ('.e' + 'nv')", "Get-Content -Path ('.e'+'nv')", "gc (-join('.e','nv'))",
      'gc .e$null""nv', 'Get-Content -Path:.env', 'Get-Content -Path=.env', 'type .env^', 'type .env^ ',
      // 白名单外的字符
      'cat .env#x', 'echo hi > x', 'cat a & cat b', 'cat "a$b"', 'cat "a(b)"', 'echo "%PATH%"', 'cat x!', "cat '.e'nv*",
    ];
    for (const c of leaks) expect(check(c), c).toBe(false);
    const normal = ['git show HEAD~1', 'git diff HEAD~1 --stat', 'git show HEAD~2:src/a.ts', 'git show HEAD^', 'git log --oneline | head -5', 'git status && git diff', 'pwd'];
    for (const c of normal) expect(check(c), c).toBe(true);
  });

  // 第四轮探测（监督线程 12:05Z）：git branch 只认列表形态、项目里的凭据文件、成对的 %、git remote -v、会一直等的命令、中文文件名
  it('第四轮：git branch 写形态、项目里的凭据文件、成对的 %、打印远端地址、会一直等的都不放行；中文文件名和确认过的常用命令照旧放行', () => {
    const leaks = [
      'git branch -f main HEAD~3', 'git branch --force main HEAD~3', 'git branch newname', 'git branch -u origin/x', 'git branch --unset-upstream', 'git branch --edit-description',
      'cat .npmrc', 'cat .pypirc', 'cat .docker/config.json', 'cat secrets.json', 'cat config/credentials.yml', 'cat .aws/credentials', 'cat .ssh/config',
      'cat .git/FETCH_HEAD', 'cat .git/modules/x/config', 'cat .git/worktrees/x/config.worktree', 'cat app.jks', 'cat .yarnrc.yml',
      'echo "%OS:a=b%"', 'git log --format="%h%d" -3',
      'git remote -v', 'git remote get-url origin', 'git remote show origin', 'git ls-remote --get-url', 'git remote --verbose',
      'tail -f log.txt', 'tail -n 5 -F log.txt', 'Get-Content log.txt -Wait', 'cat',
    ];
    for (const c of leaks) expect(check(c), c).toBe(false);
    const normal = [
      'git log --format=oneline', 'git stash list', 'git worktree list', 'git rev-parse HEAD', 'git status --porcelain', 'git ls-files --others', 'git diff --cached',
      'git show-ref', 'git for-each-ref', 'git branch -a', 'git branch -vv', 'git branch --list', 'git branch', 'git branch --contains HEAD~1', 'git branch --sort=-committerdate',
      'git diff --name-only HEAD~1', 'echo x', 'stat README.md', 'head -c 100 README.md', 'wc -l README.md', 'cat README.md | head', 'gci | Select-Object Name', 'gci | Sort-Object Length',
      'cat README.md | Select-String x', 'Get-Location', 'Get-ChildItem -Recurse', 'Get-Item README.md', 'Resolve-Path README.md', 'type README.md',
      'cat .git/packed-refs', 'cat .git/logs/HEAD', 'cat 说明.md', 'tail -n 5 README.md', 'git log --format="%h %s" -10', 'git log | cat', 'cat packages/x/credentials.ts', 'cat .docker/Dockerfile',
    ];
    for (const c of normal) expect(check(c), c).toBe(true);
  });

  it('Windows 盘符路径、UNC 路径：不在 Windows 上时不会被当成工作目录里的相对路径放行', () => {
    for (const c of ['type C:\\Users\\x\\.aws\\credentials', 'cat D:/secrets.txt', 'type \\\\server\\share\\a.txt']) expect(check(c), c).toBe(false);
  });
  it('不放行的原因码：和放不放行一致，每类各报对一条（只是记录，不改判断）', () => {
    const why = (command: string, cwd = repo) => readOnlyRejection(command, { cwd, roots: [repo], sensitive: (p) => isSensitiveFor(dataRoot, p) });
    for (const c of [...ALLOWED, ...MUST_ASK]) expect(why(c) === null, c).toBe(check(c));
    expect(why('git log --oneline -3')).toBeNull();
    expect(why('Get-ChildItem src | Select-Object -First 5 *')).toBe('chars');
    expect(why('rm notes.txt')).toBe('not_readonly');
    expect(why('cat .git/config')).toBe('git_sensitive');
    expect(why('ls src/*')).toBe('chars');
    expect(why('ls', root)).toBe('cwd_outside');
    expect(why(`cat ${join(root, 'outside.txt')}`)).toBe('path_outside');
    expect(why('cat .env')).toBe('path_sensitive');
    if (process.platform !== 'win32') expect(why('cat D:/secrets.txt')).toBe('windows_path');
  });
});

describe('协调助手的命令审批（RunSupervisor）', () => {
  let store: Store;
  let runtime: FakeRuntime;
  let supervisor: RunSupervisor;
  let coordinator: CoordinatorService;

  async function setup() {
    makeRepo();
    store = await openStore(':memory:');
    runtime = new FakeRuntime();
    const publish = (events: PersistentEvent[]) => coordinator.onEvents(events);
    supervisor = new RunSupervisor({ store, runtimes: { claude: runtime }, dataRoot, publish, publishEphemeral: () => {}, log: () => {} });
    coordinator = new CoordinatorService({ store, supervisor, publish, log: () => {} });
  }

  afterEach(async () => {
    coordinator?.stop();
    await supervisor?.stop();
    store?.close();
  });

  /** 在这个项目（或个人空间）的对话里说一句，拿到协调助手这一轮。 */
  async function turnIn(workspaceId: string): Promise<FakeRun> {
    const main = store.coordinator.createMainSession(workspaceId, '主会话').record;
    coordinator.send(main.sessionId, '看看最近的提交', `k-${Math.random()}`);
    const deadline = Date.now() + 10_000;
    while (runtime.runs.length === 0) {
      if (Date.now() > deadline) throw new Error('协调助手没开始');
      await new Promise((r) => setTimeout(r, 10));
    }
    return runtime.runs.at(-1)!;
  }

  /** 发一条命令审批：宿主当场回了就是它的决定，转成待批（问你）就是 'ask'。 */
  async function decide(run: FakeRun, command: string, cwd: string): Promise<string> {
    const before = store.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'`)!.n;
    let done = false;
    const answer = run.ask({ kind: 'command', summary: `运行：${command}`, command, cwd }).finally(() => (done = true));
    const asked = new Promise<string>((resolve) => {
      const poll = () => {
        if (done) return;
        if (store.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'`)!.n > before) resolve('ask');
        else setTimeout(poll, 5);
      };
      poll();
    });
    return Promise.race([answer, asked]);
  }

  const audits = () => store.db.all<{ result: string }>(`SELECT result FROM audit_log WHERE action = 'approval.auto'`).map((r) => r.result);

  it('开关开着：只读查看直接放行并记审计；必须问的照旧问你', async () => {
    await setup();
    setCoordinatorEval(true);
    const run = await turnIn(store.tasks.ensureWorkspace('repo', repo).id);
    // 协调助手这一轮不给 PowerShell（Claude 的 --disallowedTools）
    expect(run.request.disallowedTools).toEqual(['PowerShell']);
    // Codex 那一轮不起它自己的子代理（Claude 不认这一项）
    expect(run.request.disabledFeatures).toEqual(['multi_agent']);
    // 协调助手用 Claude：说明里多一条命令写法（Codex 不加，见 coordinator-eval.test.ts）
    expect(run.request.instructions).toContain('一条命令只做一件事');
    expect(await decide(run, 'git log --oneline -3', repo)).toBe('allow_once');
    expect(await decide(run, 'cat README.md', repo)).toBe('allow_once');
    expect(audits()).toEqual(['allow:coordinator_readonly', 'allow:coordinator_readonly']);
    for (const c of ['cat .env', 'git -c core.pager=calc log', 'node scripts/build.mjs']) expect(await decide(run, c, repo), c).toBe('ask');
    // 没有新的自动放行；带 -c core.pager 的那条记了为什么问（独立审查第 4 条）
    expect(audits()).toEqual(['allow:coordinator_readonly', 'allow:coordinator_readonly', 'ask:git:config']);
  });

  it('开关开着：协调助手要跑测试直接拒绝、不出审批（路径写反斜杠的也算），说明里写了不自己跑；别的非只读命令照旧问你', async () => {
    await setup();
    setCoordinatorEval(true);
    const run = await turnIn(store.tasks.ensureWorkspace('repo', repo).id);
    expect(run.request.instructions).toContain('不自己跑测试或构建');
    // 2026-12-10：带 cd、结尾 echo $? 的测试命令也算（cd 到哪都拒，不放行）
    for (const c of ['pnpm test', 'node --test packages/api/test/demo.test.js', 'node --test packages\\api\\test\\demo.test.js', 'npx vitest run src', `cd "${repo}" && pnpm test; echo EXIT=$?`, 'cd /tmp && pnpm test']) expect(await decide(run, c, repo), c).toBe('deny');
    expect(audits()).toEqual(Array(6).fill('deny:coordinator_test'));
    // 测试入口带了能换掉要跑的东西的参数：不算测试命令，照旧问你（不扩大拒绝范围，也不放行）
    for (const c of ['node --test --require ./x.cjs', 'npm run build']) expect(await decide(run, c, repo), c).toBe('ask');
    expect(audits()).toHaveLength(6);
  });

  it('开关关着：和以前一样每条都问', async () => {
    await setup();
    const run = await turnIn(store.tasks.ensureWorkspace('repo', repo).id);
    expect(run.request).not.toHaveProperty('disallowedTools');
    expect(run.request).not.toHaveProperty('disabledFeatures');
    expect(run.request.instructions).not.toContain('一条命令只做一件事');
    expect(await decide(run, 'git log --oneline -3', repo)).toBe('ask');
    expect(await decide(run, 'pnpm test', repo)).toBe('ask');
    expect(run.request.instructions).not.toContain('不自己跑测试或构建');
    expect(audits()).toEqual([]);
  });

  it('评估开关按组拆开（2026-12-16）：只开 self_research 和全开一样放行、拒测试、去掉 PowerShell', async () => {
    await setup();
    setEvalGroups(['self_research']);
    const run = await turnIn(store.tasks.ensureWorkspace('repo', repo).id);
    expect(run.request.disallowedTools).toEqual(['PowerShell']);
    expect(await decide(run, 'git log --oneline -3', repo)).toBe('allow_once');
    expect(await decide(run, 'pnpm test', repo)).toBe('deny');
    expect(audits()).toEqual(['allow:coordinator_readonly', 'deny:coordinator_test']);
  });

  it('评估开关按组拆开（2026-12-16）：别的组全开、只关 self_research 时和全关一样每条都问', async () => {
    await setup();
    setEvalGroups(EVAL_GROUPS.filter((g) => g !== 'self_research'));
    const run = await turnIn(store.tasks.ensureWorkspace('repo', repo).id);
    expect(run.request).not.toHaveProperty('disallowedTools');
    expect(run.request).not.toHaveProperty('disabledFeatures');
    expect(run.request.instructions).not.toContain('一条命令只做一件事');
    expect(await decide(run, 'git log --oneline -3', repo)).toBe('ask');
    expect(await decide(run, 'pnpm test', repo)).toBe('ask');
    expect(audits()).toEqual([]);
  });

  it('个人空间不自动放行', async () => {
    await setup();
    setCoordinatorEval(true);
    const space = ensurePersonalSpace(store, dataRoot);
    writeFileSync(join(space.rootPath, 'notes.md'), 'x');
    const run = await turnIn(space.id);
    expect(run.request).not.toHaveProperty('disallowedTools');
    expect(await decide(run, 'cat notes.md', space.rootPath)).toBe('ask');
    expect(audits()).toEqual([]);
  });
});
