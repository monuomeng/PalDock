import { MEMORY_BACKGROUND_TITLE, MEMORY_LAYER_TITLE, MEMORY_LAYER_TITLE_OLD } from '@paldock/domain';
import { describe, expect, it } from 'vitest';
// @ts-expect-error 脚本是 .mjs，没有类型
import { promptFacts } from '../../scripts/memory/p5-14-readonly.mjs';

// 整库核对见 tests/integration/p5-memory-background.test.ts；这里只看「有没有那一层」怎么认。
describe('P5-14 只读核对脚本认记忆层标题', () => {
  it('0.5.0-p5.8 及以前的记忆层标题也认得：读到旧记录不漏数（监督审 c5d4f5b 第 4 条）', () => {
    const titles = [MEMORY_LAYER_TITLE, MEMORY_LAYER_TITLE_OLD];
    expect(promptFacts(`前面\n\n${MEMORY_LAYER_TITLE_OLD}\n- mem_00000000-0000-4000-8000-0000000000a1 一条`, titles, '')).toEqual({ hasTitle: true, memIds: ['mem_00000000-0000-4000-8000-0000000000a1'] });
    expect(promptFacts(`前面\n\n${MEMORY_LAYER_TITLE}\n- mem_00000000-0000-4000-8000-0000000000b2 一条`, titles, '')).toEqual({ hasTitle: true, memIds: ['mem_00000000-0000-4000-8000-0000000000b2'] });
    expect(promptFacts('没有那一层', titles, '')).toEqual({ hasTitle: false, memIds: [] });
  });

  it('项目背景那一段只认它自己的标题', () => {
    expect(promptFacts(`${MEMORY_BACKGROUND_TITLE}\n- 一条`, [MEMORY_BACKGROUND_TITLE], '')).toEqual({ hasTitle: true, memIds: [] });
    expect(promptFacts(`${MEMORY_LAYER_TITLE_OLD}\n- 一条`, [MEMORY_BACKGROUND_TITLE], '')).toEqual({ hasTitle: false, memIds: [] });
  });
});
