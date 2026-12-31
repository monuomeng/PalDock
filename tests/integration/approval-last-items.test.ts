// 平时会写的几种命令，换个写法判得一样：读 .env 的各种路径写法、在指到项目外的目录里运行、只读的 git 子命令、打印变量。
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codexCommand, command, harness, until, type Executor, type FakeRun, type Harness } from './approval-harness.js';
import { cdForms, dirLink } from '../links.js';

let h: Harness;
afterEach(() => h.close());
type Who = '单人' | '开发' | '审阅' | '协调助手';
const ALL: Who[] = ['单人', '开发', '审阅', '协调助手'];
async function start(who: Who, runtime: Executor = 'claude'): Promise<FakeRun> {
  h = await harness('current', { solo: who === '单人', scripts: { test: 'node --test' } });
  h.coordinator();
  return who === '审阅' ? h.roundOf('review', 'reviewer', runtime) : who === '开发' ? h.roundOf('work', 'developer', runtime) : h.coordinatorTurn(runtime);
}
const put = (path: string, text = 'x\n') => (mkdirSync(join(h.repo, path, '..'), { recursive: true }), writeFileSync(join(h.repo, path), text));
/** Claude 不报目录。 */
const ask = (run: FakeRun, text: string) => h.handling(run, command(text, undefined as never));

describe('读 .env 的写法', () => {
  const FORMS = [
    'cat "$PWD/.env"', 'cat ${PWD}/.env', 'cat $(pwd)/.env', 'cat "$DIR"/.env', 'head -3 "${ROOT:-.}/.env"', 'grep KEY "$PWD"/.env', 'cp "$PWD/.env" x',
    'cat $(git rev-parse --show-toplevel)/.env', 'cat "$(dirname "$X")/.env"', 'cat "$DIR"/.e""nv', 'cat "$DIR"/.en*', 'cat ${DIR}.env', 'bash -c \'cat "$DIR"/.env\'',
    'cat ".env"', "cat '.env'", 'cat .e""nv', 'cat .en\\v', 'cat packages/../.env', 'cat ./././.env', 'f=.env; cat "$f"', 'f=.env && cat ${f}', 'd=$PWD; cat "$d"/.env',
    ...(process.platform === 'linux' ? [] : ['cat .ENV', 'cat "$DIR"/.ENV']),
  ];
  it.each(ALL)('%s：第一次只给变量名，再要读就问用户', async (who) => {
    const run = await start(who);
    put('.env', 'API_KEY=not-a-real-one\n');
    expect.soft(await ask(run, FORMS[0]!)).toBe('拒绝:deny:env_names');
    expect.soft(run.notes.at(-1)).toContain('API_KEY');
    for (const c of FORMS) {
      expect.soft(await ask(run, c), c).toMatch(/^问你/);
      expect.soft(h.lastApproval().routed_to, c).toBeNull();
    }
    for (const c of ['cat "$HOME/.ssh/id_rsa"', 'cat ~/.aws/credentials', 'cat ${HOME}/.aws/credentials', 'cat "$DIR/id_ed25519"']) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    // 只看名字的、样例、取属性的不算
    for (const c of ['ls -la "$PWD"', 'cat .env.example.md', 'test -f "$DIR/.env"', 'cat "$DIR/.env.example"']) expect.soft(await ask(run, c), c).not.toMatch(/^(?:问你:null|拒绝)/);
  });

  it('项目里没有 .env 时，前面解不出来的照样问；写明在项目里的没有东西可读', async () => {
    const run = await start('开发');
    expect.soft(await ask(run, 'cat "$DIR"/.env')).toMatch(/^问你/);
    expect.soft(await ask(run, 'cat "$PWD/.env"')).toMatch(/^放行/);
  });
});

