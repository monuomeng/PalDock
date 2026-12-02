import { describe, expect, it } from 'vitest';
import { headline, isIndexPause, isResumeFailure, REASON, splitReason, withDetail } from './reason-text.js';

describe('给人看的原因（两层）', () => {
  it('第一句和细节用一个字符串存，能原样拆开；没有细节时就是第一句', () => {
    const reason = withDetail('没能整理出这一轮改了什么', '  git diff 失败：exit 128 ');
    expect(reason).toBe('没能整理出这一轮改了什么\n\n细节：git diff 失败：exit 128');
    expect(splitReason(reason)).toEqual({ text: '没能整理出这一轮改了什么', detail: 'git diff 失败：exit 128' });
    expect(withDetail('这一轮被中断了', '  ')).toBe('这一轮被中断了');
    expect(splitReason('你取消了')).toEqual({ text: '你取消了' });
    expect(headline(reason)).toBe('没能整理出这一轮改了什么');
  });

  it('执行器报错按类别写第一句，用执行器的名字，原文放细节', () => {
    expect(REASON.runFailed('codex', 'quota', 'You have hit your usage limit')).toBe('Codex 这一轮没做完：额度或调用频率到上限了\n\n细节：You have hit your usage limit');
    expect(REASON.runFailed('claude', 'other', 'boom')).toBe('Claude Code 这一轮没做完：它报错了\n\n细节：boom');
    expect(REASON.startFailed('claude', 'auth', '401')).toBe('没能启动 Claude Code：登录失效了，需要重新登录\n\n细节：401');
    expect(REASON.startFailed('codex', 'other', 'spawn EACCES')).toBe('没能启动 Codex\n\n细节：spawn EACCES');
    expect(REASON.disconnected('codex', true, 'Codex app-server 意外退出')).toBe('和 Codex 的连接断了，不确定这一轮做完没有\n\n细节：Codex app-server 意外退出');
    expect(REASON.disconnected('codex', false)).toBe('Codex 还没开始就断开了');
  });

  it('按文字判断的两处（续做失败、暂存区暂停）新旧写法都认', () => {
    expect(isResumeFailure(REASON.resumeFailed('codex', 'other', 'thread not found'))).toBe(true);
    expect(isResumeFailure('续做失败：thread not found')).toBe(true);
    expect(isResumeFailure(REASON.resumeBlocked('codex', REASON.detachedHead))).toBe(true);
    // 细节里碰巧有这几个字不算
    expect(isResumeFailure(withDetail('没能启动 Codex', '没能接着上次继续'))).toBe(false);
    expect(isResumeFailure(null)).toBe(false);
    expect(isIndexPause(REASON.indexChanged(['a.txt']))).toBe(true);
    expect(isIndexPause('这一轮里暂存区变了（a.txt），已暂停')).toBe(true);
    expect(isIndexPause(REASON.branchChanged('main', 'other'))).toBe(false);
  });
});
