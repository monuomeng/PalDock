import type { NoticeRecord, TaskDetail } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { coordinatorReplyCard, helpCard, noticeCard, taskHistoryCard } from './cards.js';

describe('渠道卡片按纯文本发（2026-11-27 实测 Q18）', () => {
  it('协调助手写的粗体和行内代码去掉记号，不原样显示 **、`', () => {
    expect(coordinatorReplyCard('函数名用 **`slugify`** 还是 **`toSlug`**？').lines).toEqual(['函数名用 slugify 还是 toSlug？']);
    const question = { id: 18, kind: 'question', body: '函数名用 **`slugify`** 还是 **`toSlug`**？' } as NoticeRecord;
    expect(noticeCard(question).lines[0]).toBe('函数名用 slugify 还是 toSlug？');
  });
});

describe('/help 写现在的行为（0.4.0 挡发布 #2）', () => {
  it('单聊：普通消息交给协调助手（没设默认项目时在个人空间），不再说新建任务、先让你确认', () => {
    const text = helpCard(false).lines.join('\n');
    expect(text).toContain('直接发一句话：当前任务待命中时就是它的下一步指令；否则交给协调助手');
    expect(text).toContain('个人空间');
    expect(text).not.toContain('先让你确认');
  });
  it('群里：@我 的话交给默认项目的协调助手，没设默认项目时先 /use', () => {
    const text = helpCard(true).lines.join('\n');
    expect(text).toContain('@我 说一句话：交给默认项目的协调助手');
    expect(text).toContain('/use');
    expect(text).not.toContain('先让你确认');
  });
  it('任务卡片：结束了、不能接续的任务，回复的话交给协调助手，不再说新建任务、先让你确认', () => {
    const detail = { task: { id: 't1', title: '旧任务', goal: '旧任务', status: 'cancelled', continuedFromTaskId: null }, subtask: null, workspace: { name: 'A' }, runs: [], actions: {} } as unknown as TaskDetail;
    const last = taskHistoryCard(detail, new Date()).lines.at(-1);
    expect(last).toBe('任务已结束。回复一句话会交给协调助手。');
  });
});
