import { describe, expect, it } from 'vitest';
import { parseDayEnd } from './day-end.js';

describe('「今天先到这」（P5-10 第二包）：整句白名单', () => {
  it('认这几句（句尾可带吧、句号、叹号）', () => {
    for (const yes of ['今天先到这', '今天先到这里', '今天先到这儿吧', '今天就到这', '今天就到这里吧。', '先到这', '先到这里吧', '我下班了', '下班了', '下班了！', '收工了', '  今天先到这  ']) expect(parseDayEnd(yes), yes).toBe(true);
  });

  it('多一个字、问句、说别人、换行、零宽都不认', () => {
    for (const no of ['今天先到这里看看', '先到这吗', '先到这？', '我下班了吗', '他下班了', '今天先到这，明天继续写文档', '先到这一步', '今天\n先到这', '今天先\u200b到这', '下班了提醒我关灯', '']) expect(parseDayEnd(no), no).toBe(false);
  });
});
