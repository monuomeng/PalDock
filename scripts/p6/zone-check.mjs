/**
 * 真改一次系统时区，看开着的进程认不认得到（P6-05）。只在 GitHub 的 Windows 机器上跑：它会改整台机器的时区，跑完改回去。
 *   node scripts/p6/zone-check.mjs
 *   打包好的应用：ELECTRON_RUN_AS_NODE=1 PalDock.exe scripts/p6/zone-check.mjs
 * 先要 pnpm build。没认到退出码为 1；每一步的原始数都打出来，方便对着日志查。
 */
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { askTimeZone, localHours, watchTimeZone } from '../../packages/platform/dist/index.js';

if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true') {
  console.error('会改整台机器的时区，只在 GitHub 的 Windows 机器上跑');
  process.exit(2);
}

const tzutil = (...args) => execFileSync('tzutil', args, { encoding: 'utf8' }).trim();
const name = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const db = new DatabaseSync(':memory:');
const look = async (when) => console.log(JSON.stringify({ when, system: tzutil('/g'), node: name(), offset: new Date().getTimezoneOffset(), c: localHours(db), fresh: await askTimeZone() }));
/** 先换差几小时不一样的，再换冬天一样、夏天不一样的（凤凰城没有夏令时）。 */
const STEPS = [
  ['Hawaiian Standard Time', 'Pacific/Honolulu'],
  ['China Standard Time', 'Asia/Shanghai'],
  ['US Mountain Standard Time', 'America/Phoenix'],
  ['Mountain Standard Time', 'America/Denver'],
];
/** 按这个时区算，现在差几分钟（和 getTimezoneOffset 同号）。 */
const offsetOf = (iana) => {
  const at = new Date();
  const wall = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: iana, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(at).map((p) => [p.type, Number(p.value)]));
  return Math.round((at.getTime() - Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute)) / 60_000 - (at.getTime() % 60_000) / 60_000);
};

const original = tzutil('/g');
const changes = [];
let failed = 0;
console.log(JSON.stringify({ node: process.versions.node, electron: process.versions.electron ?? null, tz: process.env.TZ ?? null }));
await look('开始');
const stop = watchTimeZone((from, to) => changes.push([from, to]), 500);
try {
  for (const [windows, iana] of STEPS) {
    tzutil('/s', windows);
    delete process.env.TZ;
    // 只删 TZ：Node 自己认不认得到（认得到就不用我们那一套）
    console.log(JSON.stringify({ step: windows, afterDelete: name(), c: localHours(db) }));
    const before = changes.length;
    const startedAt = Date.now();
    while (changes.length === before && Date.now() - startedAt < 15_000) await sleep(100);
    const ok = changes.length === before + 1 && name() === iana && new Date().getTimezoneOffset() === offsetOf(iana) && process.env.TZ === undefined;
    if (!ok) failed++;
    console.log(JSON.stringify({ step: windows, ok, ms: Date.now() - startedAt, changes: changes.slice(before) }));
    await look(windows);
  }
} finally {
  stop();
  tzutil('/s', original);
}
console.log(failed ? `${failed} 步没认到` : '每一步都认到了');
process.exitCode = failed ? 1 : 0;
