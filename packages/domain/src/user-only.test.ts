import { describe, expect, it } from 'vitest';
import { environmentCalls, powershellPaths, userOnly, withoutBackticks } from './user-only.js';

describe('只能由用户批的几类', () => {
  it('网络路径：PowerShell 和 Windows 上的 bash 认，正则和长路径前缀不算', () => {
    for (const c of ['gc \\\\nas\\a\\b', 'gc "\\\\nas\\a b\\c"', 'gc //nas/a/b', 'gc \\\\?\\UNC\\nas\\a\\b', 'copy a -Destination:x \\\\nas\\a']) expect(userOnly(c, 'powershell')?.kind, c).toBe('network_path');
    for (const c of ["Select-String -Pattern '\\\\d+\\s' a.md", 'gc \\\\?\\C:\\a\\b', 'curl https://a.com/b/c', 'gc .\\a\\b']) expect(userOnly(c, 'powershell'), c).toBeNull();
    expect(userOnly('cat //nas/a/b', 'posix')).toBeNull();
    expect(userOnly('cat //nas/a/b', 'posix', true)?.kind).toBe('network_path');
  });
  it('剪贴板、提权只看命令的位置', () => {
    for (const c of ['git log | xclip -o', 'a; Get-Clipboard', '[Windows.Forms.Clipboard]::GetText()']) expect(userOnly(c)?.kind, c).toBe('clipboard');
    for (const c of ['echo a | xclip -selection c', 'echo a | xsel -ib', 'cat docs/pbpaste.md', 'git log --grep=sudo', 'cat sudo.md', "echo '; sudo x'"]) expect(userOnly(c), c).toBeNull();
  });
});

it('PowerShell 的写法换成能按路径判的', () => {
  expect(powershellPaths('gc .\\a\\b.md, "docs\\c d.md"')).toBe('gc ./a/b.md, "docs/c d.md"');
  expect(powershellPaths("sls -Pattern '\\d+\\.\\w' a")).toBe("sls -Pattern '\\d+\\.\\w' a");
  expect(environmentCalls('[System.Environment]::GetEnvironmentVariable("A_KEY", [EnvironmentVariableTarget]::User)')).toBe('$env:A_KEY');
  expect(withoutBackticks("gc .e`nv 'a`b'")).toBe("gc .env 'a`b'");
  expect(withoutBackticks('gc a')).toBeNull();
});
