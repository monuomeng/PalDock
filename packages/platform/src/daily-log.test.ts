import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dailyLog } from './daily-log.js';

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('按天落盘的日志', () => {
  it('按本地日期分文件，每行带时间；打开时删掉 14 天前的同前缀文件，别的文件不动', () => {
    dir = join(mkdtempSync(join(tmpdir(), 'paldock-daily-log-')), 'logs');
    let now = new Date(2026, 11, 4, 11, 0, 0);
    const old = ['service-2026-11-19.log', 'service-2026-11-20.log', 'service-2026-11-21.log', 'desktop-2026-11-01.log', 'notes.txt'];
    dailyLog(dir, 'service', () => now)('先建目录');
    for (const name of old) writeFileSync(join(dir, name), 'x');
    const log = dailyLog(dir, 'service', () => now);
    log('starting (pid 1)');
    now = new Date(2026, 11, 5, 0, 1, 0);
    log('uncaughtException: Error: boom');
    // 12 月 4 日往前 14 天是 11 月 20 日：20 日和以后的留着，19 日删掉；别的前缀和别的文件不动
    expect(readdirSync(dir).sort()).toEqual(['desktop-2026-11-01.log', 'notes.txt', 'service-2026-11-20.log', 'service-2026-11-21.log', 'service-2026-12-04.log', 'service-2026-12-05.log']);
    expect(readFileSync(join(dir, 'service-2026-12-04.log'), 'utf8')).toMatch(/^\S+Z 先建目录\n\S+Z starting \(pid 1\)\n$/);
    expect(readFileSync(join(dir, 'service-2026-12-05.log'), 'utf8')).toContain('uncaughtException: Error: boom');
  });

  it('写不进去不影响调用方', () => {
    dir = mkdtempSync(join(tmpdir(), 'paldock-daily-log-'));
    const file = join(dir, 'not-a-dir');
    writeFileSync(file, 'x');
    expect(() => dailyLog(file, 'service')('hello')).not.toThrow();
  });
});
