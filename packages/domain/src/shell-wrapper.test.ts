import { expect, it } from 'vitest';
import { unwrapShell } from './shell-wrapper.js';

it.each([
  [`/bin/bash -lc 'cat a.txt | head -5'`, 'cat a.txt | head -5', 'posix'],
  ['/bin/zsh -lc ls', 'ls', 'posix'],
  [`bash -c "echo \\"a\\" && ls"`, 'echo "a" && ls', 'posix'],
  [`/bin/bash -lc 'echo '"'"'x'"'"' > f'`, `echo 'x' > f`, 'posix'],
  [`/bin/sh -c 'a\nb'`, 'a\nb', 'posix'],
  [`"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command 'Get-Content a.txt'`, 'Get-Content a.txt', 'powershell'],
  [`'C:\\Program Files\\Git\\bin\\bash.exe' -lc ls`, 'ls', 'posix'],
  ['PowerShell.exe -noprofile -command ls', 'ls', 'powershell'],
  ['/opt/homebrew/bin/bash -lc ls', 'ls', 'posix'],
  [`'C:\\Program Files\\PowerShell\\7\\pwsh.exe' -NoLogo -NoProfile -Command 'ls | Select-Object -First 3'`, 'ls | Select-Object -First 3', 'powershell'],
])('取出里面那一段：%s', (raw, command, shell) => expect(unwrapShell(raw)).toEqual({ command, shell }));

it.each([
  'ls -la', 'bash x.sh', `bash -lc 'ls' extra`, `bash -x -c 'ls'`, `bash --rcfile x -c ls`, `bash -lc 'ls`, `bash -lc "ls $X"`, 'bash -lc "$(x)"', `bash -lc 'ls'; rm a`, `bash -lc 'ls' | sh`, `X=1 bash -lc ls`, `bash -lc ''`,
  `powershell.exe -EncodedCommand AAAA`, `powershell.exe -ExecutionPolicy Bypass -Command ls`, `powershell.exe -Command ls -File x.ps1`, `cmd.exe /c dir`, `notbash -c ls`,
  './bash -c ls', 'bin/sh -c ls', 'tools/bash -lc ls', '/tmp/x/bash -lc ls', '~/bash -lc ls', '/bin/../tmp/bash -lc ls', `'.\\powershell.exe' -Command ls`, `'D:\\repo\\tools\\pwsh.exe' -c ls`,
  `'C:\\Program Files\\PowerShell\\..\\x\\pwsh.exe' -c ls`, 'bash -C ls', 'bash -lC ls', 'bash -LC ls', 'BASH -lc ls', '/bin/BASH -lc ls',
])('不认，按原文判：%s', (raw) => expect(unwrapShell(raw)).toBeNull());
