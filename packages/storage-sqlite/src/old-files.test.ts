import { existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { OldFile } from '@paldock/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS } from './migrations/index.js';
import { openStore, type Store } from './index.js';

const NOW = new Date('2026-12-24T08:00:00.000Z');
const VERSION = MIGRATIONS.at(-1)!.version;
const DAY = 86_400_000;
const ago = (days: number, ms = 0) => new Date(NOW.getTime() - days * DAY + ms);
const stamp = (at: Date) => at.toISOString().replace(/[:.]/g, '-');

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'paldock-旧文件-'));
  store = await openStore(dir, () => NOW);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function put(path: string, text = 'x', at = NOW): string {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  utimesSync(full, at, at);
  return full;
}
const list = async () => (await store.oldFiles.list()).files;
const listed = async () => (await list()).map((f) => f.id);
const upgrade = (days: number, version = 60) => `paldock-v${version}-${stamp(ago(days))}.db`;
const pick = ({ id, bytes, changedAt }: OldFile) => ({ id, bytes, changedAt });
const clear = async (files?: OldFile[]) => store.oldFiles.remove((files ?? (await list())).map(pick));
const backups = () => (existsSync(join(dir, 'backups')) ? readdirSync(join(dir, 'backups')).sort() : []);

it('什么都没有时是空的；认不得的名字、手动备份、桌面上别的文件一律不列', async () => {
  expect(await listed()).toEqual([]);
  for (const name of [`manual-${stamp(ago(400))}/paldock.db`, '我自己放的.db', 'paldock-v60-old.db', `paldock-v60-${stamp(ago(400))}.db.partial`, `before-restore-旧的/a`]) put(`backups/${name}`, 'x', ago(400));
  put('worktrees/a/b.log', 'x', ago(400));
  put('artifacts/outputs/报告.md', 'x', ago(400));
  put('artifacts/checks/我的 笔记.txt', 'x', ago(400));
  put('memory/proj-a.db', 'x', ago(400));
  put('logs/hosted/没有记录的.log', 'x', ago(400));
  put('logs/hosted/proc_unknown.log', 'x', ago(400));
  expect(await listed()).toEqual([]);
});

describe('升级前的自动备份', () => {
  it('最近 5 份不列，更早的列，不看多旧；时间一样的按名字排，结果不变', async () => {
    const five = [1, 2, 3, 4].map((d) => upgrade(d));
    for (const name of five) put(`backups/${name}`);
    put(`backups/${upgrade(9, 61)}`);
    expect(await listed()).toEqual([]);
    put(`backups/${upgrade(9, 60)}`);
    expect(await list()).toMatchObject([{ id: `upgrade_backup/${upgrade(9, 60)}`, kind: 'upgrade_backup', label: '数据库第 60 版，升级前', at: ago(9).toISOString(), bytes: 1 }]);
  });

  it('要留的几份比什么都旧也不列：没升成要沿用的、恢复记录指着的、和现在同一版的最近一份', async () => {
    for (const d of [1, 2, 3, 4, 5]) put(`backups/${upgrade(d)}`);
    const [attempt, restored, same, sameOlder] = [upgrade(300, 50), upgrade(310, 51), upgrade(320, VERSION), upgrade(330, VERSION)];
    for (const name of [attempt, restored, same, sameOlder]) put(`backups/${name}`);
    const replaced = `before-restore-${stamp(ago(200))}`;
    const original = `before-restore-${stamp(ago(250))}`;
    for (const name of [replaced, original]) put(`backups/${name}/paldock.db`);
    put('upgrade-attempt.json', JSON.stringify({ from: 50, backup: attempt }));
    put('restore-unopened.json', JSON.stringify({ backup: restored, stamp: stamp(ago(200)), original }));
    expect(await listed()).toEqual([`upgrade_backup/${sameOlder}`]);

    rmSync(join(dir, 'upgrade-attempt.json'));
    rmSync(join(dir, 'restore-unopened.json'));
    expect(await listed()).toHaveLength(5);
    // 记录在、读不懂：说不准要留哪份，一份都不列
    put('restore-journal.json', '{"backup":');
    expect(await listed()).toEqual([]);
  });
});

it('重建索引前抄的满 14 天、恢复时换下来的满 30 天才列；差一秒不列；大小算整个文件夹', async () => {
  for (const [kind, days] of [['rebuild', 14], ['restore', 30]] as const) {
    for (const at of [ago(days), ago(days, 1000)]) {
      put(`backups/before-${kind}-${stamp(at)}/paldock.db`, '12345');
      put(`backups/before-${kind}-${stamp(at)}/artifacts/checks/a.log`, '123');
    }
  }
  expect((await list()).map((f) => [f.kind, f.id.endsWith(`${stamp(ago(30))}`) || f.id.endsWith(stamp(ago(14))), f.bytes >= 8])).toEqual([['replaced_data', true, true], ['before_rebuild', true, true]]);
});

