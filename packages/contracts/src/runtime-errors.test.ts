import { describe, expect, it } from 'vitest';
import { errorKindOf, RuntimeError, runtimeErrorKind } from './runtime-errors.js';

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
});
