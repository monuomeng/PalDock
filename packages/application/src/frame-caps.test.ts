import type { MentionRecord, MessageRecord, PlanDetail, PlanRecord, RunDetail, RunRecord, TaskStatus } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { capText, fitConversation, foldPlan, foldRuns, FRAME_CAPS, jsonBytes, mentionsForFrame } from './frame-caps.js';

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

const run = (id: string, startedAt: string, endedAt: string | null = startedAt): RunDetail => ({
  run: { id, startedAt, endedAt, status: endedAt ? 'succeeded' : 'running' } as RunRecord,
  result: { finalMessage: '最后说明', diffStat: Array.from({ length: 10 }, (_, i) => `f${i}.ts | 1 +`).join('\n') } as RunDetail['result'],
  reviews: [],
  approvals: [],
  messages: [message(1, '输出')],
});

describe('较早的执行折起', () => {
  it('跨节点按开始时间留最近 keep 次；没结束的、有审批在等的不折；折起的去掉说明和输出、改动留头 6 行', () => {
    const t = (n: number) => `2026-12-04T00:00:${String(n).padStart(2, '0')}.000Z`;
    const a = [run('a1', t(1)), run('a2', t(4))];
    const b = [run('b1', t(2), null), run('b2', t(3)), run('b3', t(5))];
    b[1]!.approvals = [{ id: 'ap', status: 'pending' } as RunDetail['approvals'][number]];
    const [fa, fb] = foldRuns([a, b], 2);
    expect(fa!.map((d) => !!d.folded)).toEqual([true, false]);
    expect(fb!.map((d) => !!d.folded)).toEqual([false, false, false]);
    expect(fa![0]).toMatchObject({ messages: [], reviews: [], approvals: [], result: { finalMessage: null } });
    expect(fa![0]!.result!.diffStat!.split('\n')).toHaveLength(6);
    // 一共不超过 keep 次：原样
    expect(foldRuns([a], 2)[0]!.some((d) => d.folded)).toBe(false);
  });
});

const plan = (i: number, status: TaskStatus, bytes: number, confirm = false): PlanDetail => ({
  ...foldPlan({ id: `plan_${i}`, revision: 1, createdAt: `2026-12-04T00:00:0${i}.000Z` } as PlanRecord, 1, status),
  folded: undefined,
  actions: { confirm, reject: confirm, edit: confirm },
  nodes: [{ node: { key: 'k', title: '数'.repeat(bytes / 3) } } as unknown as PlanDetail['nodes'][number]],
});

describe('对话页计划这部分到上限', () => {
  it('计划超过一帧的一半：先折已结束任务的、从早的开始，等你确认的不折；整帧在 1 MiB 内，最新的消息在', () => {
    const plans = [plan(1, 'running', 150_000), plan(2, 'succeeded', 150_000), plan(3, 'cancelled', 150_000), plan(4, 'running', 150_000, true)];
    const detail = fitConversation({ messages: [message(1, '早'), message(2, '新')], plans });
    expect(detail.plans.map((p) => !!p.folded)).toEqual([false, true, true, false]);
    expect(detail.plans[1]!.folded).toEqual({ steps: 1 });
    expect(jsonBytes(JSON.stringify(detail))).toBeLessThan(FRAME);
    expect(detail.messages.map((m) => m.id)).toEqual([1, 2]);
  });

  it('都是进行中的也照样折到放得下；放得下的不动', () => {
    const plans = Array.from({ length: 5 }, (_, i) => plan(i + 1, 'running', 200_000));
    const detail = fitConversation({ messages: [message(1, '新')], plans });
    expect(jsonBytes(JSON.stringify(detail))).toBeLessThan(FRAME);
    expect(detail.plans.filter((p) => p.folded)).toHaveLength(4);
    expect(detail.plans.at(-1)!.folded).toBeUndefined();
    const small = [plan(1, 'succeeded', 1000)];
    expect(fitConversation({ messages: [], plans: small }).plans).toEqual(small);
  });
});

describe('@ 投递记录回给界面', () => {
  it('只回最近 FRAME_CAPS.mentions 条；原话进了任务群的只带开头 200 字，群里那条已经删了的按上限截、写明全文在哪；整帧不到 1 MiB 的一半', () => {
    const m = (i: number, messageId: number | null): MentionRecord => ({ id: `men_${i}`, body: 'x'.repeat(5000), messageId } as MentionRecord);
    const list = Array.from({ length: FRAME_CAPS.mentions + 5 }, (_, i) => m(i, i % 2 ? i : null));
    const out = mentionsForFrame(list);
    expect(out).toHaveLength(FRAME_CAPS.mentions);
    expect(out[0]!.id).toBe('men_5');
    expect(out.find((x) => x.messageId !== null)!.body).toHaveLength(200);
    // 按字符截，不切在代理对中间
    expect(Array.from(mentionsForFrame([{ ...m(0, 1), body: '😀'.repeat(300) }])[0]!.body)).toEqual(Array(200).fill('😀'));
    const orphan = out.find((x) => x.messageId === null)!.body;
    expect(orphan).toContain('全文在数据库里');
    expect(jsonBytes(orphan)).toBeLessThanOrEqual(FRAME_CAPS.mentionBody);
    const big = mentionsForFrame(Array.from({ length: FRAME_CAPS.mentions }, (_, i) => ({ ...m(i, null), body: '中'.repeat(8000) })));
    expect(jsonBytes(JSON.stringify(big))).toBeLessThan(512 * 1024);
  });
});
