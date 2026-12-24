/** 一日验收的比对脚本（P6-13）：升级、恢复前后一条没变时说一致，变了说得出是哪一条、哪一格；原目录不动，记下来的没有原文。 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database, MIGRATIONS, migrate, openStore } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
// @ts-expect-error 脚本是 .mjs，没有类型
import { compare, lineOf, snapshot } from '../../scripts/p6/day-check.mjs';

type Line = { name: string; count: number; differences: string[] };
let data: string;
beforeEach(() => (data = mkdtempSync(join(tmpdir(), 'paldock-day-check-'))));
afterEach(() => rmSync(data, { recursive: true, force: true, maxRetries: 5 }));

const edit = (sql: string) => {
  const db = Database.open(join(data, 'paldock.db'));
  db.raw.exec(sql);
  db.close();
};
/** 0.5.0-p5.8 的库（第 72 版），每一组都有。 */
async function p58(): Promise<void> {
  const db = Database.open(join(data, 'paldock.db'));
  await migrate(db, { migrations: MIGRATIONS.filter((m) => m.version <= 72) });
  db.raw.exec(`
    INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('w', '编的项目', 'D:/p', 't');
    INSERT INTO sessions (id, kind, role, created_at) VALUES ('c', 'main', 'coordinator', 't');
    INSERT INTO messages (session_id, role, body, created_at) VALUES ('c', 'user', '编的一句', 't');
    INSERT INTO todos (id, workspace_id, title, importance, notify, needs_confirm, source, created_at, updated_at) VALUES ('todo_1', 'w', '编的待办甲', 2, 'me', 0, 'desk', 't', 't'), ('todo_2', 'w', '编的待办乙', 2, 'me', 0, 'desk', 't', 't');
    INSERT INTO todo_triggers (id, todo_id, kind, fire_at, next_fire_at, created_at, updated_at) VALUES ('trg_1', 'todo_1', 'once', '2027-01-01T01:00:00.000Z', '2027-01-01T01:00:00.000Z', 't', 't');
    INSERT INTO preferences (id, scope, kind, text, status, source, created_at, updated_at) VALUES ('pref_1', 'long', 'style', '编的偏好', 'active', 'own_words', 't', 't'), ('pref_2', 'long', 'style', '猜的', 'candidate', 'inferred', 't', 't');
    INSERT INTO watch_rules (id, workspace_id, kind, label, source, created_at, updated_at) VALUES ('wrule_1', 'w', 'local_check', NULL, 'desk', 't', 't');
    INSERT INTO project_status (workspace_id, stage, updated_at) VALUES ('w', 'iterating', 't');
  `);
  db.close();
}
const differences = (before: unknown) => Object.fromEntries((compare(before, snapshot(data)) as Line[]).filter((l) => l.differences.length).map((l) => [l.name, l.differences]));

it('升到最新版：全部一致；打开、响过、猜的那条清掉都不算变', async () => {
  await p58();
  const before = snapshot(data);
  const store = await openStore(data);
  expect(store.migration.from).toBe(72);
  store.close();
  edit(`UPDATE todo_triggers SET last_fired_at = 't2', next_fire_at = NULL; UPDATE todos SET version = 9, updated_at = 't2'; UPDATE watch_rules SET armed = 0; DELETE FROM preferences WHERE status = 'candidate'`);
  expect(differences(before)).toEqual({});
  expect(compare(before, snapshot(data))).toEqual(expect.arrayContaining([{ name: '待办', count: 2, differences: [] }, { name: '偏好', count: 1, differences: [] }, { name: '消息', count: 1, differences: [] }]));
});

it('改了、少了、多了：说得出是哪一条、哪一格', async () => {
  await p58();
  const before = snapshot(data);
  edit(`
    UPDATE todos SET title = '改了', due_at = '2027-01-02T00:00:00.000Z' WHERE id = 'todo_1';
    UPDATE todo_triggers SET fire_at = '2027-01-03T00:00:00.000Z';
    DELETE FROM watch_rules; DELETE FROM messages;
    INSERT INTO preferences (id, scope, kind, text, status, source, created_at, updated_at) VALUES ('pref_3', 'long', 'style', '新的', 'active', 'own_words', 't', 't');
    UPDATE project_status SET stage = 'released';
  `);
  expect(differences(before)).toEqual({ 待办: ['todo_1 的标题、截止变了'], 提醒: ['trg_1 的几点变了'], 偏好: ['多了 pref_3'], 关注规则: ['少了 wrule_1'], 项目近况: ['w 的阶段变了'], 消息: ['少了 1'] });
  expect(lineOf({ name: '待办', count: 30, differences: Array.from({ length: 12 }, (_, i) => `少了 ${i}`) })).toContain('还有 2 处');
});

it('照着命令跑一遍：原目录不动，记下来的没有原文，已经有的那份不盖掉；开着时不比', async () => {
  await p58();
  const files = () => readdirSync(data).map((name) => [name, statSync(join(data, name)).size, statSync(join(data, name)).mtimeMs]);
  const was = files();
  const out = `${data}-before.json`;
  const run = (...args: string[]) => {
    try {
      return { code: 0, text: execFileSync(process.execPath, [fileURLToPath(new URL('../../scripts/p6/day-check.mjs', import.meta.url)), ...args], { encoding: 'utf8', stdio: 'pipe' }) };
    } catch (error) {
      const { status, stdout, stderr } = error as { status: number; stdout: string; stderr: string };
      return { code: status, text: stdout + stderr };
    }
  };
  try {
    expect(run('save', '--data', data, '--out', out)).toMatchObject({ code: 0, text: expect.stringContaining('待办 2') });
    expect(files()).toEqual(was);
    expect(readFileSync(out, 'utf8')).not.toMatch(/编的|D:\/p/);
    expect(run('compare', '--data', data, '--with', out)).toMatchObject({ code: 0, text: expect.stringContaining('全部一致') });
    const again = run('save', '--data', data, '--out', out);
    expect(again.code).not.toBe(0);
    expect(again.text).toContain('已经有');
    edit(`UPDATE todos SET status = 'done' WHERE id = 'todo_2'`);
    expect(run('compare', '--data', data, '--with', out)).toMatchObject({ code: 1, text: expect.stringContaining('todo_2 的状态变了') });
    const open = Database.open(join(data, 'paldock.db'));
    open.raw.exec(`UPDATE todos SET note = 'x'`);
    try {
      expect(existsSync(join(data, 'paldock.db-wal'))).toBe(true);
      expect(run('compare', '--data', data, '--with', out)).toMatchObject({ code: 3, text: expect.stringContaining('还开着') });
    } finally {
      open.close();
    }
  } finally {
    rmSync(out, { force: true });
  }
});