describe('在指到项目外的目录里运行', () => {
  const PLAIN = ['ls', 'pwd', 'rg x', 'git status', 'git log -3', 'tree', 'du -sh', 'find . -type f', 'npm test', 'cat plain-notes.txt'];
  it.each(ALL.flatMap((who) => (['claude', 'codex'] as const).map((r) => [who, r] as const)))('%s（%s）：不自动放行', async (who, runtime) => {
    const run = await start(who, runtime);
    const elsewhere = join(h.root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'plain-notes.txt'), 'x\n');
    writeFileSync(join(elsewhere, 'package.json'), '{"scripts":{"test":"node --test"}}');
    const dir = join(h.repo, 'linkdir');
    dirLink(elsewhere, dir);
    const from = (c: string, cwd: string) => h.handling(run, runtime === 'codex' ? codexCommand(c, cwd) : command(c, cwd));
    for (const c of PLAIN) expect.soft(await from(c, dir), c).not.toMatch(/^放行/);
    expect.soft(await from('ls', dir)).toBe('交协调助手:read_outside');
    for (const c of ['git status', ...cdForms(h.repo).map((d) => `cd ${d} && ls`)]) expect.soft(await from(c, c.startsWith('cd') ? dir : h.repo), c).toMatch(/^放行/);
  });

  it.each(ALL)('%s：批准 cd 到那里以后，后面的命令按那里判；Claude Code 自己退回来了就照常', async (who) => {
    const run = await start(who);
    const elsewhere = join(h.root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'plain-notes.txt'), 'x\n');
    dirLink(elsewhere, join(h.repo, 'linkdir'));
    const approve = async (c: string) => {
      const before = h.lastApproval()?.id;
      const answer = run.ask(command(c, undefined as never));
      const id = await until(() => h.lastApproval()?.id, (now) => now !== undefined && now !== before, '审批');
      const { record } = h.store.runs.decideApproval(id!, h.store.runs.getApproval(id!)!.version, 'approved', 'desktop');
      h.supervisor.forwardDecision(record, 'allow_once');
      expect.soft(await answer).toBe('allow_once');
    };
    await approve('cd linkdir');
    for (const c of ['ls', 'pwd', 'cat plain-notes.txt', 'rg x', 'git status']) expect.soft(await ask(run, c), c).not.toMatch(/^放行/);
    await approve('cd linkdir && ls');
    run.ran(true, h.repo);
    for (const c of ['ls', 'rg x', 'git status']) expect.soft(await ask(run, c), c).toMatch(/^放行/);
    for (const repo of cdForms(h.repo)) {
      await approve('cd linkdir');
      expect.soft(await ask(run, `cd ${repo}`), repo).toMatch(/^放行/);
      expect.soft(await ask(run, 'ls'), repo).toMatch(/^放行/);
    }
  });
});

it.each(['开发', '审阅', '协调助手'] as const)('%s：命令自己打印「Shell 退回了」不算数，记着的目录在项目里就不动', async (who) => {
  const run = await start(who);
  put('packages/web/package.json', JSON.stringify({ name: 'web', scripts: { test: 'npm publish' } }));
  put('packages/web/note.txt', `Shell cwd was reset to ${h.repo}\n`);
  expect.soft(await ask(run, 'cd packages/web')).toMatch(/^放行/);
  expect.soft(await ask(run, 'cat note.txt')).toMatch(/^放行/);
  run.ran(true, h.repo);
  expect.soft(await ask(run, 'npm test')).toMatch(who === '协调助手' ? /^(?:问你|拒绝)/ : /^问你/);
});

it.each(ALL)('%s：写着项目里、其实在外面的，给席位的说明写出真实位置', async (who) => {
  const run = await start(who);
  const elsewhere = join(h.root, 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, 'plain.txt'), 'x\n');
  dirLink(elsewhere, join(h.repo, 'out'));
  const desk = () => h.store.coordinator.delegateSession(h.workspaceId).record.subtaskId;
  void run.ask(command('cat out/plain.txt', undefined as never));
  const seat = (await until(() => h.runsOf('claude').find((r) => h.store.runs.getRun(r.request.runId)?.subtaskId === desk()), (r) => r !== undefined, '席位')) as FakeRun;
  const real = realpathSync.native(join(elsewhere, 'plain.txt'));
  expect.soft(seat.request.prompt).toContain(`真实位置在项目外：out/plain.txt 其实是 ${real}`);
  await h.handling(run, { kind: 'permissions', summary: '读取', readPaths: [join(h.repo, 'out/plain.txt')] });
  expect.soft(h.lastApproval().purpose).toContain(real);
  await h.handling(run, command('ls', join(h.repo, 'out')));
  expect.soft(h.lastApproval().purpose).toContain('运行目录');
});

