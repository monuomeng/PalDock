import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyCommand, outsideReason } from './command-policy.js';

const isInside = (root: string, path: string) => {
  const rel = posix.relative(root, posix.resolve(root, path));
  return rel === '' || !rel.startsWith('..');
};
const ctx = { worktree: '/w/own', cwd: '/w/own', isInside };
const outside = (commands: readonly string[]) => commands.filter((c) => outsideReason(c, ctx) !== null);
const inside = (commands: readonly string[]) => commands.filter((c) => outsideReason(c, ctx) === null);

/** 该问的（独立审查 R6-1，监督线程 2026-12-23 定）。 */
const ASKS: Record<string, string[]> = {
  '写、删、复制到只有一段的位置': ['touch /other', 'cp -r . /tmp', 'cp a.txt /tmp/', 'mv x /mnt', 'mkdir /x', 'rm -rf /data', 'rm -rf /', 'rm -rf /*', 'ln -s /etc x', 'rsync -a . /backup', 'dd if=a of=/x', 'echo x | tee /x', 'sed -i s/a/b/ /x', 'Remove-Item /data -Recurse', 'Copy-Item a -Destination /tmp', 'Copy-Item a -Destination:/tmp', 'tar -C /opt -xf a.tar', 'tar -C/opt -xf a.tar', 'python x.py --out=/x', 'bash -c "touch /other"', 'sudo rm -rf /data', 'find /tmp -delete', 'touch "/other dir"'],
  '重定向的目标': ['echo hi > /x', 'echo hi >/x', 'echo "/api" > /x', 'cat < /x', 'rg "/api" src > /x', 'ls 2> /x'],
  '换目录': ['cd /tmp', 'cd /tmp && rm -rf *', 'pushd /tmp; touch a; popd', 'Set-Location /tmp; ni a', 'cd /', 'cd /c', 'cd /d', 'cd /other && git commit -m x'],
  'Git Bash 里的整个盘': ['ls /d', 'rm -rf /d', 'cp a /d', 'find /c -name x -delete'],
  '看外面的': ['ls /', 'cat /etc', 'grep -r x /etc', 'rg foo /', 'grep -e a -e b /etc', 'grep -rn "/users" /etc'],
  '长得像开关的根目录名': ['robocopy . /tmp', 'xcopy src /tmp /E', 'start /tmp', 'icacls /data /grant Everyone:F', 'del /q /tmp', 'copy a /tmp', 'move x /mnt', 'robocopy . /Users'],
  '搜出来、印出来的字接着当路径用': ['echo /tmp | xargs rm -rf', 'printf /data | xargs -I{} rm -rf {}', 'grep -o "/data" cfg | xargs rm -rf', 'grep -o "/data" cfg | sort | xargs rm -rf', 'echo /data | while read d; do rm -rf $d; done', "'x' | Select-String '/data' | ForEach-Object { rm $_ }", 'echo /data | % { rm $_ }', 'rm -rf $(echo /data)', 'rm -rf `echo /data`', 'bash -c "echo /data | xargs rm -rf"', 'git grep -oh "/data" | xargs rm -rf'],
  '管道下游前面隔了一层外壳': ['env', 'nohup', 'time', 'busybox', 'env -i A=1', 'nice -n 5', '/usr/bin/env'].map((w) => `echo /data | ${w} xargs rm -rf`).concat('echo /data |& xargs rm -rf', 'echo /data |& env xargs rm -rf', 'echo /data | sort | env xargs rm -rf', 'rg -o "/data" cfg | env bash', 'bash -c "echo /data | env xargs rm -rf"'),
  '分隔符例外只认那几个位置': ['cut -d , -f1 /', 'sort -t , /', 'tr a b < /', 'ls / 2', 'cp $a / $b'],
  '别的例外也只认那几个位置': ['npx vitest run /login', 'npm run build -- -t /login', 'git commit -F /msg', 'git log --output=/x', 'vite build --base=/app', 'gh api /user', 'docker exec c ls /', 'BASE_URL=/api npm run build'],
};

