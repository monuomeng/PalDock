import { lstat, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { backupNameOf, beforeRestoreName, HOSTED_ACTIVE, RESTORE_JOURNAL, RESTORE_UNOPENED, type HostedStatus, type KeptOldFile, type OldFile, type OldFileKind, type OldFilesFound, type OldFilesRemoved, type PickedOldFile, type TaskStatus } from '@paldock/contracts';
import { taskMachine } from '@paldock/domain';
import type { AuditLog } from './audit-log.js';
import type { Database } from './database.js';
import { UPGRADE_ATTEMPT } from './upgrade-guard.js';

/** 升级前的自动备份留最近几份，不看多旧。 */
const UPGRADE_BACKUPS_KEPT = 5;
/** 各类放满几天才列出来。 */
const DAYS = { before_rebuild: 14, process_log: 14, loose_check: 30, replaced_data: 30 } as const;
/** 一次最多列多少份：清掉以后再看，剩下的接着列。 */
const LISTED_MAX = 2000;
const DAY_MS = 86_400_000;

/** 文件夹先改成这个名字再删：删到一半断了，它不会被当成好的备份，下次看清单时接着删。 */
const REMOVING = '.removing-';
const ASIDE = /^(\.removing-)?before-(rebuild|restore)-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/;
const PROCESS_FILE = /^([\w-]{1,80})\.log(?:\.pid|\.exit)?$/;
const CHECK_FILE = /^[\w-]{1,80}(?:\.prepare)?\.log$/;

const SQL = {
  version: `SELECT max(version) AS v FROM schema_migrations`,
  process: `SELECT p.name, p.kind, p.status, p.ended_at AS endedAt, t.status AS taskStatus FROM hosted_processes p JOIN tasks t ON t.id = p.task_id WHERE p.id = ?`,
  // 点「看看能清什么」时查一次，整表扫
  checks: `SELECT check_output_ref AS ref FROM run_results WHERE check_output_ref IS NOT NULL`,
} as const;

interface Found extends OldFile {
  /** 删哪几个；第一个删不掉就算没清。 */
  paths: string[];
}

/** 记着要留哪份备份的文件在、却读不懂：说不准要留的是哪份，backups 里什么都不列。 */
class UnreadableNote extends Error {}

/**
 * 能清的旧文件（P6-04）：现看目录和数据库，每次都重新算，不存清单。只认名字对得上的普通文件和我们自己的两种文件夹；
 * 链接不跟：日志和检查输出的文件夹自己是链接就不看，只说一声；backups 他可能特意搬到了别的盘，照样看。清的时候重新看一遍，只删还在清单里、大小和修改时间没变的。
 */
export class OldFiles {
  private readonly hostedDir: string;
  private readonly checksDir: string;

  constructor(
    private readonly db: Database,
    private readonly audit: AuditLog,
    private readonly dataRoot: string,
    private readonly now: () => Date,
  ) {
    this.hostedDir = join(dataRoot, 'logs', 'hosted');
    this.checksDir = join(dataRoot, 'artifacts', 'checks');
  }

  async list(): Promise<OldFilesFound> {
    const [found, ...links] = await Promise.all([this.find(), ...[this.hostedDir, this.checksDir].map(async (dir) => ((await throughLink(this.dataRoot, dir)) ? [dir] : []))]);
    return { files: found.map(({ paths: _, ...file }) => file), links: links.flat() };
  }

  async remove(picked: readonly PickedOldFile[]): Promise<OldFilesRemoved> {
    const found = new Map((await this.find()).map((file) => [file.id, file]));
    const kept: KeptOldFile[] = [];
    const done: Found[] = [];
    for (const { id, bytes, changedAt } of new Map(picked.map((p) => [p.id, p])).values()) {
      const file = found.get(id);
      if (!file) kept.push({ label: id.slice(id.indexOf('/') + 1), why: 'gone' });
      else if (file.bytes !== bytes || file.changedAt !== changedAt) kept.push({ label: file.label, why: 'changed' });
      else if (await removed(file)) done.push(file);
      else kept.push({ label: file.label, why: 'busy' });
    }
    const bytes = done.reduce((sum, f) => sum + f.bytes, 0);
    if (done.length) {
      this.audit.append('user', 'files.clear', null, [...grouped(done, (f) => f.kind)].map(([kind, files]) => `${kind}:${files.length}:${files.reduce((sum, f) => sum + f.bytes, 0)}`).join(' '));
    }
    return { removed: done.length, bytes, kept };
  }

  private async find(): Promise<Found[]> {
    const backups = await names(join(this.dataRoot, 'backups'));
    const groups = await Promise.all([this.backups(backups), this.processLogs(), this.looseChecks(backups)]);
    return groups.flat().sort((a, b) => a.at.localeCompare(b.at)).slice(0, LISTED_MAX);
  }

  private async backups(present: readonly string[]): Promise<Found[]> {
    let kept: Set<string>;
    try {
      kept = await this.keptBackups();
    } catch (error) {
      if (error instanceof UnreadableNote) return [];
      throw error;
    }
    const current = this.db.get<{ v: number }>(SQL.version)!.v;
    const upgrades = present
      .flatMap((name) => {
        const backup = backupNameOf(name);
        return backup?.kind === 'upgrade' ? [{ name, at: backup.at, database: backup.database }] : [];
      })
      .sort((a, b) => b.at.localeCompare(a.at) || b.name.localeCompare(a.name));
    // 装回旧版本要退到现在这一版时，用的就是它
    const same = upgrades.find((u) => u.database === current);
    const old = upgrades.slice(UPGRADE_BACKUPS_KEPT).filter((u) => u !== same && !kept.has(u.name));
    const asides = present.flatMap((name): (Pick<Found, 'kind' | 'label' | 'at'> & { name: string })[] => {
      const m = ASIDE.exec(name);
      if (!m || kept.has(name)) return [];
      const at = `${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`;
      const [kind, label] = m[2] === 'rebuild' ? (['before_rebuild', '重建搜索索引前抄的数据库'] as const) : (['replaced_data', '恢复时换下来的数据'] as const);
      if (m[1]) return [{ name, at, kind: 'unfinished' as const, label: '上次没删完的' }];
      return this.past(at, DAYS[kind]) ? [{ name, at, kind, label }] : [];
    });
    const dir = join(this.dataRoot, 'backups');
    return Promise.all([
      ...old.map((u) => this.entry('upgrade_backup', u.name, `数据库第 ${u.database} 版，升级前`, u.at, [join(dir, u.name)], 'file')),
      ...asides.map((a) => this.entry(a.kind, a.name, a.label, a.at, [join(dir, a.name)], 'folder')),
    ]).then(existing);
  }

  /** 上次没升成要沿用的那份、恢复记录里指着的几份。 */
  private async keptBackups(): Promise<Set<string>> {
    const [attempt, ...restores] = await Promise.all([UPGRADE_ATTEMPT, RESTORE_UNOPENED, RESTORE_JOURNAL].map((name) => note(join(this.dataRoot, name))));
    return new Set([attempt?.backup, ...restores.flatMap((r) => (r ? [r.backup, r.original, beforeRestoreName(String(r.stamp))] : []))].filter((name): name is string => typeof name === 'string'));
  }

  /** 结束满 14 天的。没有记录的不列：说不准还在不在跑。长任务发起它的任务还没结束的也不列，成员还要看完整输出。 */
  private async processLogs(): Promise<Found[]> {
    const dir = this.hostedDir;
    if (await throughLink(this.dataRoot, dir)) return [];
    const byId = grouped(await names(dir), (name) => PROCESS_FILE.exec(name)?.[1] ?? '');
    byId.delete('');
    return Promise.all(
      [...byId].flatMap(([id, files]) => {
        const p = this.db.get<{ name: string; kind: 'service' | 'job'; status: HostedStatus; endedAt: string | null; taskStatus: TaskStatus }>(SQL.process, id);
        if (!p?.endedAt || HOSTED_ACTIVE.includes(p.status) || !this.past(p.endedAt, DAYS.process_log)) return [];
        if (p.kind === 'job' && !taskMachine.isTerminal(p.taskStatus)) return [];
        // 日志排第一个：它被占着就都留着
        return [this.entry('process_log', id, p.name, p.endedAt, files.sort((a, b) => a.length - b.length).map((name) => join(dir, name)), 'file')];
      }),
    ).then(existing);
  }

  /** 恢复时换下来的数据还在时不列：那份数据库可能还指着这几份，换回去就要看。 */
  private async looseChecks(backups: readonly string[]): Promise<Found[]> {
    if (backups.some((name) => backupNameOf(name)?.kind === 'replaced')) return [];
    const dir = this.checksDir;
    if (await throughLink(this.dataRoot, dir)) return [];
    const used = new Set(this.db.all<{ ref: string }>(SQL.checks).map(({ ref }) => ref.split(/[\\/]/).at(-1)));
    const loose = (await names(dir)).filter((name) => CHECK_FILE.test(name) && !used.has(name));
    const files = await Promise.all(loose.map((name) => this.entry('loose_check', name, name, '', [join(dir, name)], 'file')));
    return existing(files).map((f) => ({ ...f, at: new Date(f.changedAt).toISOString() })).filter((f) => this.past(f.at, DAYS.loose_check));
  }

  private past(at: string, days: number): boolean {
    return Date.parse(at) <= this.now().getTime() - days * DAY_MS;
  }

  /** 量一份：是链接、或者不是该有的那种，回 undefined。 */
  private async entry(kind: OldFileKind, name: string, label: string, at: string, paths: string[], shape: 'file' | 'folder'): Promise<Found | undefined> {
    const sizes = await Promise.all(paths.map((path) => measure(path, shape)));
    if (sizes.some((s) => s === undefined)) return undefined;
    return { id: `${kind}/${name}`, kind, label, at, bytes: sizes.reduce((sum, s) => sum + s!.bytes, 0), changedAt: Math.max(...sizes.map((s) => s!.changedAt)), paths };
  }
}

function grouped<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

const existing = (files: readonly (Found | undefined)[]): Found[] => files.filter((f) => f !== undefined);

const isGone = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** 目录里的名字；还没有这个目录是空的。 */
async function names(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if (isGone(error)) return [];
    throw error;
  }
}

