import { describe, expect, it } from 'vitest';
import { mentionText } from './mention-status.js';

const m = (status: 'queued' | 'sending' | 'delivered' | 'unknown' | 'undelivered', extra: { stage?: 'handed' | 'read' | 'handled'; via?: 'steer' | 'append' | 'turn_start'; reason?: string } = {}) => ({
  status,
  stage: extra.stage ?? null,
  via: extra.via ?? null,
  reason: extra.reason ?? null,
});

describe('mentionText（AU-09）', () => {
  it('三态加说明行，只写核实到的那一级', () => {
    expect(mentionText(m('queued'))).toBe('已排队：它这一步现在没有在跑，开工时会带上');
    expect(mentionText(m('delivered', { via: 'steer', stage: 'handled' }))).toBe('已送达 · 在这一轮处理了');
    expect(mentionText(m('delivered', { via: 'steer' }))).toBe('已送达 · 这一轮会看到');
    expect(mentionText(m('delivered', { via: 'append', stage: 'handed' }))).toBe('已送达 · 已交给执行器（还没读到）');
    expect(mentionText(m('delivered', { via: 'append', stage: 'read' }))).toBe('已送达 · 已读到');
    expect(mentionText(m('unknown', { reason: '发出后没拿到回执，PalDock 不会自动重发' }))).toBe('送达未知：发出后没拿到回执，PalDock 不会自动重发');
    expect(mentionText(m('undelivered', { reason: '任务已叫停' }))).toBe('未送达：任务已叫停');
  });

  it('3b：排着写原因，开工时带上、答复轮写怎么带上的', () => {
    expect(mentionText(m('queued', { reason: '这一步在审阅，审完后开一轮答复' }))).toBe('已排队：这一步在审阅，审完后开一轮答复');
    expect(mentionText(m('sending', { via: 'turn_start' }))).toBe('发送中：开工时带上');
    expect(mentionText(m('delivered', { via: 'turn_start', stage: 'read', reason: '开工时带上了' }))).toBe('已送达 · 已读到 · 开工时带上了');
    expect(mentionText(m('delivered', { via: 'turn_start', stage: 'handled', reason: '新开一轮，带上之前的交接' }))).toBe('已送达 · 在这一轮处理了 · 新开一轮，带上之前的交接');
  });
});

describe('追问还是改要求那一句（AU-10）', () => {
  it('等判定写明下游在等；判为改要求写谁判的；追问和不用判定的不写', async () => {
    const { judgementText } = await import('./mention-status.js');
    expect(judgementText({ judgement: 'pending', judgedBy: null })).toContain('依赖这一步的步骤先等着');
    expect(judgementText({ judgement: 'change', judgedBy: 'assistant' })).toContain('它判为改要求');
    expect(judgementText({ judgement: 'change', judgedBy: 'user' })).toBe('你判为改要求');
    expect(judgementText({ judgement: 'question', judgedBy: 'host' })).toBeNull();
    expect(judgementText({ judgement: null, judgedBy: null })).toBeNull();
  });
});
