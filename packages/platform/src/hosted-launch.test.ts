import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { trimLog } from './hosted-launch.js';

let root: string;
let log: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'paldock-log-'));
  log = join(root, 'p.log');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('截掉日志里旧的（P6-04）', () => {
  it('只留最后几行整行，前面写一句；还开着在追加的接着写在后面，不留空洞', () => {
    const writer = openSync(log, 'a');
    try {
      for (let i = 0; i < 100; i++) writeSync(writer, `第 ${i} 行\n`);
      expect(trimLog(log, 40, '[截过]')).toBe(true);
      writeSync(writer, '截完以后的\n');
    } finally {
      closeSync(writer);
    }
    expect(readFileSync(log, 'utf8')).toBe('[截过]\n第 97 行\n第 98 行\n第 99 行\n截完以后的\n');
  });

  it('本来就不超过要留的：一个字节都不动', () => {
    writeFileSync(log, '一行\n');
    expect(trimLog(log, 7, '[截过]')).toBe(false);
    expect(readFileSync(log, 'utf8')).toBe('一行\n');
  });

  it('一行特别长，要留的那段在它中间：从中间切开也留着，不会整段没了', () => {
    for (const end of ['', '\n']) {
      writeFileSync(log, `${'x'.repeat(1000)}${end}`);
      expect(trimLog(log, 10, '[截过]')).toBe(true);
      expect(readFileSync(log, 'utf8')).toBe(`[截过]\n${'x'.repeat(10 - end.length)}${end}`);
    }
  });
});
