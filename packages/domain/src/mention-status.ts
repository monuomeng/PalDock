import type { MentionRecord } from '@paldock/contracts';

/**
 * 群里 @ 成员那条话现在投到哪了（AU-09，和回执同一组词，research-task-analysis.md 4.3）：只写宿主能核实的那一级，不往前写。
 * 第一段是三态（已送达 / 送达未知 / 未送达，或还没投出去），后面是说明行。
 */
export function mentionText(m: Pick<MentionRecord, 'status' | 'stage' | 'via' | 'reason'>): string {
  switch (m.status) {
    case 'queued':
      return '已排队：它这一步现在没有在跑，开工时会带上';
    case 'sending':
      return '发送中';
    case 'delivered':
      if (m.stage === 'handled') return '已送达 · 在这一轮处理了';
      if (m.stage === 'read') return '已送达 · 已读到';
      // Codex 同一轮采纳，交出去就是这一轮会看到；Claude 只是写进去了，还没回显（监督线程 2026-12-04 定的说法）
      return m.via === 'steer' ? '已送达 · 这一轮会看到' : '已送达 · 已交给执行器（还没读到）';
    case 'unknown':
      return `送达未知：${m.reason ?? '发出后没拿到回执'}`;
    case 'undelivered':
      return `未送达：${m.reason ?? '没有投出去'}`;
  }
}