describe('结束了的进程的日志', () => {
  let ids: { ws: string; task: string; subtask: string; run: string };
  beforeEach(() => {
    const ws = store.tasks.ensureWorkspace('demo', 'D:/demo');
    const { record } = store.tasks.createTask({ workspaceId: ws.id, title: '网页', goal: '启动网页', role: 'developer', checkCommand: null, checkConfirmed: false, idempotencyKey: 'k' });
    ids = { ws: ws.id, task: record.task.id, subtask: record.subtask.id, run: store.runs.createRun({ subtaskId: record.subtask.id, sessionId: record.session.id, runtime: 'claude' }).record.id };
  });
  const ended = (kind: 'service' | 'job', status: string, endedAt: Date | null) => {
    const { record } = store.processes.create({ kind, workspaceId: ids.ws, taskId: ids.task, subtaskId: ids.subtask, runId: ids.run, role: 'developer', name: `演示${kind}`, purpose: 'x', command: { executable: 'node', args: [] }, cwd: 'D:/demo', readyCheck: null, fingerprint: 'fp', replaces: null });
    store.db.run('UPDATE hosted_processes SET status = ?, ended_at = ? WHERE id = ?', status, endedAt?.toISOString() ?? null, record.id);
    for (const tail of ['', '.pid', '.exit']) put(`logs/hosted/${record.id}.log${tail}`, '12', ago(20));
    return record.id;
  };

  it('结束满 14 天的列；差一秒、还在跑、没确认停掉的不列。清掉连 .pid、.exit 一起', async () => {
    const old = ended('service', 'exited', ago(14));
    const kept = [ended('service', 'stopped', ago(14, 1000)), ended('service', 'running', null), ended('service', 'stopping', ago(20))];
    expect(await list()).toMatchObject([{ id: `process_log/${old}`, label: '演示service', bytes: 6, at: ago(14).toISOString() }]);
    expect(await clear()).toEqual({ removed: 1, bytes: 6, kept: [] });
    expect(new Set(readdirSync(join(dir, 'logs/hosted')).map((n) => n.split('.')[0]))).toEqual(new Set(kept));
    expect(store.db.get(`SELECT actor, action, result FROM audit_log WHERE action = 'files.clear'`)).toEqual({ actor: 'user', action: 'files.clear', result: 'process_log:1:6' });
  });

  it('长任务：发起它的任务还没结束不列，结束了才列', async () => {
    const job = ended('job', 'exited', ago(20));
    expect(await listed()).toEqual([]);
    store.db.run(`UPDATE tasks SET status = 'succeeded' WHERE id = ?`, ids.task);
    expect(await listed()).toEqual([`process_log/${job}`]);
  });

  it('检查输出：有记录指着的不列，没有的满 30 天才列；恢复时换下来的数据还在时一份都不列', async () => {
    store.db.run(`INSERT INTO run_results (run_id, final_message, diff_stat, check_status, check_output_ref, collected_at) VALUES (?, '', '', 'passed', 'checks/used.log', ?)`, ids.run, NOW.toISOString());
    put('artifacts/checks/used.log', 'x', ago(90));
    put('artifacts/checks/loose.prepare.log', 'x', ago(30));
    put('artifacts/checks/young.log', 'x', ago(30, 1000));
    expect(await listed()).toEqual(['loose_check/loose.prepare.log']);
    put(`backups/before-restore-${stamp(ago(1))}/paldock.db`);
    expect(await listed()).toEqual([]);
  });
});

