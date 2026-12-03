import type { UserProfile, UserProfileStorePort } from '@paldock/contracts';
import type { Clock } from './clock.js';
import type { Database } from './database.js';

const COLS = 'body, updated_at AS updatedAt';

/** 使用者档案（AU-20）：全局一份；存空白 = 删掉（没有档案）。 */
export class UserProfileRepository implements UserProfileStorePort {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  get(): UserProfile | null {
    return this.db.get<UserProfile>(`SELECT ${COLS} FROM user_profile WHERE id = 1`) ?? null;
  }

  set(body: string): UserProfile | null {
    if (!body.trim()) {
      this.db.run('DELETE FROM user_profile WHERE id = 1');
      return null;
    }
    return this.db.get<UserProfile>(
      `INSERT INTO user_profile (id, body, updated_at) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at
       RETURNING ${COLS}`,
      body,
      this.clock.iso(),
    )!;
  }
}
