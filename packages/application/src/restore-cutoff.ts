import type { StorePort } from '@paldock/contracts';

/** 这个时刻在最近一次从备份恢复之前（P6-02）：那时候就有的事不再自动往外发、不再自动开始。没恢复过就都不是。 */
export function beforeRestore(store: StorePort, at: string): boolean {
  const restored = store.restores.lastAt();
  return restored !== null && Date.parse(at) <= Date.parse(restored);
}
