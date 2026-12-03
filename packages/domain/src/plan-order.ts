/** 计划一步的先后依据：依赖哪几步、在计划里排第几。 */
export interface OrderedStep {
  key: string;
  dependsOn: readonly string[];
  position: number;
}

/**
 * 计划各步的显示顺序：先按依赖深度，再按原来的位置。任务页的计划表、右栏计划摘要和运行记录里的「第几步」都按这个数，
 * 服务端和页面用同一份（scripts/copy-shared.mjs 复制到页面）。依赖成环的按深度 0 算。
 */
export function orderByDeps<T>(items: readonly T[], stepOf: (item: T) => OrderedStep): { item: T; depth: number }[] {
  const depth = new Map<string, number>();
  const byKey = new Map(items.map((i) => [stepOf(i).key, stepOf(i)]));
  const level = (key: string, seen = new Set<string>()): number => {
    if (depth.has(key)) return depth.get(key)!;
    if (seen.has(key)) return 0;
    seen.add(key);
    const deps = byKey.get(key)?.dependsOn ?? [];
    const d = deps.length === 0 ? 0 : 1 + Math.max(...deps.map((k) => level(k, seen)));
    depth.set(key, d);
    return d;
  };
  return items
    .map((item) => ({ item, depth: level(stepOf(item).key) }))
    .sort((a, b) => a.depth - b.depth || stepOf(a.item).position - stepOf(b.item).position);
}
