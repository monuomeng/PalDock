import { describe, expect, it } from 'vitest';
import { plainPatterns } from './search-patterns.js';

describe('搜索的内容不当成路径', () => {
  it.each([
    ['grep -rn "//api/v1/x" packages', 'grep -rn "x" packages'],
    ['rg "//host/x" src', 'rg "x" src'],
    ['git grep "\\\\\\\\server"', 'git grep "x"'],
    ["grep -n -e '\\d+\\s' a.txt | head -3", "grep -n -e 'x' a.txt | head -3"],
    ["cat a.txt | grep '/x/y'", "cat a.txt | grep 'x'"],
    ["rg -g '*.ts' -C 3 '\\bfoo' src", "rg -g '*.ts' -C 3 'x' src"],
  ])('bash：%s', (command, plain) => {
    expect(plainPatterns(command, 'posix')).toBe(plain);
  });

  it.each([
    ["Select-String -Pattern '\\d+\\s' -Path README.md", "Select-String -Pattern 'x' -Path README.md"],
    ["Select-String -Path README.md -Pattern '\\\\server\\share'", "Select-String -Path README.md -Pattern 'x'"],
    ["Get-Content a.txt | Select-String '\\d+'", "Get-Content a.txt | Select-String 'x'"],
    ["gci | ? { $_.Name -match '\\.ts$' }", "gci | ? { $_.Name -match 'x' }"],
    ['findstr /n "\\\\a" a.txt', 'findstr /n "x" a.txt'],
  ])('PowerShell：%s', (command, plain) => {
    expect(plainPatterns(command, 'powershell')).toBe(plain);
  });

  it.each([
    'grep x "//server/share/a.txt"', 'grep -f "//server/share/p" a.txt', 'grep -e x "/etc/passwd"', 'rg --files "//server/share"', 'grep --file="/etc/passwd" a', 'grep -rf "/etc/passwd" .', 'rg --pre "/tmp/x" a', 'rg --ignore-file "/etc/passwd" x',
    'grep "$(cat /etc/passwd)" a.txt', 'grep "\\`id\\`" a.txt', 'cat "//server/share/a.txt"', 'echo grep "/etc/passwd"', 'grep -n x a.txt', 'rg --regexp=x "/etc/passwd"',
  ])('要读的文件、带替换的、别的命令一个字不动：%s', (command) => {
    expect(plainPatterns(command, 'posix')).toBe(command);
  });

  it.each(["Select-String -Path '\\\\server\\share\\a.txt' -Pattern x", "Select-String x '\\\\server\\share\\a.txt'", "Get-Content '\\\\server\\share\\a.txt'", "Select-String '\\\\server\\share\\a.txt' -Pattern x", "sed s/a/b/ f \\| where { $_ -ilike '/etc/hosts' }"])('PowerShell 要读的文件不动：%s', (command) => {
    expect(plainPatterns(command, 'powershell')).toBe(command);
  });
});
