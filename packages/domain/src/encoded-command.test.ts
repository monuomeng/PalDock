import { describe, expect, it } from 'vitest';
import { plainEncoded } from './encoded-command.js';

const enc = (text: string) => btoa(String.fromCharCode(...Array.from(text).flatMap((c) => [c.charCodeAt(0) & 255, c.charCodeAt(0) >> 8])));

describe('powershell -EncodedCommand 换成 -Command', () => {
  it.each(['-EncodedCommand', '-encodedcommand', '-enc', '-ec', '-en', '-e', '-encod', '/enc', '–enc'])('%s 解出来', (flag) => {
    expect(plainEncoded(`powershell ${flag} ${enc('gc conf/.env')}`)).toEqual({ command: 'powershell -Command "gc conf/.env"', scripts: ['gc conf/.env'], unread: false });
  });

  it('程序名、前面的选项、加引号的值、里面带引号的、套在别的外壳里的', () => {
    const plain = (c: string) => plainEncoded(c).command;
    expect(plain(`pwsh.exe -NoProfile -ExecutionPolicy Bypass -enc "${enc('git status')}"`)).toBe('pwsh.exe -NoProfile -ExecutionPolicy Bypass -Command "git status"');
    expect(plain(`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -enc ${enc('ls')}; dir`)).toBe('"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "ls"; dir');
    expect(plain(`powershell -enc:${enc('ls')}`)).toBe('powershell -Command "ls"');
    expect(plain(`powershell -enc ${enc('gc "a b"')}`)).toBe(`powershell -Command 'gc "a b"'`);
    expect(plain(`powershell -enc ${enc(`gc "a b"; echo 'x'`)}`)).toBe(`& { gc "a b"; echo 'x' }`);
    expect(plain(`cmd /c "powershell -enc ${enc('gc conf/.env')}"`)).toBe(`cmd /c "powershell -Command 'gc conf/.env'"`);
    expect(plain(`bash -c 'powershell -enc ${enc('gc conf/.env')}'`)).toBe(`bash -c 'powershell -Command "gc conf/.env"'`);
    expect(plain(`powershell -enc ${enc('读 文件')}`)).toBe('powershell -Command "读 文件"');
  });

  it('写在 Start-Process 参数里的，用逗号分开的也算', () => {
    const [value, plain] = [enc('gc conf/.env'), `-Command 'gc conf/.env'`];
    expect(plainEncoded(`Start-Process powershell -ArgumentList "-NoProfile -enc ${value}"`).command).toBe(`Start-Process powershell -ArgumentList "-NoProfile ${plain}"`);
    for (const c of [`Start-Process powershell "-enc ${value}"`, `saps pwsh -a '-enc','${value}'`, `Start-Process powershell -ArgumentList -enc,${value}`, `saps pwsh @('-NoProfile', '-enc', '${value}')`]) expect(plainEncoded(c).scripts, c).toEqual(['gc conf/.env']);
    expect(plainEncoded("Start-Process powershell -ArgumentList '-NoProfile','-enc',$b").unread).toBe(true);
    const other = "Start-Process powershell -ArgumentList '-Command','npm test'";
    expect(plainEncoded(other)).toEqual({ command: other, scripts: [], unread: false });
  });

  it.each(['powershell -enc abc', 'powershell -EncodedCommand notbase64!!', 'powershell -enc $x', 'powershell -enc', `powershell -enc ${btoa('ls -la')}x`, `powershell -enc ${enc('a\u0000b')}`, `powershell -enc ${enc('')}`, `cmd /c "powershell -enc ${enc(`gc "a" 'b'`)}"`])('解不出来的标出来：%s', (command) => {
    expect(plainEncoded(command)).toEqual({ command, scripts: [], unread: true });
  });

  it.each(['powershell -Command "ls"', 'powershell -File a.ps1 -e abc', 'powershell -ep Bypass -c ls', 'node -e abc', 'echo powershell', 'pwsh ./x.ps1 -enc abc', 'powershell -Command "x -enc abc"'])('不相干的原样：%s', (command) => {
    expect(plainEncoded(command)).toEqual({ command, scripts: [], unread: false });
  });
});
