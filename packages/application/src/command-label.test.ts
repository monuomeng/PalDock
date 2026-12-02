import { describe, expect, it } from 'vitest';
import { commandLabel } from './approval-conversation.js';

describe('命令审批给你看的那一行（2026-12-02 飞书复测）', () => {
  it('去掉 powershell.exe -Command 外壳、双反斜杠收成一个，开头写「运行命令」', () => {
    // 实测的审批摘要（JSON 原样）：问题卡片上原来就是这一长串
    const summary = JSON.parse(
      '"\\"C:\\\\\\\\Windows\\\\\\\\System32\\\\\\\\WindowsPowerShell\\\\\\\\v1.0\\\\\\\\powershell.exe\\" -Command \\"Get-CimInstance Win32_Process -Filter \\\\\\"Name=\'node.exe\'\\\\\\" | Where-Object { \\"\'$_.CommandLine -match \'\\"\'tools[\\\\\\\\\\\\\\\\/]tree\\\\\\\\.cjs…"',
    ) as string;
    const label = commandLabel(summary);
    expect(label.startsWith('运行命令：Get-CimInstance Win32_Process')).toBe(true);
    expect(label).not.toContain('powershell.exe');
    // 转义翻倍的反斜杠收回去：命令里本来的 [\\/] 留着，四个连着的不再有
    expect(label).not.toContain('\\\\\\\\');
    expect(label).toContain("Name='node.exe'");
  });

  it('普通命令原样，过长截断', () => {
    expect(commandLabel('npm test')).toBe('运行命令：npm test');
    expect(commandLabel('x'.repeat(200))).toBe(`运行命令：${'x'.repeat(120)}…`);
  });
});
