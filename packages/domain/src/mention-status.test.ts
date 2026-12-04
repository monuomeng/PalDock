import { describe, expect, it } from 'vitest';
import { mentionText } from './mention-status.js';

const m = (status: 'queued' | 'sending' | 'delivered' | 'unknown' | 'undelivered', extra: { stage?: 'handed' | 'read' | 'handled'; via?: 'steer' | 'append'; reason?: string } = {}) => ({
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
});
