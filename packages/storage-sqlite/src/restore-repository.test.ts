import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';

/** 「文件标识一样、编号不同」在真的磁盘上几乎造不出来，这里直接给标识（复查 2026-12-30）。 */
describe('这次恢复作废过没有', () => {
  let store: Store;
  beforeEach(async () => {
    store = await openStore(':memory:');
  });
  afterEach(() => store.close());
  const voided = (id: string | null, file: string) => store.restores.voided({ id, file });

  it('读得出编号的只认编号；读不出的认记录文件', () => {
    store.restores.noteVoided({ id: 'a', file: 'f' });
    expect(voided('b', 'f')).toBe(false);
    expect(voided(null, 'f')).toBe(true);
    expect(voided('a', 'g')).toBe(true);
    expect(voided(null, 'g')).toBe(false);
  });

  it('那时没读出编号的，后来读出来算同一次；补上编号以后，别的编号不算', () => {
    store.restores.noteVoided({ id: null, file: 'f' });
    expect(voided('b', 'f')).toBe(true);
    store.restores.noteVoided({ id: 'b', file: 'f' });
    expect(voided('c', 'f')).toBe(false);
    // 又读不出来一次，补上的编号不会丢
    store.restores.noteVoided({ id: null, file: 'f' });
    expect(voided('c', 'f')).toBe(false);
    expect(voided('b', 'g')).toBe(true);
  });

  it('记录文件删掉以后不再按文件认，按编号记的留着', () => {
    store.restores.noteVoided({ id: 'a', file: 'f' });
    store.restores.forgetMarkFile();
    expect(voided(null, 'f')).toBe(false);
    expect(voided('a', 'f')).toBe(true);
  });
});
