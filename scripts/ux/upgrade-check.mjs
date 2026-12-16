#!/usr/bin/env node
/**
 * 只测升级（打包前在设备上跑，不起窗口、不耗额度）：把数据目录的库按文件拷成副本，让副本走一遍服务启动时的数据步骤，报升级结果。
 *   node scripts/ux/upgrade-check.mjs --data D:\software\PalDockCache [--out 结果.json]
 *
 * 原目录：只读文件、不打开库（沿用 au12-check 的 openCopy：只拷库和留着的 -wal，拷完 quick_check）；跑前跑后核对原目录里
 * 库文件和顶层各项的名字、大小、修改时间都没变，变了就报出来、退出码 1。
 * 副本：走本地服务启动时动数据的那几步（apps/local-service/src/service.ts 的 LocalService.start）：openStore（迁移，
 * 迁移前自动备份到副本的 backups/）、确认个人空间、中断没结束的工作、撤销已结束任务的授权。不起本地服务的其余部分：
 * 渠道（飞书 / Telegram 会连上去收发）、调度、执行器、IPC 都不起，所以不会往外发任何东西，也没有窗口、托盘、桌宠、通知。
 * 只报数字和表名：升级前后的版本号、迁移有没有报错（只有错误类型和迁移号，不带正文）、各表行数前后（只列变了的）、
 * 新增表数、自动备份有没有生成、用时，库里留着的审批严格度各值的个数。不读任何正文列。结束删副本。
 * 退出码：升级成功、原目录没变 0；迁移报错或原目录变了 1；起不来（没有库、拷出来校验不过）3。
 * 要在 PalDock 仓库里、`pnpm build` 之后运行。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { openCopy } from './au12-check.mjs';

/** 原目录的指纹：顶层各项和库文件的名字、大小、修改时间（不读内容）。 */
export function fingerprint(dataRoot) {
  return readdirSync(dataRoot)
    .sort()
    .map((name) => {
      const s = statSync(join(dataRoot, name));
      return [name, s.isDirectory() ? 'dir' : s.size, s.mtimeMs];
    });
}

/** 各表行数（只数 count(*)，不读列）。 */
export function tableCounts(db) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return Object.fromEntries(names.map(({ name }) => [name, db.prepare(`SELECT count(*) AS n FROM "${name}"`).get().n]));
}

const versionOf = (db) => db.prepare('SELECT max(version) AS v FROM schema_migrations').get()?.v ?? 0;

/**
 * 库里留着的审批严格度各值的个数（0.4.0 挡发布 #6，只报数）：角色设置 project_role_settings.approval、单人设置 project_agent_settings.solo_approval。
 * 0.3.11 的项目页能设，P4 去掉了入口；high_only 现在按 worktree_auto 算，all 照旧每条都审批。
 */
export function approvalCounts(db) {
  const count = (sql) => Object.fromEntries(db.prepare(sql).all().map(({ v, n }) => [v, n]));
  return {
    role: count('SELECT approval AS v, count(*) AS n FROM project_role_settings GROUP BY approval ORDER BY approval'),
    solo: count('SELECT solo_approval AS v, count(*) AS n FROM project_agent_settings GROUP BY solo_approval ORDER BY solo_approval'),
  };
}

/** 升级前后的行数对比：changed 只列行数变了的原有表，added 是新增的表（名字和行数）。 */
export function tableDelta(before, after) {
  const changed = Object.fromEntries(Object.keys(before).filter((t) => t in after && after[t] !== before[t]).map((t) => [t, { before: before[t], after: after[t] }]));
  const added = Object.fromEntries(Object.keys(after).filter((t) => !(t in before)).map((t) => [t, after[t]]));
  const dropped = Object.keys(before).filter((t) => !(t in after));
  return { tables: Object.keys(before).length, changed, added, addedCount: Object.keys(added).length, dropped };
}

/**
 * 在 work 下拷副本、升级、对比。deps：openStore、ensurePersonalSpace（构建产物或源码里的同一份）、latestMigration。
 * 返回结果（只有数字和表名）；work 由调用方删。
 */
