import { describe, expect, it } from 'vitest';
import { epochIso, errorKindOf, quotaUsedUp, RuntimeError, runtimeErrorKind } from './runtime-errors.js';

describe('执行器报错的类别', () => {
  it('按常见写法猜类别，猜不出是 other', () => {
    expect(runtimeErrorKind("You've hit your usage limit. Try again later.")).toBe('quota');
    expect(runtimeErrorKind('429 Too Many Requests')).toBe('quota');
    expect(runtimeErrorKind('Invalid API key · Please run /login')).toBe('auth');
    expect(runtimeErrorKind('401 Unauthorized')).toBe('auth');
    // 走代理时 403 常是地区或网关拦截，不说成要重新登录
    expect(runtimeErrorKind('unexpected status 403 Forbidden: unsupported_country_region_territory')).toBe('other');
    expect(runtimeErrorKind('stream disconnected before completion')).toBe('network');
    expect(runtimeErrorKind('connect ECONNREFUSED 127.0.0.1:443')).toBe('network');
    expect(runtimeErrorKind('model/list 超时（20000 ms）')).toBe('timeout');
    expect(runtimeErrorKind('stream timed out after 300s')).toBe('timeout');
    expect(runtimeErrorKind('connect ETIMEDOUT 104.18.0.1:443')).toBe('network');
    // 助手自己跑的命令超时不算执行器没回应
    expect(runtimeErrorKind('command timed out after 120000 ms: pnpm test')).toBe('other');
    expect(runtimeErrorKind('编译不过')).toBe('other');
    // 助手自己的话里提到登录、网络、超时，不算
    expect(runtimeErrorKind('登录页的测试没过，网络请求的 mock 超时处理也要改')).toBe('other');
  });

  it('适配器给了类别就用它的', () => {
    expect(errorKindOf(new RuntimeError('进程已退出（1）', 'exited'))).toBe('exited');
    expect(errorKindOf(new Error('request timed out'))).toBe('timeout');
    expect(errorKindOf('plain')).toBe('other');
  });

  // 写法取自 code.claude.com/docs/en/errors 和 openai/codex 的 error.rs；各版本、各套餐不一样，都认
  it.each([
    "You've hit your session limit · resets 3:45pm",
    "You've hit your weekly limit · resets Mon 12:00am",
    "You've hit your Opus limit · resets 3:45pm",
    "You've hit your org's monthly spend limit",
    'You’ve hit your usage limit. Try again in 2 hours 5 minutes.',
    'Claude AI usage limit reached|1760000000',
    '5-hour limit reached ∙ resets 5pm',
    'Credit balance is too low',
    "You're out of usage credits",
    'Your workspace is out of credits.',
    'Quota exceeded. Check your plan and billing details.',
    '额度用完了',
  ])('额度真的用完了：%s', (text) => {
    expect(quotaUsedUp(text)).toBe(true);
    expect(runtimeErrorKind(text)).toBe('quota');
  });

  it.each([
    'API Error: Server is temporarily limiting requests (not your usage limit)',
    '429 Too Many Requests',
    'Context limit reached · /compact or /clear to continue',
    "You've reached your context window limit",
    'Login reached its time limit',
    'Request too large (max 32MB)',
    "Claude's response exceeded the 32000 output token maximum",
    '登录页限制了输入长度',
  ])('不是额度用完：%s', (text) => expect(quotaUsedUp(text)).toBe(false));

  it('一时太频繁的仍归在「额度或频率」一类，不说成别的', () => {
    expect(runtimeErrorKind('API Error: Server is temporarily limiting requests (not your usage limit)')).toBe('quota');
  });

  it('时间戳按大小分秒和毫秒，不像时间的不要', () => {
    expect(epochIso(1_760_000_000)).toBe('2025-10-09T08:53:20.000Z');
    expect(epochIso(1_760_000_000_000)).toBe('2025-10-09T08:53:20.000Z');
    for (const bad of [0, 12, Number.NaN, '1760000000', null, undefined]) expect(epochIso(bad)).toBeUndefined();
  });
});
