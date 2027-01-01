/**
 * 安装包从头走一遍（P6-08）：静默装、从旧版升上来、开着时装、只剩长任务时装、卸载、装到中文带空格的目录和别的盘。先要 pnpm build。
 *   node scripts/p6/install-check.mjs --old <旧版安装包> --new <这一版安装包> [--out 目录]     没达到预期退出码为 1
 * 会真的装和卸载 PalDock，所以只在 GitHub 的 Windows 机器上跑：别的 Windows 上直接拒绝，免得动到装着的那一份。
 * 旧版安装包由 .github/workflows/win-package.yml 的 win-install 在同一次里从旧提交现打，不从他电脑上拿。
 * 别的系统上没有安装程序：加 --rehearse 时「装」换成安装程序对正开着的 PalDock 做的那几步（请它退出、等它退），只为核对脚本自己和退出时问长任务那一段。
 * 模拟执行器、临时数据目录；只结束这个脚本自己带起来的进程。
 */
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { alive, harness, makeRepo, removeTemp, request, sleep, stopApp } from '../ux/harness.mjs';

const argv = process.argv.slice(2);
const opt = (name) => (argv.includes(name) ? resolve(argv[argv.indexOf(name) + 1]) : undefined);
const windows = process.platform === 'win32';
if (windows ? process.env.GITHUB_ACTIONS !== 'true' : !argv.includes('--rehearse')) {
  console.error('会真的安装和卸载 PalDock，只在 GitHub 的 Windows 机器上跑；别的系统上加 --rehearse 只核对脚本');
  process.exit(2);
}
const [oldSetup, newSetup, out] = [opt('--old'), opt('--new'), opt('--out')];
if (windows && ![oldSetup, newSetup].every((path) => path && existsSync(path))) throw new Error('要 --old 和 --new 两个安装包');
if (out) mkdirSync(out, { recursive: true });

/** 和 build/installer.nsh 的 PALDOCK_BUSY_CODE 一样：PalDock 没退，什么都没装。 */
const BUSY = 5;
const work = mkdtempSync(join(tmpdir(), 'pd-install-'));

const powershell = (script) =>
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true }).trim();
const json = (script, before = '') => [JSON.parse(powershell(`${before}ConvertTo-Json -Compress @(${script})`) || '[]')].flat();
const quoted = (text) => `'${text.replaceAll("'", "''")}'`;

async function until(ready, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) if (await ready()) return true;
  return !!(await ready());
}

/** 登记着的卸载项（HKCU 是当前用户，HKLM 是整台机器）。 */
const entries = (hive) => json(`Get-ItemProperty '${hive}:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | ? { $_.DisplayName -like 'PalDock*' } | Select-Object DisplayName, DisplayVersion, Publisher, UninstallString`);
/** 系统里登记的 PalDock：卸载项（当前用户和整台机器分开）、开机启动项、开始菜单里的快捷方式。 */
function registered() {
  if (!windows) return { user: [], machine: [], login: null, shortcuts: [] };
  const [login = null] = json(`(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -ErrorAction SilentlyContinue).PalDock | ? { $_ }`);
  const shortcuts = json(`Get-ChildItem ([Environment]::GetFolderPath('Programs')), ([Environment]::GetFolderPath('Desktop')) -Recurse -Filter 'PalDock*.lnk' | % { $_.FullName }`);
  return { user: entries('HKCU'), machine: entries('HKLM'), login, shortcuts };
}
const installDir = () => dirname(/^"([^"]+)"/.exec(registered().user[0]?.UninstallString ?? '')?.[1] ?? '');

