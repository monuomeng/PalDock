import { describe, expect, it } from 'vitest';
import { gitAskOf, gitFindings, writesRepository, type GitFindingKind } from './git-command.js';
import { isGitWrite } from './git-hunks.js';
import { programsOf } from './remote-change.js';

/** 要问你的写法（独立审查第 4 条，监督线程 2026-12-23 审过的表一）。 */
const ASKS: Record<Exclude<GitFindingKind, 'write'>, string[]> = {
  config: [
    'git -c alias.p=push p origin main',
    "git -c 'alias.p=!git push' p",
    'git -calias.p=push p',
    'git --config-env=alias.p=X p',
    'git --config-env alias.p=X p',
    'GIT_EDITOR=calc git commit',
    `GIT_SSH_COMMAND='sh x' git ls-remote`,
    'git --exec-path=/tmp/x status',
    'git -c core.pager="git push origin HEAD" log',
    'git -c core.pager=calc log',
    'git -c core.editor=calc commit',
    'git -c sequence.editor=calc commit',
    'git -c diff.external=calc diff',
    'git -c core.fsmonitor=calc status',
    'git -c core.sshCommand=calc ls-remote',
    'git -c credential.helper=calc ls-remote',
    'git -c core.hooksPath=x commit -m y',
    'git -c filter.a.clean=calc add .',
    'git -c merge.a.driver=calc status',
    'git -c url.https://x/.insteadOf=https://y/ ls-remote',
    'git -c remote.origin.url=x ls-remote',
    'git -c http.proxy=x ls-remote',
    'git -c protocol.ext.allow=always ls-remote',
    'git -c include.path=/tmp/a status',
    'git -c "user.name=$X" commit -m y',
    'GIT_CONFIG_GLOBAL=/tmp/a git status',
    'export GIT_CONFIG_PARAMETERS="x"; git status',
    `$env:GIT_CONFIG_GLOBAL='x'; git status`,
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=calc git log',
  ],
  variable: [
    'g=git; $g push',
    'c="git push"; $c',
    '${GIT} push',
    '"$GIT" push origin main',
    '& $git push',
    '$x="git"; & $x push',
    '$(echo git) push',
    '"$(echo git)" push',
    '`echo git` push',
    `bash -c '$(echo git) push'`,
    '$TOOL publish',
    '%GIT% push',
    'sh -c "$c"',
    'bash -lc "$c"',
    'pwsh -Command "$c"',
    'powershell -Command $c',
    'cmd /c %CMD%',
    'eval "$X"',
    'iex $x',
  ],
  hidden: ['git $G', 'git `echo push`', 'git "$@"', 'echo push | xargs git'],
  unknown: [
    'git p origin main',
    'git config alias.p push && git p origin main',
    'command git p',
    '/usr/bin/git p',
    'git.exe -C "a b" http-push x',
    'bash -c "git p origin main"',
    'cmd /c git p',
    'powershell -Command "git p"',
    '(git p)',
    'if git p; then echo ok; fi',
    'FOO=1 git p',
    'echo x | git p',
    'git \\\n  p',
    'git "p"',
    'git p$(echo ush)',
    'echo origin | xargs git p',
    'Start-Process git -ArgumentList p',
    '$r = git p',
    'git -C $dir p',
    'git-push origin main',
    '$(git --exec-path)/git-push origin main',
    `python -c "import subprocess; subprocess.run(['git','p'])"`,
    `node -e "require('child_process').execSync('git p')"`,
    `node -e "require('child_process').spawnSync('git',['p'])"`,
    'git config user.name x',
    'git config --global core.hooksPath x',
    'git config --unset user.name',
    'git config --edit',
    'git remote set-url origin x',
    'git remote add x y',
    'git remote update',
    'git http-push x',
    'git subtree push -P a o b',
    'git lfs push origin main',
    'git send-email x',
    'git imap-send',
    'git svn dcommit',
    'git archive --remote=ssh://h/x HEAD',
    'git credential fill',
    'git bisect run npm t',
    'git submodule foreach ls',
    'git difftool -x calc',
    'git grep -Ocalc x',
    'git grep --open-files-in-pager=calc x',
    'git ls-remote --upload-pack=calc x',
    'git fast-import < a',
    'git replace a b',
    'git gc --prune=now',
    'git reflog expire --all',
    'git daemon',
    'git constructor',
  ],
  elsewhere: ['git -C $MAIN commit -am x', 'git --git-dir=$D commit -am x', 'git --work-tree $D checkout .', 'GIT_DIR=$D git commit -am x', 'GIT_WORK_TREE=$D git checkout .'],
  refs: [
    'git branch -f main HEAD~3',
    'git branch --force main HEAD~3',
    'git branch -D x',
    'git branch -d x',
    'git branch -dr origin/x',
    'git branch -M a b',
    'git branch --move a b',
    'git tag -f v1',
    'git tag -d v1',
    'git update-ref refs/heads/main HEAD~3',
    'git symbolic-ref HEAD refs/heads/x',
    'git symbolic-ref -d HEAD',
    'git filter-branch --tree-filter ls',
  ],
};

