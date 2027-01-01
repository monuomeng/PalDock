import { describe, expect, it } from 'vitest';
import { plainPowershell } from './powershell-plain.js';
import { environmentCalls, isNetworkPath, userOnly, withoutBackticks } from './user-only.js';

describe('只能由用户批的几类', () => {
  it('网络路径：PowerShell 和 Windows 上的 bash 认，正则和长路径前缀不算', () => {
    for (const c of ['gc \\\\nas\\a\\b', 'gc "\\\\nas\\a b\\c"', 'gc //nas/a/b', 'gc \\\\?\\UNC\\nas\\a\\b', 'copy a -Destination:x \\\\nas\\a']) expect(userOnly(c, 'powershell')?.kind, c).toBe('network_path');
    for (const c of ["Select-String -Pattern '\\\\d+\\s' a.md", 'gc \\\\?\\C:\\a\\b', 'curl https://a.com/b/c', 'gc .\\a\\b']) expect(userOnly(c, 'powershell'), c).toBeNull();
    expect(userOnly('cat //nas/a/b', 'posix')).toBeNull();
    expect(userOnly('cat //nas/a/b', 'posix', true)?.kind).toBe('network_path');
  });
  it('bash 里用反斜杠写的网络路径：Windows 上和 PowerShell 里一样算，搜索词和打印的字不算', () => {
    for (const c of ["cat '\\\\nas\\a\\b'", 'cat \\\\\\\\nas\\\\a\\\\b', 'cp a "\\\\\\\\nas\\\\a\\\\"', "bash -c \"ls '\\\\\\\\nas\\\\a'\""]) {
      expect(userOnly(c, 'posix', true)?.kind, c).toBe('network_path');
      expect(userOnly(c, 'posix'), c).toBeNull();
    }
    for (const c of ["grep '\\\\foo\\bar' a", "sed 's/\\\\a\\b/x/' a", "printf '\\\\n\\tx'", 'cat "\\\\nas\\a"', "cat 'C:\\a\\b'"]) expect(userOnly(c, 'posix', true), c).toBeNull();
  });
  it('只写了主机名的也算；正则、Git Bash 里写给 Windows 程序的开关不算', () => {
    for (const c of ['gci \\\\nas', 'gci "\\\\nas\\"', 'net view \\\\nas', 'gci //nas']) expect(userOnly(c, 'powershell')?.kind, c).toBe('network_path');
    for (const c of ['rg \\\\bTODO a.md', "'a' -match '\\\\d'", 'sls \\\\w a.md', 'echo //todo']) expect(userOnly(c, 'powershell'), c).toBeNull();
    expect(userOnly('ls //nas', 'posix', true)?.kind).toBe('network_path');
    for (const c of ['cmd //c dir', 'tasklist //FI x', 'grep //todo a.md']) expect(userOnly(c, 'posix', true), c).toBeNull();
    expect(isNetworkPath('\\\\nas')).toBe(true);
  });
  it('项目自己在网络路径上：那一类不问，别的照旧', () => {
    expect(userOnly('gc \\\\nas\\a\\b', 'powershell', true, false)).toBeNull();
    expect(userOnly('Get-Clipboard', 'powershell', true, false)?.kind).toBe('clipboard');
    expect(userOnly("bash -c 'sudo ls'", 'powershell', true, false)?.kind).toBe('elevated');
  });
  it('外壳里面、加了引号的程序名也看；写在字符串里的不算', () => {
    for (const c of ["bash -c 'pbpaste'", 'sh -c "pbpaste | head -1"', 'powershell -Command "Get-Clipboard"', 'powershell.exe -NoProfile -Command Get-Clipboard', "pwsh -c 'Get-Clipboard'", 'cmd /c "powershell Get-Clipboard"', 'powershell -ExecutionPolicy Bypass -c "gcb"', "/bin/bash -lc 'a && pbpaste'"]) expect(userOnly(c)?.kind, c).toBe('clipboard');
    for (const c of ["bash -c 'sudo ls'", '"sudo" ls', 'cmd /c ""gsudo" ls"', 'cmd /c "g"sudo" ls"', 'powershell -Command "g""sudo"" ls"', 'powershell -Command "g`"sudo`" ls"', 'powershell -Command """gsudo"" ls"', 'su\\do ls', 'a && s\\udo ls', 'bash -c "su\\do ls"', 'bin\\"runas" /user:x cmd', '.\\bin\\"gsudo" ls', 'cmd /c \'bin\\"runas" /user:x cmd\'', 's""udo ls', 'su -c ls', 'su root -c "ls"', 'pkexec ls', 'gsudo ls', '. gsudo ls', 'a; . sudo ls', 'Start-Process a -Verb RunAs', "(New-Object -ComObject Shell.Application).ShellExecute('git', 'status', '', 'runas')", 'powershell -Command "Start-Process a -Verb RunAs"', '& "sudo" ls', 'a | "sudo" b', 'bash -euo pipefail -c "sudo ls"', 'eval "sudo ls"', 'iex "runas /user:x cmd"', '"C:\\Program Files\\Git\\bin\\bash.exe" -c "sudo ls"']) expect(userOnly(c)?.kind, c).toBe('elevated');
    for (const c of ['git commit -m "bash -c \'sudo x\'"', "bash -c 'echo sudo'", "bash -c 'grep -rn pbpaste a'", 'cat su', 'grep "sudo" a', 'echo "sudo"', 'bash scripts/su.sh', 'powershell -File a.ps1', 'npm run su']) expect(userOnly(c), c).toBeNull();
    expect(userOnly('bash -c "cat //nas/a/b"', 'posix', true)?.kind).toBe('network_path');
    expect(userOnly(`bash -c "npm test; node -e \\"require('child_process').execSync('pbpaste')\\""`)?.kind).toBe('clipboard');
  });
  it('Start-Process 换一个身份去跑的，每种写法都算；清单里的选项不算', () => {
    const asOther = [
      ...['-Verb RunAsUser', '-Verb Print', '-Verb:RunAsUser', '-Ver runasuser', '-Verb "RunAsUser"', '-Verb', '–Verb RunAsUser', '-Verb $v', '-Credential admin', '-Cr admin', '-Cred:$c', '-V`erb RunAsUser', '-ea Stop -Verb RunAsUser', '-What x -Nope y', '@options'].map((x) => `Start-Process git status ${x}`),
      ...['saps -Cr admin git status', 'start git status -Credential admin', 'a; Start-Process git status -Verb Print', "Start-Process git @('status') -Verb Print", 'Start-Process git status `\n -Verb RunAsUser', '& "Start-Process" git status -Verb Print', '. Start-Process git status -Verb Print', 'a; . saps git status -Cr admin'],
      ...['"-Verb" RunAsUser', '-"Verb" RunAsUser', '-V"er"b RunAsUser', "'-Credential' admin", '"-Cr" admin', '"-Verb:Print"'].map((x) => `Start-Process git status ${x}`),
      ...['powershell -Command "Start-Process git status -Verb RunAsUser"', "iex 'saps git status -Cr admin'", 'powershell Start-Process git status -Verb Print', '& { Start-Process git status -Verb Print }', 'echo "$(Start-Process git status -Verb Print)"'],
    ];
    for (const c of asOther) expect(userOnly(c, 'powershell')?.kind, c).toBe('elevated');
    const plain = ['', '-Verb open', '-Verb:Open', '-Wait -NoNewWindow', '-NNW -PassThru', '-wa 0 -ea Stop', '-Wi Hidden', '-Wo src', '-RSO out.txt', '-LoadUserProfile', '-Confirm:$false', '-ov o; git log -Verb x'].map((x) => `Start-Process git status ${x}`);
    for (const c of [...plain, "Start-Process git -ArgumentList '-C','a' -Wait", 'Start-Process git "-credential x"', 'Start-Process node "-v"', 'Start-Process node "-c" a.js', 'Start-Process git status "-Verb" open', "Start-Process git 'a-verb' x", 'echo "Start-Process git status -Verb Print"', 'git log --grep Start-Process -Verb']) expect(userOnly(c, 'powershell'), c).toBeNull();
    // cmd 的 start、macOS 上叫 start 的程序，选项是另一套
    for (const c of ['start npm run dev -p 3000', 'start "" -x a.txt']) expect(userOnly(c, 'posix'), c).toBeNull();
  });
  it('Start-Process 起的那条命令也看', () => {
    for (const c of ['Start-Process powershell -ArgumentList "-Command Get-Clipboard"', `Start-Process powershell -ArgumentList '-Command','Get-Clipboard'`, 'start powershell "-c Get-Clipboard"'])
      expect(userOnly(c, 'powershell')?.kind, c).toBe('clipboard');
    for (const c of ['Start-Process gsudo ls', 'Start-Process powershell "-Command sudo ls"', 'saps -Wait cmd -a "/c gsudo ls"']) expect(userOnly(c, 'powershell')?.kind, c).toBe('elevated');
    for (const c of ['Start-Process npm test', 'Start-Process powershell -ArgumentList "-Command npm test"', 'start "" notes-about-sudo.md']) expect(userOnly(c, 'powershell'), c).toBeNull();
  });

  it('剪贴板、提权只看命令的位置', () => {
    for (const c of ['git log | xclip -o', '. Get-Clipboard', '. powershell -Command "Get-Clipboard"', 'a; Get-Clipboard', '[Windows.Forms.Clipboard]::GetText()']) expect(userOnly(c)?.kind, c).toBe('clipboard');
    for (const c of ['echo a | xclip -selection c', 'echo a | xsel -ib', 'cat docs/pbpaste.md', 'git log --grep=sudo', 'cat sudo.md', 'find . -name sudo', 'ls . sudo', '. ./sudo.env', "echo '; sudo x'"]) expect(userOnly(c), c).toBeNull();
  });
});

