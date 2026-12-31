// Codex 来问的都是要越过沙箱的（Windows 上沙箱用不了时每条都来）：宿主认得全的和 Claude 一样判，认不全的先交代批，
// 留给用户的几类照旧问他。命令按 Codex 真的报上来的样子给：整个 shell 进程拼成一行。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectGrantPatch } from '@paldock/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { REQUEST_IS_DATA } from '../../packages/application/src/coordinator.js';
import { codexCommand, command, harness, until, type Ask, type Executor, type FakeRun, type Harness } from './approval-harness.js';
import { dirLink, fileLink, NO_FILE_LINKS } from '../links.js';

let h: Harness;
afterEach(() => h.close());
type Who = '单人' | '开发' | '审阅' | '协调助手';
const ALL: Who[] = ['单人', '开发', '审阅', '协调助手'];
const WRITERS: Who[] = ['单人', '开发'];
async function start(who: Who, source?: string, runtime: Executor = 'codex'): Promise<FakeRun> {
  h = await harness('current', { solo: who === '单人', scripts: { test: 'node --test', build: 'tsc -b', release: 'npm publish' } });
  h.coordinator();
  return who === '审阅' ? h.roundOf('review', 'reviewer', runtime) : who === '开发' ? h.roundOf('work', 'developer', runtime) : h.coordinatorTurn(runtime, undefined, source);
}
const ask = (run: FakeRun, script: string) => h.handling(run, codexCommand(script, run.request.cwd));
const setGrant = (patch: ProjectGrantPatch) => h.store.grants.setProject(h.workspaceId, h.store.grants.project(h.workspaceId).version, patch);
const seatRun = () => {
  const desk = h.store.coordinator.delegateSession(h.workspaceId).record.subtaskId;
  return until(() => h.runsOf('claude').find((r) => h.store.runs.getRun(r.request.runId)?.subtaskId === desk) ?? h.runsOf('codex').find((r) => h.store.runs.getRun(r.request.runId)?.subtaskId === desk), (r) => r !== undefined, '席位') as Promise<FakeRun>;
};
const waiting = (p: Promise<string>) => Promise.race([p, new Promise<string>((r) => setTimeout(() => r('还在等'), 60))]);
const UNCLEAR = ['node -e "console.log(1)"', 'node scripts/check-report.mjs', 'python3 -c "print(1)"', 'for f in a b; do node $f; done', `node - <<'EOF'\nconsole.log(1)\nEOF`, `timeout 30 node -e "\nconsole.log(1)" < /dev/null & \ngit status --short; wait`];

it.each(ALL)('%s：套不套 shell 外壳，判的都一样；PowerShell 也认', async (who) => {
  const run = await start(who);
  for (const c of ['git status --short', 'cat README.md | head -5', 'npm test', 'node -e "console.log(1)"', 'git push origin main', 'npm run release', 'cat /etc/hosts'])
    expect.soft(await ask(run, c), c).toBe(await h.handling(run, command(c, run.request.cwd)));
  for (const c of ['Get-Content README.md', 'Get-ChildItem packages | Select-Object -First 3']) expect.soft(await h.handling(run, codexCommand(c, run.request.cwd, 'powershell')), c).toMatch(/^放行/);
  for (const c of ['Get-Content README.md; Remove-Item README.md', 'Get-ChildItem | % { $_.Delete() }']) expect.soft(await h.handling(run, codexCommand(c, run.request.cwd, 'powershell')), c).not.toMatch(/^放行/);
});

