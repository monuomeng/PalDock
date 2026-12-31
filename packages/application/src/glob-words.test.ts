import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { dirLink, fileLink, NO_FILE_LINKS } from '../../../tests/links.js';
import { expandGlobs, expandLooks, globsHit, strayOperand } from './glob-words.js';

let dir: string;
/** 项目外的目录，里面有一个普通文件 hosts。 */
let outside: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'paldock-glob-'));
  outside = mkdtempSync(join(tmpdir(), 'paldock-out-'));
  writeFileSync(join(outside, 'hosts'), 'x');
});
afterEach(() => [dir, outside].forEach((d) => rmSync(d, { recursive: true, force: true })));
const put = (f: string) => (mkdirSync(join(dir, f, '..'), { recursive: true }), writeFileSync(join(dir, f), 'x'));

it('匹配到的名字放回命令里要还是一个普通的词，有一个不合就整条不认', () => {
  put('ok/a.txt'), put('ok/数据-1_b@2.txt');
  expect(expandGlobs('cat ok/*.txt | head', dir)).toBe('cat ok/a.txt ok/数据-1_b@2.txt | head');
  const odd = ['#n.txt', 'x&y.txt', 'p;q.txt', '$H.txt', '`i`.txt', "it's.txt", '(p).txt', '-v', '~t.txt', '!b.txt', 'a b.txt', 'a,b.txt', ...(process.platform === 'win32' ? [] : ['a|b.txt', 'a>b.txt', 'q"r.txt', 'a\\b.txt', 's*.txt', 'n\nl.txt'])];
  odd.forEach((name, i) => {
    put(`odd${i}/a.txt`), put(`odd${i}/${name}`);
    expect(expandGlobs('cat *', join(dir, `odd${i}`)), name).toBeNull();
    if (!/^[-~]/.test(name)) expect(expandGlobs(`cat odd${i}/*`, dir), name).toBeNull();
  });
});

it('引号和通配符在同一个词里：整条不认；引号里的不展开', () => {
  put('sub/lina.txt');
  for (const c of ['cat sub/"lin"*', "cat sub/'li'n*", 'cat "sub/lin"*', 'cat sub/*".txt"']) expect(expandGlobs(c, dir), c).toBeNull();
  expect(expandGlobs('grep "a*" sub/lina.txt', dir)).toBe('grep "a*" sub/lina.txt');
});

it('工作树里共用的 node_modules 指到项目的主目录：给了那个目录就算项目里', () => {
  for (const f of ['main/node_modules/dep/index.js', 'tree/a.ts', 'other/x']) put(f);
  dirLink(join(dir, 'main/node_modules'), join(dir, 'tree/node_modules'));
  dirLink(join(dir, 'other'), join(dir, 'main/node_modules/linked'));
  const [tree, main] = [join(dir, 'tree'), join(dir, 'main')];
  expect(strayOperand('cat node_modules/dep/index.js', tree, tree, [tree, main])).toBe(false);
  expect(strayOperand('cat node_modules/dep/index.js', tree, tree)).toBe(true);
  expect(strayOperand('cat node_modules/linked/x', tree, tree, [tree, main])).toBe(true);
});

it('- 开头的文件名：不带目录的通配符展开以后会变成选项', () => {
  for (const f of ['d/-delete', 'd/a.txt', 'p/--pre=x.sh', 'p/a.txt']) put(f);
  for (const d of ['d', 'p']) {
    for (const c of ['cat *', 'rg x *', 'grep -n x *', 'find * -name y', 'wc -l ?*']) {
      expect(strayOperand(c, join(dir, d), dir), `${d} ${c}`).toBe(true);
      expect(strayOperand(`cd ${d} && ${c}`, dir, dir), `cd ${d} ${c}`).toBe(true);
      expect(expandGlobs(c, join(dir, d)), `${d} ${c}`).toBeNull();
    }
    for (const c of ['cat ./*', 'cat *.txt', `cat ../${d}/a.txt`]) expect(strayOperand(c, join(dir, d), dir), c).toBe(false);
  }
});