it('PowerShell 的写法换成能按路径判的', () => {
  const plain = (c: string, drive?: string) => plainPowershell(c, { drive });
  expect(plain('gc .\\a\\b.md, "docs\\c d.md"')).toBe('gc ./a/b.md, "docs/c d.md"');
  expect(plain("sls -Pattern '\\d+\\.\\w' a")).toBe("Select-String -Pattern '\\d+\\.\\w' a");
  for (const [from, to] of [
    ['gc a\\\\b.txt', 'gc a/b.txt'], ['gc conf\\.en`v', 'gc conf/.env'], ['gc a`\\b.txt', 'gc a/b.txt'], ['gc "conf\\.e`nv"', 'gc "conf\\.e`nv"'], ['echo "a`" ; b"', 'echo "a`" ; b"'], ["gc 'a`b'", "gc 'a`b'"],
    ['gc -Path:.env', 'gc -Path .env'], ['gc -Path:"a b.txt"', 'gc -Path "a b.txt"'], ['gci -Recurse:$true -Force:$false a', 'gci -Recurse  a'], ['gci -Include:.env,b', 'gci -Include .env,b'], ["echo '-Path:a'", "echo '-Path:a'"],
    ['gc C:a.md', 'gc C:/a.md'], ['gc "C:a.md"', 'gc "C:/a.md"'], ['gci C:', 'gci C:/'], ['D:; gc a', 'cd D:/; gc a'], ["sls 'a:b' c", "Select-String 'a:b' c"], ['gci a | sls b', 'gci a | Select-String b'], ['echo sls', 'echo sls'], ['curl https://a.com/b//c', 'curl https://a.com/b//c'], ['git show HEAD:a.md', 'git show HEAD:a.md'],
  ] as const) expect(plain(from), from).toBe(to);
  expect(plain('gc C:a.md; gc D:a\\\\b.md; gci C:', 'c')).toBe('gc a.md; gc D:/a/b.md; gci .');
  expect(environmentCalls('[System.Environment]::GetEnvironmentVariable("A_KEY", [EnvironmentVariableTarget]::User)')).toBe('$env:A_KEY');
  expect(withoutBackticks("gc .e`nv 'a`b'")).toBe("gc .env 'a`b'");
  expect(withoutBackticks('gc a')).toBeNull();
});
