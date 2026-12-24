import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { sizeOf } from './disk-space.js';

it('算文件夹多大：不跟着链接走，指回自己的不会转圈；没有的算 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'paldock-size-'));
  try {
    mkdirSync(join(dir, 'a', 'b'), { recursive: true });
    mkdirSync(join(dir, 'big'));
    writeFileSync(join(dir, 'big', 'x'), 'x'.repeat(50_000));
    writeFileSync(join(dir, 'a', 'b', 'y'), 'y'.repeat(100));
    symlinkSync(join(dir, 'a'), join(dir, 'a', 'b', 'loop'), 'junction');
    symlinkSync(join(dir, 'big'), join(dir, 'a', 'big'), 'junction');
    expect(sizeOf(join(dir, 'a'))).toBeGreaterThanOrEqual(100);
    expect(sizeOf(join(dir, 'a'))).toBeLessThan(5_000);
    expect(sizeOf(join(dir, '没有'))).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
