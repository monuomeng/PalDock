/**
 * P5-10 一日验收的准备：在你给的目录下建三个本地 git 仓库，名字和 README 一日验收一样（R 待上线、I 迭代中、E 有异常）。
 * 只在 --dir 下面建东西：目录不存在就建，存在就必须是空的；不碰 PalDock 的数据目录，不连网，不装东西。
 *
 *   node scripts/p5/day-setup.mjs --dir <目录>               建 R、I、E
 *   node scripts/p5/day-setup.mjs --dir <目录> --flip fail    让 R 的检查失败（下一次跑检查时生效）
 *   node scripts/p5/day-setup.mjs --dir <目录> --flip pass    让 R 的检查恢复
 *
 * R 的检查命令是 `node check.mjs`：读 <目录>/R-check-state.txt（仓库外面，绝对路径写进 check.mjs），是 fail 就退出码 1，否则 0。
 * 放在仓库外面：任务在独立副本里跑时也读得到同一个开关，切换也不会在 R 里留下没提交的改动。
 * E 停在一次没解决的合并冲突上（git status 里看得到 both modified），当「上周集成冲突未解决」。
 *
 * 调 git 时和你机器上的 git 设置隔开：去掉所有 GIT_ 开头的环境变量（GIT_DIR、GIT_WORK_TREE 这些会把提交写到别的仓库），
 * 不读系统和全局配置（GIT_CONFIG_NOSYSTEM、GIT_CONFIG_GLOBAL 指向一个空文件，要 git 2.32 以上），钩子目录指向一个空目录，
 * 所以你全局配的钩子、模板、签名都不会跑。中途失败时说清已经建了什么，删掉整个目录就能重来。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const dirArg = option('--dir');
if (!dirArg) {
  console.error('用法：node scripts/p5/day-setup.mjs --dir <目录> [--flip fail|pass]');
  process.exit(2);
}
const root = resolve(dirArg);
const flip = option('--flip');

/** 隔开用的空配置文件和空钩子目录（在系统临时目录里，跑完删掉）。 */
const quiet = mkdtempSync(join(tmpdir(), 'pd-day-setup-'));
const emptyConfig = join(quiet, 'gitconfig');
const emptyHooks = join(quiet, 'hooks');
writeFileSync(emptyConfig, '', 'utf8');
mkdirSync(emptyHooks);
process.on('exit', () => rmSync(quiet, { recursive: true, force: true }));
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')));
Object.assign(gitEnv, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig, GIT_TERMINAL_PROMPT: '0' });

/** 提交人写死成假的，不用你机器上的 git 身份；不跑任何钩子。 */
const git = (cwd, ...rest) =>
  execFileSync('git', ['-c', 'user.name=PalDock 验收', '-c', 'user.email=day@example.invalid', '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${emptyHooks}`, '-C', cwd, ...rest], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: gitEnv,
  });
const write = (dir, file, text) => writeFileSync(join(dir, file), text, 'utf8');

if (flip) {
  if (flip !== 'fail' && flip !== 'pass') {
    console.error('--flip 只收 fail 或 pass');
    process.exit(2);
  }
  const state = join(root, 'R-check-state.txt');
  if (!existsSync(state)) {
    console.error(`没找到 ${state}：先不带 --flip 跑一次建仓库`);
    process.exit(1);
  }
  writeFileSync(state, `${flip}\n`, 'utf8');
  console.log(`R 的检查下一次会${flip === 'fail' ? '失败（退出码 1）' : '通过（退出码 0）'}。`);
  process.exit(0);
}

if (existsSync(root) && readdirSync(root).length > 0) {
  console.error(`${root} 不是空目录，不往里建（怕碰到别的东西）。换一个空目录或新目录；上次跑到一半留下的，删掉这个目录再跑。`);
  process.exit(1);
}
mkdirSync(root, { recursive: true });

/** 中途失败：说清已经建了什么，删掉整个目录就能重来。 */
function failed(error) {
  const left = existsSync(root) ? readdirSync(root) : [];
  const detail = String(error?.stderr || error?.message || error).trim();
  console.error(`建到一半失败了：${detail}`);
  console.error(left.length ? `${root} 里已经有：${left.join('、')}。删掉整个 ${root} 再跑一次就能重来。` : `${root} 里还什么都没有。`);
  process.exit(1);
}

function repo(name, files) {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  for (const [file, text] of Object.entries(files)) write(dir, file, text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', '初始');
  return dir;
}

let conflicted = false;
try {
  // R：周五上线，有一条关键测试
  const stateFile = join(root, 'R-check-state.txt');
  writeFileSync(stateFile, 'pass\n', 'utf8');
  const checkScript = `import { readFileSync } from 'node:fs';
const state = readFileSync(${JSON.stringify(stateFile)}, 'utf8').trim();
if (state === 'fail') {
  console.error('关键测试：结算金额对不上（验收用的假失败）');
  process.exit(1);
}
console.log('关键测试：通过');
`;
  repo('R', {
    'README.md': '# R\n\n待上线的项目，周五上线。关键测试：`node check.mjs`。\n',
    'check.mjs': checkScript,
  });

  // I：迭代中，几条普通进度
  repo('I', { 'README.md': '# I\n\n迭代中的项目。\n', 'notes.md': '- 第一版页面\n' });

  // E：上周集成冲突没解决
  const e = repo('E', { 'README.md': '# E\n\n有异常的项目：上周集成冲突没解决。\n', 'config.txt': 'port=8080\n' });
  git(e, 'checkout', '-q', '-b', 'feature');
  write(e, 'config.txt', 'port=9090\n');
  git(e, 'commit', '-q', '-am', '改端口 9090');
  git(e, 'checkout', '-q', 'main');
  write(e, 'config.txt', 'port=7070\n');
  git(e, 'commit', '-q', '-am', '改端口 7070');
  try {
    git(e, 'merge', '-q', 'feature');
  } catch {
    // 冲突是故意的：停在合并到一半
  }
  conflicted = git(e, 'status', '--porcelain').includes('UU config.txt');
} catch (error) {
  failed(error);
}

console.log(`建好了，在 ${root}：`);
console.log(`- R：${join(root, 'R')}，检查命令 node check.mjs（现在会通过；--flip fail 让它失败）`);
console.log(`- I：${join(root, 'I')}`);
console.log(`- E：${join(root, 'E')}，${conflicted ? '停在一次没解决的合并冲突上（config.txt）' : '没造出冲突，请告诉我'}`);
console.log('在 PalDock 里把这三个目录各添加成一个项目，名字分别叫 R、I、E。');
// README 那句「提醒我周四复诊，提前一天」：说的那天要在两天以后（提前一天的 09:00 还没到），照今天算出该说星期几
const WEEK = '日一二三四五六';
const said = new Date();
said.setDate(said.getDate() + 2);
console.log(`今天说提前量那句时用「周${WEEK[said.getDay()]}」：提醒我周${WEEK[said.getDay()]}复诊，提前一天（${said.getMonth() + 1} 月 ${said.getDate()} 日，提醒在前一天 09:00）。`);
if (!conflicted) process.exitCode = 1;