/** 不该多问的。 */
const FINE: Record<string, string[]> = {
  'Windows 开关': [
    'cmd /c dir /s /b', 'cmd.exe /d /s /c "npm run build"', 'C:\\Windows\\System32\\cmd.exe /c dir', 'cmd //c dir', 'dir /s /b', 'findstr /n /i foo a.txt', 'findstr /s /i /c:"foo bar" *.ts', 'xcopy src dst /E /I /Y', 'robocopy src dst /MIR /XD node_modules', 'taskkill /F /IM node.exe', 'taskkill /PID 123 /T /F', 'tasklist /fi "imagename eq node.exe"',
    'reg query HKCU\\Software /s', 'schtasks /query /fo LIST', 'icacls x /grant Everyone:F', 'runas /user:x cmd', 'copy a b /Y', 'move /Y a b', 'del /q a.txt', 'rd /s /q dist', 'rmdir /s /q dist', 'start /wait notepad', 'start "" /b node x.js', 'msbuild a.sln /t:Build /p:Configuration=Release /m', 'dotnet build /p:Version=1',
    'cd /d sub', 'tree /f', 'where /r . node.exe', 'ipconfig /all', 'timeout /t 3', 'set /a x=1+2', 'for /f %i in (a.txt) do echo %i', 'if /i "a"=="b" echo 1', 'attrib /s +r a', 'fc /b a b', 'mklink /J link target', 'powershell /c "ls"',
  ],
  搜索词: ['rg "/api" src', 'rg -n /login src', 'rg -n -e /login src', 'rg "/api" src | head', 'rg "/api" src | wc -l', 'rg "/api" src | sort | uniq -c; bash x.sh', 'rg "/api" src | node a.sh', 'rg "/api|sh" src', 'grep -rn "/users" src', `grep -rn --include='*.ts' "/users" src`, 'grep -A 3 /users a.ts', 'git grep "/health"', 'Select-String -Pattern "/api" -Path src\\*.ts', 'Select-String "/api" a.ts', 'findstr "/api" src\\a.ts', 'findstr /s "/api" *.ts'],
  '分隔符和除号': [`tr '/' '-' < a.txt`, `tr '/' '\\n' < a`, 'cut -d/ -f2 a.txt', 'cut -d / -f 2 a.txt', 'sort -t / -k 2 a.txt', 'xargs -d / < a', 'awk -F / "{print}" a.txt', 'expr 4 / 2', '$x = 10 / 2', '$x / 2', 'echo $((4 / 2))'],
  '测试名、说明、打印的字': ['npx vitest run -t /login', 'pnpm vitest run -t /login', 'npm test -- -t "/login"', 'npx playwright test --grep "/login"', 'npx playwright test --grep=/login', 'git commit -m "/foo"', 'git commit -am "/foo"', 'git log -S "/api"', 'git log --grep "/api"', 'git log --grep=/api', 'echo "/api"', 'echo "/api" > a.txt', 'printf "/api" | wc -c'],
  不是从根开始的: ['$(npm bin)/eslint .', 'cp a ${X}/foo', 'curl -s localhost:3000/api', 'git show HEAD:/a', 'echo "a / b"', `node -e "app.get('/api')"`, 'node -e "1 / 2"'],
};

describe('只有一段的绝对路径也算项目外（独立审查 R6-1）', () => {
  it.each(Object.entries(ASKS))('问：%s', (_, commands) => expect(inside(commands)).toEqual([]));
  it.each(Object.entries(FINE))('不多问：%s', (_, commands) => expect(outside(commands)).toEqual([]));

  it('项目自己就在一段的位置：里面的不算外面', () => {
    const top = { worktree: '/w', cwd: '/w', isInside };
    expect(outsideReason('git -C /w status', top)).toBeNull();
    expect(outsideReason('ls /x', top)).toBe('absolute_path');
  });

  it('归类：碰外面的删除、复制不再当成项目里的普通命令', () => {
    for (const c of ['rm -rf /data', 'cp -r . /tmp', 'cd /tmp && rm -rf *']) expect(classifyCommand(c, ctx), c).toBe('write_outside_worktree');
    expect(classifyCommand('rm -rf dist', ctx)).toBe('delete_in_worktree');
  });
});

describe('git stash push 不是推送（独立审查 R6-2）', () => {
  it('存暂存照普通本地写', () => {
    for (const c of ['git stash push', 'git stash push -u -m wip', 'git stash push -m "wip" -- src', 'git -C sub stash push', 'git stash', 'git stash pop', 'bash -c "git stash push"']) expect(classifyCommand(c, ctx), c).toBe('run_command_in_worktree');
  });
  it('同一句里另有真的推送：照样是推送', () => {
    for (const c of ['git stash push && git push', 'git push; git stash push', 'git stash push -m x; git -C sub push origin main', 'git stash; git "push"', 'git stash push && git send-pack x', 'git push origin stash']) expect(classifyCommand(c, ctx), c).toBe('push_remote');
  });
});
