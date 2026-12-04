import { describe, expect, it } from 'vitest';
import { textHead, utf8Bytes } from './text-head.js';

describe('textHead', () => {
  it('没超就原样；超了行数取前几行；一行很长时按字节截，不截断中文字符', () => {
    expect(textHead('a\nb', 5, 100)).toEqual({ text: 'a\nb', lines: 2, clipped: false });
    expect(textHead('1\n2\n3\n4', 2, 100)).toEqual({ text: '1\n2', lines: 2, clipped: true });
    const cut = textHead('中'.repeat(10), 10, 7);
    expect(cut).toEqual({ text: '中中', lines: 1, clipped: true });
    expect(utf8Bytes(cut.text)).toBeLessThanOrEqual(7);
  });
});
