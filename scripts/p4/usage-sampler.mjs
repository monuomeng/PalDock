// P4 签收「真实工作日」的占用记录（只读）：每隔一段时间采一次 PalDock 进程树的 CPU、内存、句柄、线程，
// 加上这台机器多久没有键鼠输入、免打扰状态、当天打断和外发的次数，追加到 CSV。不改数据库，不动 PalDock。
//
// 用法：node scripts/p4/usage-sampler.mjs [--every 300] [--out release/p4-acceptance/workday-usage.csv] [--db D:/software/PalDockCache/paldock.db]
// Ctrl+C 结束；中途重启 PalDock、电脑睡眠都没关系，下一次采样照常（进程不在时记 0）。
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const EVERY_S = Number(arg('every', '300'));
const OUT = arg('out', 'release/p4-acceptance/workday-usage.csv');
const DB = arg('db', 'D:/software/PalDockCache/paldock.db');

// 一次 PowerShell：PalDock.exe 及其全部子孙进程的合计，外加距离上次键鼠输入的秒数
const PS = String.raw`
$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, WorkingSetSize, PrivatePageCount, HandleCount, ThreadCount, KernelModeTime, UserModeTime
$roots = $all | Where-Object { $_.Name -eq 'PalDock.exe' } | ForEach-Object { $_.ProcessId }
$tree = @{}; foreach ($r in $roots) { $tree[$r] = $true }
do { $grew = $false; foreach ($p in $all) { if (-not $tree.ContainsKey($p.ProcessId) -and $tree.ContainsKey($p.ParentProcessId)) { $tree[$p.ProcessId] = $true; $grew = $true } } } while ($grew)
$mine = $all | Where-Object { $tree.ContainsKey($_.ProcessId) }
Add-Type -Namespace P -Name I -MemberDefinition '[StructLayout(LayoutKind.Sequential)] public struct L { public uint cbSize; public uint dwTime; } [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref L l);'
$l = New-Object P.I+L; $l.cbSize = 8; [void][P.I]::GetLastInputInfo([ref]$l)
$idle = [math]::Round(([Environment]::TickCount - $l.dwTime) / 1000)
[pscustomobject]@{
  processes = @($mine).Count
  names = (@($mine | Group-Object Name | ForEach-Object { "$($_.Name)x$($_.Count)" }) -join ' ')
  workingSetMB = [math]::Round((($mine | Measure-Object WorkingSetSize -Sum).Sum) / 1MB, 1)
  privateMB = [math]::Round((($mine | Measure-Object PrivatePageCount -Sum).Sum) / 1MB, 1)
  handles = [int](($mine | Measure-Object HandleCount -Sum).Sum)
  threads = [int](($mine | Measure-Object ThreadCount -Sum).Sum)
  cpuSeconds = [math]::Round(((($mine | Measure-Object KernelModeTime -Sum).Sum) + (($mine | Measure-Object UserModeTime -Sum).Sum)) / 1e7, 1)
  idleSeconds = $idle
} | ConvertTo-Json -Compress
`;

function sampleProcesses() {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS], { encoding: 'utf8', windowsHide: true });
  return JSON.parse(out.trim());
}

/** 免打扰状态和当天的打断、外发次数（只读连接，读完就关）。 */
function sampleDb(dayStartIso) {
  const db = new DatabaseSync(DB, { readOnly: true });
  try {
    const focus = db.prepare(`SELECT mode, until, exceptions FROM focus_state LIMIT 1`).get();
    const now = new Date().toISOString();
    const active = !!focus && (!focus.until || focus.until > now);
    const interrupts = db.prepare(`SELECT COALESCE(SUM(interrupts), 0) AS n FROM deliveries WHERE updated_at >= ?`).get(dayStartIso).n;
    const held = db.prepare(`SELECT COUNT(*) AS n FROM deliveries WHERE held = 1 AND updated_at >= ?`).get(dayStartIso).n;
    const sent = db.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE status = 'sent' AND sent_at >= ?`).get(dayStartIso).n;
    return { dnd: active ? `${focus.mode}${focus.until ? `→${focus.until}` : ''}` : 'off', interrupts, held, sent };
  } finally {
    db.close();
  }
}

const COLUMNS = ['at', 'processes', 'workingSetMB', 'privateMB', 'handles', 'threads', 'cpuSeconds', 'cpuPercent', 'idleSeconds', 'dnd', 'interruptsToday', 'heldToday', 'outboxSentToday', 'names'];
if (!existsSync(OUT)) {
  mkdirSync(dirname(OUT), { recursive: true });
  appendFileSync(OUT, `${COLUMNS.join(',')}\n`);
}
const dayStart = new Date();
dayStart.setHours(0, 0, 0, 0);
let last;

function tick() {
  const at = new Date();
  let row;
  try {
    const p = sampleProcesses();
    const d = sampleDb(dayStart.toISOString());
    // CPU 百分比按两次采样之间的 CPU 秒数除以墙钟秒数（单核为 100%）；PalDock 重启后累计值会变小，这一次记空
    const cpuPercent = last && p.cpuSeconds >= last.cpu ? (((p.cpuSeconds - last.cpu) / ((at - last.at) / 1000)) * 100).toFixed(1) : '';
    last = { cpu: p.cpuSeconds, at };
    row = [at.toISOString(), p.processes, p.workingSetMB, p.privateMB, p.handles, p.threads, p.cpuSeconds, cpuPercent, p.idleSeconds, d.dnd, d.interrupts, d.held, d.sent, `"${p.names}"`];
  } catch (e) {
    row = [at.toISOString(), '', '', '', '', '', '', '', '', '', '', '', '', `"采样失败：${String(e.message ?? e).split('\n')[0].replaceAll('"', "'")}"`];
  }
  appendFileSync(OUT, `${row.join(',')}\n`);
  console.log(row.slice(0, 10).join(' '));
}

tick();
setInterval(tick, EVERY_S * 1000);