describe('清', () => {
  const olds = (n: number) => Array.from({ length: n + 5 }, (_, i) => upgrade(i + 1));
  beforeEach(() => olds(3).forEach((name) => put(`backups/${name}`, '1234')));

  it('看过清单以后变大的、被删的、换成链接的：不删，写明；别的照删', async () => {
    const seen = await list();
    expect(seen).toHaveLength(3);
    const [grown, gone, ok] = seen;
    const name = (f?: OldFile) => f!.id.slice('upgrade_backup/'.length);
    put(`backups/${name(grown)}`, '12345');
    rmSync(join(dir, 'backups', name(gone)));
    expect(await clear(seen)).toEqual({ removed: 1, bytes: 4, kept: [{ label: '数据库第 60 版，升级前', why: 'changed' }, { label: name(gone), why: 'gone' }] });
    expect([backups().includes(name(grown)), backups().includes(name(ok)), backups().length]).toEqual([true, false, 6]);
  });

  it('编号里带 ..、绝对路径、别的类的名字、清单里没有的：不删', async () => {
    const [file] = await list();
    const recent = olds(0)[0]!;
    const secret = put('paldock-config.txt');
    const ids = ['upgrade_backup/../paldock-config.txt', `upgrade_backup/${secret}`, secret, `before_rebuild/${file!.id.split('/')[1]}`, `upgrade_backup/${recent}`, 'x'];
    const result = await store.oldFiles.remove(ids.map((id) => ({ id, bytes: 4, changedAt: file!.changedAt })));
    expect([result.removed, result.kept.map((k) => k.why)]).toEqual([0, ids.map(() => 'gone')]);
    expect([existsSync(secret), backups().length]).toEqual([true, 8]);
  });

  it('文件夹：连里面的一起删，里面的链接不跟；备份自己是链接的不列', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'paldock-外面-'));
    try {
      writeFileSync(join(outside, '别删我.txt'), 'x');
      const folder = `before-rebuild-${stamp(ago(40))}`;
      put(`backups/${folder}/paldock.db`);
      // Windows 上建目录链接不用管理员
      symlinkSync(outside, join(dir, 'backups', folder, 'link'), 'junction');
      symlinkSync(outside, join(dir, 'backups', `before-rebuild-${stamp(ago(41))}`), 'junction');
      const files = (await list()).filter((f) => f.kind === 'before_rebuild');
      expect(files.map((f) => f.id)).toEqual([`before_rebuild/${folder}`]);
      expect((await clear(files)).removed).toBe(1);
      expect([existsSync(join(dir, 'backups', folder)), readdirSync(outside), lstatSync(join(dir, 'backups', `before-rebuild-${stamp(ago(41))}`)).isSymbolicLink()]).toEqual([false, ['别删我.txt'], true]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('上次删到一半的文件夹列出来接着删', async () => {
    const name = `.removing-before-restore-${stamp(ago(2))}`;
    put(`backups/${name}/paldock.db`);
    const files = (await list()).filter((f) => f.kind === 'unfinished');
    expect(files.map((f) => f.id)).toEqual([`unfinished/${name}`]);
    expect((await clear(files)).removed).toBe(1);
    expect(backups()).not.toContain(name);
  });

  it('正在备份时不清，正在清时不备份、也不清第二次；完了都照常', async () => {
    const files = await list();
    const backingUp = store.backup();
    await expect(clear(files)).rejects.toThrow('正在备份，过一会儿再清');
    await backingUp;
    const clearing = clear(files);
    await expect(store.backup()).rejects.toThrow('正在清理旧文件，过一会儿再备份');
    await expect(clear(files)).rejects.toThrow('正在清理，等这次清完');
    expect((await clearing).removed).toBe(3);
    // 钟是定住的，名字和刚才那份撞上：说明没有再被挡
    await expect(store.backup()).rejects.toThrow('这一刻已经有一份备份了');
  });

  // 只有 Windows 上有「被占着就删不掉」
  it.runIf(process.platform === 'win32')('被占着的跳过，别的照删；放开以后再清就清掉', async () => {
    const files = await list();
    const folder = `before-rebuild-${stamp(ago(40))}`;
    const inside = put(`backups/${folder}/paldock.db`);
    const fd = openSync(inside, 'r');
    try {
      const all = await list();
      const result = await clear(all);
      expect(result).toMatchObject({ removed: files.length, kept: [{ why: 'busy' }] });
      expect(statSync(inside).size).toBe(1);
    } finally {
      closeSync(fd);
    }
    expect((await clear()).removed).toBe(1);
  });
});

it('进程日志、检查输出的文件夹是链接（或者上一层是）就不看，只说一声；backups 连到别的盘照样看', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'pd-old-outside-'));
  try {
    const at = ago(40);
    for (const name of ['checks/abc.log', `backups/${upgrade(9, 1)}`]) {
      mkdirSync(dirname(join(outside, name)), { recursive: true });
      writeFileSync(join(outside, name), 'x');
      utimesSync(join(outside, name), at, at);
    }
    rmSync(join(dir, 'artifacts'), { recursive: true, force: true });
    symlinkSync(outside, join(dir, 'artifacts'), 'junction');
    rmSync(join(dir, 'backups'), { recursive: true, force: true });
    symlinkSync(join(outside, 'backups'), join(dir, 'backups'), 'junction');
    for (let i = 0; i < 5; i++) writeFileSync(join(outside, 'backups', upgrade(i, 50 + i)), 'x');
    const { files, links } = await store.oldFiles.list();
    expect(files.map((f) => f.id)).toEqual([`upgrade_backup/${upgrade(9, 1)}`]);
    expect(links).toEqual([join(dir, 'artifacts', 'checks')]);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});
