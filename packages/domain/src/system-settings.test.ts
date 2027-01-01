import { describe, expect, it } from 'vitest';
import { changesSettings, installsGlobally } from './system-settings.js';

const all = (commands: readonly string[], judge: (c: string) => boolean, expected: boolean) => {
  for (const c of commands) expect.soft(judge(c), c).toBe(expected);
};
const each = (program: string, verbs: string, rest = '') => verbs.split(' ').map((v) => `${program} ${v}${rest}`);

describe('改这台电脑或这个账号的设置', () => {
  it('定时和计划任务', () => {
    all(['crontab', 'crontab -e', 'crontab jobs.txt', 'crontab -r', 'crontab -l -r', '(crontab -l; echo "0 3 * * * x") | crontab -', 'at now', 'echo x | at now + 1 hour', 'at -f a.sh 03:00', 'batch', 'echo x | batch'], changesSettings, true);
    all([...each('schtasks', '/create /change /delete //create -create', ' /tn x'), 'SCHTASKS.EXE /Create /TN x', ...each('', 'Register-ScheduledTask Unregister-ScheduledTask Set-ScheduledTask Enable-ScheduledTask Disable-ScheduledTask register-scheduledtask', ' -TaskName x')], changesSettings, true);
    all(['crontab -l', 'crontab -u me -l', 'crontab -l > a.txt', 'crontab --help', 'at -l', 'at -c 3', 'at -V', 'atq', 'schtasks', 'schtasks /query /tn x', 'schtasks /run /tn x', 'schtasks /end /tn x', 'schtasks /create /?', 'schtasks //create //?', 'Get-ScheduledTask -TaskName x', 'Start-ScheduledTask -TaskName x', 'New-ScheduledTaskTrigger -Daily -At 3am'], changesSettings, false);
  });
  it('服务和开机自启', () => {
    all([...each('sc', 'create config delete failure', ' x'), 'sc.exe \\\\host create x', ...each('systemctl', 'enable disable reenable mask unmask edit link set-default', ' x.service'), 'systemctl --user enable --now x.service', 'systemctl -H host enable x'], changesSettings, true);
    all([...each('loginctl', 'enable-linger disable-linger'), ...each('launchctl', 'load unload bootstrap bootout enable disable submit remove', ' x'), 'New-Service -Name x', 'Set-Service -Name x -StartupType Automatic', 'Remove-Service -Name x'], changesSettings, true);
    all([...each('sc', 'query queryex qc start stop', ' x'), 'sc', ...each('systemctl', 'status show cat list-units is-enabled start stop restart daemon-reload', ' x'), 'systemctl', 'systemctl --user start x.service', 'loginctl list-sessions', ...each('launchctl', 'list print kickstart', ' x'), 'Get-Service', 'Start-Service x', 'Stop-Service x', 'Restart-Service x'], changesSettings, false);
  });
  it('注册表、系统偏好、环境变量、执行策略', () => {
    all([...each('reg', 'add delete import copy restore load unload', ' "HKCU\\Software\\x" /v y'), 'REG.exe ADD HKCU\\x', ...each('defaults', 'write delete delete-all import rename', ' com.x y z'), 'defaults -currentHost write com.x y z', 'setx FOO x', 'setx.exe FOO x'], changesSettings, true);
    all(["[Environment]::SetEnvironmentVariable('FOO','x','User')", '[System.Environment]::SetEnvironmentVariable("FOO", "a,b", [System.EnvironmentVariableTarget]::Machine)', "[Environment]::SetEnvironmentVariable('FOO', $x.Replace('a','b'), $scope)", 'echo "$([Environment]::SetEnvironmentVariable(\'FOO\',\'x\',\'User\'))"', 'Set-ExecutionPolicy RemoteSigned', 'Set-ExecutionPolicy -Scope CurrentUser RemoteSigned -Force', 'set-executionpolicy -Scope:LocalMachine Bypass'], changesSettings, true);
    all([...each('reg', 'query export compare', ' HKCU\\x'), 'reg add /?', ...each('defaults', 'read domains find', ' com.x'), 'setx /?'], changesSettings, false);
    all(["[Environment]::SetEnvironmentVariable('FOO','x')", "[Environment]::SetEnvironmentVariable('FOO','a,b')", "[Environment]::SetEnvironmentVariable('FOO',$x.Replace('a','b'))", "[Environment]::SetEnvironmentVariable('FOO','x','Process')", '[Environment]::SetEnvironmentVariable("FOO", "x", [EnvironmentVariableTarget]::Process)', "$env:FOO = 'x'", 'export FOO=x', 'FOO=x npm test', 'Set-ExecutionPolicy -Scope Process Bypass', 'Set-ExecutionPolicy Bypass process', 'Set-ExecutionPolicy -Scope:Process Bypass', 'Get-ExecutionPolicy'], changesSettings, false);
  });
  it('钥匙圈和包管理器的账号配置', () => {
    all(['gpg --import k.asc', 'gpg --batch --import k.asc', 'gpg2 --import k.asc', 'gpg --delete-key x', 'gpg --delete-keys x', 'gpg --delete-secret-key x', 'gpg --delete-secret-keys x', 'gpg --delete-secret-and-public-key x'], changesSettings, true);
    for (const p of ['npm', 'pnpm']) {
      all([`${p} config set registry https://r.example.com`, `${p} config delete registry`, `${p} config rm registry`, `${p} config edit`, `${p} c set a b`, `${p} set a b`, `${p} --prefix web config set a b`, `${p} config set a b --location=user`, `${p} config set a b -g`], changesSettings, true);
      all([`${p} config set --location=project a b`, `${p} config set a b --location project`, `${p} config set a b -L project`, `${p} config get registry`, `${p} config list`, `${p} run set`, `${p} run config set`, `${p} install`, `${p} test`], changesSettings, false);
    }
    all(['gpg --list-keys', 'gpg --verify a.sig a', 'gpg --export x', 'gpg --import-options show-only --show-keys k.asc'], changesSettings, false);
  });
  it('套了一层、连着写的也认', () => {
    all(['cmd /c setx A b', 'cmd /c "schtasks /create /tn x"', 'bash -c "crontab jobs.txt"', "bash -lc 'npm test && crontab jobs.txt'", 'powershell -NoProfile -Command "New-Service -Name x"', 'powershell -Command "[Environment]::SetEnvironmentVariable(\'A\',\'b\',\'User\')"', 'powershell -Command "[Environment]::SetEnvironmentVariable(\\"A\\",\\"b\\",\\"User\\")"', 'cmd /c "powershell -Command "setx A b""', 'npm test && timeout 30 setx A b', 'env X=1 setx A b', 'npm test; setx A b', 'a | xargs setx A', '"setx" A b', 'set""x A b', '/usr/bin/crontab a', 'C:\\Windows\\System32\\setx.exe A b', 'Start-Process schtasks -ArgumentList "/create /tn x"', '$r = New-Service -Name x', 'bash <<EOF\ncrontab a\nEOF', "bash <<'EOF'\ncrontab a\nEOF", 'cat <<EOF\n$(crontab a)\nEOF', "cat > a.md <<'EOF'\nx\nEOF\ncrontab a", "powershell -Command @'\nsetx A b\n'@"], changesSettings, true);
  });
  it("@'…'@ 的正文里有单个引号：正文照旧不算，后面那条照旧认", () => {
    all(["@'\nit's a note\ncrontab -e\n'@ | Set-Content a.md", '@"\nsay "hi\ncrontab -e\n"@ | Set-Content a.md'], changesSettings, false);
    all(["@'\nit's\n'@ | Set-Content a.md\nsetx A b"], changesSettings, true);
    all(["@'\nit's a note\nbrew install x\n'@ | Set-Content a.md"], installsGlobally, false);
    all(["@'\nit's\n'@ | Set-Content a.md\nbrew install x"], installsGlobally, true);
  });
  it('套了两层的也认', () => {
    all([`bash -c "powershell -Command '[Environment]::SetEnvironmentVariable(\\"A\\",\\"b\\",\\"User\\")'"`], changesSettings, true);
  });
  it('名字只是碰巧出现的不算', () => {
    all(['cat at.txt', 'node at.js', 'echo reg add x', 'echo "schtasks /create /tn x" > notes.txt', 'grep -rn "schtasks" docs', 'rg "Register-ScheduledTask" src', 'git log --grep "crontab" -3', 'npm run service', 'npm run crontab', 'npm test -- crontab', './batch', 'scripts\\at.cmd now', 'tools/crontab a', 'which crontab', 'man crontab', "grep -rn \"SetEnvironmentVariable('A','b','User')\" docs", 'git commit -m "x\nsetx A b\n"', "cat > notes.md <<'EOF'\ncrontab -e\n`setx A b`\nEOF", 'cat > a.md <<EOF\ncrontab -e\nEOF', "@'\ncrontab -e\n'@ | Set-Content a.md", 'docker run x crontab a'], changesSettings, false);
  });
});

it('装到项目外的全局软件', () => {
  all([...each('', 'pipx brew scoop apt apt-get dnf yum gem', ' install x'), 'apt-get install -y x', 'apt-get -y install x', 'yarn global add x', 'uv tool install x', ...each('pacman', '-S -Sy -Syu -U --sync --upgrade', ' x'), 'code --install-extension x.y', 'code --install-extension=x.y', 'timeout 60 brew install x', 'bash -c "brew install x"'], installsGlobally, true);
  all([...each('', 'pipx brew scoop apt dnf yum gem', ' list'), 'pipx run x', 'apt-cache search x', 'yarn add x', 'yarn global list', 'yarn workspace add x', 'uv tool list', 'uv python install 3.12', 'uv sync', 'uv run x', ...each('pacman', '-Q -Ss -Si -Sl -Sg -Sp -Sc', ' x'), 'code --list-extensions', 'code README.md', 'echo brew install x', 'grep -rn "brew install" docs', './brew install x', 'npm test -- brew install', "cat > a.md <<'EOF'\nbrew install x\nEOF"], installsGlobally, false);
});
