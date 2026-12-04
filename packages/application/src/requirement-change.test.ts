import { describe, expect, it } from 'vitest';
import { appendChange, MAX_CHANGE_WORDS, MAX_REQUIREMENT } from './requirement-change.js';

describe('新一版要求的内容（AU-10）', () => {
  it('不超上限时原样接在上一版后面', () => {
    expect(appendChange({ body: '原话', version: 1 }, '改的要求：只要华东')).toBe('原话\n\n改的要求：只要华东');
  });

  it('超了截上一版的中段，头尾留着、写明全文见上一版；这次的原话完整保留', () => {
    const previous = `开头${'中'.repeat(MAX_REQUIREMENT)}结尾`;
    const addition = `改的要求：${'新'.repeat(MAX_CHANGE_WORDS)}`;
    const body = appendChange({ body: previous, version: 3 }, addition);
    expect(body.length).toBeLessThanOrEqual(MAX_REQUIREMENT);
    expect(body.endsWith(addition)).toBe(true);
    expect(body.startsWith('开头')).toBe(true);
    expect(body).toContain('结尾\n\n改的要求');
    expect(body).toContain('（中间省略，全文见 v3）');
  });
});
