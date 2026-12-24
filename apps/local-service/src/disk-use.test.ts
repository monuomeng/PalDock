import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { diskUse } from './disk-use.js';

let root: string;
beforeEach(() => void (root = mkdtempSync(join(tmpdir(), 'paldock-disk-'))));
afterEach(() => rmSync(root, { recursive: true, force: true }));

const put = (path: string, bytes: number) => {
  const file = join(root, 'data', path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, Buffer.alloc(bytes));
};

describe('数据目录各项占多少（P6-04）', () => {
  it('第一层的名字归到各项，没列到的归「其余」；里面多深都算；连到别处的不跟进去', async () => {
    put('paldock.db', 1000);
    put('paldock.db-wal', 20);
    put('paldock.db-shm', 3);
    put('backups/manual-1/paldock.db', 500);
    put('cleanup-backups/a.patch', 7);
    put('worktrees/w1/node_modules/a/b/c/d.js', 40);
    put('artifacts/ab/cd', 60);
    put('logs/hosted/p1.log', 80);
    put('memory/m1/x.md', 9);
    put('personal/说明.md', 11);
    put('merges/x', 5);
    put('paldock.lock', 1);
    // 工作目录里的依赖连到外面一个大目录（Windows 上是 junction）
    mkdirSync(join(root, 'elsewhere'));
    writeFileSync(join(root, 'elsewhere', 'big'), Buffer.alloc(9999));
    symlinkSync(join(root, 'elsewhere'), join(root, 'data', 'worktrees', 'w1', 'linked'), 'junction');

    const use = await diskUse(join(root, 'data'));
    expect(use.bytes).toEqual({ database: 1023, backups: 507, worktrees: 40, artifacts: 60, logs: 80, memory: 9, personal: 11, other: 6 });
    expect(use.unread).toBe(0);
    expect(use.free).toBeGreaterThan(0);
  });

  it('文件很多时不占着本地服务：算的同时别的事照常轮到', async () => {
    for (let i = 0; i < 40; i++) for (let j = 0; j < 50; j++) put(`worktrees/w/${i}/${j}`, 1);
    let turns = 0;
    const ticking = setInterval(() => turns++, 0);
    const use = await diskUse(join(root, 'data'));
    clearInterval(ticking);
    expect(use.bytes.worktrees).toBe(2000);
    expect(turns).toBeGreaterThan(5);
  });
});
