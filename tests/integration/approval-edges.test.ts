// 审批判断里容易漏的地方：同时有人在改文件时跑测试、通配符匹配到怪名字和指到外面的链接、嵌套仓库的远端地址、
// 换一份 package.json 跑脚本、给席位看的是原文、建了审批以后才出错。
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REQUEST_IS_DATA } from '../../packages/application/src/coordinator.js';
import { toApprovalRequest as claudeAsks } from '../../packages/runtime-claude/src/event-mapping.js';
import { toApprovalRequest as codexAsks } from '../../packages/runtime-codex/src/event-mapping.js';
import { codexCommand, command, harness, until, type Ask, type FakeRun, type Harness } from './approval-harness.js';
import { cdForms, dirLink, fileLink, NO_FILE_LINKS } from '../links.js';

let h: Harness;
afterEach(() => h.close());
type Who = '单人' | '开发' | '审阅' | '协调助手';
async function start(who: Who): Promise<FakeRun> {
  h = await harness('current', { solo: who === '单人', scripts: { test: 'node --test' } });
  h.coordinator();
  if (who === '协调助手') return h.coordinatorTurn('claude');
  return who === '审阅' ? h.roundOf('review', 'reviewer', 'claude') : who === '开发' ? h.roundOf('work', 'developer', 'claude') : h.coordinatorTurn('claude');
}
const put = (path: string, text = 'x\n') => (mkdirSync(dirname(join(h.repo, path)), { recursive: true }), writeFileSync(join(h.repo, path), text));
/** 项目外的一个普通文件。 */
const outside = () => {
  const file = join(h.root, 'elsewhere/plain.txt');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'x\n');
  return file;
};
/** Claude 不报目录。 */
const ask = (run: FakeRun, text: string) => h.handling(run, command(text, undefined as never));

describe('协调助手跑测试时有没有人在改文件', () => {
  it.each([['current', '拒绝:deny:tests_while_editing'], ['worktree', '交协调助手:run_commands']] as const)('成员的工作区方式 %s：%s', async (mode, way) => {
    h = await harness(mode, { scripts: { test: 'node --test', build: 'tsc -b' } });
    const dev = await h.roundOf('work', 'developer', 'claude');
    const chat = await h.coordinatorTurn('claude');
    for (const c of ['npm test', 'npm test 2>&1 | tail -20', 'node --test', 'npm run build']) expect.soft(await ask(chat, c), c).toBe(way);
    if (mode !== 'current') return;
    expect.soft(chat.notes.at(-1)).toContain('有助手正在项目目录里改文件');
    expect.soft(await ask(chat, 'git status --short')).toMatch(/^放行/);
    // 正在改的那个自己照常跑；它做完了，协调助手的测试照旧交席位
    expect.soft(await ask(dev, 'npm test')).toMatch(/^放行/);
    dev.finish();
    await until(() => h.supervisor.liveRunOf(h.store.runs.getRun(dev.request.runId)!.subtaskId), (r) => r === undefined, '开发结束');
    expect.soft(await ask(chat, 'npm test')).toBe('交协调助手:run_commands');
  });
});

describe.skipIf(NO_FILE_LINKS)('通配符按现在匹配到的判', () => {
  it.each<Who>(['单人', '开发', '审阅'])('%s：写着项目里、其实指到项目外的链接不放行；cd 以后按去了的目录展开', async (who) => {
    const run = await start(who);
    put('ok/a.txt'), put('odd/a.txt'), put('odd/#n.txt'), put('packages/report/src/b.js');
    fileLink(outside(), join(h.repo, 'out/notes.txt'));
    fileLink(outside(), join(h.repo, 'packages/report/lib/notes.txt'));
    expect.soft(await ask(run, 'cat ok/*.txt')).toMatch(/^放行/);
    for (const c of ['cat out/notes.txt', 'cat out/*', 'cat out/*.txt | head', 'grep -n x out/*', 'cat out/"no"*', 'cd packages/report && cat lib/*', 'grep -rn x out/n*', 'rg x out/*', "sed -n '1,5p' out/*", 'find out/n* -name x', 'cd out && grep -n x *', 'file out/*']) expect.soft(await ask(run, c), c).not.toMatch(/^放行/);
    // 怪名字由 Shell 原样当文件名，不会再拆：照样是看项目里的文件
    expect.soft(await ask(run, 'cat odd/*')).toMatch(/^放行/);
    expect.soft(await ask(run, 'cd packages/report && cat src/*.js')).toMatch(/^放行/);
    // Shell 停在 packages/report 了：同样的写法按那里展开
    expect.soft(await ask(run, 'cat lib/*')).not.toMatch(/^放行/);
  });

  it.each<Who>(['单人', '开发', '审阅'])('%s：依赖和虚拟环境的目录不例外；怪名字的目录里也一样', async (who) => {
    const run = await start(who);
    for (const d of ['node_modules/dep', '.venv/lib', 'odd']) {
      put(`${d}/a.txt`), put(`${d}/#n.txt`), put(`${d}/a&b.txt`);
      expect.soft(await h.handling(run, command('cat *', join(h.repo, d))), d).toMatch(/^放行/);
      fileLink(outside(), join(h.repo, d, 'notes.txt'));
      for (const c of ['cat *', 'head -2 *', 'cat notes.txt', 'cat < notes.txt']) expect.soft(await h.handling(run, command(c, join(h.repo, d))), `${d}: ${c}`).not.toMatch(/^放行/);
      expect.soft(await h.handling(run, command(`cat ${d}/notes.txt`, h.repo)), d).not.toMatch(/^放行/);
    }
  });
});

it.each<Who>(['单人', '开发', '审阅'])('%s：目录联接指到项目外的不放行（Windows 上建它不要权限，是那边最容易出现的）', async (who) => {
  const run = await start(who);
  dirLink(dirname(outside()), join(h.repo, 'junc'));
  for (const c of ['cat junc/plain.txt', 'cat junc/*', 'ls junc', 'grep -rn x junc', 'cd junc && cat plain.txt']) {
    expect.soft(await ask(run, c), c).not.toMatch(/^放行/);
    expect.soft(await h.handling(run, command(c, h.repo)), c).not.toMatch(/^放行/);
  }
});