/** 静默装、静默卸载最多等多久：安装程序等 PalDock 退出是 60 秒，装一次十几秒。 */
const SETUP_MS = 150_000;
/** 连同它带起来的一起结束（只用在这个脚本起的进程上）。 */
const endTree = (pid) => void spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
/** 起一个程序等它退出，返回退出码；到点没退就连它带起来的一起结束，返回「超时」。 */
async function wait(exe, args, env) {
  const child = spawn(exe, args, { env, windowsVerbatimArguments: args.some((a) => a.startsWith('/D=')), stdio: 'ignore' });
  if (await until(() => child.exitCode !== null, SETUP_MS)) return child.exitCode;
  console.log(`超时：${exe} ${args.join(' ')}；开着的窗口：${JSON.stringify(windowsOpen())}`);
  endTree(child.pid);
  await sleep(2000);
  return '超时';
}

/** 静默装，返回退出码；dir 给了就装到那里（NSIS 的规矩：/D= 在最后，不加引号）。 */
async function setup(file, h, dir) {
  if (!windows) return rehearse(h);
  const started = Date.now();
  const code = await wait(file, ['/S', '/currentuser', ...(dir ? [`/D=${dir}`] : [])], h.env);
  return { code, seconds: Math.round((Date.now() - started) / 1000) };
}
async function rehearse(h) {
  const { child } = h;
  if (!child || child.exitCode !== null) return { code: 0, seconds: 0 };
  const started = Date.now();
  h.launch({ debug: false, args: ['--quit-for-install'] });
  const code = (await until(() => child.exitCode !== null, 20_000)) ? 0 : BUSY;
  return { code, seconds: Math.round((Date.now() - started) / 1000) };
}

/** 目录里的东西；目录不在（或者正在删）就是没有。 */
function files(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return undefined;
  }
}
/** 还在跑的卸载程序：它把自己拷到临时目录再跑，名字是这几个。 */
const uninstallers = () => json(`Get-Process | ? { $_.Name -in 'Un_A', 'Au_', 'Un' } | % { $_.Name }`);

/**
 * 静默卸载，返回还剩什么，空的就是卸干净了（别的系统上只有它的第一步：请 PalDock 退出）。
 * 叫它的那个马上就返回，真正的卸载程序先删目录，再删快捷方式，最后才删登记：目录、登记、卸载程序自己都没了才算完。
 */
async function uninstall(dir, h) {
  if (!windows) return (await rehearse(h)).code === 0 ? '' : 'PalDock 没退出';
  const left = () => {
    const found = files(dir);
    if (found) return `目录 ${dir}（${found.slice(0, 8).join(' ')}）`;
    return [...entries('HKCU').map((e) => `登记 ${e.UninstallString}`), ...uninstallers().map((name) => `进程 ${name}`)].join('、');
  };
  const exe = files(dir)?.find((name) => /^Uninstall .*\.exe$/.test(name));
  if (!exe) return `没有卸载程序可跑，还剩：${left()}`;
  await wait(join(dir, exe), ['/S', '/currentuser'], h.env);
  await until(() => !files(dir), 120_000);
  let now = left();
  console.log(`卸载：等完目录以后第一眼看，还剩：${now || '没有'}`);
  await until(() => !now || !(now = left()), 60_000);
  return now;
}

