#!/usr/bin/env node
/**
 * 一日验收的比对（P6-13）：升级前后、恢复前后，待办、偏好、关注规则、项目近况是不是一条没变。
 *   node scripts/p6/day-check.mjs save --data <数据目录> --out <文件.json>       记一份
 *   node scripts/p6/day-check.mjs compare --data <数据目录> --with <文件.json>    和那一份比，不一样退出码 1
 *
 * 先退出 PalDock 再跑：正开着时拷出来的可能不全，会停下来说。
 * 数据目录只读文件、不打开库：拷到临时目录看，看完删掉。
 * 记下来的只有编号和每一格的指纹，没有原文；打出来的也只有编号和哪一格变了。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openCopy } from '../ux/au12-check.mjs';

/** 只比他看得到、自己定的那几格；上次响过的时刻、版本号这些跑着就会变的不比。 */
const GROUPS = {
  待办: { table: 'todos', id: ['id'], columns: { title: '标题', note: '备注', planned_on: '打算哪天做', due_at: '截止', importance: '重要', pinned_rank: '置顶', status: '状态', needs_confirm: '要不要确认', notify: '通知到哪', waiting_on: '在等谁' } },
  提醒: { table: 'todo_triggers', id: ['id'], columns: { kind: '哪一种', fire_at: '几点', rule: '重复', active_from: '从哪天', active_to: '到哪天' } },
  今日次序: { table: 'day_plans', id: ['date', 'todo_id'], columns: { rank: '第几' } },
  // 助手猜的、还没点头的到期自己会清掉，不算他的偏好
  偏好: { table: 'preferences', id: ['id'], where: `status <> 'candidate'`, columns: { kind: '哪一类', topic: '关于什么', rule: '规则', text: '内容', status: '状态', valid_until: '到什么时候' } },
  说话风格和打扰: { table: 'assistant_settings', id: ['id'], columns: { style: '风格', proactivity: '主动程度', morning_at: '简报时刻', daily_cap: '每天最多几次' } },
  关注规则: { table: 'watch_rules', id: ['id'], columns: { kind: '哪一种', label: '盯什么', paused: '暂停' } },
  项目近况: { table: 'project_status', id: ['workspace_id'], columns: { stage: '阶段', milestone_title: '里程碑', milestone_on: '里程碑日期' } },
  巡检: { table: 'inspection_sources', id: ['workspace_id'], columns: { owner: '仓库', repo: '仓库', enabled: '开关', watch: '看什么', on_hit: '发现了怎么办' } },
  项目记忆: { table: 'memory_items', id: ['id'], columns: { kind: '哪一类', status: '状态', text_hash: '内容' } },
};
/** 只看还在不在：升级和恢复之后会接着写。 */
const KEPT = { 对话: 'sessions', 消息: 'messages', 任务: 'tasks', 项目: 'workspaces' };

const mark = (value) => (value === null ? null : createHash('sha256').update(String(value)).digest('hex').slice(0, 16));
const columnsOf = (db, table) => new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name));

/** 记一份：每组一行一个编号，每格一个指纹。旧版本没有的表、没有的列不记，比的时候跳过。 */
export function snapshot(dataRoot) {
  const work = mkdtempSync(join(tmpdir(), 'pd-day-check-'));
  let db;
  try {
    let sidecars;
    ({ db, sidecars } = openCopy(dataRoot, work));
    if (sidecars) throw new Error('PalDock 还开着，或者上次没有正常退出。打开它，从托盘上退出，再跑一次');
    const groups = {};
    for (const [name, { table, id, columns, where = 'true' }] of Object.entries(GROUPS)) {
      const there = columnsOf(db, table);
      if (!there.size) continue;
      const cells = Object.keys(columns).filter((c) => there.has(c));
      groups[name] = Object.fromEntries(
        db.prepare(`SELECT * FROM "${table}" WHERE ${where}`).all().map((row) => [id.map((c) => row[c]).join(' '), Object.fromEntries(cells.map((c) => [c, mark(row[c])]))]),
      );
    }
    const kept = Object.fromEntries(Object.entries(KEPT).map(([name, table]) => [name, db.prepare(`SELECT id FROM "${table}"`).all().map((row) => String(row.id))]));
    return { version: db.prepare('SELECT max(version) AS v FROM schema_migrations').get().v, at: new Date().toISOString(), groups, kept };
  } finally {
    db?.close();
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** 每组一行：一共几条，多了、少了、变了哪几条。 */
export function compare(before, after) {
  const lines = Object.entries(before.groups).map(([name, was]) => {
    const now = after.groups[name] ?? {};
    const { columns } = GROUPS[name];
    const gone = Object.keys(was).filter((id) => !(id in now)).map((id) => `少了 ${id}`);
    const added = Object.keys(now).filter((id) => !(id in was)).map((id) => `多了 ${id}`);
    const changed = Object.keys(was).flatMap((id) => {
      if (!(id in now)) return [];
      const cells = Object.keys(was[id]).filter((c) => c in now[id] && was[id][c] !== now[id][c]);
      return cells.length ? [`${id} 的${[...new Set(cells.map((c) => columns[c]))].join('、')}变了`] : [];
    });
    return { name, count: Object.keys(was).length, differences: [...gone, ...added, ...changed] };
  });
  for (const [name, was] of Object.entries(before.kept)) {
    const now = new Set(after.kept[name]);
    lines.push({ name, count: was.length, differences: was.filter((id) => !now.has(id)).map((id) => `少了 ${id}`) });
  }
  return lines;
}

const SHOWN = 10;
export const lineOf = ({ name, count, differences }) =>
  differences.length ? `不一样  ${name}：原来 ${count} 条\n${differences.slice(0, SHOWN).map((d) => `          ${d}`).join('\n')}${differences.length > SHOWN ? `\n          还有 ${differences.length - SHOWN} 处` : ''}` : `一致    ${name}：${count} 条`;

function main() {
  const argv = process.argv.slice(2);
  const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const [verb, data] = [argv[0], opt('--data')];
  const file = verb === 'save' ? opt('--out') : opt('--with');
  if (!['save', 'compare'].includes(verb) || !data || !file) {
    console.error('用法：node scripts/p6/day-check.mjs save --data <数据目录> --out <文件.json>\n      node scripts/p6/day-check.mjs compare --data <数据目录> --with <文件.json>');
    return 2;
  }
  // 已经有的不盖掉：那可能是升级前唯一的一份
  if (verb === 'save' && existsSync(file)) {
    console.error(`${file} 已经有了，换个名字`);
    return 2;
  }
  let now;
  try {
    now = snapshot(resolve(data));
  } catch (error) {
    console.error(`没比成：${error.message}`);
    return 3;
  }
  if (verb === 'save') {
    writeFileSync(resolve(file), JSON.stringify(now, null, 1), { flag: 'wx' });
    console.log(`记下了（数据库第 ${now.version} 版）：${Object.entries(now.groups).map(([name, rows]) => `${name} ${Object.keys(rows).length}`).join('，')}`);
    return 0;
  }
  const before = JSON.parse(readFileSync(resolve(file), 'utf8'));
  const lines = compare(before, now);
  const wrong = lines.filter((l) => l.differences.length).length;
  console.log([`数据库第 ${before.version} 版 → 第 ${now.version} 版`, ...lines.map(lineOf), wrong ? `${wrong} 样不一样` : '全部一致'].join('\n'));
  return wrong ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main();