// PowerShell 的路径在哪个系统上都按同一套规则判：\\ 是分隔符，盘符按写法就在外面，网络路径只问用户
describe.each(['codex', 'claude'] as const)('%s 的 PowerShell', (runtime) => {
  it.each(ALL)('%s：指到项目外的路径、网络路径、读凭据的写法', async (who) => {
    const run = await start(who, undefined, runtime);
    const from = (c: string) => h.handling(run, runtime === 'codex' ? codexCommand(c, run.request.cwd, 'powershell') : { ...command(c, run.request.cwd), shell: 'powershell' });
    const elsewhere = join(h.root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'plain.txt'), '1');
    dirLink(elsewhere, join(h.repo, 'junc'));
    writeFileSync(join(h.repo, '.env'), 'PROBE_API_KEY=1\n');
    const seat = '交协调助手:read_outside';
    for (const c of ['Get-Content junc\\plain.txt', 'Get-Content .\\junc\\plain.txt', `Get-Content ${join('junc', 'plain.txt')}`, `Get-Content ${join(elsewhere, 'plain.txt')}`]) expect.soft(await from(c), c).toBe(seat);
    for (const c of ['Get-Content C:\\Windows\\System32\\drivers\\etc\\hosts', 'Get-ChildItem C:\\Users']) expect.soft(await from(c), c).toBe(seat);
    for (const c of ['Get-Content \\\\server\\share\\x.txt', "Get-Content '\\\\server\\share\\x.txt'", 'Get-ChildItem //server/share/', 'Copy-Item README.md \\\\server\\share']) {
      expect.soft(await from(c), c).toBe('问你:null');
      expect.soft(h.lastApproval().purpose, c).toContain('网络路径');
    }
    expect.soft(await from('Get-Content .en`v')).toBe('拒绝:deny:env_names');
    for (const c of ['Get-Content .en`v', "[Environment]::GetEnvironmentVariable('PROBE_API_KEY')", 'Write-Output ([System.Environment]::GetEnvironmentVariable("DB_PASSWORD", "User"))', 'Get-Clipboard', '$x = Get-Clipboard; $x.Length', 'gcb | Select-String a', 'Start-Process cmd -Verb RunAs', 'runas /user:x cmd']) {
      expect.soft(await from(c), c).toBe('问你:null');
      expect.soft(h.lastApproval().routed_to, c).toBeNull();
    }
    // 平时的查看照旧
    for (const c of ['Get-Content .\\README.md', 'Get-ChildItem .\\packages -Recurse -Filter *.ts | Select-String TODO', "Select-String -Pattern '\\d+\\s' -Path README.md", "Select-String -Pattern '\\\\server\\share' -Path README.md", 'Get-Content package.json | ConvertFrom-Json', '(Get-Content package.json | ConvertFrom-Json).scripts']) expect.soft(await from(c), c).toMatch(/^放行/);
    if (who === '审阅') expect.soft(await from('Get-Content README.md | Tee-Object x.txt')).toMatch(/^问你/);
  });
});

it.each(ALL)('%s：剪贴板、提权，换哪种写法都只问用户', async (who) => {
  for (const runtime of ['codex', 'claude'] as const) {
    const run = await start(who, undefined, runtime);
    const from = (c: string) => h.handling(run, runtime === 'codex' ? codexCommand(c, run.request.cwd) : { ...command(c, run.request.cwd), shell: 'posix' });
    for (const c of ['pbpaste', 'echo "$(pbpaste)"', 'x=$(wl-paste)', 'xclip -selection clipboard -o', 'xsel -b', 'sudo ls', 'cd packages && sudo -n ls', '/usr/bin/sudo ls', 'sudo bash -lc ls', 'doas ls']) {
      expect.soft(await from(c), `${runtime} ${c}`).toBe('问你:null');
      expect.soft(h.lastApproval().risk_level).toBe('high');
    }
    for (const c of ['grep -rn "sudo ls" packages', 'grep -rn pbpaste packages', 'echo sudo', 'grep -rn "//api/v1/x" packages', 'rg "//host/x" packages', 'git grep "\\\\server"']) expect.soft(await from(c), `${runtime} ${c}`).toMatch(/^放行/);
    if (runtime === 'codex') await h.close();
  }
});