/** 看得到的窗口和里面的按钮（Win32，不用界面自动化：2026-12-24 第一次在 CI 上跑，它一个框都没点到，也没说为什么）。 */
const WINDOWS = `Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class Desk {
  delegate bool Each(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each e, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, Each e, IntPtr p);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, StringBuilder l, uint f, uint t, out IntPtr r);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public class Item { public IntPtr Handle; public int Pid; public int Id; public string Class; public string Text; }
  static Item Read(IntPtr h) {
    uint pid; GetWindowThreadProcessId(h, out pid);
    var c = new StringBuilder(200); GetClassName(h, c, 200);
    var t = new StringBuilder(2000); IntPtr r; SendMessageTimeout(h, 0x000D, (IntPtr)2000, t, 2, 1000, out r);
    return new Item { Handle = h, Pid = (int)pid, Id = GetDlgCtrlID(h), Class = c.ToString(), Text = t.ToString() };
  }
  public static Item[] Tops() { var all = new List<Item>(); EnumWindows((h, p) => { if (IsWindowVisible(h)) all.Add(Read(h)); return true; }, IntPtr.Zero); return all.ToArray(); }
  public static Item[] Buttons(IntPtr top) {
    var all = new List<Item>();
    EnumChildWindows(top, (h, p) => { var i = Read(h); if (i.Class == "Button" && IsWindowVisible(h) && IsWindowEnabled(h)) all.Add(i); return true; }, IntPtr.Zero);
    return all.ToArray();
  }
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  public static void Click(IntPtr top, IntPtr button) { SetForegroundWindow(top); PostMessage(button, 0x00F5, IntPtr.Zero, IntPtr.Zero); }
  public static void Command(IntPtr top, Item button) { PostMessage(top, 0x0111, (IntPtr)button.Id, button.Handle); }
}
'@
function Owner($w) { (Get-Process -Id $w.Pid -ErrorAction SilentlyContinue).Name }
function Open-Windows { [Desk]::Tops() | % { '窗口：' + (Owner $_) + ' [' + $_.Class + '] ' + $_.Text + '；按钮：' + (([Desk]::Buttons($_.Handle) | % { [string]$_.Id + '=' + $_.Text }) -join '、') } }
`;
const windowsOpen = () => json(`& { Open-Windows; '会话：' + (Get-Process -Id $PID).SessionId }`, WINDOWS);

/**
 * 替人点窗口：卸载向导一路点「下一步」（按钮编号都是 1），PalDock 问数据的框按 answers 依次点。
 * 进程没了或到时间为止，返回点过的；没等到的带上当时开着的窗口。
 */
function click(pid, answers, seconds = 100) {
  return json(
    `& {
    $answers = [Collections.Queue]@(${answers.map(quoted).join(', ')}); $end = (Get-Date).AddSeconds(${seconds})
    $alive = { (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) -or (Get-Process | ? { $_.Name -in 'Un_A', 'Au_', 'Un' }) }
    $pressed = ''
    while ((& $alive) -and (Get-Date) -lt $end) {
      Start-Sleep -Milliseconds 700
      foreach ($w in [Desk]::Tops()) {
        $owner = Owner $w
        if ($owner -eq 'PalDock' -and $w.Text -eq '卸载 PalDock' -and $answers.Count) {
          $b = [Desk]::Buttons($w.Handle) | ? { $_.Text -eq $answers.Peek() } | Select-Object -First 1
          if ($b) { [Desk]::Click($w.Handle, $b.Handle); Start-Sleep 1; if (-not [Desk]::IsWindow($w.Handle)) { '点了：' + $answers.Dequeue() } }
        } elseif ($owner -in 'Un_A', 'Au_', 'Un') {
          $b = [Desk]::Buttons($w.Handle) | ? { $_.Id -eq 1 } | Select-Object -First 1
          if ($b) { [Desk]::Command($w.Handle, $b); if ($pressed -ne $b.Text) { $pressed = $b.Text; '向导：' + $pressed }; Start-Sleep 1 }
        }
      }
    }
    if ($answers.Count) { '没等到：' + $answers.Peek(); Open-Windows }
  }`,
    WINDOWS,
  );
}

/** 目录里每个文件（正斜杠的相对位置 → 大小、修改时间）；看的时候正好没了的跳过。 */
const stats = (dir) =>
  new Map(
    readdirSync(dir, { recursive: true }).flatMap((name) => {
      const s = statSync(join(dir, String(name)), { throwIfNoEntry: false });
      return s?.isFile() ? [[String(name).replaceAll('\\', '/'), { size: s.size, at: s.mtimeMs }]] : [];
    }),
  );
/** 前后一样就是没动过。 */
const prints = (dir) => [...stats(dir)].map(([name, s]) => `${name} ${s.size} ${s.at}`).sort();