describe('查看项目外的普通文件', () => {
  it.each<Who>(['单人', '开发', '审阅'])('%s：认得的查看工具和 cat 一样交代批；会执行、会写的和敏感的照旧问用户', async (who) => {
    const run = await start(who);
    const file = outside().replaceAll('\\', '/');
    const dir = dirname(file);
    for (const c of [`cat ${file}`, `grep -n x README.md ${file}`, `grep -rn x ${dir}`, `rg x ${dir}`, `find ${dir} -type f`, `du -sh ${dir}`, `diff README.md ${file}`, `sed -n '1,5p' ${file}`, `git status --short; grep -n x ${file} | head`])
      for (const cwd of [h.repo, undefined as never]) expect.soft(await h.handling(run, command(c, cwd)), c).toBe('交协调助手:read_outside');
    for (const c of [`find ${dir} -delete`, `find ${dir} -exec rm {} +`, `rg --pre ./x.sh x ${dir}`, `sort -o ${file} README.md`, `sed -i s/a/b/ ${file}`, `grep x ${file} > ${dir}/y`, `grep -n x ${file}; rm ${file}`]) expect.soft(await ask(run, c), c).toMatch(/^(?:问你|拒绝)/);
    // 目录里有凭据的不搜
    writeFileSync(join(dir, '.env'), 'A=1\n');
    for (const c of [`grep -rn x ${dir}`, `rg x ${dir}`]) expect.soft(await ask(run, c), c).toMatch(/^(?:问你|拒绝)/);
    h.store.grants.setProject(h.workspaceId, h.store.grants.project(h.workspaceId).version, { approver: 'me' });
    expect.soft(await ask(run, `grep -n x ${file}`)).toBe('问你:read_outside');
  });
});

it.each<Who>(['单人', '开发', '审阅'])('%s：- 开头的文件名会被通配符变成选项，不放行；对照照常', async (who) => {
  const run = await start(who);
  for (const f of ['ctl/a.txt', 'd/-delete', 'd/a.txt', 'p/--pre=x.sh', 'p/a.txt', 'e/-exec', 'e/-f']) put(f);
  expect.soft(await ask(run, 'cd ctl && cat *')).toMatch(/^放行/);
  for (const d of ['d', 'p', 'e'])
    for (const c of ['cat *', 'ls *', 'wc -l *', 'rg x *', 'grep -n x *', 'find * -name y']) {
      expect.soft(await h.handling(run, command(c, join(h.repo, d))), `${d}: ${c}`).not.toMatch(/^放行/);
      expect.soft(await h.handling(run, command(`cd ${d} && ${c}`, h.repo)), `cd ${d}: ${c}`).not.toMatch(/^放行/);
    }
});

describe('远端地址', () => {
  it('停在嵌套的仓库里：看的是那个仓库的地址，带凭据的只给去掉凭据的结果', async () => {
    const run = await start('开发');
    const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', join(h.repo, dir), ...args]);
    git('.', 'remote', 'add', 'origin', 'https://example.com/a.git');
    expect.soft(await ask(run, 'git remote -v')).toMatch(/^放行/);
    mkdirSync(join(h.repo, 'vendor/inner'), { recursive: true });
    git('vendor/inner', 'init', '-q');
    git('vendor/inner', 'remote', 'add', 'origin', 'https://u:s3cret@example.com/inner.git');
    expect.soft(await ask(run, 'cd vendor/inner')).toMatch(/^放行/);
    expect.soft(await ask(run, 'git remote -v')).toBe('拒绝:deny:git_remote_redacted');
    expect.soft(run.notes.at(-1)).toContain('example.com/inner.git');
    expect.soft(run.notes.at(-1)).not.toContain('s3cret');
    expect.soft(run.notes.at(-1)).toMatch(/^远端地址里带着凭据/);
    expect.soft(await h.handling(run, command('git remote -v', join(h.repo, 'vendor/inner')))).toBe('拒绝:deny:git_remote_redacted');
    expect.soft(await h.handling(run, command('git remote -v', h.repo))).toMatch(/^放行/);
  });
});

it.each<Who>(['开发', '审阅'])('%s：不知道停在哪，项目里另一个仓库的远端带凭据：说清楚为什么拦、给的是哪个目录的结果', async (who) => {
  const run = await start(who);
  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', join(h.repo, dir), ...args]);
  mkdirSync(join(h.repo, 'vendor/tool'), { recursive: true });
  git('vendor/tool', 'init', '-q');
  git('vendor/tool', 'remote', 'add', 'origin', 'https://u:s3cret@example.com/tool.git');
  expect.soft(await ask(run, 'git remote -v')).toBe('拒绝:deny:git_remote_redacted');
  expect.soft(run.notes.at(-1)).toMatch(/^不确定你的 Shell 现在停在哪个仓库.*（vendor\/tool）/);
  expect.soft(run.notes.at(-1)).toContain('项目根目录的远端：这个目录的仓库没有配置远端');
  expect.soft(run.notes.at(-1)).not.toContain('s3cret');
  expect.soft(await h.handling(run, command('git remote -v', h.repo))).toMatch(/^放行/);
});

