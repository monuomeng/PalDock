import { describe, expect, it } from 'vitest';
import { searchStepOf } from './search-tools.js';
import { lookSteps } from './test-shape.js';

describe('在项目里搜索的命令', () => {
  it('认得的返回要看的位置', () => {
    const cases: [string, string[]][] = [
      ['grep -rn "foo" src', ['src']],
      ['grep -rnE "foo|bar$" src packages/a', ['src', 'packages/a']],
      [String.raw`grep -rn "a\|b" src`, ['src']],
      ["grep -rn --include='*.ts' --exclude-dir=node_modules 'x' .", ['.']],
      ['grep -rn --include=*.ts x src', ['src']],
      ['grep -A3 -B 2 -e foo a.ts', ['a.ts']],
      ['grep -i fail', []],
      ['rg foo', []],
      ['rg -n --hidden -g "!dist" -t ts "a b" src', ['src']],
      ['rg --files src', ['src']],
      ['git grep -n foo -- src', ['src']],
      ["find . -name '*.ts' -not -path './node_modules/*' -type f", ['.']],
      ['find src test -maxdepth 2 -type d', ['src', 'test']],
      ['tree -L 2 src', ['src']],
      ['du -sh .', ['.']],
      ['diff -u a.txt b.txt', ['a.txt', 'b.txt']],
      ['node --version', []],
    ];
    for (const [c, paths] of cases) expect(searchStepOf(c), c).toEqual(paths);
  });

  it('会跑别的程序、写文件、从文件读模式、展开不确定的都不认', () => {
    const list = [
      'rg --pre ./x.sh foo', 'rg --pre=./x foo', 'rg -f list.txt', 'rg -L foo', 'rg -z foo', 'rg --hostname-bin=./x foo', 'grep -f list.txt a', 'grep -R x .', 'grep --file=x a', 'git grep -O foo', 'git grep --open-files-in-pager=sh foo', 'git -c core.pager=x grep foo',
      'find . -exec rm {} +', 'find . -delete', 'find . -fprint out', 'find . -fls out', 'find . -ok x', 'find -L . -name x', 'tree -o out', 'diff --output=x a b', 'file -f list', 'file -m /etc/hosts a', 'file -bm x a', 'file -C -m a', 'file -z a', 'du -L .', 'du -X list .', 'tree -l', 'tree -R -H x', 'diff --from-file=x a', 'date -f list', 'rg --ignore-file x foo', 'rg --config x foo',
      'grep "$(rm x)" a', 'grep "`x`" a', 'grep "$HOME" a', 'grep x $HOME', 'grep x *', 'grep x a > b', 'grep x a; rm b', 'grep x a & rm b', "grep x 'a", 'grep -e', 'find . -name *.ts', 'grep', 'node -v x', 'node -e 1', 'sort a', 'xargs grep x', 'constructor x', 'grep x -- -a',
      'grep x a\nrm b',
    ];
    for (const c of list) expect(searchStepOf(c), c).toBeNull();
  });

  it('可以接在 cd、管道里', () => {
    expect(lookSteps('cd src && grep -rn foo . | head -20')?.map((s) => s.kind)).toEqual(['cd', 'search', 'readonly']);
    expect(lookSteps('find . -name "*.ts" | xargs rm')).toBeNull();
    expect(lookSteps('rg foo | sh')).toBeNull();
    for (const c of ['sed -n 1,20p a.ts', 'sed -n "5p" a.ts', "sed -n '1,20p' a.ts"]) expect(lookSteps(c)?.[0]?.kind, c).toBe('text');
    for (const c of ['sed -n 1,20w a.ts', 'sed -i 1,20p a.ts', 'sed 1e a.ts']) expect(lookSteps(c), c).toBeNull();
  });
});

it.each([
  ['grep a.txt -e x', ['a.txt']], ['grep a.txt b.txt -ne x', ['a.txt', 'b.txt']], ['grep a.txt --regexp=x', ['a.txt']], ['rg src -e x', ['src']], ['git grep a.txt -e x', ['a.txt']], ['grep x a.txt', ['a.txt']], ['rg x', []], ['grep "" a.txt', ['a.txt']],
])('要找的内容写在文件后面，文件照样算：%s', (text, paths) => {
  expect(searchStepOf(text)).toEqual(paths);
});