/** 正常干活的写法：不多问。 */
const FINE = [
  'git status', 'git log --oneline -5', `git log --format='%h %s' -3`, 'git log --grep "git p"', 'git log --output=o.txt', 'git diff --stat HEAD~1 -- src', 'git show HEAD:package.json | head -20',
  'git branch', 'git branch -a', 'git branch -vv | head -5', 'git branch --show-current', `git branch --list 'p5*'`, 'git branch --contains HEAD', 'git branch --sort -committerdate', 'git tag', 'git tag -l', 'git tag -n3', 'git tag --sort=-creatordate | head -3',
  'git remote', 'git remote -v', 'git remote show origin', 'git remote get-url origin', 'git config --get user.name', 'git config --list', 'git config -l --show-origin', 'git config user.name', 'git config --file .gitmodules --get-regexp path',
  'git worktree list --porcelain', 'git stash list', 'git submodule status', 'git symbolic-ref HEAD', 'git symbolic-ref --short HEAD', 'git reflog', 'git reflog show main', 'git notes list', 'git bisect log', 'git rev-parse HEAD', 'git ls-files | xargs wc -l', 'git ls-remote origin', 'git --version', 'git --help',
  'git --no-optional-locks status --short', 'git -c core.fsmonitor=false status --short', 'git -c core.quotepath=false status', 'git -c core.pager=cat log', 'git -c core.pager= log', 'git -c color.ui=always diff', 'git -c user.name=a -c user.email=a@b commit -m x', 'git -c advice.detachedHead=false status',
  'GIT_PAGER=cat git log', 'GIT_EDITOR=true git commit --amend', 'GIT_EDITOR=: git commit --amend; ls', 'GIT_CONFIG_GLOBAL=/dev/null git status', 'GIT_CONFIG_NOSYSTEM=1 git status', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.quotepath GIT_CONFIG_VALUE_0=false git status',
  'git -C $dir status --short', 'git -C "$b/$w" log -1', 'GIT_DIR=$D git status', 'git format-patch -1', 'git archive -o x.zip HEAD', 'git bundle create x.bundle HEAD', 'git-status',
  'grep git docs/a.md', 'echo use git here', 'npm test -- git hooks', 'which git', 'command -v git', 'node -e "require(`https`)"', 'node -e "console.log(`$(1)`)"', `node -e "require('child_process').execFileSync('git',['status'])"`,
  '$n = 3; $n -gt 2', '$items | ForEach-Object { $_.Name }', '$r = npm test; $r', '$LASTEXITCODE', '"$LASTEXITCODE"', '"=== $p"', '$PSVersionTable.PSVersion', '$null = git status', '$out = git status --short; if ($out) { $out }', 'if ($(git status)) { ls }', '$env:FOO = 1; npm test',
  'foreach ($p in $paths) { "=== $p" }', 'DIR=src; ls $DIR', '"$PWD/node_modules/.bin/vitest" run', 'for f in a b; do cat $f; done', 'echo $(git rev-parse HEAD)', 'V=$(git rev-parse HEAD); echo $V', 'bash -c "cd $DIR && npm test"', 'cd "$D" && npm test',
];

/** 认得的本地写：独立 worktree 里照旧放行，当前工作区方式下拒绝。 */
const WRITES = ['git add -A', 'git commit -m "用 git p 推送"', 'git commit -m "push later"', 'git tag v1', 'git branch newb', 'git branch newb main', 'git stash', 'git stash drop', 'git restore .', 'git checkout -b x', 'git init', 'git notes add -m x', 'git submodule update --init', 'git worktree prune', 'git merge x', 'git push'];

describe('git 命令认不认得（独立审查第 4 条）', () => {
  for (const [kind, commands] of Object.entries(ASKS)) {
    it(`${kind}：问你`, () => {
      for (const c of commands) expect(gitFindings(c).map((f) => f.kind), c).toContain(kind);
      for (const c of commands) expect(gitAskOf(c), c).not.toBeNull();
    });
  }

  it('正常干活的写法：不问，也不算写', () => {
    for (const c of FINE.filter((x) => !/\bcommit\b/.test(x))) expect(gitFindings(c), c).toEqual([]);
    for (const c of FINE) expect(gitAskOf(c), c).toBeNull();
  });

  it('认得的本地写：不多问，当前工作区方式下算写', () => {
    for (const c of WRITES) {
      expect(gitAskOf(c), c).toBeNull();
      expect(isGitWrite(c), c).toBe(true);
    }
  });

  it('当前工作区方式：强改、删引用算写（拒绝）；不认得的、拿不准的不算写（问你）', () => {
    for (const c of [...ASKS.refs, ...ASKS.elsewhere]) expect(isGitWrite(c), c).toBe(true);
    for (const c of ['git p origin main', 'git config user.name x', 'git remote add x y', 'git gc', 'git-push origin main', '$TOOL publish', 'git -c alias.p=push p origin main']) expect(writesRepository(c) || isGitWrite(c), c).toBe(false);
  });

  it('命令文字里看不见 git 的认不出（已知边界）', () => {
    for (const c of ['./push.sh', 'npm run release', 'make release', 'node scripts/release.js']) expect(gitFindings(c), c).toEqual([]);
  });

  it('列出真正运行的程序：剥掉包装、引号和里层的 shell；-- 后面的标成猜的', () => {
    const names = (c: string) => [...new Set(programsOf(c).filter((p) => !p.guessed).map((p) => p.program))];
    expect(names('sudo env A=1 git status && npm test')).toEqual(['git', 'npm']);
    expect(names('bash -c "cd x; git log"')).toEqual(['cd', 'git', 'bash']);
    expect(names('$r = git log')).toEqual(['git']);
    expect(names('npm test -- git hooks')).toEqual(['npm']);
  });
});