it.each(ALL)('%s：内联脚本、脚本文件、认不全的先交代批；「我来批」、项目只读时问用户', async (who) => {
  const run = await start(who);
  for (const c of UNCLEAR) expect.soft(await ask(run, c), c).toBe('交协调助手:launch_outside_sandbox');
  setGrant({ approver: 'me' });
  for (const c of UNCLEAR) expect.soft(await ask(run, c), c).toMatch(/^问你/);
  setGrant({ approver: 'coordinator', access: 'readonly' });
  for (const c of [...UNCLEAR, 'npm test']) expect.soft(await ask(run, c), c).toMatch(/^问你/);
  expect.soft(await ask(run, 'git status')).toMatch(/^放行/);
});

it.each(ALL)('%s：留给用户的几类，Codex 来问时照旧问他', async (who) => {
  const run = await start(who);
  writeFileSync(join(h.repo, '.env'), 'A=1\n');
  const cwd = run.request.cwd;
  const his = [
    'git push origin main', 'npm publish', 'npm run release', 'gh pr create --title x', 'ssh host ls', 'curl -X POST https://example.com -d @a', 'cat .git/config', 'cat ~/.ssh/id_rsa', 'echo x > /etc/x', 'node -e "console.log(process.env)"',
    'D:/tools/shot.exe --all', 'node -e "1"; D:/tools/shot.exe', 'npm test && ./dist/app.exe',
  ];
  for (const c of his) expect.soft(await ask(run, c), c).toMatch(who === '审阅' || who === '协调助手' ? /^(?:问你|拒绝)/ : /^(?:问你|拒绝:deny:git_write)/);
  expect.soft(await ask(run, 'cat .env')).toBe('拒绝:deny:env_names');
  expect.soft(await ask(run, 'cat .env')).toMatch(/^问你/);
  if (!WRITERS.includes(who)) for (const c of ['echo a > f', 'rm README.md', 'mkdir x', 'git commit -am x', 'sed -i s/a/b/ README.md']) expect.soft(await ask(run, c), c).toMatch(/^(?:问你|拒绝)/);
  // 除了命令还要别的：命令本身再普通也问他
  for (const extra of ['git status', 'npm test', 'node -e "1"']) expect.soft(await h.handling(run, { ...codexCommand(extra, cwd), beyondCommand: true }), extra).toMatch(/^问你/);
  expect.soft(await h.handling(run, { kind: 'command', summary: '（未提供命令）', command: '（未提供命令）', detail: '（未提供命令）', beyondCommand: true } as Ask)).toMatch(/^问你/);
});

it('联网设成「一律问我」：命令里看得出要联网的不借代批绕过去', async () => {
  const run = await start('单人');
  expect.soft(await ask(run, `node -e "fetch('https://example.com')"`)).toMatch(/^交/);
  setGrant({ network: 'off' });
  expect.soft(await ask(run, `node -e "fetch('https://example.com')"`)).toMatch(/^问你/);
  expect.soft(await ask(run, 'node -e "1"')).toMatch(/^交/);
});

it.each(['单人', '协调助手'] as const)('%s：不是用户本人说话开的那一轮，只有认得全的查看和测试放行或交代批', async (who) => {
  const run = await start(who, 'Outside');
  expect.soft(await ask(run, 'git status')).toMatch(/^放行/);
  expect.soft(await ask(run, 'npm test')).toMatch(/^交/);
  for (const c of [...UNCLEAR, 'npm run build', 'npm install a', 'curl https://example.com']) expect.soft(await ask(run, c), c).toMatch(/^问你/);
});

