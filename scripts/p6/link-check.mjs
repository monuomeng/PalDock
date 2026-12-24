#!/usr/bin/env node
/**
 * 数一份 paldock.db 里有几处外键对不上（P6-02）：只读打开，只打印表名和条数，不打印任何内容，不改文件。
 * 用法：node scripts/p6/link-check.mjs <paldock.db 或装着它的文件夹>
 * 对着数据副本或 backups 里的备份跑；PalDock 正开着的那份不要用它看。有对不上的退出码是 1，文件打不开是 2。
 */
import { existsSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const given = process.argv[2];
if (!given || !existsSync(given)) {
  console.error('用法：node scripts/p6/link-check.mjs <paldock.db 或装着它的文件夹>');
  process.exit(2);
}
const file = statSync(given).isDirectory() ? join(resolve(given), 'paldock.db') : resolve(given);
// 只读连接会留下空的 -wal、-shm：看完把原来没有的删掉；旁边有锁文件（正开着，或者上次没正常退出）时不删
const locked = existsSync(join(file, '..', 'paldock.lock'));
if (locked) console.log('旁边有 paldock.lock：PalDock 可能正开着这份数据，最好换一份副本来看。');
const left = locked ? [] : [`${file}-wal`, `${file}-shm`].filter((path) => !existsSync(path));
let db;
try {
  db = new DatabaseSync(file, { readOnly: true });
  const version = db.prepare('SELECT max(version) AS v FROM schema_migrations').get().v;
  const from = performance.now();
  const rows = db.prepare('PRAGMA foreign_key_check').all();
  const ms = Math.round(performance.now() - from);
  const counts = new Map();
  for (const { table, parent } of rows) counts.set(`${table} -> ${parent}`, (counts.get(`${table} -> ${parent}`) ?? 0) + 1);
  console.log(`数据库第 ${version} 版，${(statSync(file).size / 1024 / 1024).toFixed(0)} MB，查了 ${ms} 毫秒，对不上 ${rows.length} 处`);
  for (const [link, n] of [...counts].sort((a, b) => b[1] - a[1])) console.log(`  ${link}：${n}`);
  process.exitCode = rows.length ? 1 : 0;
} catch (error) {
  console.error(`打不开：${error.message}`);
  process.exitCode = 2;
} finally {
  db?.close();
  for (const path of left) rmSync(path, { force: true });
}
