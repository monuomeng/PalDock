/** P4-20：下游拿到「上游改了哪些文件」，取自交付的改动统计。 */
import { statFiles } from '@paldock/application';
import { describe, expect, it } from 'vitest';

describe('同一份代码（P4-20）', () => {
  it('上游改了哪些文件：长路径不截断，重命名取新路径，汇总行不算', () => {
    const stat = [
      ' a/very/long/directory/name/that/goes/on/and/on/forever/file-with-a-long-name.ts | 1 +',
      ' src/{old.ts => new.ts} | 2 +-',
      ' a.ts => b.ts | 0',
      ' assets/logo.png | Bin 0 -> 12 bytes',
      ' 4 files changed, 2 insertions(+), 1 deletion(-)',
    ].join('\n');
    expect(statFiles(stat)).toEqual([
      'a/very/long/directory/name/that/goes/on/and/on/forever/file-with-a-long-name.ts',
      'src/new.ts',
      'b.ts',
      'assets/logo.png',
    ]);
    expect(statFiles(null)).toEqual([]);
  });
});