export async function upgradeCopy(source, work, deps) {
  const startedAt = Date.now();
  const before0 = fingerprint(source);
  const dataRoot = join(work, 'data');
  mkdirSync(dataRoot, { recursive: true });
  const { db: copy, sidecars } = openCopy(source, dataRoot);
  copy.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const before = { version: versionOf(copy), tables: tableCounts(copy) };
  copy.close();
  const result = { maybeRunning: sidecars, latest: deps.latestMigration, before: { version: before.version }, after: null, error: null, backup: null };
  try {
    const store = await deps.openStore(dataRoot);
    try {
      deps.ensurePersonalSpace(store, dataRoot);
      store.interruptActiveWork('服务重启');
      store.grants.revokeEnded();
      result.backup = { created: !!store.migration.backupPath && existsSync(store.migration.backupPath), bytes: store.migration.backupPath && existsSync(store.migration.backupPath) ? statSync(store.migration.backupPath).size : 0 };
      result.migration = { from: store.migration.from, to: store.migration.to };
    } finally {
      store.close();
    }
  } catch (error) {
    // 只留错误类型和出错的迁移号（消息里可能带 SQL 或数据，不记）
    const version = /迁移\s*(\d+)|migration\s*(\d+)/i.exec(String(error?.message ?? ''));
    result.error = { name: error?.name ?? 'Error', code: error?.code ?? null, migration: version ? Number(version[1] ?? version[2]) : null };
  }
  const db = new DatabaseSync(join(dataRoot, 'paldock.db'), { readOnly: true });
  try {
    const after = { version: versionOf(db), tables: tableCounts(db) };
    result.after = { version: after.version };
    result.rows = tableDelta(before.tables, after.tables);
    result.approvals = approvalCounts(db);
  } finally {
    db.close();
  }
  result.upToDate = result.after.version === deps.latestMigration;
  result.sourceUnchanged = JSON.stringify(fingerprint(source)) === JSON.stringify(before0);
  result.ms = Date.now() - startedAt;
  return result;
}

/** 审批严格度那一行：各值的个数，没有设置行时写「没有」。 */
export function approvalLine(a) {
  const part = (counts) => Object.entries(counts ?? {}).map(([v, n]) => `${v} ${n}`).join('、') || '没有';
  return `审批严格度（库里留着的）：角色设置 ${part(a?.role)}；单人设置 ${part(a?.solo)}`;
}

/** 退出码和最后一行。 */
export function outcome(r) {
  if (!r.sourceUnchanged) return { code: 1, line: 'FAIL  原数据目录跑前跑后不一样（名字、大小或修改时间变了）' };
  if (r.error) return { code: 1, line: `FAIL  迁移报错：${r.error.name}${r.error.migration ? `（迁移 ${r.error.migration}）` : ''}` };
  if (!r.upToDate) return { code: 1, line: `FAIL  升完是 ${r.after.version} 版，当前是 ${r.latest} 版` };
  return { code: 0, line: `PASS  ${r.before.version} → ${r.after.version}，${Object.keys(r.rows.changed).length} 张表行数变了，新增 ${r.rows.addedCount} 张表，自动备份${r.backup?.created ? '有' : '没有'}，${r.ms} 毫秒` };
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const source = opt('--data');
  if (!source) {
    console.error('用法：node scripts/ux/upgrade-check.mjs --data <数据目录> [--out 结果.json]');
    process.exit(4);
  }
  const { openStore, MIGRATIONS } = await import('../../packages/storage-sqlite/dist/index.js');
  const { ensurePersonalSpace } = await import('../../packages/application/dist/index.js');
  const work = mkdtempSync(join(tmpdir(), 'pd-upgrade-'));
  let result;
  try {
    result = await upgradeCopy(resolve(source), work, { openStore, ensurePersonalSpace, latestMigration: MIGRATIONS.at(-1).version });
  } catch (error) {
    console.error(`FAIL  起不来：${error.message}`);
    process.exit(3);
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
  const text = JSON.stringify(result, null, 2);
  if (opt('--out')) {
    // 报告的目录不在就建（设备上第一次跑时目录不存在，写报告报 ENOENT，检查本身已经过了）
    mkdirSync(dirname(resolve(opt('--out'))), { recursive: true });
    writeFileSync(resolve(opt('--out')), text);
  }
  console.log(text);
  console.log(approvalLine(result.approvals));
  const { code, line } = outcome(result);
  console.log(line);
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) void main();
