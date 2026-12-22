import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { backupOnVersionChange, dropProjectBackups, memoryBackups } from './memory-backups.js';

const DAY = 86_400_000;
const T0 = Date.parse('2027-01-10T08:00:00.000Z');
const roots: string[] = [];
const fresh = () => {
  const root = mkdtempSync(join(tmpdir(), 'paldock-membak-'));
  roots.push(root);
  return root;
};
afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })));

describe('记忆库的备份（V20）', () => {
  it('第一次只记版本；同一版本不备份；换了版本把项目库连 -wal、-shm 复制一份', () => {
    const root = fresh();
    writeFileSync(join(root, 'proj-ws_a.db'), 'A');
    writeFileSync(join(root, 'proj-ws_a.db-wal'), 'W');
    writeFileSync(join(root, 'memshim.pid'), '{}');
    expect(backupOnVersionChange(root, '1.0.7', T0)).toBeNull();
    expect(backupOnVersionChange(root, '1.0.7', T0 + 1000)).toBeNull();
    const made = backupOnVersionChange(root, '1.0.8', T0 + 2000);
    expect(made).toMatch(/^2027-01-10T08-00-02\.000Z-1\.0\.7$/);
    expect(readdirSync(join(root, 'backups', made!)).sort()).toEqual(['proj-ws_a.db', 'proj-ws_a.db-wal']);
    expect(readFileSync(join(root, 'engine-version'), 'utf8').trim()).toBe('1.0.8');
    expect(memoryBackups(root)).toEqual([{ name: made, at: '2027-01-10T08:00:02.000Z', deleteAt: '2027-01-24T08:00:02.000Z', projects: ['ws_a'] }]);
  });

  it('换了版本但还没有项目库：不留空目录', () => {
    const root = fresh();
    backupOnVersionChange(root, '1.0.7', T0);
    expect(backupOnVersionChange(root, '1.0.8', T0)).toBeNull();
    expect(existsSync(join(root, 'backups'))).toBe(false);
  });

  it('最多留 2 份，14 天到了删；认不出时刻的目录不动', () => {
    const root = fresh();
    writeFileSync(join(root, 'proj-ws_a.db'), 'A');
    mkdirSync(join(root, 'backups', '别人放的'), { recursive: true });
    backupOnVersionChange(root, 'v1', T0);
    backupOnVersionChange(root, 'v2', T0 + DAY);
    backupOnVersionChange(root, 'v3', T0 + 2 * DAY);
    expect(memoryBackups(root).map((b) => b.at)).toEqual([new Date(T0 + 2 * DAY).toISOString(), new Date(T0 + DAY).toISOString()]);
    backupOnVersionChange(root, 'v4', T0 + 15 * DAY + 1);
    // 第 2 天那份过了 14 天删掉；第 3 天那份还在、加上刚留的
    expect(memoryBackups(root).map((b) => b.at)).toEqual([new Date(T0 + 15 * DAY + 1).toISOString(), new Date(T0 + 2 * DAY).toISOString()]);
    expect(existsSync(join(root, 'backups', '别人放的'))).toBe(true);
  });

  it('清掉一个项目：备份里只删这个项目的文件', () => {
    const root = fresh();
    writeFileSync(join(root, 'proj-ws_a.db'), 'A');
    writeFileSync(join(root, 'proj-ws_b.db'), 'B');
    backupOnVersionChange(root, 'v1', T0);
    const made = backupOnVersionChange(root, 'v2', T0 + 1);
    dropProjectBackups(root, 'ws_a');
    expect(readdirSync(join(root, 'backups', made!))).toEqual(['proj-ws_b.db']);
    expect(memoryBackups(root)[0]?.projects).toEqual(['ws_b']);
  });
});