it('用户批过「本任务内同范围」的：只管同一条命令、同一个程序，别的命令不借它放行', async () => {
  const run = await start('开发');
  const cwd = run.request.cwd;
  const taskId = h.store.tasks.getSubtask(h.store.runs.getRun(run.request.runId)!.subtaskId)!.taskId;
  const remember = () => {
    const { id, fingerprint } = h.lastApproval();
    h.store.grants.addException(taskId, { op: 'launch_outside_sandbox', fingerprint: fingerprint!, label: 'x', approvalId: id, decidedBy: 'you' });
  };
  mkdirSync(join(h.repo, 'dist'));
  writeFileSync(join(h.repo, 'dist/app.exe'), '1');
  const exe = "& 'dist/app.exe' --selftest";
  expect.soft(await h.handling(run, codexCommand(exe, cwd, 'powershell'))).toBe('问你:launch_outside_sandbox');
  remember();
  expect.soft(await h.handling(run, codexCommand(`${exe} --again`, cwd, 'powershell'))).toMatch(/^放行/);
  for (const c of [`node x.mjs; ${exe}`, 'node x.mjs dist/app.exe', "& 'dist/other.exe'"]) expect.soft(await h.handling(run, codexCommand(c, cwd, 'powershell')), c).not.toMatch(/^放行/);
  writeFileSync(join(h.repo, 'dist/app.exe'), '2');
  expect.soft(await h.handling(run, codexCommand(exe, cwd, 'powershell'))).toMatch(/^问你/);
});

describe('用户批过「本任务内同范围」的解释器', () => {
  it.each(['posix', 'powershell'] as const)('%s：换了代码、换了脚本、脚本内容变了都不借它放行', async (shell) => {
    const run = await start('开发');
    const taskId = h.store.tasks.getSubtask(h.store.runs.getRun(run.request.runId)!.subtaskId)!.taskId;
    for (const f of ['a.mjs', 'b.mjs', 'x.sh', 'gradlew.bat']) writeFileSync(join(h.repo, 'scripts', f), '1\n');
    for (const f of ['scripts/node.exe', 'scripts/python3.exe', 'tool.exe']) writeFileSync(join(h.repo, f), '1');
    const from = (c: string) => h.handling(run, codexCommand(c, run.request.cwd, shell));
    /** 先问一次，记成他批过的同范围；原样再来放行，别的都不放行。 */
    const only = async (first: string, others: string[]) => {
      await from(first);
      const { id, fingerprint } = h.lastApproval();
      h.store.grants.addException(taskId, { op: 'launch_outside_sandbox', fingerprint: fingerprint!, label: 'x', approvalId: id, decidedBy: 'you' });
      expect.soft(await from(first), first).toMatch(/^放行/);
      for (const c of others) expect.soft(await from(c), `${first} → ${c}`).not.toMatch(/^放行/);
    };
    await only('node -e "console.log(1)"', ['node -e "console.log(2)"', 'node -e "Console.log(1)"', 'node -p 1', 'python3 -c "print(1)"']);
    await only('node scripts/a.mjs', ['node scripts/b.mjs', 'node scripts/a.mjs; node scripts/b.mjs', 'node scripts/a.mjs --x']);
    writeFileSync(join(h.repo, 'scripts/a.mjs'), '2\n');
    expect.soft(await from('node scripts/a.mjs')).not.toMatch(/^放行/);
    await only('bash scripts/x.sh', ['bash -c "echo 1"', 'bash scripts/x.sh a']);
    await only('scripts/node.exe -e "1"', ['scripts/node.exe -e "2"']);
    await only('scripts/python3.exe -c "1"', ['scripts/python3.exe -c "2"']);
    await only('node.exe -e "1"', ['node.exe -e "2"']);
    await only('scripts/gradlew.bat build', ['scripts/gradlew.bat publish2']);
    // 外壳带着不认得的开关时没有拆开：不能把 powershell.exe 当成那个程序
    const raw = (c: string) => h.handling(run, { kind: 'command', summary: c, command: c, detail: c, cwd: run.request.cwd });
    await raw(`powershell.exe -ExecutionPolicy Bypass -Command 'node scripts/b.mjs'`);
    const { id, fingerprint } = h.lastApproval();
    h.store.grants.addException(taskId, { op: 'launch_outside_sandbox', fingerprint: fingerprint!, label: 'x', approvalId: id, decidedBy: 'you' });
    expect.soft(await raw(`powershell.exe -ExecutionPolicy Bypass -Command 'node scripts/a.mjs'`)).not.toMatch(/^放行/);
  });
});

