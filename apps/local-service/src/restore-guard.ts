import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { writeDurable } from '@paldock/platform';
import type { Store } from '@paldock/storage-sqlite';
import { z } from 'zod';

/**
 * 外面那份编号（userData 下的 restore-guard.json），按数据目录分开记。不放数据目录里：有人会把整个目录换成旧的，跟着变旧就认不出来了。
 * boot：这次启动的编号；previous：换编号换到一半时的上一个；swapping：正在处理一份换进来的库时打算用的新编号；seq：最近一次记下的最大事件号。
 */
const Entry = z.object({
  boot: z.number().int(),
  previous: z.number().int().nullable(),
  swapping: z.number().int().nullable(),
  seq: z.number().int(),
  at: z.string(),
});
type Entry = z.infer<typeof Entry>;
const GuardFile = z.record(z.string(), Entry);

/** 记一次超过这么久就写日志：并 -wal、落盘时别的事都等着。 */
const SLOW_TRACK_MS = 100;

/** user_version 是有符号 32 位；0 是从没写过的。 */
const newBoot = () => randomInt(1, 2 ** 31 - 1);

/** 同一个目录写法不同（末尾的斜杠、Windows 上的大小写）也是同一条记录，不然会当成第一次用、认不出换过。 */
const keyOf = (dataRoot: string) => (process.platform === 'win32' ? resolve(dataRoot).toLowerCase() : resolve(dataRoot));

function readGuard(file: string): Record<string, Entry> | 'unreadable' {
  try {
    return GuardFile.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : 'unreadable';
  }
}

/**
 * 认出数据库被换过没有（P6-02 第 2 节）：库里用 PRAGMA user_version 记启动编号（跟着库走，备份会带上），外面也记一份。
 * 每次启动换一个新编号；编号对不上，或者库里的事件比外面记的少，就是换成了别的一份。
 */
export class RestoreGuard {
  private readonly key: string;

  constructor(
    private readonly store: Store,
    private readonly file: string,
    dataRoot: string,
    private readonly log: (message: string) => void,
    private readonly write: (path: string, text: string) => void = writeDurable,
  ) {
    this.key = keyOf(dataRoot);
  }

  /** 启动时认一次，返回是不是换过。没换过的当场换好新编号；换过的由 finish 处理，它做完之前各服务不能启动。 */
  begin(): boolean {
    const known = this.read();
    // 新建的空库（第一次用、在这里从头开始）没有要作废的
    if (known === 'unreadable' && this.head() > 0) return true;
    const entry = known === 'unreadable' ? undefined : known[this.key];
    if (entry && this.head() > 0 && !this.same(entry)) return true;
    this.renew();
    return false;
  }

  /**
   * 换过的：外面先记下打算用的编号，再在一个事务里作废并换上它，最后外面改成正常。
   * 断在作废之前，下次从头走；断在作废之后，下次库里正是那个编号，只补最后一步。换进来的库原来的编号绝不写进 previous，否则会被当成同一份、跳过作废。
   * 外面写不进去就抛错，不启动。
   */
  finish(voidAll: () => void): void {
    const known = this.read();
    const entry = known === 'unreadable' ? undefined : known[this.key];
    let boot = this.inside();
    if (entry?.swapping !== boot) {
      boot = newBoot();
      this.save({ boot: entry?.boot ?? boot, previous: entry?.previous ?? null, swapping: boot, seq: entry?.seq ?? 0 });
      this.store.transaction(() => {
        voidAll();
        this.setInside(boot);
      });
    }
    const seq = this.settled();
    this.save({ boot, previous: null, swapping: null, seq });
  }

  /** 把最大事件号记到外面：跑着的时候隔几分钟一次，退出时一次。同一次启动里做的备份编号一样，只能靠它认出来。 */
  track(): void {
    const startedAt = performance.now();
    this.attempt('track', () => {
      const known = this.read();
      const entry = known === 'unreadable' ? undefined : known[this.key];
      if (entry?.boot !== this.inside()) return;
      this.save({ ...entry, seq: this.settled() });
    });
    const ms = Math.round(performance.now() - startedAt);
    if (ms >= SLOW_TRACK_MS) this.log(`restore guard track took ${ms} ms`);
  }

  /** 在这里从头开始之前先忘掉这个目录的编号，再去挪文件：次序反过来断在中间，新建的空库会被当成换过。 */
  static forget(file: string, dataRoot: string, write: (path: string, text: string) => void = writeDurable): void {
    const known = readGuard(file);
    const key = keyOf(dataRoot);
    if (known !== 'unreadable' && !known[key]) return;
    const { [key]: _gone, ...rest } = known === 'unreadable' ? {} : known;
    write(file, JSON.stringify(rest));
  }

  private same(entry: Entry): boolean {
    const inside = this.inside();
    return entry.swapping === null && (inside === entry.boot || inside === entry.previous) && this.head() >= entry.seq;
  }

  /** 没换过时换新编号：外面先写新旧两个，再写库，最后清掉旧的。断在哪一步都认得是同一份；外面写不进去就还用原来的。 */
  private renew(): void {
    this.attempt('renew', () => {
      const [boot, previous, seq] = [newBoot(), this.inside(), this.settled()];
      this.save({ boot, previous, swapping: null, seq });
      this.setInside(boot);
      this.settled();
      this.save({ boot, previous: null, swapping: null, seq });
    });
  }

  private attempt(what: string, work: () => void): void {
    try {
      work();
    } catch (error) {
      this.log(`restore guard ${what} failed: ${(error as Error).message}`);
    }
  }

  private inside(): number {
    return this.store.db.get<{ user_version: number }>('PRAGMA user_version')!.user_version;
  }

  private setInside(boot: number): void {
    this.store.db.raw.exec(`PRAGMA user_version = ${boot}`);
  }

  private head(): number {
    return this.store.events.headSeq();
  }

  /** 先把 -wal 并进主库、落了盘，再给出当时的最大事件号：不这样，断电以后外面会比库新，正常的库被当成换过。 */
  private settled(): number {
    const seq = this.head();
    const { busy } = this.store.db.get<{ busy: number }>('PRAGMA wal_checkpoint(FULL)')!;
    if (busy) throw new Error('checkpoint busy');
    return seq;
  }

  private read(): Record<string, Entry> | 'unreadable' {
    return readGuard(this.file);
  }

  private save(entry: Omit<Entry, 'at'>): void {
    const known = this.read();
    this.write(this.file, JSON.stringify({ ...(known === 'unreadable' ? {} : known), [this.key]: { ...entry, at: new Date().toISOString() } }));
  }
}