it('查看类命令里带通配符的那几段展开成文件，跟着 cd 走；选项里的和认得的不动', () => {
  for (const f of ['src/a.ts', 'src/b.ts', 'd/-delete', 'd/a.txt']) put(f);
  expect(expandLooks('grep -n x src/*.ts --include=*.ts | head', dir)).toBe('grep -n x src/a.ts src/b.ts --include=*.ts | head');
  expect(expandLooks('cd src && grep -n "a*" *.ts', dir)).toBe('cd src && grep -n "a*" a.ts b.ts');
  expect(expandLooks('cat src/*; rg x src/a*', dir)).toBe('cat src/* ; rg x src/a.ts');
  for (const c of ['rg x d/../d/*', 'cd d && rg x *', 'cd d && find * -name y', 'grep x src/*.md', 'grep x src/"a"*', 'grep x']) expect(expandLooks(c, dir), c).toBeNull();
});

it('点开头的：Bash 里不匹配，PowerShell 和不知道的算进去', () => {
  for (const f of ['.env', 'a.txt', '.d/x']) put(f);
  expect(expandGlobs('cat *', dir, { dots: false })).toBe('cat a.txt');
  expect(expandGlobs('cat .e*', dir, { dots: false })).toBe('cat .env');
  expect(expandGlobs('cat .d/*', dir, { dots: false })).toBe('cat .d/x');
  expect(expandGlobs('cat *', dir)?.split(' ').sort()).toEqual(['.d', '.env', 'a.txt', 'cat']);
});

it('在那里匹配不匹配得到东西；换了目录、说不准的都算会', () => {
  put('sub/a.txt');
  expect(globsHit('cat *.md', dir)).toBe(false);
  for (const c of ['cat sub/*', 'cd sub && cat *.md', 'cat "s"*', 'cat ../*']) expect(globsHit(c, dir), c).toBe(true);
});

it.skipIf(NO_FILE_LINKS)('写着项目里的路径、其实是指到外面的链接', () => {
  for (const f of ['sub/a.txt', 'node_modules/a.txt', 'src/b.ts', '.venv/bin/x']) put(f);
  for (const f of ['sub/notes', 'node_modules/dep', '.venv/bin/python']) fileLink(join(outside, 'hosts'), join(dir, f));
  dirLink(outside, join(dir, 'conf'));
  dirLink(join(dir, 'src'), join(dir, 'inner'));
  for (const c of ['cat sub/notes', 'cat sub/*', 'cat sub/no?es', 'cat sub/n[o]tes', 'cat sub/{a.txt,notes}', 'cat sub/"no"*', 'cat "sub/notes"', 'cat<sub/notes', 'cd sub && cat *', 'cd sub; cat notes', 'cat conf/hosts', 'ls conf', 'x --file=sub/notes', '<sub/notes cat', 'cat node_modules/dep', 'cat .venv/bin/*', 'X=sub/notes cat a', 'python3 x.py sub/notes']) expect(strayOperand(c, dir, dir), c).toBe(true);
  for (const c of ['cat sub/a.txt', 'cat sub/*.txt', 'cat inner/b.ts', 'cat node_modules/a.txt', '.venv/bin/python -V', 'cd src && ../.venv/bin/python b.ts', 'grep -rn x sub', 'echo notes', 'cat /etc/hosts', "awk '{print $1}' sub/a.txt", 'find sub -name "*"', "grep '[a-z]*' sub/a.txt", 'git status']) expect(strayOperand(c, dir, dir), c).toBe(false);
});

it('目录联接指到项目外（Windows 上不要权限就能建）', () => {
  put('a.txt');
  dirLink(outside, join(dir, 'junc'));
  for (const c of ['cat junc/hosts', 'cat junc/*', 'ls junc', 'grep -rn x junc', 'cd junc && cat hosts']) expect(strayOperand(c, dir, dir), c).toBe(true);
  expect(strayOperand('cat a.txt', dir, dir)).toBe(false);
});

it.skipIf(NO_FILE_LINKS)('链接指到项目外的照样展开成那个名字，由调用方按真实路径核对', () => {
  put('sub/a.txt');
  fileLink(join(outside, 'hosts'), join(dir, 'sub/notes'));
  expect(expandGlobs('cat sub/*', dir)).toBe('cat sub/a.txt sub/notes');
});
