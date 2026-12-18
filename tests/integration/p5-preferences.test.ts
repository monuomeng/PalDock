/**
 * P5-04 偏好（离线）：专业助手、审阅那一轮只拿项目规矩；没有时任务包逐字不变。
 * 协调助手那一层的注入见 p3-coordinator.test.ts「偏好那一层」。
 */
import { memberPreferenceBlock, planNodePrompt } from '@paldock/application';
import { preferenceToolDefinitions, PROJECT_PREFERENCE_TOOLS } from '@paldock/contracts';
import { activeQuietRules, effectivePreferences } from '@paldock/domain';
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
    // 专业助手照着做；审阅只作参考，按验收依据判（监督 12-18 B2）
    expect(block.split('\n')[0]).toBe('用户给这个项目定的规矩（做的时候照着来）：');
    expect(memberPreferenceBlock(store, a, 'review')!.split('\n')).toEqual(['用户给这个项目定的规矩（只作参考，通不通过按验收依据判）：', ...block.split('\n').slice(1)]);
    expect(block).not.toContain('用户这一轮');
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

describe('偏好工具的定义（P5-04）', () => {
  it('项目主对话那一轮多出的只有 pref_save，整个定义不超过 600 个字符', () => {
    const defs = preferenceToolDefinitions(PROJECT_PREFERENCE_TOOLS);
    expect(defs.map((d) => d.name)).toEqual(['pref_save']);
    expect(JSON.stringify(defs[0]).length).toBeLessThanOrEqual(600);
  });
});

describe('同级后说的赢：同一毫秒存的也按存进去的先后（监督 12-18 D1）', () => {
  it('钟停在同一刻连存 400 对：每一对都是后存的在前；通知规则并列时后存的那条管事', async () => {
    const at = new Date('2026-12-18T02:00:00.000Z');
    const frozen = await openStore(':memory:', () => at);
    try {
      const ctx = { audience: 'personal' as const, workspaceId: null, sessionId: null };
      for (let i = 0; i < 400; i++) {
        const first = frozen.preferences.create({ scope: 'long', kind: 'style', text: `先存 ${i}`, status: 'active', source: 'own_words' }).record;
        const second = frozen.preferences.create({ scope: 'long', kind: 'style', text: `后存 ${i}`, status: 'active', source: 'own_words' }).record;
        const pair = effectivePreferences(frozen.preferences.active(), ctx, at).filter((p) => p.id === first.id || p.id === second.id);
        expect(pair.map((p) => p.text)).toEqual([`后存 ${i}`, `先存 ${i}`]);
      }
      const rule = (from: string) => ({ v: 1 as const, from, to: '12:00', days: 'every' as const, tier: 'quiet' as const });
      frozen.preferences.create({ scope: 'long', kind: 'notify', text: '九点起', topic: 'notify.quiet', rule: rule('09:00'), status: 'active', source: 'own_words' });
      frozen.preferences.create({ scope: 'long', kind: 'notify', text: '八点起', topic: 'notify.quiet', rule: rule('08:00'), status: 'active', source: 'own_words' });
      expect(activeQuietRules(frozen.preferences.active(), new Date(2026, 11, 18, 10, 30)).map((h) => h.pref.text)).toEqual(['八点起']);
      expect(frozen.preferences.all().slice(0, 2).map((p) => p.text)).toEqual(['八点起', '九点起']);
    } finally {
      frozen.close();
    }
  });
});
