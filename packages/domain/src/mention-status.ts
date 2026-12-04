import type { MentionRecord } from '@paldock/contracts';

/**
 * 群里 @ 成员那条话现在投到哪了（AU-09，和回执同一组词，research-task-analysis.md 4.3）：只写宿主能核实的那一级，不往前写。
 * 第一段是三态（已送达 / 送达未知 / 未送达，或还没投出去），后面是说明行。
 */
export function mentionText(m: Pick<MentionRecord, 'status' | 'stage' | 'via' | 'reason'>): string {
  switch (m.status) {
    case 'queued':
      // 3b：排着的原因（这一步排着 / 还没开工 / 在审阅 / 刚开始）
      return `已排队：${m.reason ?? '它这一步现在没有在跑，开工时会带上'}`;
    case 'sending':
      return m.via === 'turn_start' ? '发送中：开工时带上' : m.via === 'interrupt' ? '发送中：打断后新开一轮时带上' : '发送中';
    case 'delivered':
      // 开工时带上、开答复轮的，后面写怎么带上的
      return m.reason ? `${delivered(m)} · ${m.reason}` : delivered(m);
    case 'unknown':
      return `送达未知：${m.reason ?? '发出后没拿到回执'}`;
    case 'undelivered':
      return `未送达：${m.reason ?? '没有投出去'}`;
  }
}

/** 追问还是改要求（AU-10）那一句：等判定、判为改要求写谁判的；判为追问、不用判定的不写。 */
export function judgementText(m: Pick<MentionRecord, 'judgement' | 'judgedBy'>): string | null {
  if (m.judgement === 'pending') return '等判定：是问问还是改要求，依赖这一步的步骤先等着';
  if (m.judgement !== 'change') return null;
  return m.judgedBy === 'user' ? '你判为改要求' : '它判为改要求，已按你的原话记成新版本';
}

function delivered(m: Pick<MentionRecord, 'stage' | 'via'>): string {
  if (m.stage === 'handled') return '已送达 · 在这一轮处理了';
  if (m.stage === 'read') return '已送达 · 已读到';
  // Codex 同一轮采纳，交出去就是这一轮会看到；Claude 只是写进去了，还没回显（监督线程 2026-12-04 定的说法）
  return m.via === 'steer' ? '已送达 · 这一轮会看到' : '已送达 · 已交给执行器（还没读到）';
}
