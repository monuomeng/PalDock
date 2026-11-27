import { describe, expect, it } from 'vitest';
import { plainFromMarkdown, richSegments } from './markdown.js';

describe('协调助手文字里的 Markdown', () => {
  it('粗体包行内代码（实测 Q18：函数名用 **`slugify`** 还是 **`toSlug`**？）：纯文本去掉记号，富文本拆成代码片段', () => {
    const text = '函数名用 **`slugify`** 还是 **`toSlug`**？（Q18）';
    expect(plainFromMarkdown(text)).toBe('函数名用 slugify 还是 toSlug？（Q18）');
    expect(richSegments(text)).toEqual([
      { kind: 'text', text: '函数名用 ' },
      { kind: 'code', text: 'slugify', strongCode: true },
      { kind: 'text', text: ' 还是 ' },
      { kind: 'code', text: 'toSlug', strongCode: true },
      { kind: 'text', text: '？（Q18）' },
    ]);
  });

  it('普通粗体、行内代码各自识别；命令里的星号、没配对的记号原样保留', () => {
    expect(plainFromMarkdown('**注意**：运行 `rm *.tmp` 前先看一眼')).toBe('注意：运行 rm *.tmp 前先看一眼');
    expect(plainFromMarkdown('2 * 3 = 6，**没闭合')).toBe('2 * 3 = 6，**没闭合');
    expect(plainFromMarkdown('没有记号的话')).toBe('没有记号的话');
  });
});