/** 两次之间变了的文件：没了、多了、变大、变小、大小没变但又写过。 */
function changes(before, after) {
  const how = (a, b) => (!b ? '没了' : !a ? '多了' : b.size > a.size ? '变大' : b.size < a.size ? '变小' : '又写过');
  return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((name) => {
    const [a, b] = [before.get(name), after.get(name)];
    return a && b && a.size === b.size && a.at === b.at ? [] : [{ name, how: how(a, b), sizes: `${a?.size ?? '-'} → ${b?.size ?? '-'}` }];
  });
}
/** 平常退出一次就会变的：日志接着写，-wal 并回数据库，只在开着时有的几个文件没了。别的都不该动，数据库也不能没了。 */
const QUIT_CHANGES = [
  [/^logs\/(service|desktop)-[\d-]+\.log$/, ['多了', '变大']],
  [/^(paldock|memory\/proj-.+)\.db$/, ['变大', '变小', '又写过']],
  [/^(paldock|memory\/proj-.+)\.db-(wal|shm)$/, ['没了', '变大', '变小', '又写过']],
  [/^(paldock\.lock.*|external-endpoint\.json|memory\/memshim\.pid)$/, ['没了', '又写过']],
];
const byQuit = ({ name, how }) => QUIT_CHANGES.some(([pattern, hows]) => pattern.test(name) && hows.includes(how));

/** PalDock 关着的时候，库里每张表的全部内容（表名 → 按列名列出的行）。 */
function content(dataRoot) {
  const db = new DatabaseSync(join(dataRoot, 'paldock.db'));
  try {
    const names = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'`).all();
    return { check: db.prepare('PRAGMA quick_check').get().quick_check, tables: Object.fromEntries(names.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()])) };
  } finally {
    db.close();
  }
}
/** 旧库里有、新库里没有或者变了的行（只比旧库就有的列），按表给个数。 */
function lost(before, after) {
  const count = {};
  for (const [name, rows] of Object.entries(before)) {
    const columns = Object.keys(rows[0] ?? {});
    const line = (row) => JSON.stringify(columns.map((c) => (row[c] instanceof Uint8Array ? Buffer.from(row[c]).toString('hex') : row[c])));
    const now = new Set((after[name] ?? []).map(line));
    const missing = rows.filter((row) => !now.has(line(row))).length;
    if (missing) count[name] = missing;
  }
  return count;
}

/** 一套临时数据，加上起 PalDock、调它的命令。 */
function desk() {
  const h = harness({ prefix: 'pd-install-data-' });
  const repo = join(h.work, 'demo repo');
  makeRepo(repo);
  const self = {
    ...h,
    repo,
    child: undefined,
    exe: undefined,
    value: undefined,
    log() {
      const dir = join(h.dataRoot, 'logs');
      return existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith('desktop-')).map((n) => readFileSync(join(dir, n), 'utf8')).join('') : '';
    },
    async open(dir) {
      self.exe = windows ? join(dir, 'PalDock.exe') : undefined;
      self.child = h.launch({ exe: self.exe });
      const page = await h.connectPage();
      self.value = async (name, args) => {
        const result = await page.evaluate(request(name, args));
        if (!result?.ok) throw new Error(`${name}：${result?.message ?? '没有回'}`);
        return result.value;
      };
      self.page = page;
      if (!(await until(() => self.value('task.list', {}).then(() => true, () => false), 90_000))) throw new Error(`本地服务没起来：${self.child.output.slice(-800)}`);
    },
    /** 像你在托盘上点退出那样退（老版本不认得安装程序的说法，所以关窗口）。 */
    async quit() {
      await self.page.evaluate(`window.paldock.setLifecycle('exit')`);
      await h.closeMainWindow();
      if (!(await until(() => self.child.exitCode !== null, 60_000))) throw new Error('60 秒没退出');
    },
    async close() {
      if (self.child) await stopApp(self.child);
      removeTemp(h.work);
    },
  };
  return self;
}

/** 建一个任务，跑到等你看结果。 */
async function reviewable(d, goal) {
  const { task } = await d.value('task.create', { rootPath: d.repo, goal, idempotencyKey: `install-${d.exe ?? 'dev'}-${goal}`.slice(-60) });
  const now = () => d.value('task.get', { taskId: task.id });
  if (!(await until(async () => (await now()).subtask.status === 'review', 90_000))) throw new Error(`任务没做完：${(await now()).subtask.status}`);
  return now();
}

