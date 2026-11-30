import { readFileSync } from 'node:fs';
import { redact } from '@paldock/domain';
import { describe, expect, it } from 'vitest';
import { CODE_COLLAPSE_LINES, codeSegments, copyText, lineCount, maskSecrets, splitFences } from './dom.js';

const css = readFileSync(new URL('../../static/style.css', import.meta.url), 'utf8');

describe('统一代码块（2026-11-30）', () => {
  it('超过 8 行默认收起：行数不算末尾换行', () => {
    expect(CODE_COLLAPSE_LINES).toBe(8);
    expect(lineCount('')).toBe(0);
    expect(lineCount('a\nb\n')).toBe(2);
    expect(lineCount(Array.from({ length: 8 }, (_, i) => `l${i}`).join('\n'))).toBe(8);
    expect(lineCount(Array.from({ length: 9 }, (_, i) => `l${i}`).join('\n'))).toBeGreaterThan(CODE_COLLAPSE_LINES);
  });

  it('复制交出原文；剪贴板不可用或被拒时返回 false（界面提示手动复制）', async () => {
    let copied = '';
    const text = '  缩进保留\n$ git -C "D:/a b" status';
    expect(await copyText(text, { writeText: async (t: string) => void (copied = t) })).toBe(true);
    expect(copied).toBe(text);
    expect(await copyText(text, { writeText: () => Promise.reject(new Error('denied')) })).toBe(false);
    expect(await copyText(text, undefined)).toBe(false);
  });

  it('页面和服务端用同一个脱敏函数（packages/domain/src/redact.ts），不各写一份', () => {
    expect(maskSecrets).toBe(redact);
  });

  it('进代码块之前先遮住凭据：令牌、远端地址里的用户信息、口令', () => {
    expect(maskSecrets('git push https://ghp_0123456789abcdefghijABCDEFGHIJ@github.com/o/r.git')).not.toContain('ghp_');
    expect(maskSecrets('git clone https://abcdef0123456789abcdef@git.example.com/o/r.git')).toContain('https://[已脱敏]@git.example.com/o/r.git');
    expect(maskSecrets('password=hunter2')).toBe('password=[已脱敏]');
    expect(maskSecrets('git@github.com:o/r.git')).toBe('git@github.com:o/r.git');
  });

  it('长单词也能断行、保留缩进：代码块和行内代码都用 pre-wrap + overflow-wrap: anywhere，不写 style 属性', () => {
    expect(css).toMatch(/\.code-block pre\.code-text \{[^}]*white-space: pre-wrap;[^}]*overflow-wrap: anywhere;/);
    expect(css).toMatch(/\ncode \{[^}]*overflow-wrap: anywhere;/);
    expect(css).toMatch(/\.code-block\.collapsed pre\.code-text \{[^}]*max-height: calc\(8 \* 1\.5em/);
  });

  it('``` 代码段切出来；没闭合的围栏按普通文字', () => {
    expect(splitFences('看这里：\n```bash\nls -la\npwd\n```\n好了')).toEqual([
      { code: false, text: '看这里：\n' },
      { code: true, text: 'ls -la\npwd' },
      { code: false, text: '\n好了' },
    ]);
    expect(splitFences('只有开头 ```\nls')).toEqual([{ code: false, text: '只有开头 ```\nls' }]);
  });

  it('说明文字里的命令和路径切成行内代码：「运行：」后面、常见命令开头到行尾、带引号或不带引号的绝对路径', () => {
    expect(codeSegments(String.raw`运行：dist\snake.exe --selftest`)).toEqual([
      { code: false, text: '运行：' },
      { code: true, text: String.raw`dist\snake.exe --selftest` },
    ]);
    expect(codeSegments('跳过：cd "D:/a" && cat x')).toEqual([
      { code: false, text: '跳过：' },
      { code: true, text: 'cd "D:/a" && cat x' },
    ]);
    expect(codeSegments(String.raw`读取 D:\Design\chat-old.png、D:\Design\chat-new.png。`)).toEqual([
      { code: false, text: '读取 ' },
      { code: true, text: String.raw`D:\Design\chat-old.png` },
      { code: false, text: '、' },
      { code: true, text: String.raw`D:\Design\chat-new.png` },
      { code: false, text: '。' },
    ]);
    expect(codeSegments('审阅助手认为选色断言写反了')).toEqual([{ code: false, text: '审阅助手认为选色断言写反了' }]);
  });
});
