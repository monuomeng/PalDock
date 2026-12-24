/** scripts/p6/link-check.mjs：只读地数外键对不上的处数，不打印内容、不动文件。 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Database, migrate } from '@paldock/storage-sqlite';
import { afterEach, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../scripts/p6/link-check.mjs', import.meta.url));
let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('没有对不上的退出码 0；有的按表列条数、退出码 1、不带内容；不是数据库的退出码 2；文件一个字节都不变', async () => {
  dir = mkdtempSync(join(tmpdir(), 'paldock-links-'));
  const file = join(dir, 'paldock.db');
  const db = Database.open(file);
  await migrate(db);
  db.close();
  const run = (path: string) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, path], { encoding: 'utf8' });
    return { status, text: stdout + stderr };
  };
  expect(run(dir)).toMatchObject({ status: 0, text: expect.stringContaining('对不上 0 处') });
  const spoiled = new DatabaseSync(file);
  spoiled.exec(`PRAGMA foreign_keys = OFF; INSERT INTO tasks (id, workspace_id, title, status, created_at, updated_at) VALUES ('t1', '没有的', '机密标题', 'draft', 't', 't'), ('t2', '没有的', 'x', 'draft', 't', 't')`);
  spoiled.close();
  const [bytes, names] = [readFileSync(file), readdirSync(dir)];
  const found = run(file);
  expect(found).toMatchObject({ status: 1, text: expect.stringContaining('tasks -> workspaces：2') });
  expect(found.text).not.toContain('机密');
  expect(readFileSync(file).equals(bytes)).toBe(true);
  expect(readdirSync(dir)).toEqual(names);
  expect(run(SCRIPT).status).toBe(2);
});
