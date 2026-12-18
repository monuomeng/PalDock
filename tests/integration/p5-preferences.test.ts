/**
 * P5-04 偏好（离线）：专业助手、审阅那一轮只拿项目规矩；没有时任务包逐字不变。
 * 协调助手那一层的注入见 p3-coordinator.test.ts「偏好那一层」。
 */
import { memberPreferenceBlock, planNodePrompt } from '@paldock/application';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let store: Store;
beforeEach(async () => {
  store = await openStore(':memory:');
});
afterEach(() => store.close());

const node = { title: '实现', goal: '加记住我', paths: ['src/login.ts'] };

describe('专业助手、审阅那一轮的偏好（P5-04）', () => {
  it('只有项目规矩：这个项目的和长期的；别的种类、别的项目、会话级都没有', () => {
    const a = store.tasks.ensureWorkspace('a', 'D:/a').id;
    const b = store.tasks.ensureWorkspace('b', 'D:/b').id;
    const add = (over: Parameters<Store['preferences']['create']>[0]) => store.preferences.create(over);
    add({ scope: 'project', workspaceId: a, kind: 'project_rule', text: '提交说明写中文', status: 'active', source: 'own_words' });
    add({ scope: 'long', kind: 'project_rule', text: '改完先跑测试', status: 'active', source: 'own_words' });
    add({ scope: 'project', workspaceId: b, kind: 'project_rule', text: 'B 的规矩', status: 'active', source: 'own_words' });
    add({ scope: 'project', workspaceId: a, kind: 'style', text: '汇报简短', status: 'active', source: 'own_words' });
    add({ scope: 'long', kind: 'personal', text: '周三下午看病', status: 'active', source: 'own_words' });
    add({ scope: 'session', sessionId: 's1', workspaceId: a, kind: 'project_rule', text: '这次先不跑测试', status: 'active', source: 'own_words' });
    add({ scope: 'project', workspaceId: a, kind: 'project_rule', text: '还没确认的', status: 'candidate', source: 'inferred' });

    const block = memberPreferenceBlock(store, a)!;
    expect(block.split('\n').slice(1)).toEqual(['- [项目] 提交说明写中文', '- [长期] 改完先跑测试']);
    const prompt = planNodePrompt({ goal: '记住我' }, node, [], undefined, undefined, block);
    expect(prompt).toContain(`加记住我\n\n${block}\n\n相关路径`);
  });

  it('没有项目规矩：不出这一块，任务包和没有这个功能时逐字相同', () => {
    const a = store.tasks.ensureWorkspace('a', 'D:/a').id;
    store.preferences.create({ scope: 'long', kind: 'style', text: '汇报简短', status: 'active', source: 'own_words' });
    expect(memberPreferenceBlock(store, a)).toBeUndefined();
    expect(planNodePrompt({ goal: '记住我' }, node, [], undefined, undefined, memberPreferenceBlock(store, a))).toBe(planNodePrompt({ goal: '记住我' }, node, []));
  });
});