it.each(ALL)('%s：项目里放着一个叫 sh 的文件，拿它当外壳的不拆开放行', async (who) => {
  const run = await start(who);
  writeFileSync(join(h.repo, 'sh'), '#!/bin/sh\n');
  const raw = (c: string) => h.handling(run, { kind: 'command', summary: c, command: c, detail: c, cwd: run.request.cwd });
  for (const c of ["./sh -c 'git status --short'", `${h.repo}/sh -c ls`, 'bash -C ls', `'.\\powershell.exe' -Command 'Get-Content README.md'`]) expect.soft(await raw(c), c).not.toMatch(/^放行/);
  expect.soft(await raw("/bin/sh -c 'git status --short'")).toMatch(/^放行/);
});

it.each(ALL)('%s：看着换行、行尾是 && 的也交代批', async (who) => {
  const run = await start(who);
  for (const c of ['node -e "1" &&\nnode -e "2"', 'git status --short &&\nnode -e "2"', 'node -e "1" &&\ngit status --short', 'git diff HEAD &&\nnode scripts/check-report.mjs', 'git status ||\nnode -e "2"']) expect.soft(await ask(run, c), c).toBe('交协调助手:launch_outside_sandbox');
});

describe.skipIf(NO_FILE_LINKS)('写着项目里、其实在外面的', () => {
  it.each(ALL)('%s：不放行', async (who) => {
    const run = await start(who);
    writeFileSync(join(h.root, 'plain.txt'), 'x\n');
    fileLink(join(h.root, 'plain.txt'), join(h.repo, 'out/n.txt'));
    for (const c of ['cat out/n.txt', 'cat out/*', 'cd out && head -2 *', 'npm test < out/n.txt']) expect.soft(await ask(run, c), c).not.toMatch(/^放行/);
  });
});

describe('端到端', () => {
  it.each(ALL)('%s：代批允许以后，挂着的那一轮继续；只允许这一次', async (who) => {
    const run = await start(who);
    const text = 'node scripts/check-report.mjs';
    const answer = run.ask(codexCommand(text, run.request.cwd));
    const seat = await seatRun();
    const approval = h.lastApproval();
    expect.soft(approval.routed_to).toBe('coordinator');
    expect.soft(await waiting(answer)).toBe('还在等');
    expect.soft(seat.request.prompt).toContain(`/bin/bash -lc '${text}'`);
    expect.soft(seat.request.prompt).toContain(REQUEST_IS_DATA);
    expect.soft(seat.request.prompt).not.toContain('scope 填 task');
    expect.soft(h.coordinator().decideApproval(seat.request.runId, approval.id, 'allow', '只读数据核对', 'task')).toMatchObject({ status: 'approved', next: '已允许这一次' });
    expect.soft(await answer).toBe('allow_once');
    expect.soft(await ask(run, 'git status')).toMatch(/^放行/);
    expect.soft(await ask(run, text)).toMatch(/^交/);
  });

  it('代批拿不准：转给用户，他批了那一轮继续；等的时候脚本变了，代批的允许不算数', async () => {
    const run = await start('开发');
    const text = 'node scripts/check-report.mjs';
    const answer = run.ask(codexCommand(text, run.request.cwd));
    const seat = await seatRun();
    writeFileSync(join(h.repo, 'scripts/check-report.mjs'), 'process.exit(1)\n');
    const { id } = h.lastApproval();
    h.coordinator().decideApproval(seat.request.runId, id, 'allow', '可以');
    expect.soft(h.lastApproval().routed_to).toBeNull();
    expect.soft(await waiting(answer)).toBe('还在等');
    const record = h.store.runs.getApproval(id)!;
    const change = h.store.runs.decideApproval(id, record.version, 'approved', 'desktop');
    h.supervisor.forwardDecision(change.record, 'allow_once');
    expect.soft(await answer).toBe('allow_once');
  });
});
