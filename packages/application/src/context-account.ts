import type { LaunchSegmentKind, RunPurpose, RunRecord, RunUsageRecord, StorePort } from '@paldock/contracts';

/**
 * 上下文账（自主协作专项 AR-3）：每一轮宿主给了执行器什么、多少字、其中多少是同一个会话里已经给过的。
 * 全从运行快照（AU-03）现算，不另外记。只算宿主给的：助手自己读了哪些文件不在快照里，由评估脚本从执行器的会话记录里数。
 */
export interface ContextEntry {
  runId: string;
  purpose: RunPurpose;
  /** 这个会话里的第几轮（从 1 数）；没有会话编号的（没起来）为 null。 */
  turn: number | null;
  /** 实际发出去的整段提示词多少字；没有快照的（改版前）为 null。 */
  sent: number | null;
  /** 其中同一个会话前几轮已经发过的（按段落逐字比，短于 REPEAT_MIN 的不算）。 */
  repeated: number;
  /** 各段多少字（没下发的不列；实际发出去的整段不列）。 */
  segments: Partial<Record<LaunchSegmentKind, number>>;
  usage: RunUsageRecord | null;
}

/** 段落短于这么多字的不算重复（「交接内容：」这类抬头每轮都有）。 */
export const REPEAT_MIN = 40;

/** 一个任务的（或一个对话的）全部轮次，按开始的先后。 */
export function contextAccount(store: StorePort, taskId: string): ContextEntry[] {
  const runs = store.tasks
    .listSubtasks(taskId)
    .flatMap((s) => store.runs.runDetails(s.id, { messages: false }).map((d) => d.run))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const threads = new Map<string, { turns: number; seen: Set<string> }>();
  return runs.map((run) => entryOf(store, run, threads));
}

function entryOf(store: StorePort, run: RunRecord, threads: Map<string, { turns: number; seen: Set<string> }>): ContextEntry {
  const launch = store.launches.get(run.id);
  const thread = run.nativeThreadId ? (threads.get(run.nativeThreadId) ?? { turns: 0, seen: new Set<string>() }) : undefined;
  if (thread) threads.set(run.nativeThreadId!, { ...thread, turns: (thread.turns += 1) });
  const sent = launch?.segments.find((s) => s.kind === 'sent')?.body ?? null;
  let repeated = 0;
  for (const line of sent?.split('\n') ?? []) {
    const text = line.trim();
    if (text.length < REPEAT_MIN || !thread) continue;
    if (thread.seen.has(text)) repeated += text.length;
    thread.seen.add(text);
  }
  const segments: ContextEntry['segments'] = {};
  for (const s of launch?.segments ?? []) if (s.body && s.kind !== 'sent') segments[s.kind] = s.body.length;
  return { runId: run.id, purpose: run.purpose, turn: thread?.turns ?? null, sent: sent?.length ?? null, repeated, segments, usage: store.runs.getUsage(run.id) ?? null };
}