/** 建一个做完的任务。 */
async function finishTask(d, goal) {
  const { task, subtask } = await reviewable(d, goal);
  await d.value('review.decide', { subtaskId: subtask.id, expectedVersion: subtask.version, decision: 'accept' });
  return (await d.value('task.get', { taskId: task.id })).task.status;
}

/** 起一个长任务，等它开始跑，返回包装和命令的进程号。长任务只能由计划里的步骤启动。 */
async function startJob(d) {
  const ws = await d.value('workspace.add', { rootPath: d.repo });
  for (const role of ['coordinator', 'developer']) await d.value('agent.setOverride', { workspaceId: ws.id, role, executor: 'claude' });
  const [{ sessionId }] = await d.value('chat.sessions', { workspaceId: ws.id });
  await d.value('chat.send', { sessionId, text: '[mock:plan-job secs=600] 跑一个长任务', idempotencyKey: 'install-job' });
  const wait = async (what, read, ms = 60_000) => {
    let found;
    if (!(await until(async () => (found = await read()), ms))) throw new Error(`等不到${what}`);
    return found;
  };
  const taskId = await wait('任务', async () => (await d.value('task.list', {})).find((t) => t.task.title === '跑一个长任务')?.task.id);
  const plan = await wait('计划', async () => (await d.value('task.get', { taskId })).plan?.plan);
  if (plan.status === 'proposed') await d.value('plan.confirm', { planId: plan.id, expectedVersion: plan.version });
  const ask = await wait('启动审批', async () => (await d.value('attention.list', {})).find((c) => c.approval?.status === 'pending' && c.approval.summary?.includes('长任务'))?.approval);
  await d.value('approval.decide', { approvalId: ask.id, expectedVersion: ask.version, decision: 'allow_once' });
  const job = await wait('长任务开始', async () => (await d.value('process.list', { taskId })).find((p) => p.status === 'running' && p.childPid));
  return [job.pid, job.childPid];
}

/** 装好以后看得到的：谁的、哪一版、图标。 */
function face(dir) {
  const [info] = json(`(Get-Item ${quoted(join(dir, 'PalDock.exe'))}).VersionInfo | Select-Object ProductName, CompanyName, FileDescription, ProductVersion`);
  if (out) powershell(`Add-Type -AssemblyName System.Drawing; [Drawing.Icon]::ExtractAssociatedIcon(${quoted(join(dir, 'PalDock.exe'))}).ToBitmap().Save(${quoted(join(out, 'icon.png'))})`);
  return info;
}