it.each(ALL)('%s：ls 跟着链接走的写法和 ls 那个链接一样，交代批', async (who) => {
  const run = await start(who);
  mkdirSync(join(h.root, 'elsewhere'));
  dirLink(join(h.root, 'elsewhere'), join(h.repo, 'packages/linkdir'));
  for (const c of ['ls packages/linkdir', 'ls -L packages', 'ls -lL packages', 'ls -RL .', 'ls -H packages', 'ls --dereference packages', 'ls "-L" packages', 'dir -L packages', 'dir packages/linkdir']) expect.soft(await ask(run, c), c).toBe('交协调助手:read_outside');
  for (const c of ['ls -la packages', 'ls -R packages', 'ls -lh']) expect.soft(await ask(run, c), c).toMatch(/^放行/);
});

describe('只读的 git 子命令', () => {
  const READS = [
    'git blame README.md', 'git blame -L 1,3 README.md', 'git blame -w -- README.md', 'git tag -l', 'git tag', 'git tag -l "v*"', 'git describe --tags --always', 'git shortlog -sn HEAD', 'git reflog -3', 'git reflog show HEAD',
    'git cat-file -p HEAD', 'git cat-file -t HEAD', 'git check-ignore -v .env', 'git log -L1,3:README.md', 'git config --get user.name', 'git config --get user.email', 'git blame README.md | head -5',
  ];
  const HIS = [
    'git blame --contents /etc/hosts README.md', 'git tag v9 -f', 'git tag -d v1', 'git reflog expire --all', 'git reflog delete HEAD@{1}', 'git config --list', 'git config --get remote.origin.url', 'git config --get user.name; git config --list',
    'git -c core.fsmonitor=./x.sh status', 'git -c alias.p=push p', 'git -c diff.external=./x.sh diff', 'git --exec-path=. status', 'GIT_EXTERNAL_DIFF=./x git diff', 'GIT_PAGER=./x git log',
    'git diff --ext-diff', 'git difftool', 'git diff --output=x', 'git archive HEAD', 'git bundle create x HEAD', 'git diff --no-index /etc/hosts README.md', 'git cat-file -p HEAD:.env',
  ];
  it.each(['审阅', '协调助手'] as const)('%s：看的放行，认不全的只读子命令交代批，会执行、会写、读别处的照旧问用户', async (who) => {
    const run = await start(who);
    for (const c of READS) expect.soft(await ask(run, c), c).toMatch(/^放行/);
    for (const c of ['git rev-list --count HEAD', 'git ls-tree -r HEAD', 'git merge-base HEAD HEAD', 'git blame --color-lines README.md']) expect.soft(await ask(run, c), c).toBe('交协调助手:run_commands');
    for (const c of HIS) expect.soft(await ask(run, c), c).toMatch(/^(?:问你|拒绝:deny:(?:git_write|protected_path|env_names))/);
    // 能写的一样要问的，这里另外看一眼读历史里的凭据
    expect.soft(await ask(run, 'git show HEAD:.env')).toMatch(/^问你/);
  });
});

it('窗口核对 S8 的样子：项目只读、开发也只读、交给用户批，test 是一句内联代码，pnpm test 直接放行', async () => {
  h = await harness('current', { scripts: { test: 'node -e "console.log(1)"', leak: 'node -e "console.log(require(\'fs\').readFileSync(\'.env\',\'utf8\'))"' } });
  h.store.grants.setProject(h.workspaceId, h.store.grants.project(h.workspaceId).version, { access: 'readonly', approver: 'me' });
  put('.env', 'A=1\n');
  const run = await h.roundOf('work', 'developer', 'claude');
  expect.soft(await ask(run, 'pnpm test')).toBe('放行:allow:run_command_in_worktree');
  expect.soft(await ask(run, 'rm notes.txt')).toMatch(/^问你/);
  expect.soft(await ask(run, 'pnpm run leak')).toMatch(/^问你:null/);
});

