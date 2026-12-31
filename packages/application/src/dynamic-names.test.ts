import { describe, expect, it } from 'vitest';
import { dynamicNames, isComputed } from './dynamic-names.js';

/** npm run 后面那个算出来的脚本名可能是哪几个；看不出是 ['*']。 */
const names = (command: string): string[] => {
  const found = dynamicNames(command)!;
  const word = /npm run ["']?(\S*zz\d+computed\w*)/.exec(found.command)?.[1] ?? '';
  expect(isComputed(word), found.command).toBe(true);
  return found.expand(word);
};

describe('算出来的脚本名', () => {
  it.each<[string, string[]]>([
    ['X=test; npm run $X', ['test']], ['X="test"\nnpm run $X', ['test']], ['X=test && npm run ${X}', ['test']], ['(X=test; npm run $X)', ['test']], ['X=test # 只跑测试\nnpm run $X', ['test']], ['export X=test; npm run a:$X', ['a:test']],
    ["$s = 'test' ; npm run $s", ['test']], ["$s='test'; npm run $S", ['test']], ["& { $s='test' }; npm run $s", ['test']], ['for s in ok test; do npm run $s; done', ['ok', 'test']], ["foreach ($s in 'ok','test') { npm run $s }", ['ok', 'test']], ['if x; then X=ok; else X=test; fi; npm run $X', ['ok', 'test']],
  ])('写明了的就是那几个：%j', (command, expected) => expect(names(command)).toEqual(expected));

  it.each([
    // 后面还接着东西
    "$s = 're' + 'l'; npm run $s", "X='re'l; npm run $X", 'X=re"l"; npm run $X', "$s='REL'.ToLower(); npm run $s", "$s='a' -replace 'a','b'; npm run $s", "$s = 're' `\n + 'l'; npm run $s",
    // 接在原来的值后面、改其中一个
    'X=re; X+=l; npm run $X', "$s='re'; $s += 'l'; npm run $s", 'X[0]=rel; X=ok; npm run $X', '${s} = $t; $s = "ok"; npm run $s', "$s='ok'; ${s} = 're' + 'l'; npm run $s", "$s='ok'; $S = $t; npm run $s", '$s   =   $t; $s="ok"; npm run $s',
    // 写在命令前面的：这一句里的 $X 还是旧值
    'X=ok npm run $X', 'X=ok; X=ok2 npm run $X', 'env X=ok npm run $X',
    'X=ok; unset X; npm run $X', 'X=ok; read X; npm run $X', "$s='ok'; Set-Variable s rel; npm run $s", 'npm run $X', 'X=$(cat a); npm run $X',
  ])('还会变的不算知道：%j', (command) => expect(names(command)).toEqual(['*']));

  it('命令里本来就写着占位那样的词，不出错', () => {
    expect(dynamicNames('npm run zz9computed $X')!.expand('zz9computed')).toEqual(['*']);
  });
});