const cases = {
  async 从旧版升上来(d, check, seen) {
    const first = await setup(oldSetup, d);
    check(first.code === 0, `装旧版的退出码是 ${first.code}`);
    let dir = windows ? installDir() : '';
    Object.assign(seen, { 装在: dir, 旧版用时: first.seconds });
    await d.open(dir);
    seen.任务 = await finishTask(d, '写一个改动');
    const ws = await d.value('workspace.add', { rootPath: d.repo });
    const todo = await d.value('todo.add', { text: '把合同寄出去' });
    check(todo.added, `待办没记上：${todo.receipt}`);
    await d.value('pref.rule', { workspaceId: null, from: '12:00', to: '13:30', days: 'workday', tier: 'quiet' });
    await d.value('steward.ruleAdd', { workspaceId: ws.id, kind: 'local_check' });
    await d.quit();
    // 开机启动：旧版的卸载程序会把登录项删掉，新版第一次打开要补回来
    if (windows) {
      const file = join(d.env.PALDOCK_USER_DATA, 'desktop-settings.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), lifecycle: 'login' }));
      powershell(`New-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name PalDock -Value ${quoted(`"${join(dir, 'PalDock.exe')}" --background`)} -Force | Out-Null`);
    }
    const before = content(d.dataRoot);
    const second = await setup(newSetup, d);
    seen.升级用时 = second.seconds;
    check(second.code === 0, `升级的退出码是 ${second.code}`);
    check(JSON.stringify(content(d.dataRoot)) === JSON.stringify(before), '装的过程动了数据');
    if (windows) {
      const now = registered();
      check(installDir() === dir, `换了地方：${installDir()}`);
      check(now.user.length === 1 && now.machine.length === 0, `卸载项：当前用户 ${now.user.length} 条，整台机器 ${now.machine.length} 条`);
      check(now.shortcuts.some((path) => path.includes('Start Menu')), '开始菜单里没有');
      Object.assign(seen, { 属性: face(dir), 发布者: now.user[0]?.Publisher, 快捷方式: now.shortcuts.length });
      check(seen.属性.ProductName === 'PalDock' && seen.属性.CompanyName === 'PalDock' && seen.属性.FileDescription === 'PalDock', '文件属性不对');
    }
    await d.open(dir);
    if (windows) check(await until(() => registered().login?.toLowerCase().includes(join(dir, 'PalDock.exe').toLowerCase()), 10_000), '开机启动那一项没补回来');
    await d.quit();
    const after = content(d.dataRoot);
    check(after.check === 'ok', `数据库检查：${after.check}`);
    seen.变了的行 = lost(before.tables, after.tables);
    seen.比过的行 = Object.fromEntries(MUST_KEEP.map((name) => [name, before.tables[name]?.length ?? 0]));
    for (const name of MUST_KEEP) {
      check(seen.比过的行[name] > 0, `${name} 里没有东西可比`);
      check(!seen.变了的行[name], `${name} 有 ${seen.变了的行[name]} 行变了`);
    }
  },

  async 开着时装(d, check, seen) {
    const dir = await fresh(d, check);
    await d.open(dir);
    await finishTask(d, '写一个改动');
    const done = await setup(newSetup, d);
    seen.用时 = done.seconds;
    check(done.code === 0, `退出码是 ${done.code}`);
    check(await until(() => d.child.exitCode !== null, 5_000), '原来那个还开着');
    check(d.log().includes('quit: installer') && d.log().includes('local service stopped'), '不是平常那样退出的');
    check(content(d.dataRoot).check === 'ok', '数据库检查没过');
    await d.open(dir);
    await d.quit();
  },

  async 有长任务时装(d, check, seen) {
    const dir = await fresh(d, check);
    await d.open(dir);
    const job = await startJob(d);
    const now = () => job.every((pid) => alive(pid));
    const reason = join(tmpdir(), 'PalDock-setup.log');
    try {
      const refused = await setup(newSetup, d);
      seen.开着时用时 = refused.seconds;
      check(refused.code === BUSY, `长任务在跑，退出码是 ${refused.code}`);
      check(d.child.exitCode === null && now(), 'PalDock 或者长任务被停掉了');
      if (windows) check(existsSync(reason) && readFileSync(reason, 'utf16le').includes('什么都没有改'), '没留原因');
      // PalDock 没了、只剩长任务自己在跑（上次崩过）：照样不动它。只结束 PalDock 这一个进程，不带子进程
      process.kill(d.child.pid, 'SIGKILL');
      await until(() => d.child.exitCode !== null || d.child.signalCode !== null, 20_000);
      check(now(), '结束 PalDock 时长任务也没了，后面这一步等于没测');
      if (windows) {
        const again = await setup(newSetup, d);
        seen.只剩长任务时用时 = again.seconds;
        check(again.code === BUSY && now(), `只剩长任务在跑，退出码是 ${again.code}，长任务${now() ? '还在' : '没了'}`);
      }
    } finally {
      for (const pid of job) if (alive(pid)) process.kill(pid, 'SIGKILL');
    }
    if (!windows) return;
    const finished = await setup(newSetup, d);
    check(finished.code === 0, `长任务结束以后再装，退出码是 ${finished.code}`);
  },

  async 卸载(d, check, seen) {
    const dir = await fresh(d, check);
    await d.open(dir);
    await finishTask(d, '写一个改动');
    await d.page.evaluate(`window.paldock.setLifecycle('login')`);
    if (windows) check(!!registered().login, '开机启动没写进去，后面这一步等于没测');
    await d.closeMainWindow();
    // 收在托盘里、没有长任务：卸载也先请它退出
    const before = stats(d.dataRoot);
    const remains = await uninstall(dir, d);
    check(!remains, `没卸干净：${remains}`);
    check(d.child.exitCode !== null && d.log().includes('quit: installer'), '不是平常那样退出的');
    const left = registered();
    check(left.user.length === 0 && left.shortcuts.length === 0 && !left.login, `留下了：${JSON.stringify(left)}`);
    const running = !windows ? [] : json(`Get-CimInstance Win32_Process | ? { $_.ExecutablePath -and $_.ExecutablePath.StartsWith(${quoted(`${dir}\\`)}) } | % { $_.Name }`);
    check(running.length === 0, `还有进程：${running.join(' ')}`);
    const changed = changes(before, stats(d.dataRoot));
    seen.变了的文件 = changed.map(({ name, how, sizes }) => `${name} ${how}（${sizes}）`);
    const odd = changed.filter((c) => !byQuit(c));
    check(odd.length === 0, `平常退出不会变的变了：${odd.map((c) => `${c.name} ${c.how}`).join('、')}`);
    const now = content(d.dataRoot);
    check(now.check === 'ok' && now.tables.tasks.some((t) => t.title === '写一个改动'), `数据库检查：${now.check}，任务：${now.tables.tasks.map((t) => t.title).join('、')}`);
    check(existsSync(join(d.env.PALDOCK_USER_DATA, 'desktop-settings.json')), '桌面设置没了');
    seen.数据文件 = before.size;
  },

  async 卸载时问数据(d, check, seen) {
    if (!windows) return;
    const dir = await fresh(d, check);
    await d.open(dir);
    await finishTask(d, '写一个改动');
    await reviewable(d, '写另一个改动，先不收');
    await d.quit();
    const mine = join(d.dataRoot, 'personal', '我的笔记.md');
    writeFileSync(mine, '自己放的');
    const all = () => JSON.stringify([prints(d.dataRoot), prints(d.env.PALDOCK_USER_DATA).filter((line) => /json /.test(line))]);
    const before = all();
    for (const answers of [['留着'], ['一起删…', '不删了']]) {
      const asker = spawn(join(dir, 'PalDock.exe'), ['--uninstall-data'], { env: d.env, stdio: 'ignore' });
      const said = click(asker.pid, answers, 60);
      check(!said.some((line) => line.startsWith('没等到')), `框没点成：${said.join(' | ')}`);
      const quit = await until(() => asker.exitCode !== null, 10_000);
      check(quit, `点完「${answers.at(-1)}」没退出`);
      if (!quit) asker.kill();
      check(all() === before, `点了「${answers.at(-1)}」，数据变了`);
    }
    // 真的像他那样点着卸载：不带 /S。卸载程序会把自己拷到临时目录再跑，换了进程，所以按名字等
    const wizard = spawn(join(dir, 'Uninstall PalDock.exe'), [], { env: d.env, stdio: 'ignore' });
    seen.点过 = click(wizard.pid, ['一起删…', '删掉，找不回来']);
    check(await until(() => !existsSync(dir), 30_000), '安装目录还在');
    check(!existsSync(join(d.dataRoot, 'paldock.db')) && !existsSync(d.env.PALDOCK_USER_DATA), '说了删，数据库或桌面设置还在');
    seen.留下 = existsSync(d.dataRoot) ? readdirSync(d.dataRoot, { recursive: true }).map(String).filter((name) => !/[\\/]\.git/.test(name)).slice(0, 20) : [];
    check(existsSync(mine), '个人空间里自己放的文件没了');
    check(seen.留下.some((name) => name.endsWith('mock-change.txt')), '没提交的改动没了');
  },

  async 中文带空格的目录(d, check, seen) {
    if (windows) await place(d, check, seen, join(work, '我的 软件', 'PalDock'));
  },

  async 别的盘(d, check, seen) {
    if (!windows) return;
    const home = parse(process.env.LOCALAPPDATA).root.toLowerCase();
    const drive = ['D:\\', 'E:\\'].find((root) => root.toLowerCase() !== home && existsSync(root));
    // 只有一个盘的机器：把一个文件夹当成 X 盘
    const made = drive ? undefined : join(work, 'drive');
    if (made) (mkdirSync(made), execFileSync('subst', ['X:', made]));
    try {
      await place(d, check, seen, join(drive ?? 'X:\\', 'pd-install-check', 'PalDock'));
    } finally {
      if (made) execFileSync('subst', ['X:', '/D']);
    }
  },
};

/** 升级以后必须一行都不变的。 */
const MUST_KEEP = ['workspaces', 'tasks', 'messages', 'todos', 'preferences', 'watch_rules'];

/** 干净地装上这一版，返回装在哪。 */
async function fresh(d, check) {
  const done = await setup(newSetup, d);
  check(done.code === 0, `第一次装的退出码是 ${done.code}`);
  return windows ? installDir() : '';
}

/** 装到指定的目录，能打开能干活；旁边名字只多几个字的目录里有程序在跑，装和卸载都不碰它。 */
async function place(d, check, seen, dir) {
  const beside = `${dir}Cache`;
  mkdirSync(beside, { recursive: true });
  copyFileSync(process.execPath, join(beside, 'node.exe'));
  const neighbour = spawn(join(beside, 'node.exe'), ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    const done = await setup(newSetup, d, dir);
    Object.assign(seen, { 装在: installDir(), 用时: done.seconds });
    check(done.code === 0 && seen.装在 === dir, `退出码 ${done.code}`);
    await d.open(dir);
    seen.任务 = await finishTask(d, '写一个改动');
    await d.quit();
    const remains = await uninstall(dir, d);
    check(!remains, `没卸干净：${remains}`);
    check(neighbour.exitCode === null && neighbour.signalCode === null, '旁边目录里的程序被结束了');
  } finally {
    neighbour.kill();
  }
}

if (windows && registered().user.length + registered().machine.length) throw new Error('这台机器上已经装着 PalDock');
let failed = 0;
for (const [name, run] of Object.entries(cases)) {
  const d = desk();
  const seen = {};
  const problems = [];
  const started = Date.now();
  try {
    await run(d, (ok, text) => void (ok || problems.push(text)), seen);
  } catch (error) {
    problems.push(error.message);
  }
  if (problems.length && d.child) problems.push(`桌面日志末尾：${d.log().slice(-600)}`);
  // 先打印这一种的结果，收尾出了什么事都不会把它盖掉
  const print = (result) => {
    const line = JSON.stringify({ case: name, ...result });
    console.log(line);
    if (out) writeFileSync(join(out, 'install-check.jsonl'), `${line}\n`, { flag: 'a' });
  };
  print({ 秒: Math.round((Date.now() - started) / 1000), ...seen, problems });
  let messy = '';
  try {
    if (d.child) await stopApp(d.child);
    // 每种都从没装过开始
    if (windows) powershell(`Get-Process | ? { $_.Name -in 'Un_A', 'Au_', 'Un' } | Stop-Process -Force -ErrorAction SilentlyContinue`);
    if (windows && installDir() !== '.') messy = await uninstall(installDir(), d);
    await d.close();
  } catch (error) {
    messy = error.message;
  }
  if (messy) print({ 收尾时没卸干净: messy });
  failed += problems.length || messy ? 1 : 0;
}
removeTemp(work);
console.log(failed ? `${failed} 种没达到预期` : '都达到预期');
// 起过的程序有没退的也不等
process.exit(failed ? 1 : 0);
