import type { NoticeRecord } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { coordinatorReplyCard, noticeCard } from './cards.js';

describe('渠道卡片按纯文本发（2026-11-27 实测 Q18）', () => {
  it('协调助手写的粗体和行内代码去掉记号，不原样显示 **、`', () => {
    expect(coordinatorReplyCard('函数名用 **`slugify`** 还是 **`toSlug`**？').lines).toEqual(['函数名用 slugify 还是 toSlug？']);
    const question = { id: 18, kind: 'question', body: '函数名用 **`slugify`** 还是 **`toSlug`**？' } as NoticeRecord;
    expect(noticeCard(question).lines[0]).toBe('函数名用 slugify 还是 toSlug？');
  });
});
