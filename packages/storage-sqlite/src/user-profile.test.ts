import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from './index.js';

describe('使用者档案（AU-20）', () => {
  let store: Store;
  beforeEach(async () => (store = await openStore(':memory:', () => new Date('2026-12-03T08:00:00Z'))));
  afterEach(() => store.close());

  it('默认没有；存了能读回、再存覆盖；存空白等于恢复为空', () => {
    expect(store.userProfile.get()).toBeNull();
    expect(store.userProfile.set('称呼：W')).toEqual({ body: '称呼：W', updatedAt: '2026-12-03T08:00:00.000Z' });
    store.userProfile.set('称呼：Willem');
    expect(store.userProfile.get()?.body).toBe('称呼：Willem');
    expect(store.userProfile.set('  \n')).toBeNull();
    expect(store.userProfile.get()).toBeNull();
    expect(store.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM user_profile')!.n).toBe(0);
  });
});