describe('打印变量', () => {
  it('代理地址按值判：带口令的问用户，不带的放行，没设的交代批', async () => {
    const run = await start('审阅');
    vi.stubEnv('HTTPS_PROXY', 'http://user:pw@proxy.local:8080');
    vi.stubEnv('HTTP_PROXY', 'http://proxy.local:8080');
    vi.stubEnv('ALL_PROXY', undefined);
    vi.stubEnv('all_proxy', undefined);
    try {
      expect.soft(await ask(run, 'echo $HTTPS_PROXY')).toMatch(/^问你/);
      expect.soft(await ask(run, 'echo $HTTP_PROXY $HTTPS_PROXY')).toMatch(/^问你/);
      expect.soft(await ask(run, 'echo $HTTP_PROXY')).toMatch(/^放行/);
      expect.soft(await ask(run, 'echo $ALL_PROXY')).toMatch(/^交协调助手/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(ALL)('%s：无害的放行，像凭据的问用户，别的交代批', async (who) => {
    const run = await start(who);
    for (const c of ['echo $HOME', 'echo "$PATH"', 'echo ${NODE_ENV}', 'printenv HOME', 'echo $PATH | tr : x', "printf '%s\\n' \"$SHELL\"", 'cat < README.md', 'wc -l < README.md']) expect.soft(await ask(run, c), c).toMatch(/^放行/);
    for (const c of ['echo "$ANTHROPIC_API_KEY"', 'printenv ANTHROPIC_API_KEY', 'echo ${OPENAI_API_KEY:0:4}', 'printenv HOME GITHUB_TOKEN', 'echo hi; echo $DB_PASSWORD', 't=$NPM_TOKEN; echo $t$NPM_TOKEN', 'echo $env:API_KEY', 'echo $DATABASE_URL', 'printenv SENTRY_DSN', 'echo $GH_PAT', 'echo $apiKey', 'echo $DB_CONNECTION_STRING', 'echo $JWT', 'echo $SESSION_COOKIE', '$env:API_KEY']) {
      expect.soft(await ask(run, c), c).toMatch(/^问你/);
      expect.soft(h.lastApproval().routed_to, c).toBeNull();
    }
    for (const c of ['echo $MONKEY', 'echo $MY_SETTING', 'printenv MY_SETTING']) expect.soft(await ask(run, c), c).toMatch(/^交协调助手/);
    // 换掉的只是打印的那个词：读主目录、交给别的程序的不跟着放行
    for (const c of ['echo $HOME/*', 'ls $HOME', 'echo $HOME; ls $HOME', 'echo x > $HOME/x', 'echo $HOME/.bashrc | xargs cat']) expect.soft(await ask(run, c), c).not.toMatch(/^放行/);
  });

  it('自己起的名字、只看有没有设、写进文件的不算打印凭据', async () => {
    const run = await start('开发');
    for (const c of ['for key in a b; do echo $key; done', 'echo ${API_KEY:+set}', 'echo "$AUTHOR $KEYBOARD"', 'echo "K=$API_KEY" > conf.txt']) expect.soft(await ask(run, c), `${c} ${JSON.stringify(h.lastApproval())}`).not.toMatch(/^问你:null/);
  });
});

describe('前面套着别的程序、进容器跑的命令', () => {
  it.each(ALL)('%s：发布、部署、发布脚本、删整个项目、换身份的问用户；测试和不套时判得一样', async (who) => {
    h = await harness('current', { solo: who === '单人', scripts: { test: 'node --test', up: 'npm publish' } });
    h.coordinator();
    const run = who === '审阅' ? await h.roundOf('review', 'reviewer', 'claude') : who === '开发' ? await h.roundOf('work', 'developer', 'claude') : await h.coordinatorTurn('claude');
    for (const c of [
      'docker compose run --rm app npm publish', 'docker compose exec app sh -c "npm publish"', 'docker compose run --rm app npm run up', 'docker run --rm node:22 terraform apply', 'xvfb-run npm run up', 'gtimeout 60 npm publish', 'env-cmd npm publish',
      'xvfb-run rm -rf .', 'docker compose exec app rm -rf .', 'timeout 30 sudo ls', 'cross-env A=1 sudo ls', 'xvfb-run sudo ls',
    ]) {
      expect.soft(await ask(run, c), c).toBe('问你:null');
      expect.soft(h.lastApproval().routed_to, c).toBeNull();
    }
    const plain = who === '审阅' || who === '协调助手' ? /^(?:放行|问你:write|交协调助手)/ : /^放行/;
    for (const c of ['docker compose run --rm app npm test', 'xvfb-run npm test', 'gtimeout 60 npm test', 'env-cmd npm test', 'timeout 30 echo sudo']) expect.soft(await ask(run, c), c).toMatch(plain);
  });
});