/** 数据目录里的这个文件夹，它自己或者上一层是不是链接：是的话里面的东西不在数据目录里。 */
async function throughLink(dataRoot: string, dir: string): Promise<boolean> {
  for (let at = dir; at !== dataRoot && at !== dirname(at); at = dirname(at)) {
    try {
      if ((await lstat(at)).isSymbolicLink()) return true;
    } catch (error) {
      if (!isGone(error)) throw error;
    }
  }
  return false;
}

/** 记着要留哪份备份的小文件；没有是 undefined。 */
async function note(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (typeof value === 'object' && value !== null) return value as Record<string, unknown>;
  } catch (error) {
    if (isGone(error)) return undefined;
  }
  throw new UnreadableNote();
}

/** 多大、最后什么时候改的；文件夹算里面全部。链接只算它自己，不跟进去。 */
async function measure(path: string, shape: 'file' | 'folder'): Promise<{ bytes: number; changedAt: number } | undefined> {
  let bytes = 0;
  let changedAt = 0;
  const pending = [path];
  try {
    for (let at = pending.pop(); at; at = pending.pop()) {
      const stat = await lstat(at);
      if (at === path && !(shape === 'file' ? stat.isFile() : stat.isDirectory())) return undefined;
      changedAt = Math.max(changedAt, stat.mtimeMs);
      if (!stat.isDirectory()) bytes += stat.size;
      else for (const name of await readdir(at)) pending.push(join(at, name));
    }
  } catch (error) {
    if (isGone(error)) return undefined;
    throw error;
  }
  return { bytes, changedAt };
}

/** 删掉一份；被占着的留着，回 false。 */
async function removed({ kind, id, paths }: Found): Promise<boolean> {
  try {
    if (kind === 'before_rebuild' || kind === 'replaced_data') {
      const [path] = paths;
      const name = id.slice(kind.length + 1);
      const aside = path!.slice(0, -name.length) + REMOVING + name;
      await rename(path!, aside);
      await rm(aside, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } else {
      for (const path of paths) await rm(path, { recursive: kind === 'unfinished', force: true, maxRetries: 3, retryDelay: 200 });
    }
    return true;
  } catch {
    return false;
  }
}
