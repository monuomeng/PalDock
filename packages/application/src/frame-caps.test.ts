import type { MessageRecord } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { capText, fitConversation, FRAME_CAPS, jsonBytes } from './frame-caps.js';

const FRAME = 1024 * 1024;
const message = (id: number, body: string): MessageRecord =>
  ({ id, sessionId: 'sess_示例', role: 'assistant', body, runId: 'run_示例', channel: null, source: null, createdAt: '2026-12-04T00:00:00.000Z', taskId: null }) as unknown as MessageRecord;

describe('一帧里的长文封顶', () => {
  it('转义多的文字（颜色码）按转义后的字节截，截了写明一共多少', () => {
    const ansi = '\u001b[31m红\u001b[0m'.repeat(20_000);
    const capped = capText(ansi, FRAME_CAPS.message, '在执行记录里');
    expect(jsonBytes(capped)).toBeLessThanOrEqual(FRAME_CAPS.message);
    expect(capped).toMatch(/后面略（共 \d+ 字节），全文在执行记录里$/);
    expect(capText('短的', FRAME_CAPS.message, '')).toBe('短的');
  });

  it('对话页最坏情况：500 条长消息 + 600 KB 别的内容，整帧仍在 1 MiB 以内，最新的消息在、顺序不变', () => {
    const messages = Array.from({ length: 500 }, (_, i) => message(i + 1, `第${i + 1}条\n${'\u001b[2K行'.repeat(10_000)}`));
    const detail = fitConversation({ messages, rest: '数'.repeat(200_000) });
    expect(jsonBytes(JSON.stringify(detail))).toBeLessThan(FRAME); // 外面再包一层也够
    expect(detail.messages.at(-1)!.id).toBe(500);
    expect(detail.messages.map((m) => m.id)).toEqual([...detail.messages.map((m) => m.id)].sort((a, b) => a - b));
    expect(detail.messages.length).toBeGreaterThan(1);
  });

  it('别的内容已经很大时，最新的一条仍然带上（封过顶的）', () => {
    const detail = fitConversation({ messages: [message(1, '早'), message(2, '新'.repeat(50_000))], rest: '数'.repeat(256_000) });
    expect(detail.messages.map((m) => m.id)).toEqual([2]);
    expect(jsonBytes(detail.messages[0]!.body)).toBeLessThanOrEqual(FRAME_CAPS.message);
  });
});
