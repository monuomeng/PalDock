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

  // 要找的内容写在后面（或者说不准后面有没有写）：前面加引号的那个词是要读的文件
  it.each([
    'grep "/p/.env" -e KEY', 'grep "/p/conf/.env" -ne KEY', 'rg "/p/.env" -e KEY', 'grep "/p/.env" --regexp=KEY', 'grep "/p/.env" --rege=KEY', 'grep "/p/.env" --regexp KEY', 'grep "/p/.env" -f pats.txt', 'grep "/p/.env" --file=pats.txt', 'grep "/p/.env" --fil=pats.txt',
    'git grep "/p/.env" -e KEY', 'grep -n "/p/.env" -eKEY', 'rg "/p" --files', 'grep "//server/share/a.txt" -e x', 'grep "/p/.env" "-e" KEY', "grep \"/p/.env\" '-e' KEY", 'grep "/p/.env" -"e" KEY', 'grep "/p/.env" ""-e KEY', 'grep "/p/.env" \\-e KEY',
    'grep "/p/.env" $X', 'grep "/p/.env" "$X" KEY', 'grep "/p/.env" a$X', 'grep "/p/.env" {-e,KEY}', 'grep "/p/.env" $(echo x; echo -e) KEY', 'grep "/p/.env" `echo -e` KEY', 'grep "/p/.env" \\\n  -e KEY', 'grep "/p/.env" 2>&1 -e KEY', 'grep "/p/.env" &>out -e KEY', 'grep "/p/.env" "}" -e KEY', '# it\'s\ngrep "/p" a',
    'findstr "conf\\.env" /c:KEY', 'findstr "conf\\.env" //c:KEY', 'findstr /n "conf\\.env" /G:pats.txt', 'grep --reg KEY "/p/.env"',
  ])('倒过来写的、说不准的不动：%s', (command) => {
    for (const shell of ['posix', 'powershell', undefined] as const) expect.soft(plainPatterns(command, shell), shell).toBe(command);
  });

  it.each([
    "Select-String '.\\conf\\.env' -Patt KEY", "Select-String '.\\conf\\.env' -Pattern:KEY", "sls '.\\conf\\.env' -pa KEY", "sls '.\\conf\\.env' –Pattern KEY", "sls '.\\conf\\.env' @more", "sls '.\\conf\\.env' -Pa`tt KEY", "sls '.\\conf\\.env' `\n -Pattern KEY", "sls '.\\conf\\.env' (gci x; 1) -Pattern KEY",
    "grep '\\a\\.env' $x KEY", "Get-Content -match '\\conf\\.env'", "sls ‘a’ ‘b’ '\\conf\\.env'",
  ])('PowerShell 里倒过来写的、说不准的不动：%s', (command) => {
    expect(plainPatterns(command, 'powershell')).toBe(command);
  });

  it.each([
    ['grep -rn "/api" src --include="*.ts" 2>/dev/null | head -5', 'posix'], ['grep "/api" -rn src -A 3', 'posix'], ['rg "/api" -g \'*.ts\' --hidden src; ls -f', 'posix'], ['x=$(grep -c "/api" a.txt) && echo -e done', 'posix'], ['git grep -n "/api" -- src', 'posix'], ['grep -e "/api" -f pats.txt a.txt', 'posix'],
    ['grep -n "/api" a.txt 2>&1 | grep -e x', 'posix'], ['grep "/api" \\\n  src/a.ts', 'posix'], ['findstr /s "/api" *.ts /n', 'powershell'], ["gci src | % { sls '/api' $_ -CaseSensitive }", 'powershell'], ["sls '/api' -Path a.txt | select -First 3", 'powershell'], ["gci | where Name -match '/api'", 'powershell'],
  ] as const)('确定是搜索内容的照样换：%s', (command, shell) => {
    expect(plainPatterns(command, shell)).toBe(command.replace('/api', 'x'));
  });
});
