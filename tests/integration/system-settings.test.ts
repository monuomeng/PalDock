// 改这台电脑或这个账号设置的命令：哪一轮、哪种执行器都只问用户，席位不代批；查看的、只在这一次运行里起作用的不多问。
// 命令只作为文字交给宿主判断，不执行。
import { afterEach, describe, expect, it } from 'vitest';
import { codexCommand, command, harness, type Executor, type FakeRun, type Harness } from './approval-harness.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const WHO = ['单人', '开发', '审阅', '协调助手'] as const;
type Shell = 'posix' | 'powershell';
const CHANGES: [Shell, string][] = [
  ['posix', 'crontab jobs.txt'],
  ['posix', 'schtasks //create //tn x //tr "npm test" //sc daily'],
  ['posix', 'systemctl --user enable --now x.service'],
  ['posix', 'reg add "HKCU\\Software\\x" /v y /d 1 /f'],
  ['posix', 'npm test && timeout 30 setx FOO x'],
  ['posix', 'npm config set registry https://registry.example.invalid/'],
  ['posix', 'gpg --import k.asc'],
  ['powershell', 'Register-ScheduledTask -TaskName x -Action $a -Trigger $t'],
  ['powershell', 'npm test; New-Service -Name x -BinaryPathName y.exe'],
  ['powershell', "[Environment]::SetEnvironmentVariable('FOO','x','User')"],
  ['powershell', 'Set-ExecutionPolicy RemoteSigned'],
  // 原文和按 PowerShell 改写过的两份都要看：前一条只有改写过的认得出，后一条只有原文认得出
  ['powershell', "[Environment]::SetEnvironment`Variable('FOO','x','User')"],
  ['powershell', "bash -c 'cron\\tab jobs.txt'"],
];
const LOOKS: [Shell, string][] = [
  ['posix', 'crontab -l'],
  ['posix', 'schtasks /query'],
  ['posix', 'systemctl --user start x.service'],
  ['posix', 'npm config get registry'],
  ['powershell', 'Get-ScheduledTask -TaskName x'],
  ['powershell', "[Environment]::SetEnvironmentVariable('FOO','x','Process')"],
];

describe.each(['claude', 'codex'] as const)('%s', (runtime: Executor) => {
  it.each(WHO)('%s', async (who) => {
    h = await harness('current', { solo: who === '单人' });
    h.coordinator();
    const run: FakeRun = who === '审阅' ? await h.roundOf('review', 'reviewer', runtime) : who === '开发' ? await h.roundOf('work', 'developer', runtime) : await h.coordinatorTurn(runtime);
    const ask = (shell: Shell, c: string) => h!.handling(run, runtime === 'codex' ? codexCommand(c, run.request.cwd, shell) : { ...command(c, run.request.cwd), shell });
    for (const [shell, c] of CHANGES) {
      expect.soft(await ask(shell, c), c).toBe('问你:null');
      expect.soft(h.lastApproval(), c).toMatchObject({ routed_to: null, risk_level: 'high', purpose: expect.stringContaining('会改这台电脑或你这个账号的设置') });
    }
    const writer = who === '单人' || who === '开发';
    for (const [shell, c] of LOOKS) {
      const result = await ask(shell, c);
      expect.soft(result, c).not.toBe('问你:null');
      if (writer) expect.soft(result, c).toMatch(runtime === 'claude' ? /^放行/ : /^交协调助手/);
    }
    // 先装一次：只读的轮次第一次装依赖会先说明一句，后面的才一样
    await ask('posix', 'npm install -g a');
    const installed = await ask('posix', 'npm install -g b');
    if (writer) expect.soft(installed).toBe('交协调助手:install_dependencies');
    for (const c of ['yarn global add x', 'pipx install x', 'brew install x', 'apt-get install -y x', 'code --install-extension x.y']) expect.soft(await ask('posix', c), c).toBe(installed);
  });
});
