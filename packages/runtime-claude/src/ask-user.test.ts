import { describe, expect, it } from 'vitest';
import { questionResponse, questionsOf } from './ask-user.js';

describe('AskUserQuestion（2026-11-27 实测：原来被当成审批、问题内容也没取到）', () => {
  const input = {
    questions: [
      { question: '函数名用哪个？', header: '命名', options: [{ label: 'slugify', description: '和 lodash 一致' }, { label: 'toSlug' }], multiSelect: false },
      { bad: true },
    ],
  };

  it('取出问题、标题、选项；认不出的项跳过', () => {
    expect(questionsOf(input)).toEqual([{ question: '函数名用哪个？', header: '命名', options: [{ label: 'slugify', description: '和 lodash 一致' }, { label: 'toSlug' }] }]);
  });

  it('答复按问题原文放进 answers：回编号换成选项文字，写文字原样交回；问不到时拒绝并请它按最稳妥的理解继续', () => {
    const qs = questionsOf(input);
    expect(questionResponse(input, qs, '1')).toEqual({ behavior: 'allow', updatedInput: { ...input, answers: { '函数名用哪个？': 'slugify' } } });
    expect(questionResponse(input, qs, '都行，你定')).toMatchObject({ updatedInput: { answers: { '函数名用哪个？': '都行，你定' } } });
    expect(questionResponse(input, qs, null)).toMatchObject({ behavior: 'deny' });
  });
});
