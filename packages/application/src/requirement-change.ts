import type { GraphNode, MentionRecord, StorePort } from '@paldock/contracts';

/**
 * 改要求（AU-10）用到的查询：哪条 @ 还在等判定、哪些节点要等它。
 * 「待判定」只在评估开关开着时记（MentionService.mention），开关关着时这里永远查不到，下游照旧放行。
 */

/** 这一步还在等判定、会挡住下游的 @：没送出去就放弃了的（未送达）不算。 */
export function judgingOf(store: StorePort, subtaskId: string): MentionRecord | undefined {
  return store.mentions.judging(subtaskId).find((m) => m.status !== 'undelivered');
}

/**
 * 这一步要等的 @：它直接依赖的上游的（依赖开发的测试、审阅等开发那条判定完）；判通过前（withOwn）再加它自己的。
 * 开工不看自己的：给它自己的 @ 要等它开工时才带上，看了就互相等死。graph 不给时现查（调度器手上已经有了就传进来）。
 */
export function waitingFor(store: StorePort, taskId: string, subtaskId: string, options: { withOwn?: boolean; graph?: readonly GraphNode[] } = {}): MentionRecord | undefined {
  const nodes = options.graph ?? store.plans.graph(taskId);
  const deps = nodes.find((n) => n.id === subtaskId)?.dependsOn ?? [];
  for (const id of options.withOwn ? [subtaskId, ...deps] : deps) {
    const mention = judgingOf(store, id);
    if (mention) return mention;
  }
  return undefined;
}

/** 依赖这一步的节点（直接和间接的），按图里的顺序。 */
export function dependentsOf(graph: readonly GraphNode[], subtaskId: string): GraphNode[] {
  const found = new Set<string>([subtaskId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of graph) {
      if (!found.has(node.id) && node.dependsOn.some((d) => found.has(d))) {
        found.add(node.id);
        grew = true;
      }
    }
  }
  return graph.filter((n) => n.id !== subtaskId && found.has(n.id));
}

/** 这一步和它的上游（直接和间接的）的编号。 */
export function upstreamOf(graph: readonly GraphNode[], subtaskId: string): Set<string> {
  const byId = new Map(graph.map((n) => [n.id, n]));
  const found = new Set<string>([subtaskId]);
  const queue = [subtaskId];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!found.has(dep)) {
        found.add(dep);
        queue.push(dep);
      }
    }
  }
  return found;
}

/** 一版要求最长多少字（同 requirements.ts 的原话上限）。 */
export const MAX_REQUIREMENT = 8000;
/** 改要求时你那句原话最长多少字：超了不登记（新一版里你这句要完整保留，上一版至少还要留一半地方）。 */
export const MAX_CHANGE_WORDS = 4000;

/**
 * 新一版要求的内容：上一版 + 这次改的（addition，含你的原话，完整保留）。超过上限时截上一版的中段，
 * 头尾留着，中间写明省略了、全文见上一版。
 */
export function appendChange(previous: { body: string; version: number | null }, addition: string): string {
  const whole = `${previous.body}\n\n${addition}`;
  if (whole.length <= MAX_REQUIREMENT) return whole;
  const marker = `\n…（中间省略，全文见 ${previous.version === null ? '上一版' : `v${previous.version}`}）…\n`;
  const room = Math.max(0, MAX_REQUIREMENT - addition.length - marker.length - 2);
  const head = Math.ceil(room / 2);
  const kept = `${previous.body.slice(0, head)}${marker}${previous.body.slice(previous.body.length - (room - head))}`;
  return `${kept}\n\n${addition}`;
}