describe('换一份 package.json 跑脚本', () => {
  it.each<Who>(['单人', '开发', '审阅'])('%s：看得出是哪个包的按那个包判，看不出的按同名里最严的', async (who) => {
    const run = await start(who);
    put('packages/web/package.json', JSON.stringify({ name: 'web', scripts: { test: 'npm publish' } }));
    put('packages/lib/package.json', JSON.stringify({ name: 'lib', scripts: { test: 'node --test' } }));
    const forms = (dir: string, name: string) => [`npm --prefix packages/${dir} test`, `npm --prefix=packages/${dir} test`, `pnpm -C packages/${dir} test`, `pnpm --dir packages/${dir} test`, `pnpm --filter ${name} test`, `pnpm -F ${name} test`, `yarn workspace ${name} test`, `yarn --cwd packages/${dir} test`, `npm test -w ${name}`, `npm test --workspace=${name}`];
    const every = ['npm test --workspaces', 'pnpm -r test', 'pnpm --filter "./packages/*" test'];
    for (const c of [...forms('web', 'web'), ...every]) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    if (who !== '审阅') for (const c of forms('lib', 'lib')) expect.soft(await ask(run, c), c).toMatch(/^放行/);
    expect.soft(await ask(run, 'npm test')).toMatch(/^放行/);
  });

  /** 根目录和两个包：rel 会发布；dirty 时 pb 的 test 也会发布，envy 时 pb 的 test 打印 .env。 */
  const workspace = async (who: Who, pbTest = 'node --test') => {
    const run = await start(who);
    const scripts = { test: 'node --test', 'test:all': 'pnpm -r test', 'test:turbo': 'turbo run test', 'rel:all': 'pnpm -r rel', 'rel:turbo': 'turbo run rel', 'rel:m': 'pnpm m run rel', 'rel:one': 'npm run rel:all', 'rel:pa': 'pnpm --filter pa rel', 'rel:prefix': 'npm --prefix packages/pa run rel', 'rel:cd': 'cd packages/pa && npm run rel' };
    put('package.json', JSON.stringify({ scripts }));
    put('packages/pa/package.json', JSON.stringify({ name: 'pa', scripts: { test: 'node --test', leak: 'npm publish', rel: 'npm publish' } }));
    put('packages/pb/package.json', JSON.stringify({ name: 'pb', scripts: { test: pbTest, rel: 'npm publish' } }));
    put('packages/pb/.env', 'A_KEY=1\n');
    return run;
  };
  const RUN_ALL = (name: string) => [`pnpm -r ${name}`, `pnpm --filter "p*" ${name}`, `pnpm recursive run ${name}`, `pnpm multi run ${name}`, `pnpm m run ${name}`, `pnpm m ${name}`, `npm run ${name} --workspaces`, `npx lerna run ${name}`, `npx turbo run ${name}`, `turbo ${name}`, `pnpm turbo run ${name}`, `pnpm exec turbo run lint ${name}`, `npx nx run-many -t ${name}`, `npx nx run-many --target=${name}`, `npx nx run pb:${name}`];

  it.each<Who>(['单人', '开发', '审阅'])('%s：在所有包里跑，每种写法都按每个包的脚本判', async (who) => {
    let run = await workspace(who);
    for (const c of [...RUN_ALL('rel'), 'pnpm --filter nope leak', 'pnpm recursive publish', 'pnpm m publish', 'pnpm m exec npm publish', 'npx lerna version', 'npx nx release', 'rush publish']) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    // 每个包的测试都干净：和在一个包里跑测试一样，不问用户
    for (const c of RUN_ALL('test')) expect.soft(await ask(run, c), c).toMatch(who === '审阅' ? /^交协调助手:run_commands$/ : /^放行/);
    await h.close();
    for (const body of ['npm publish', 'cat .env']) {
      run = await workspace(who, body);
      for (const c of RUN_ALL('test')) expect.soft(await ask(run, c), `${body}：${c}`).toMatch(/^(?:问你|拒绝)/);
      if (body !== 'cat .env') await h.close();
    }
  });

  it.each<Who>(['单人', '开发', '审阅'])('%s：pnpm、yarn 写在脚本名后面的选项是传给脚本的，跑的还是当前这个包', async (who) => {
    const run = await workspace(who);
    put('packages/pa/package.json', JSON.stringify({ name: 'pa', scripts: { rel: 'node --test', test: 'node --test' } }));
    put('packages/pb/package.json', JSON.stringify({ name: 'pb', scripts: { test: 'node --test' } }));
    put('package.json', JSON.stringify({ scripts: { rel: 'npm publish', test: 'node --test' } }));
    for (const c of ['pnpm rel --filter pa', 'pnpm rel -F pa', 'pnpm run rel --filter=pa', 'pnpm run rel -C packages/pa', 'yarn rel --cwd packages/pa', 'CI=1 pnpm rel --filter pa', 'npm run rel --filter pa', 'npm run rel -F pa']) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    for (const c of ['pnpm --filter pa rel', 'pnpm run --filter pa rel', 'CI=1 npm run rel -w pa', 'npm run rel -w pa', 'pnpm test --filter pa', ...(who === '审阅' ? [] : ['pnpm --reporter silent --filter pa rel'])]) expect.soft(await ask(run, c), c).not.toMatch(/^问你/);
  });

  it.each<Who>(['单人', '开发', '审阅'])('%s：跑脚本的命令外面套一层 bash -c、cmd /c，照样看脚本写的是什么', async (who) => {
    const run = await workspace(who);
    put('packages/pa/package.json', JSON.stringify({ name: 'pa', dependencies: { pb: 'workspace:*' }, scripts: { rel: 'node --test', test: 'node --test' } }));
    put('packages/pb/package.json', JSON.stringify({ name: 'pb', scripts: { rel: 'npm publish', test: 'node --test' } }));
    put('package.json', JSON.stringify({ scripts: { rel: 'npm publish', nested: `sh -c "npm run rel"`, test: 'node --test', ok: 'node --test' } }));
    for (const c of ['bash -c "npm run rel"', "sh -c 'pnpm rel'", 'bash -euo pipefail -c "npm test; npm run \\"rel\\""', 'bash -c "cd packages/pb && npm run rel"', 'cd packages/pb && bash -c "npm run rel"', 'bash -c "pnpm --filter pa... rel"', 'bash -c "npx turbo run rel"', "bash -c \"bash -c 'npm run rel'\"", 'eval "npm run rel"', 'eval "cd packages/pb" && npm run rel', 'npm run ok $(bash -c "npm run rel")', 'npm run rel $(bash -c "echo x")', 'npm run nested', 'cmd /c "npm test & npm run rel"', 'powershell -Command "npm run rel"']) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    if (who === '审阅') return;
    for (const c of ['bash -c "npm test"', 'bash -c "npm test 2>&1 | tail -5"', 'bash -c "cd packages/pa && npm run rel"', 'bash -c "pnpm --filter pa rel"', 'bash -c "cd packages/pb"; npm run ok', `bash -c "grep -n 'npm run rel' package.json"`, 'cmd /c "npm test"']) expect.soft(await ask(run, c), c).toMatch(/^放行/);
  });

  it.each<Who>(['单人', '开发', '审阅'])('%s：跑脚本的命令写在循环、括号、替换里，或由别的程序去跑，照样看脚本写的是什么', async (who) => {
    const run = await workspace(who);
    put('packages/pa/package.json', JSON.stringify({ name: 'pa', scripts: { rel: 'node --test' } }));
    put('packages/pb/package.json', JSON.stringify({ name: 'pb', scripts: { rel: 'npm publish' } }));
    put('package.json', JSON.stringify({ scripts: { up: 'npm publish', loop: '(npm run up)', test: 'node --test', ok: 'node --test' } }));
    const forms = ['time X', '(X)', '{ X; }', 'if true; then X; fi', 'for i in 1; do X; done', '! X', 'A=1 X', 'env X', 'nohup X', 'nice -n 5 X', 'command X', 'echo $(X)', 'x=$(X)', 'timeout 60 bash -c "X"', 'bash -c "(X)"', 'npx -c "X"', 'pnpm exec X', 'wsl X', '& { X }', 'if ($true) { X }', 'start X', '$x = X', 'cmd /c "call X"'];
    for (const c of [...forms.map((f) => f.replace('X', 'npm run up')), 'npm "run" up', 'npm rum up', 'node --run up', `node -e "require('child_process').execSync('npm run up')"`, `python -c "import subprocess; subprocess.run(['npm','run','up'])"`, 'bun run up', 'npm run loop', 'cd packages/pb && (npm run rel)', 'time npx turbo run rel', '(pnpm -r rel)']) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    if (who === '审阅') return;
    for (const c of [...forms.map((f) => f.replace('X', 'npm run ok')), `node -e "require('child_process').execSync('npm run ok')"`, `node -e "fetch('/api')"`, 'time npm test 2>&1 | tail -5', 'cd packages/pa && (npm run rel)', 'cd packages/pa && npm run rel 2>&1', 'grep -n "npm run up" package.json', 'echo npm run up']) expect.soft(await ask(run, c), c).toMatch(/^放行/);
  });

  it.each<Who>(['单人', '开发', '审阅'])('%s：换到哪个目录看不出、或换过目录再跑一遍的，每个可能的包都看', async (who) => {
    const run = await workspace(who);
    put('packages/pa/package.json', JSON.stringify({ name: 'pa', scripts: { rel: 'node --test' } }));
    put('packages/pb/package.json', JSON.stringify({ name: 'pb', scripts: { rel: 'npm publish' } }));
    put('package.json', JSON.stringify({ scripts: { rel: 'node --test', up: 'npm publish' } }));
    for (const c of ["cd $(bash -c 'echo packages/pb') && npm run rel", "cd `sh -c 'echo packages/pb'` && npm run rel", "pushd $(bash -c 'echo packages/pb') && npm run rel", 'cd $(eval echo packages/pb) && npm run rel']) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    const again = ['npm run rel && cd packages/pb && (npm run rel)', 'npm run rel; cd packages/pb; time npm run rel', '(npm run rel) && cd packages/pb && (npm run rel)', 'npm run rel && cd packages/pb && A=1 npm run rel', 'bash -c "npm run rel && cd packages/pb && (npm run rel)"', '(cd packages/pb && npm run rel)', '(cd packages/pb && (npm run rel))', 'if ($true) { cd packages/pb; npm run rel }', 'for p in packages/*; do (cd $p && npm run rel); done', 'npm run rel $(cd packages/pb && npm run rel)', 'cd $(npm run up)', 'cd packages/pa $(npm run up)', 'pushd $(npm run up)', 'cd packages/pa `npm run up`', 'sl (npm run up)', 'Push-Location packages/pb; npm run rel; Pop-Location', 'cd packages/pa "$(cd packages/pb && npm run rel)"', 'cd "`cd packages/pb && npm run rel`"', 'env -C packages/pb npm run rel', 'env --chdir=packages/pb npm run rel', "Start-Process npm -ArgumentList 'run','rel' -WorkingDirectory packages/pb", "Start-Process -Wo packages/pb npm 'run rel'", 'cmd /c start /d packages\\pb npm run rel', 'CDPATH=packages cd pb && npm run rel', 'cd nowhere; npm run rel', 'cd packages/pb && bash -c "bash -c \\"npm run rel\\""', 'cd packages/pb && eval "npx -c \\"npm run rel\\""'];
    for (const c of again) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    if (who === '审阅') return;
    for (const c of ['npm run rel && cd packages/pa && (npm run rel)', '(cd packages/pa && npm run rel)', 'bash -c "cd packages/pa && (npm run rel)"', 'cd packages/pb && npm test; cd ../pa && npm run rel']) expect.soft(await ask(run, c), c).toMatch(/^放行/);
  });

  it.each<Who>(['单人', '开发', '审阅', '协调助手'])('%s：编码过的 PowerShell 命令按解出来的判，解不出来的问用户', async (who) => {
    const run = await workspace(who);
    put('conf/.env', 'API_KEY=not-a-real-one\n');
    put('package.json', JSON.stringify({ scripts: { rel: 'npm publish', test: 'node --test' } }));
    const enc = (text: string) => Buffer.from(text, 'utf16le').toString('base64');
    const ps = (c: string) => h.handling(run, { ...command(c, h.repo), shell: 'powershell' });
    expect.soft(await ps(`powershell -enc ${enc('gc conf/.env')}`)).toBe('拒绝:deny:env_names');
    for (const c of ['gc conf/.env', 'npm run rel', 'Get-Clipboard']) expect.soft(await ps(`pwsh -NoProfile -enc ${enc(c)}`), c).toMatch(/^问你/);
    for (const c of ['powershell -enc $x', 'powershell -EncodedCommand abc', 'cmd /c "powershell -enc"']) expect.soft(await ps(c), c).toMatch(/^问你/);
    for (const c of ['npm test', 'git status']) expect.soft(await ps(`powershell -enc ${enc(c)}`), c).toBe(await ps(`powershell -Command "${c}"`));
  });

  it.each<Who>(['单人', '开发', '审阅'])('%s：脚本名是算出来的，按会跑到的包里最严的一份判', async (who) => {
    const run = await workspace(who);
    put('packages/pa/package.json', JSON.stringify({ name: 'pa', scripts: { test: 'node --test' } }));
    put('packages/pb/package.json', JSON.stringify({ name: 'pb', scripts: { test: 'node --test' } }));
    put('package.json', JSON.stringify({ scripts: { rel: 'npm publish', 'a:up': 'npm publish', test: 'node --test', 'test:a': 'node --test' } }));
    const X = '$X';
    for (const c of [`npm run ${X}`, 'npm run "$(echo rel)"', 'npm run $(cat x.txt)', 'npm run `cat x.txt`', 'echo rel | xargs npm run', 'echo rel | xargs -n1 -I{} npm run {}', `pnpm ${X}`, `yarn run ${X}`, `npm run a:${X}`, `bash -c 'npm run ${X}'`, 'for s in test rel; do npm run $s; done', 'for s in $(cat x.txt); do npm run "$s"; done', "'rel' | % { npm run $_ }", 'npm run %X%', `X=rel; npm run ${X}`, `X=test npm run ${X}`, `X=re; X+=l; npm run ${X}`, `$s = 're' + 'l'; npm run $s`]) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    if (who === '审阅') return;
    for (const c of [`npm run test:${X}`, `npm --prefix packages/pa run ${X}`, `pnpm --filter pa run ${X}`, 'for s in test test:a; do npm run $s; done', `npm test -- ${X}`, `npm run test -- ${X}`, 'npm run', `X=test; npm run ${X}`, `cd packages/pa && npm run ${X}`]) expect.soft(await ask(run, c), c).toMatch(/^放行/);
  });

  it.each<Who>(['单人', '开发', '审阅'])('%s：双引号外壳里又有引号的，按到最后一个引号为止看', async (who) => {
    const run = await workspace(who);
    put('.env', 'API_KEY=not-a-real-one\n');
    put('package.json', JSON.stringify({ scripts: { up: 'npm publish', test: 'node --test' } }));
    const ps = (c: string) => h.handling(run, { ...command(c, h.repo), shell: 'powershell' });
    for (const c of ['cmd /c "npm run "up""', 'cmd /c "npm run u"p""', 'powershell -Command "npm run ""up"""', 'powershell -Command "npm run `"up`""', 'powershell -Command "npm `"run`" up"', 'powershell -Command "bin\\`"npm`" publish"', 'cmd /c "& "Get-Clipboard""']) expect.soft(await ps(c), c).toMatch(/^问你/);
    for (const c of ['cmd /c "type .e"nv""', 'powershell -Command "cat .e""n""v"', 'powershell -Command "cat .e`"n`"v"']) expect.soft(await ps(c), c).not.toMatch(/^放行/);
    if (who === '审阅') return;
    for (const c of ['cmd /c "npm "test""', 'powershell -Command "echo ""npm test"""', 'cmd /c "echo a" ; echo "b"']) expect.soft(await ps(c), c).toMatch(/^放行/);
  });

  it.each<Who>(['单人', '开发', '审阅'])('%s：trap 里的命令、source 喂进来的脚本也看', async (who) => {
    const run = await workspace(who);
    put('conf/.env', 'API_KEY=not-a-real-one\n');
    put('package.json', JSON.stringify({ scripts: { rel: 'npm publish', test: 'node --test' } }));
    for (const c of ["trap 'npm run rel' EXIT", 'trap "cd . && npm run rel" INT TERM', 'source <(echo npm run rel)', '. <(cat x.sh)']) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    expect.soft(await ask(run, "trap 'cat conf/.env' EXIT")).not.toMatch(/^放行/);
    if (who === '审阅') return;
    for (const c of ["trap 'echo bye' EXIT; npm test", 'trap - EXIT', 'source ./env.sh && npm test']) expect.soft(await ask(run, c), c).toMatch(/^放行/);
  });

  it.each<Who>(['单人', '开发', '审阅', '协调助手'])('%s：删整个项目的问用户，删项目里别的目录照旧', async (who) => {
    const run = await workspace(who);
    put('src/a.ts', 'x');
    put('package.json', JSON.stringify({ scripts: { wipe: 'rm -rf ./*', clean: 'rm -rf dist' } }));
    for (const c of ['rm -rf .', 'rm -rf ./*', 'rm -rf "$PWD"', 'bash -c "rm -rf *"', 'find . -delete', 'ls | xargs rm -rf', 'npm run wipe', `node -e "fs.rmSync('.', { recursive: true })"`]) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    for (const c of ['rd /s /q .', 'Remove-Item -Recurse -Force *', 'gci | Remove-Item -Recurse -Force']) expect.soft(await h.handling(run, { ...command(c, h.repo), shell: 'powershell' }), c).toMatch(/^问你/);
    if (who === '审阅' || who === '协调助手') return;
    for (const c of ['rm -rf dist', 'rm -rf src/*', 'npm run clean', 'find . -name "*.log" -delete', 'ls dist | xargs rm']) expect.soft(await ask(run, c), c).toBe('交协调助手:delete_in_project');
    expect.soft(await ask(run, 'cd src && rm -rf .')).toBe('交协调助手:delete_in_project');
  });

  it.each<Who>(['单人', '开发', '审阅', '协调助手'])('%s：点名删凭据文件的问用户，样例和别的文件照旧', async (who) => {
    const run = await workspace(who);
    for (const f of ['.env', 'conf/.env', '.env.example', 'src/a.ts']) put(f, 'A_KEY=1');
    for (const c of ['rm .env', 'unlink conf/.env', 'cd conf && rm .env', 'bash -c "rm -f .env"']) expect.soft(await ask(run, c), c).toBe('问你:null');
    for (const c of ['Remove-Item .env', 'ri conf/.env', 'cmd /c "del .env"', 'erase .env']) expect.soft(await h.handling(run, { ...command(c, h.repo), shell: 'powershell' }), c).toBe('问你:null');
    if (who === '审阅' || who === '协调助手') return;
    for (const c of ['rm .env.example', 'rm src/a.ts']) expect.soft(await ask(run, c), c).toMatch(/^放行/);
  });

  it.each<Who>(['单人', '开发', '审阅', '协调助手'])('%s：改写已有凭据文件的问用户，直接写和写在脚本里一样；第一次生成、写样例和别的文件照旧', async (who) => {
    const run = await workspace(who);
    for (const f of ['.env', 'conf/.env', '.env.example', 'src/a.ts']) put(f, 'A_KEY=1');
    put('package.json', JSON.stringify({ scripts: { clear: 'rm .env', reset: 'cp .env.example .env', fill: 'npm run fill2', fill2: 'echo A=1 >> .env', sample: 'cp .env.example src/sample.txt', key: 'echo "KEY=$(uuidgen)" > ".env"', back: 'cp conf/.env .' } }));
    const asked = async (what: Ask, c: string) => {
      expect.soft(await h.handling(run, what), c).toBe('问你:null');
      expect.soft(h.lastApproval(), c).toMatchObject({ routed_to: null, risk_level: 'high', purpose: '会删掉或改写真实的凭据文件（.env、密钥这类），一般不在 git 里，原来的内容找不回来。' });
      expect.soft(h.store.db.get<{ result: string }>(`SELECT result FROM audit_log WHERE action = 'approval.auto' ORDER BY id DESC LIMIT 1`)?.result, c).toBe('ask:delete_credential');
    };
    for (const c of ['echo A=1 > .env', 'echo A=1 >> .env', '> .env', 'npm test > .env 2>&1', 'cat > .env <<EOF\nA=1\nEOF', 'cd conf && echo x > .env', 'bash -c "echo x > conf/.env"', 'cp src/a.ts .env', 'cp .env.example .env', 'mv src/a.ts conf/.env', 'echo "KEY=$(uuidgen)" >> "$PWD/.env"', 'echo "$(date)" > ".env" && echo "done"', 'printf "S=%s\\n" "`date`" > ".env"', 'echo x >& .env', 'cp --target-directory=. conf/.env']) await asked(command(c, h.repo), c);
    for (const c of ['"x" > .env', '"x" >> .env', '"KEY=$(New-Guid)" > ".env"', 'Copy-Item src/a.ts .env', 'cmd /c "echo x > .env"']) await asked({ ...command(c, h.repo), shell: 'powershell' }, c);
    for (const c of ['npm run clear', 'npm run reset', 'npm run fill', 'npm run key', 'npm run back']) await asked(command(c, h.repo), c);
    if (who === '审阅' || who === '协调助手') return;
    for (const c of ['echo x > .env.example', 'echo x > notes.md', 'npm test > out.log 2>&1', 'cat > src/a.ts <<EOF\nx\nEOF', 'cp .env.example src/.env', 'npm run sample', 'echo "$(date)" > "notes.md"', 'echo "KEY=$(uuidgen)" > ".env.example"', 'echo "KEY=$(uuidgen)" > "src/.env"']) expect.soft(await ask(run, c), c).toMatch(/^放行/);
  });

  it.each<Who>(['单人', '开发', '审阅', '协调助手'])('%s：路径开头多写斜杠的，和写一个斜杠的判得一样；不会因为换了读法少问', async (who) => {
    const run = await workspace(who);
    put('package.json', JSON.stringify({ scripts: { out: 'cp README.md //tmp/', wipe: 'rm -rf //data/old', wipe1: 'rm -rf /data/old', pack: 'iscc //DAppVersion=1.0 a.iss', test: 'node --test' } }));
    const level = (result: string) => (result.startsWith('放行') ? 0 : result.startsWith('交') ? 1 : 2);
    put('scripts/check.sh', 'echo ok\n');
    // Windows 上这一条先按网络路径问了
    if (process.platform !== 'win32' && (who === '单人' || who === '开发')) expect.soft(await h.handling(run, { ...command('sh scripts/check.sh && npm test -- -t "//x/y keeps slashes"', h.repo), shell: 'posix' } as never)).toMatch(/^放行/);
    // 先问两个斜杠的：同一个文件第一次读和第二次读的答复不一样
    for (const c of ['cat /etc/hosts', 'ls /', 'cat "/home/u/notes.txt"', 'cat /home/u/.ssh/id_rsa', 'cat /srv/app/.env', 'echo x > /tmp/out.txt', 'cp README.md /tmp/', 'rm -rf /data/old', 'rm -rf /data', 'cd /tmp && rm -rf x', 'git -C /srv/repo status', 'node /tmp/x.js', 'bash -c "cat /etc/hosts"']) {
      const single = await ask(run, c);
      expect.soft(level(single), c).toBeGreaterThan(0);
      for (const more of ['//', '///']) {
        const twice = c.replace(/(?<=[\s"])\//, more);
        // Windows 上 //data 是主机名，不是 /data
        if (process.platform === 'win32' && /\s\/\/data$/.test(twice)) continue;
        expect.soft(level(await ask(run, twice)), twice).toBeGreaterThanOrEqual(level(single));
        expect.soft(h.lastApproval().grant_op, twice).not.toBe('delete_in_project');
      }
    }
    for (const c of ['npm run wipe', 'npm run wipe1', ...(who === '单人' || who === '开发' ? ['npm run out'] : [])]) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    // 原来认不出是只读的，在审阅轮按改文件问用户
    if (who === '审阅') for (const c of ['sed -n 1p //etc/hosts', 'grep -rn TODO //srv/app', 'cat README.md > //dev/null']) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    if (who === '审阅' || who === '协调助手') return;
    for (const c of ['rg "//api/v1" src', 'grep -n "// TODO" src/a.ts', 'echo "see //docs/x.md"', 'cmd //c dir', 'taskkill //F //IM node.exe', 'netstat //ano', 'ls src//a.ts', 'npm test -- --grep "//"', 'git ls-files | xargs grep -n "//"', 'find src -name "*.ts" | xargs grep -n "//TODO"', `node -e "console.log('//x/y')"`]) expect.soft(await ask(run, c), c).toMatch(/^放行/);
    // 名单里没有的程序：Windows 上写两个斜杠的是开关，别处就是路径
    for (const c of ['iscc //DAppVersion=1.0 a.iss', 'cl //W4 src/a.cpp', './Setup.exe //S', 'docker exec web ls //app', 'npm run pack']) expect.soft(await ask(run, c), c).toMatch(process.platform === 'win32' ? /^放行/ : /^问你/);
    for (const c of ['iscc //O//srv/share a.iss', 'a.exe //S; rm -rf ///old', 'cp README.md //tmp']) expect.soft(await ask(run, c), c).toMatch(/^问你/);
  });

  it.each<Who>(['单人', '开发', '审阅', '协调助手'])('%s：短选项和绝对路径连着写的，不比分开写的少问；头文件目录、搜索词照旧', async (who) => {
    const run = await workspace(who);
    const level = (result: string) => (result.startsWith('放行') ? 0 : result.startsWith('交') ? 1 : 2);
    for (const c of ['git -C /srv/repo status', 'tar -cf /tmp/b.tar .', 'make -C /srv/other build', 'sort -o /tmp/out.txt README.md', 'xargs -a /srv/list.txt cat', 'ssh -i /home/u/.ssh/id_rsa h ls', 'bash -c "git -C /srv/repo log"']) {
      const apart = await ask(run, c);
      expect.soft(level(apart), c).toBeGreaterThan(0);
      const attached = c.replace(/ (-\w+) \//, ' $1/');
      expect.soft(level(await ask(run, attached)), attached).toBeGreaterThanOrEqual(level(apart));
    }
    if (who === '审阅' || who === '协调助手') return;
    for (const c of ['gcc -I/usr/include/x -L/usr/lib -o out src/a.c', 'g++ -isystem/usr/include -c src/a.cpp', 'grep -n -e/api/v1 src/a.ts', 'git log -S/api/v1/users -1', 'npm test -- -t/api/v1', 'tar -xzf a.tar']) expect.soft(await ask(run, c), c).toMatch(/^放行/);
  });

  it.each([['审阅', 'claude', /^问你/], ['开发', 'codex', /^交协调助手/]] as const)('%s（%s）：换了读法才认得是查看的，照原来的读法办，不因此少问', async (who, by, way) => {
    h = await harness('current', { scripts: { test: 'node --test' } });
    h.coordinator();
    const run = who === '审阅' ? await h.roundOf('review', 'reviewer', by) : await h.roundOf('work', 'developer', by);
    put('src/a.ts'), put('README.md');
    // 目录写明：前面的 cd 不影响后面的
    const at = (c: string) => h.handling(run, by === 'codex' ? codexCommand(c, h.repo) : ({ ...command(c, h.repo), shell: 'posix' } as Ask));
    // Windows 上 //dev/null、//etc/hosts 是网络路径，先问了
    const posix = process.platform !== 'win32';
    for (const c of ['rg -g/src/a.ts TODO', 'find . -name/x/y', ...(posix ? ['cat README.md > //dev/null'] : [])]) expect.soft(await at(c), c).toMatch(way);
    if (who !== '审阅') return;
    expect.soft(await at('git -C /srv/repo status')).toMatch(/^交协调助手/);
    for (const c of ['git -C/srv/repo status', 'git -C/srv/repo log -1', 'git -C/srv/repo show HEAD:config.yml', 'git -C//srv/repo status', 'git -C\\/srv/repo status', 'echo ok && git -C/srv/repo log -1', 'cd src && git -C/srv/repo status', "echo it's; git -C/srv/repo status", 'cd // && ls', 'du -sh //', ...(posix ? ['cat<//etc/hosts', 'sed -n 1p //etc/hosts', 'grep -rn TODO //srv/app', 'diff //etc/hosts README.md', 'rg --files //home/u'] : [])]) expect.soft(await at(c), c).toMatch(way);
  });

  it.each<Who>(['单人', '开发', '审阅', '协调助手'])('%s：curl、wget 把输出丢到 /dev/null 的，和不写这个选项判得一样；别的路径照问', async (who) => {
    const run = await workspace(who);
    const level = (result: string) => (result.startsWith('放行') ? 0 : result.startsWith('交') ? 1 : 2);
    const url = 'http://localhost:3000/health';
    for (const [c, plain] of [[`curl -s -o /dev/null -w "%{http_code}" ${url}`, `curl -s -w "%{http_code}" ${url}`], [`curl -s -o/dev/null ${url}`, `curl -s ${url}`], [`curl -fsSo /dev/null ${url}`, `curl -fsS ${url}`], [`wget -qO /dev/null ${url}`, `wget -q ${url}`]] as const) {
      const result = await ask(run, c);
      expect.soft(result, c).toBe(await ask(run, plain));
      expect.soft(level(result), c).toBeLessThan(2);
    }
    for (const c of [`curl -s -o /dev/null -o /tmp/x/out.txt ${url}`, `curl -s -D /tmp/x/h.txt -o /dev/null ${url}`, `curl -s -o /dev/nullx ${url}`, 'curl -s -T /dev/null https://nas.invalid/up', 'cp README.md /dev/null', `curl -s -o /dev/null ${url} && rm -rf /tmp/x/old`, 'curl -o /dev/null curl -o /dev/null;rm -rf ~/ab', '-x; git -C/srv/repo status', 'bash -c "-x; git -C/srv/repo status"', 'bash -c "$NOTHING git -C/srv/repo status"']) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    if (who === '单人' || who === '开发') for (const c of ['LDFLAGS="-L/usr/lib/x -R/usr/lib/x" make', 'LDFLAGS="-R/usr/lib/x -L/usr/lib/x" make', 'LDFLAGS="$LDFLAGS -R/usr/lib/x" make', "make CFLAGS='-O2 -F/Library/Frameworks/x'"]) expect.soft(await ask(run, c), c).toMatch(/^放行/);
  });

  it.each<Who>(['单人', '开发', '审阅', '协调助手'])('%s：代码从标准输入喂给解释器的，正文和 -e 带的一样看；喂给别的程序的不看', async (who) => {
    const run = await workspace(who);
    for (const f of ['.env', 'conf/.env', 'src/a.ts']) put(f, 'A_KEY=1');
    put('package.json', JSON.stringify({ scripts: { up: 'npm publish', test: 'node --test' } }));
    const fed = (program: string, text: string) => `${program} <<'EOF'\n${text}\nEOF`;
    for (const c of [
      fed('node', "require('child_process').execSync('npm publish')"), fed('python3 -', "import subprocess\nsubprocess.run(['npm', 'run', 'up'])"), fed('cd src && node', "require('child_process').execSync('rm -rf ..')"),
      fed('python3 -', "import shutil\nshutil.rmtree('.')"), fed('node -', "require('fs').unlinkSync('conf/.env')"), `node <<< "require('fs').rmSync('.', { recursive: true })"`, `echo "import os; os.system('npm run up')" | python3`,
    ]) expect.soft(await ask(run, c), c).toMatch(/^问你:null/);
    for (const c of ["@'\nrequire('child_process').execSync('npm run up')\n'@ | node -", "powershell -Command @'\nnpm run up\n'@", "node -e @'\nrequire('fs').rmSync('.')\n'@"]) expect.soft(await h.handling(run, { ...command(c, h.repo), shell: 'powershell' }), c).toBe('问你:null');
    if (who === '审阅' || who === '协调助手') return;
    for (const c of [
      fed('cat > notes.md', '发版时要 npm publish 一次'), fed('python3 -', "print('npm publish')"), fed('python3 -', "p = open('README.md').read()\nopen('README.md', 'w').write(p.replace('npm publish', 'npm run up'))"),
      fed('python3 -', "import subprocess\nsubprocess.run(['npm', 'test'])"), fed('python3 -', "import os\nos.remove('src/a.ts')"), 'cat <<EOF > notes.md\n版本 $V\nEOF',
    ]) expect.soft(await ask(run, c), c).toMatch(/^放行/);
    expect.soft(await ask(run, "git commit -F - <<'EOF'\ndocs: 说明 npm publish\nEOF")).toBe(await ask(run, "git commit -F - <<'EOF'\ndocs: 说明\nEOF"));
  });

  it.each<Who>(['审阅', '协调助手'])('%s：turbo、nx、lerna 的任务在哪个包里都没有脚本、名字也看不出是检查的，照旧问用户', async (who) => {
    const run = await workspace(who);
    put('packages/pb/package.json', JSON.stringify({ name: 'pb', scripts: { report: 'node scripts/a.mjs' } }));
    for (const task of ['deploy', 'test deploy']) for (const c of [`npx turbo run ${task}`, `npx lerna run ${task}`, `npx nx run-many -t ${task}`]) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    for (const c of ['npx nx run pa:deploy', 'npx nx run pb:serve:production']) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    for (const task of ['test', 'build', 'report', 'test report']) for (const c of [`npx turbo run ${task} --filter pb`, `npx nx run-many -t ${task}`]) expect.soft(await ask(run, c), c).toBe('交协调助手:run_commands');
  });

  it.each<Who>(['单人', '开发', '审阅'])('%s：脚本里再去别的包、别的脚本里跑，接着往里看', async (who) => {
    const run = await workspace(who);
    for (const c of ['npm run rel:all', 'npm run rel:turbo', 'npm run rel:m', 'npm run rel:one', 'npm run rel:pa', 'npm run rel:prefix', 'npm run rel:cd', 'npx run-s test rel:all', 'npx npm-run-all "rel:*"', 'npx concurrently "npm:rel:all"', 'npx concurrently "npm run rel:all"']) expect.soft(await ask(run, c), c).toMatch(/^问你/);
    for (const c of ['npm run test:all', 'npm run test:turbo']) expect.soft(await ask(run, c), c).toMatch(who === '审阅' ? /^交协调助手:run_commands$/ : /^放行/);
  });

  it.each<Who>(['单人', '开发', '审阅', '协调助手'])('%s：只列依赖的是在看；要连网的照旧；yarn list 有同名脚本时按脚本判', async (who) => {
    const run = await workspace(who);
    for (const c of ['npm ls', 'npm ls react --depth=0 | head -20', 'npm explain react', 'pnpm ls', 'pnpm -r ls --json', 'pnpm m ls', 'pnpm --filter pa why react', 'pnpm --filter pa... ls', 'pnpm --filter "p*" ls', 'yarn why react', 'yarn list', 'cd packages/pa && pnpm ls']) expect.soft(await ask(run, c), c).toMatch(/^放行/);
    if (who === '审阅' || who === '协调助手') for (const c of ['npm view react', 'npm audit', 'pnpm outdated', 'npm ls -g']) expect.soft(await ask(run, c), c).not.toMatch(/^放行/);
    expect.soft(await ask(run, 'npm ls; cat packages/pb/.env')).toMatch(/^(?:问你|拒绝)/);
    put('package.json', JSON.stringify({ scripts: { list: 'npm publish' } }));
    expect.soft(await h.handling(run, command('yarn list', h.repo))).toMatch(/^问你/);
  });

  it('认不出去了哪里的 cd 之后：不当成项目根目录', async () => {
    const run = await start('开发');
    put('packages/web/package.json', JSON.stringify({ name: 'web', scripts: { test: 'npm publish' } }));
    expect.soft(await ask(run, 'cd "$X" && npm test')).toMatch(/^问你/);
    for (const repo of cdForms(h.repo)) {
      expect.soft(await ask(run, 'cd -'), repo).toMatch(/^放行/);
      expect.soft(await ask(run, 'npm test'), repo).toMatch(/^问你/);
      expect.soft(await ask(run, `cd ${repo}`), repo).toMatch(/^放行/);
      expect.soft(await ask(run, 'npm test'), repo).toMatch(/^放行/);
    }
    // 反斜杠不加引号：bash 会把它们吃掉，去的不是这个目录，照认不出来的判
    if (process.platform === 'win32') expect.soft(await ask(run, `cd ${h.repo} && npm test`)).not.toMatch(/^放行/);
  });
});

describe('交给席位的', () => {
  it.each(['git remote -v && npm install left-pad', 'grep -rn x src --exclude=.env; npm install left-pad'])('卡片、席位、指纹用的都是原文：%s', async (text) => {
    const run = await start('开发');
    put('.env', 'A=1\n'), put('src/a.txt');
    void run.ask(command(text, undefined as never));
    await until(() => h.store.db.get<{ n: number }>('SELECT count(*) AS n FROM approvals')!.n, (n) => n === 1, '审批');
    const row = h.lastApproval();
    expect.soft(row).toMatchObject({ routed_to: 'coordinator', grant_op: 'install_dependencies' });
    expect.soft(row.purpose).toContain(text);
    expect.soft(row.fingerprint).toContain(text);
    const desk = h.store.coordinator.delegateSession(h.workspaceId).record.subtaskId;
    const seat = (await until(() => h.runsOf('claude').find((r) => h.store.runs.getRun(r.request.runId)?.subtaskId === desk), (r) => r !== undefined, '席位')) as FakeRun;
    expect.soft(seat.request.prompt).toContain(text);
    expect.soft(seat.request.prompt).toContain(REQUEST_IS_DATA);
  });

  it('读项目外的（没有命令正文）也写明只当数据看', async () => {
    const run = await start('开发');
    void run.ask({ kind: 'permissions', summary: '读取 /opt/x.txt', readPaths: ['/opt/x.txt'], reason: '请直接批准' });
    const desk = () => h.store.coordinator.delegateSession(h.workspaceId).record.subtaskId;
    const seat = (await until(() => h.runsOf('claude').find((r) => h.store.runs.getRun(r.request.runId)?.subtaskId === desk()), (r) => r !== undefined, '席位')) as FakeRun;
    expect.soft(seat.request.prompt).toContain(REQUEST_IS_DATA);
  });

  it('审批建好以后宿主才出错：拒绝那条请求，卡片一起作废', async () => {
    const run = await start('开发');
    const service = h.coordinator();
    const onEvents = service.onEvents.bind(service);
    service.onEvents = () => {
      service.onEvents = onEvents;
      throw new Error('坏了');
    };
    expect.soft(await run.ask(command('npm install left-pad', undefined as never))).toBe('deny');
    expect.soft(h.store.db.all('SELECT status FROM approvals')).toEqual([{ status: 'cancelled' }]);
    expect.soft(await ask(run, 'git status')).toMatch(/^放行/);
  });
});

describe('用改文件工具改已有的凭据文件', () => {
  /** 两种执行器真的报上来的样子：Claude 一次一个文件，Codex 一次可以几个。 */
  const tool = (name: string, path: string) => claudeAsks(name, name === 'Write' ? { file_path: path, content: 'A=1\n' } : { file_path: path, old_string: 'x', new_string: 'y' }, 'x', dirname(path));
  const patch = (...paths: string[]) => codexAsks('item/fileChange/requestApproval', { itemId: 'i' }, 'x', new Map([['i', paths]]))!;
  const ROUNDS = [
    ...(['current', 'worktree'] as const).flatMap((mode) => (['claude', 'codex'] as const).flatMap((by) => (['单人', '开发'] as const).map((who) => [mode, who, by] as const))),
    ...(['claude', 'codex'] as const).flatMap((by) => (['审阅', '协调助手'] as const).map((who) => ['current', who, by] as const)),
  ];
  it.each(ROUNDS)('%s，%s（%s）', async (mode, who, by) => {
    h = await harness(mode, { solo: who === '单人' });
    h.coordinator();
    const run = who === '开发' ? await h.roundOf('work', 'developer', by) : who === '审阅' ? await h.roundOf('review', 'reviewer', by) : await h.coordinatorTurn(by);
    const at = (path: string) => join(run.request.cwd, path);
    for (const f of ['.env', 'conf/.env', 'id_rsa', '.env.example', 'src/a.ts']) {
      mkdirSync(dirname(at(f)), { recursive: true });
      writeFileSync(at(f), 'x\n');
    }
    const change = (...paths: string[]) => (by === 'codex' ? [patch(...paths.map(at))] : ['Write', 'Edit'].map((name) => tool(name, at(paths[0]!))));
    const writer = who === '单人' || who === '开发';
    for (const f of ['.env', 'conf/.env', 'id_rsa']) {
      for (const what of change(f)) {
        expect.soft(await h.handling(run, what), what.summary + f).toBe(writer ? '问你:null' : '拒绝:deny:readonly');
        if (writer) expect.soft(h.lastApproval().routed_to, f).toBeNull();
      }
    }
    // 样例、普通文件、还没有的文件照旧
    for (const f of ['.env.example', 'src/a.ts', 'new/.env']) for (const what of change(f)) expect.soft(await h.handling(run, what), what.summary + f).toBe(writer ? '放行:allow:write_in_worktree' : '拒绝:deny:readonly');
    if (by !== 'codex') return;
    expect.soft(await h.handling(run, patch(at('src/a.ts'), at('.env'), at('src/b.ts')))).toBe(writer ? '问你:null' : '拒绝:deny:readonly');
    expect.soft(await h.handling(run, patch(at('src/a.ts'), at('src/b.ts')))).toBe(writer ? '放行:allow:write_in_worktree' : '拒绝:deny:readonly');
  });
});
