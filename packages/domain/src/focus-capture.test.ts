import { describe, expect, it } from 'vitest';
import { captureFocus, focusEndReceipt, focusSetReceipt, splitExcept, untilText } from './focus-capture.js';
import { capturePreference } from './preference-capture.js';

/** 本机时刻（测试跑在什么时区都行：只比本机钟点）。 */
const at = (h: number, m = 0) => new Date(2026, 11, 17, h, m);

describe('说一句话改免打扰（P5 第四片包 3）', () => {
  it('时长：接下来 / 这 / 半小时 / 一个半小时 / 分钟；完全静音的几种说法；句尾标点和语气词去掉', () => {
    const now = at(10);
    const set = (text: string) => captureFocus(text, now);
    expect(set('接下来两小时别打扰')).toMatchObject({ kind: 'set', mode: 'exceptions', minutes: 120, exceptName: null });
    expect(set('这一个小时别打扰我。')).toMatchObject({ minutes: 60 });
    expect(set('半小时别打扰我了')).toMatchObject({ minutes: 30 });
    expect(set('接下来一个半小时不要打扰')).toMatchObject({ minutes: 90 });
    expect(set('接下来 45 分钟别打扰！')).toMatchObject({ minutes: 45 });
    expect(set('两小时什么都别弹吧')).toMatchObject({ mode: 'silent', minutes: 120 });
    expect(set('接下来三个钟头完全静音')).toMatchObject({ mode: 'silent', minutes: 180 });
    expect(set('半个半小时别打扰')).toBeNull();
  });

  it('到某个时刻：整段都是时间才认；分不清上下午、已经过了、超过 24 小时都回一句不改', () => {
    const now = at(10);
    expect(captureFocus('到下午三点别打扰', now)).toMatchObject({ kind: 'set', minutes: 300 });
    expect(captureFocus('到15:30为止别打扰', now)).toMatchObject({ minutes: 330 });
    expect(captureFocus('到三点别打扰', now)).toEqual({ kind: 'unclear', receipt: '「三点」我分不清是 03:00 还是 15:00，免打扰没改。说「到下午三点别打扰」或「到 15:00 别打扰」。' });
    expect(captureFocus('到上午九点别打扰', now)).toMatchObject({ kind: 'unclear', receipt: expect.stringContaining('今天已经过了') });
    expect(captureFocus('到三点左右别打扰', now)).toMatchObject({ kind: 'unclear', receipt: expect.stringContaining('认不准是哪个时刻') });
    expect(captureFocus('接下来二十五小时别打扰', now)).toMatchObject({ kind: 'unclear', receipt: expect.stringContaining('最长 24 小时') });
    expect(captureFocus('到明天上午九点别打扰', now)).toMatchObject({ kind: 'set', minutes: 23 * 60 });
    // 秒数不齐时向上取整分钟，到点那一分钟不提前结束
    expect(captureFocus('到下午三点别打扰', new Date(2026, 11, 17, 10, 0, 20))).toMatchObject({ minutes: 300 });
    // 「到明天」这种只有日子没有钟点的不认
    expect(captureFocus('到明天别打扰', now)).toBeNull();
  });

  it('点名例外：两种说法；全角的名字、完全静音又点名的不认；结束的几种说法', () => {
    const now = at(10);
    expect(captureFocus('到下午三点别打扰，商城后台出事除外', now)).toMatchObject({ kind: 'set', exceptName: '商城后台' });
    expect(captureFocus('接下来两小时别打扰，除了商城后台以外', now)).toMatchObject({ exceptName: '商城后台' });
    expect(captureFocus('接下来三小时别打扰我，商城后台出问题除外', now)).toMatchObject({ kind: 'set', minutes: 180, exceptName: '商城后台' });
    for (const tail of ['除了商城后台出问题以外', '除了商城后台出问题', '除了商城后台上线出问题之外', '除了商城后台卡住了以外']) expect(captureFocus(`接下来三小时别打扰我，${tail}`, now), tail).toMatchObject({ exceptName: '商城后台' });
    // 名字里别的字不动，照原样去对项目（对不上的交协调助手）
    expect(captureFocus('接下来三小时别打扰我，商城后台那边出问题除外', now)).toMatchObject({ exceptName: '商城后台那边' });
    // README 一日验收的原话（监督 12-23）
    expect(captureFocus('两小时别打扰我，R 上线出问题除外', now)).toMatchObject({ kind: 'set', minutes: 120, exceptName: 'R' });
    expect(captureFocus('两小时别打扰我，商城后台上线出问题除外', now)).toMatchObject({ exceptName: '商城后台' });
    expect(captureFocus('接下来两小时别打扰，ｓｈｏｐ除外', now)).toBeNull();
    expect(captureFocus('接下来两小时完全静音，商城后台除外', now)).toBeNull();
    expect(splitExcept('上午别打扰')).toBeNull();
    for (const text of ['现在可以打扰我', '可以打扰我了', '结束免打扰', '关掉免打扰。']) expect(captureFocus(text, now)).toEqual({ kind: 'end' });
  });

  it('不认：一句话带别的事、零宽或双向控制字符、问话、不是这些句式的', () => {
    const now = at(10);
    for (const text of ['接下来两小时别打扰，我在写周报', '接下来两\u200b小时别打扰', '接下来两小时别打扰\u202e', '接下来两小时别打扰吗？', '两小时后别打扰我', '以后上午别打扰', '别打扰我']) {
      expect(captureFocus(text, now), text).toBeNull();
    }
  });

  it('回执：安静工作、点名例外、完全静音、一个例外都没有；到第二天写「明天」；结束的三种', () => {
    const now = at(23);
    const until = at(23, 30).toISOString();
    expect(untilText(new Date(2026, 11, 18, 1, 0), now)).toBe('到明天 01:00');
    expect(focusSetReceipt({ mode: 'exceptions', until, exceptions: [{ kind: 'all', label: '所有项目' }] }, now)).toMatch(/^好，到 23:30 别打扰：要你决定的事、结果和到点的提醒先不弹，所有项目卡住了、或者盯着的事要叫你，照样叫你。/);
    expect(focusSetReceipt({ mode: 'exceptions', until, exceptions: [{ kind: 'workspace', label: '项目「A」' }, { kind: 'task', label: '任务「修登录」' }] }, now)).toMatch(/^好，到 23:30 别打扰：只有「A」、任务「修登录」卡住了、或者盯着它的事要叫你，才叫你，别的项目先不叫你；/);
    expect(focusSetReceipt({ mode: 'silent', until, exceptions: [] }, now)).toMatch(/^好，到 23:30 完全静音：什么都不叫你/);
    expect(focusSetReceipt({ mode: 'exceptions', until, exceptions: [] }, now)).toMatch(/^好，到 23:30 别打扰：什么都不叫你/);
    expect(focusEndReceipt(false, null, [])).toBe('现在没有免打扰，不用结束。');
    expect(focusEndReceipt(true, '免打扰 10:00–10:30 结束。', [])).toBe('免打扰 10:00–10:30 结束。');
    expect(focusEndReceipt(true, null, ['按你的规则 09:00–12:00 安静工作'])).toBe('手动的免打扰结束了，按你的规则 09:00–12:00 安静工作还在管。');
    // 把规则时段这次先关掉了的：点名、说只是这一次；有摘要的接在摘要后面（监督审 29ac31e M2）
    expect(focusEndReceipt(true, null, [], { texts: ['上午别打扰'], far: 0 })).toBe('按你的规则「上午别打扰」，这次先关掉了，下一个时段照常。');
    expect(focusEndReceipt(true, '你关掉了免打扰。\n完成 1 件：修登录', [], { texts: ['上午别打扰', '工作日中午别打扰'], far: 0 })).toBe('你关掉了免打扰。\n完成 1 件：修登录\n按你的规则「上午别打扰」、「工作日中午别打扰」，这次先关掉了，下一个时段照常。');
  });

  it('规则加例外（偏好那边认）：长期的、安静工作的才带；完全静音的、项目对话里的不认', () => {
    const now = at(10);
    expect(capturePreference('以后上午别打扰，商城后台除外', now, 'personal')).toMatchObject({ topic: 'notify.quiet', scope: 'long', exceptName: '商城后台', rule: { from: '09:00', to: '12:00', tier: 'quiet' } });
    expect(capturePreference('以后上午别打扰，除了商城后台', now, 'dm')).toMatchObject({ exceptName: '商城后台' });
    expect(capturePreference('以后上午完全静音，商城后台除外', now, 'personal')).toBeNull();
    expect(capturePreference('以后上午别打扰，商城后台除外', now, 'project')).toBeNull();
    expect(capturePreference('以后上午别打扰', now, 'personal')).not.toHaveProperty('exceptName');
  });
});
