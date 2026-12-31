import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { arch, homedir, hostname, release, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BaseWindow, BrowserWindow, dialog, globalShortcut, ipcMain, Notification, powerMonitor, powerSaveBlocker, shell, type IpcMainInvokeEvent } from 'electron';
import { beforeRestoreName, COMMAND_NAMES, ErrorCode, type CommandName, type DataRepair, type EphemeralEvent, type FocusView, type PersistentEvent, type RendererResult } from '@paldock/contracts';
import { P2_DEFAULTS } from '@paldock/domain';
import { dailyLog, deleteCredential, IpcClient, LOCK_FILE, NOT_SENT, watchTimeZone } from '@paldock/platform';
import { APP_ORIGIN, registerAppScheme, serveRenderer } from './app-protocol.js';
import { openedHere, readBootstrap, writeBootstrap } from './bootstrap.js';
import { listBackups, restoreDialog, restoreState } from './backups.js';
import { defaultDataRoot, installDirOf, rejectDataRoot } from './data-root.js';
import { diagnosticEntries, readLogs, type DiagnosticEntry } from './diagnostic-bundle.js';
import { LIFECYCLE_MODES, loadDesktopSettings, loginItemFor, loginItemRepair, onWindowClose, PAGE_RELOADS, pageCrashDialog, quitDialog, QUIT_FOR_INSTALL_ARG, saveDesktopSettings, startsHidden, type DesktopSettings, type LifecycleMode } from './lifecycle.js';
import { interruptLink, notificationOf, shouldNotify, shouldReportShown, type InterruptEvent } from './notifications.js';
import { startPowerDiagnostics } from './power-diagnostics.js';
import { watchPresence, type Presence } from './presence.js';
import { afterAttempt, BACKUP_PICKED, chooseDialog, hasDatabase, isBackupFolder, recoveryView, rejectExistingRoot, repairStamp, startOverDialog, startOverStamp, unseenDataDialog, usedFolderDialog, type Attempt, type RecoveryAction, type RecoveryView, type Stop, type StopReason } from './recovery.js';
import { ServiceHost, type FirstStart, type HostStatus } from './service-host.js';
import { PetWindow } from './pet-window.js';
import { lockDown, secureWebPreferences } from './secure-window.js';
import { importAvatar, listAvatars, loadAvatar, removeAvatar, type AvatarInfo } from './avatar.js';
import { applyPetChange, CRASH_REBUILDS, PetChange, recordCrash, type PetSettings, type PetUpdate, type PetView } from './pet.js';
import { AppTray, focusMenuItem } from './tray.js';
import { surfaceRecorder, testSwitches } from './test-switches.js';
import { httpsUrl, revealable } from './links.js';
import { offerDataRemoval, UNINSTALL_DATA_ARG, UNINSTALL_PROFILE } from './uninstall-data.js';
import { zip } from './zip.js';

const here = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = join(here, '..', 'static');
const RENDERER_URL = `${APP_ORIGIN}/index.html`;
const PET_URL = `${APP_ORIGIN}/pet.html`;
/** 叫出桌宠快速输入的全局快捷键（P4-05）；桌宠关着时打开主窗口的对话页。 */
const PET_SHORTCUT = 'CommandOrControl+Alt+Space';

/** 渲染进程只能调用已登记的命令；即便页面被注入脚本，也拿不到令牌或 Node。 */
const RENDERER_COMMANDS = new Set<string>(COMMAND_NAMES);

registerAppScheme();
// 测试与开发用：独立的 userData（单实例锁、bootstrap.json 都在这里），不和本机已安装的 PalDock 冲突
if (process.env.PALDOCK_USER_DATA) app.setPath('userData', process.env.PALDOCK_USER_DATA);
/** 卸载程序带着来问数据的（P6-08）：自己换一个临时的 userData，真的那一份才删得掉。 */
const uninstalling = process.argv.includes(UNINSTALL_DATA_ARG) ? app.getPath('userData') : undefined;
if (uninstalling) app.setPath('userData', join(app.getPath('temp'), UNINSTALL_PROFILE));

let window: BrowserWindow | undefined;
let host: ServiceHost | undefined;
// 整个应用生命周期复用一个客户端：服务重启后用新的管道名和令牌重连，事件序号由客户端自己记住
const client = new IpcClient(
  (event: PersistentEvent) => {
    broadcast('paldock:event', event);
    refreshTray();
  },
  (event: EphemeralEvent) => {
    sendToMain('paldock:ephemeral', event);
    if (event.type === 'delivery.interrupt') notify(event);
  },
  {
    onDisconnect: () => (desktopLog('ipc disconnected, reconnecting'), void reconnect()),
    onInvalidFrame: (problem) => desktopLog(`[ipc] 跳过一帧过不了契约的：${problem}`),
  },
);
let connected = false;
let dataRoot: string | undefined;
/** 主进程这一端的连接日志：打到输出，知道数据目录后另外落盘到 <数据目录>/logs/desktop-日期.log（保留 14 天）。 */
let desktopFile: ((message: string) => void) | undefined;
function desktopLog(message: string): void {
  console.error(message);
  desktopFile?.(message);
}
const stack = (error: unknown) => (error instanceof Error ? (error.stack ?? error.message) : String(error));
// 主进程没接住的异常：只记下来，不改原来的行为（Electron 照旧弹它自己的错误框）
process.on('uncaughtExceptionMonitor', (error) => desktopLog(`uncaughtException: ${stack(error)}`));
// 没接住的 promise 拒绝：Electron 本来就只打一行警告接着跑（45.8.2 实跑确认），改成记日志
process.on('unhandledRejection', (reason) => desktopLog(`unhandledRejection: ${stack(reason)}`));
let tray: AppTray | undefined;
let pet: PetWindow | undefined;
/** 托盘菜单「退出」或系统关机：关窗口不再拦成隐藏。 */
let quitting = false;
/** 为什么退出（正常退出时写进 desktop 日志，查「它怎么没了」用）：第一个原因算数；没记上的是系统信号之类，写 other。 */
let quitReason: string | null = null;
const INSTALLER_QUIT = 'installer';
/** 退出前问服务「谁在干活」最多等多久。 */
const WORKING_WAIT_MS = 1500;
function quitFor(reason: string): void {
  quitReason ??= reason;
  app.quit();
}
const settingsPath = () => join(app.getPath('userData'), 'desktop-settings.json');
let settings: DesktopSettings = loadDesktopSettings(settingsPath());

function setLifecycle(mode: LifecycleMode): void {
  settings = { ...settings, lifecycle: mode };
  saveDesktopSettings(settingsPath(), settings);
  // 开发版（没打包）不写登录项，免得把 electron.exe 加进开机启动
  if (app.isPackaged) app.setLoginItemSettings(loginItemFor(mode));
  tray?.rebuildMenu();
}

/** 装新版、换安装目录以后，开机启动那一项补回来（只有 Windows 会丢）。 */
function repairLoginItem(): void {
  if (!app.isPackaged || process.platform !== 'win32') return;
  const item = loginItemRepair(settings.lifecycle, app.getLoginItemSettings().launchItems ?? [], process.execPath);
  if (!item) return;
  app.setLoginItemSettings(item);
  desktopLog('login item written again');
}

/** 改桌宠设置（设置页、右键菜单、托盘、拖动）：存下来，立即套用。 */
function updatePet(change: PetUpdate): void {
  const next = applyPetChange(settings.pet, change);
  const toggled = next.enabled !== settings.pet.enabled;
  settings = { ...settings, pet: next };
  saveDesktopSettings(settingsPath(), settings);
  if (toggled) tray?.rebuildMenu();
  pet?.apply();
}

const avatarsDir = () => join(app.getPath('userData'), 'avatars');

/** 桌宠页面要的：大小、减少动画、形象（导入的找不到了就回到自带的）。 */
function petView(): Omit<PetView, 'clickThrough' | 'fullscreen'> {
  const p = settings.pet;
  const avatar = p.avatar ? loadAvatar(avatarsDir(), p.avatar) : null;
  return { size: p.size, reducedMotion: p.reducedMotion, avatar, locked, walk: p.walk, sounds: p.sounds, volume: p.volume, bubbleDwell: p.bubbleDwell };
}

/** 现在是否锁屏；变了就推给桌宠（锁屏时气泡整个不露正文）。 */
let locked = false;
/** 最近一次的锁屏、空闲（全屏变了时连同它一起报给服务）。 */
let presence: Presence | undefined;
/** 前台全屏（只在 Windows 上算忙）。 */
let busy = false;

/** 在跑的长任务数（AU-14，服务告诉的）：退出前问你；设置开着时不让电脑自动睡眠。 */
let runningJobs = 0;
let awakeBlocker: number | undefined;

function onJobs(running: number): void {
  runningJobs = running;
  const want = running > 0 && settings.keepAwakeForJobs;
  if (want && awakeBlocker === undefined) awakeBlocker = powerSaveBlocker.start('prevent-app-suspension');
  if (!want && awakeBlocker !== undefined) {
    powerSaveBlocker.stop(awakeBlocker);
    awakeBlocker = undefined;
  }
}

/** 设置页的桌面外壳部分；和渲染进程 api.ts 的 DesktopView 同形。 */
function desktopView(): { lifecycle: LifecycleMode; packaged: boolean; keepAwakeForJobs: boolean; pet: PetSettings; avatars: AvatarInfo[]; shortcut: string } {
  return { lifecycle: settings.lifecycle, packaged: app.isPackaged, keepAwakeForJobs: settings.keepAwakeForJobs, pet: settings.pet, avatars: listAvatars(avatarsDir()), shortcut: PET_SHORTCUT };
}

function summonPet(): void {
  if (pet?.summon()) return;
  showWindow('#/chat');
}

/** 给他看过的那几份诊断：存的时候从这里取，看到什么就存什么。 */
let diagnostics: DiagnosticEntry[] = [];

/** 诊断包的内容（P6-06）。服务没起来也能做，少问服务的那几份。不联网。 */
async function collectDiagnostics(): Promise<DiagnosticEntry[]> {
  const [facts, projects] = connected
    ? await Promise.all([client.request('service.diagnosticFacts', {}).catch(() => undefined), client.request('workspace.list', {}).catch(() => [])])
    : [undefined, []];
  const status = lastStatus as { state?: string; reason?: string } | undefined;
  return diagnosticEntries({
    program: {
      版本: app.getVersion(),
      安装版: app.isPackaged,
      系统: process.platform,
      系统版本: release(),
      处理器: arch(),
      内存字节: totalmem(),
      Electron: process.versions.electron,
      Node: process.versions.node,
      本地服务: status?.state ?? null,
      停下的原因: status?.reason ?? null,
      关窗口后: settings.lifecycle,
      长任务时不睡眠: settings.keepAwakeForJobs,
      桌宠: settings.pet.enabled,
    },
    facts,
    logs: dataRoot ? readLogs(join(dataRoot, 'logs')) : [],
    // 打包后是 app.asar，开发时是仓库根目录：两边程序都在它下面
    programDir: app.isPackaged ? app.getAppPath() : join(app.getAppPath(), '..', '..'),
    places: [
      ...projects.map((w, i) => ({ path: w.rootPath, name: `项目 ${i + 1}` })),
      ...(dataRoot ? [{ path: dataRoot, name: '数据目录' }] : []),
      { path: app.getAppPath(), name: '程序目录' },
      { path: homedir(), name: '个人文件夹' },
      { path: hostname(), name: '这台电脑' },
    ],
  });
}

/** 当前的免打扰（托盘菜单用），随托盘一起刷新。 */
let focus: FocusView | undefined;

function setFocus(minutes: number | null): void {
  if (!connected) return;
  const done = minutes === null ? client.request('focus.end', {}) : client.request('focus.set', { minutes, mode: 'exceptions', exceptions: [] });
  void done.then((view) => {
    focus = view;
    tray?.rebuildMenu();
  }).catch(() => {});
}

/** 主动打断一次（P4-02）：桌宠开着走气泡（P4-04），否则弹系统通知；点开回到发起它的对话。 */
function notify(raw: InterruptEvent): void {
  const event = hideWhenLocked(raw);
  const focused = !!window && !window.isDestroyed() && window.isVisible() && window.isFocused();
  if (!shouldNotify(focused)) return;
  if (!pet?.visible) return notifySystem(event);
  // 点开的地址由这里算好，气泡和系统通知去同一个地方。气泡没露出来（页面没画、窗口挪不动）的不算弹到眼前，改走系统通知
  void pet.popup({ ...event, link: interruptLink(event) }).then((seen) => (seen ? reportShown(event) : notifySystem(hideWhenLocked(raw))));
}

/** 服务那边的锁屏状态是异步收到的；这边已经知道锁屏了就按锁屏处理，不露正文。 */
const hideWhenLocked = (event: InterruptEvent): InterruptEvent => (locked && !event.sensitive ? { ...event, sensitive: true } : event);

/** 普通消息真的弹到眼前了（没锁屏）才回报给服务，算进每日上限（P5 第四片）；窗口在前台没弹的、没弹系统通知的（测试隐藏模式、不支持通知）不报。 */
const reportShown = (event: InterruptEvent) => void (shouldReportShown(event) && host?.reportShown(event.matterKey));

function notifySystem(event: InterruptEvent): void {
  if (tests.hidden || !Notification.isSupported()) return;
  const notification = new Notification(notificationOf(event));
  notification.on('click', () => {
    showWindow(interruptLink(event));
  });
  surfaced('notification');
  notification.show();
  reportShown(event);
}

/** 桌宠页面反复崩溃、已自动关掉（P4-22）：发一条系统通知，点开到设置页；不支持通知时只留日志。 */
function petCrashedOff(): void {
  if (tests.hidden || !Notification.isSupported()) return;
  const notification = new Notification({ title: 'PalDock 桌宠已关掉', body: `桌宠页面一分钟内崩溃了 ${CRASH_REBUILDS + 1} 次，先关掉了。可以在托盘菜单或设置里重新打开。` });
  notification.on('click', () => showWindow('#/settings'));
  surfaced('notification');
  notification.show();
}

/** 托盘图标的数量：等你处理的事（「待我处理」）和在跑的任务；事件多时合并成一秒一次。 */
let trayTimer: NodeJS.Timeout | undefined;
function refreshTray(): void {
  if (trayTimer) return;
  trayTimer = setTimeout(() => {
    trayTimer = undefined;
    if (!connected) return tray?.update(0, 0, false);
    void Promise.all([client.request('attention.list', {}), client.request('task.list', { limit: 200 }), client.request('focus.get', {})])
      .then(([items, tasks, view]) => {
        const changed = focus?.active !== view.active || focus?.until !== view.until || focus?.rules.join('\n') !== view.rules.join('\n');
        focus = view;
        if (changed) tray?.rebuildMenu();
        tray?.update(items.length, tasks.filter((t) => t.subtaskStatus === 'running' || t.subtaskStatus === 'queued').length, true);
      })
      .catch(() => {});
  }, 1000);
}

/** 打开主窗口；带 # 地址时跳过去（窗口刚建时页面还没监听，地址直接放进 URL）。 */
function showWindow(hash?: string): void {
  if (!window || window.isDestroyed()) createWindow(hash);
  else if (hash) sendToMain('paldock:navigate', hash);
  // 测试时什么都不露：窗口在后台照常加载，不显示
  if (tests.hidden) return;
  if (window!.isMinimized()) window!.restore();
  surfaced('window');
  if (tests.inactive) return void window!.showInactive();
  window!.show();
  window!.focus();
  void tellNow();
}

const bootstrapPath = () => join(app.getPath('userData'), 'bootstrap.json');
const guardPath = () => join(app.getPath('userData'), 'restore-guard.json');
/** 环境变量指定的数据目录（开发、测试）：不读写 bootstrap.json，不在就建。 */
const fixedRoot = process.env.PALDOCK_DATA_ROOT;

/**
 * 数据根由用户选择（可选 D 盘）。userData 下只存一个指向数据根的 bootstrap.json；
 * 也可用环境变量 PALDOCK_DATA_ROOT 指定，便于开发和测试。
 * mayCreate：文件夹不在时可以建。以前选好的不在了，多半是盘没接上或被挪走，不能悄悄建个空的。
 */
async function resolveDataRoot(): Promise<{ path: string; mayCreate: boolean; repair?: DataRepair } | undefined> {
  if (fixedRoot) return { path: fixedRoot, mayCreate: true };
  const known = readBootstrap(bootstrapPath());
  if (known) return { path: known.dataRoot, mayCreate: false };
  const chosen = await pickDataRoot();
  if (!chosen) return undefined;
  const { oldCopy, ...place } = chosen;
  // 记下来：还没打开就被关掉的，下次不用再问，也不会当成接着用
  writeBootstrap(bootstrapPath(), { dataRoot: place.path, ...(oldCopy ? { oldCopy } : {}) });
  return { ...place, mayCreate: true };
}

/** 记下这个目录成功打开过：以后库不见了就停下来说，不新建空的。恢复页上换的文件夹也到这时才记下。写不进去只记日志，不挡这次使用。 */
function rememberOpened(): void {
  const known = readBootstrap(bootstrapPath());
  if (fixedRoot || (known?.opened && known.dataRoot === dataRoot)) return;
  try {
    writeBootstrap(bootstrapPath(), { dataRoot: dataRoot!, opened: true });
  } catch (error) {
    desktopLog(`bootstrap.json not updated: ${(error as Error).message}`);
  }
}

/** 起服务。恢复页上点的每一步最后都回到这里。 */
function startData({ mayCreate = false, ...first }: { mayCreate?: boolean } & FirstStart = {}): void {
  const root = dataRoot!;
  if (!existsSync(root)) {
    try {
      if (!mayCreate) throw new Error('not there');
      mkdirSync(root, { recursive: true });
    } catch (error) {
      desktopLog(`data folder unavailable: ${(error as Error).message}`);
      return stopped('folder_missing');
    }
  }
  desktopFile = dailyLog(join(root, 'logs'), 'desktop');
  const known = fixedRoot ? undefined : readBootstrap(bootstrapPath());
  // 换过去试的文件夹里一定有库（选的时候看过）：不见了也不能新建
  const openedBefore = known?.opened === true || !!attempt?.chosen;
  const oldCopy = attempt?.chosen ? attempt.oldCopy : known?.oldCopy;
  host = new ServiceHost(root, (status) => void onHostStatus(status).catch(() => {}), onJobs, { openedBefore, oldCopy, first, log: desktopLog });
  if (presence) host.setPresence({ ...presence, busy });
  host.start();
}

/** 恢复页现在给的；没停下时没有。 */
let recovery: RecoveryView | undefined;
/** 恢复页现在停在哪种情况。 */
let stop: Stop | undefined;
/** 恢复页上点了一步，还没连上；root、log 是换文件夹之前的。 */
let attempt: (Attempt & { oldCopy?: boolean | undefined; root: string; log: typeof desktopFile; restore?: { name: string; stamp: string; settings: boolean } }) | undefined;

/** 停下了：主窗口换成恢复页。窗口没开着（开机自动启动、收在托盘）时发一条系统通知，不硬弹窗口。 */
function stopped(reason: StopReason, message?: string): void {
  desktopLog(`service stopped: ${reason}`);
  const { stop: at, notice, back, resume } = afterAttempt({ reason, message }, attempt, dataRoot ? restoreState(dataRoot) : undefined);
  if (resume) {
    attempt = undefined;
    reloadOnConnect = false;
    tell(resume);
    return startData();
  }
  if (back) {
    dataRoot = attempt!.root;
    desktopFile = attempt!.log;
    desktopLog(notice!);
  }
  if (notice) reloadOnConnect = false;
  attempt = undefined;
  stop = at;
  recovery = recoveryView(at.reason, { dataRoot: dataRoot!, message: at.message, fixedRoot: !!fixedRoot, notice });
  publishStatus({ state: 'stopped', reason: at.reason, message: at.message, recovery });
  refreshTray();
  if (!recovery || tests.hidden || (window && !window.isDestroyed() && window.isVisible()) || !Notification.isSupported()) return;
  const notification = new Notification({ title: 'PalDock 停下了', body: `${recovery.title}，点开看看怎么办。` });
  notification.on('click', () => showWindow());
  surfaced('notification');
  notification.show();
}

/** 说给他听的话，按顺序一句一个框：窗口开着就弹；没开着先发系统通知，等他打开窗口再弹。 */
const untold: string[] = [];
let telling = false;
function tell(text: string): void {
  desktopLog(`told: ${text}`);
  untold.push(text);
  if (window && !window.isDestroyed() && window.isVisible()) return void tellNow();
  if (tests.hidden || !Notification.isSupported()) return;
  const notification = new Notification({ title: 'PalDock', body: text });
  notification.on('click', () => showWindow());
  surfaced('notification');
  notification.show();
}
async function tellNow(): Promise<void> {
  if (telling) return;
  telling = true;
  try {
    while (untold.length && window && !window.isDestroyed()) await dialog.showMessageBox(window, { type: 'info', title: 'PalDock', message: untold.shift()!, buttons: ['知道了'] });
  } finally {
    telling = false;
  }
}

/**
 * 他在设置页或恢复页上选了一份备份（P6-02）：问过以后停下服务，新起的服务打开数据库之前先换文件。
 * 备份好不好、盘够不够都由服务在动数据之前查；没换成的照旧用原来的。
 */
async function restore(name: unknown): Promise<void> {
  if (!window || !dataRoot || (!connected && !recovery?.backups.length)) return;
  const entry = listBackups(dataRoot).find((b) => b.name === name);
  if (!entry) throw new Error('这份备份不在了');
  const stamp = repairStamp();
  const loss = connected ? await client.request('maintenance.lossSince', { since: entry.at, backup: entry.name }) : undefined;
  const { response, checkboxChecked } = await dialog.showMessageBox(window, restoreDialog(entry, stamp, loss));
  // 问的时候服务可能停了、又起来了：情况变了就不做，让他再点
  if (response !== 1) return;
  if (connected !== (loss !== undefined)) throw new Error('刚才服务的状态变了，请再点一次');
  desktopLog(`restore from backup: ${name as string}`);
  attempt = { action: 'restore', from: connected ? undefined : stop, root: dataRoot, log: desktopFile, stamp, restore: { name: entry.name, stamp, settings: entry.desktopSettings && checkboxChecked } };
  recovery = undefined;
  if (connected) {
    connected = false;
    lastReady = undefined;
    statusGeneration++;
    publishStatus({ state: 'starting', restoring: true });
    await client.close();
    await host?.stop();
    if (quitting) return;
  }
  client.forgetSeq();
  reloadOnConnect = true;
  startData({ restore: { backup: entry.name, stamp, broken: attempt.from !== undefined }, once: true });
}

/** 数据换好、连上以后才换桌面设置；现在的先抄一份，和换下来的数据放在一起。做不成只记日志，数据已经恢复了。 */
function restoreSettings({ name, stamp }: { name: string; stamp: string }): void {
  try {
    const backups = join(dataRoot!, 'backups');
    const aside = join(backups, beforeRestoreName(stamp));
    // 换之前是空的，没有换下来的，文件夹也就没建
    mkdirSync(aside, { recursive: true });
    if (existsSync(settingsPath())) copyFileSync(settingsPath(), join(aside, 'desktop-settings.json'));
    settings = loadDesktopSettings(join(backups, name, 'desktop-settings.json'));
    saveDesktopSettings(settingsPath(), settings);
    setLifecycle(settings.lifecycle);
    pet?.apply();
    onJobs(runningJobs);
  } catch (error) {
    desktopLog(`desktop settings not restored: ${(error as Error).message}`);
  }
}

/** 换了一份数据：页面里还是旧数据的内容，连上以后整页重新载入。 */
let reloadOnConnect = false;

/** 恢复页上的按钮。只认现在页面上有的；一次只做一个。 */
async function recover(action: RecoveryAction): Promise<void> {
  if (!window || !recovery?.actions.some((a) => a.id === action)) return;
  const root = dataRoot!;
  if (action === 'quit') return quitFor('recovery-page');
  if (action === 'open_folder') return void (await shell.openPath(root));
  const from = stop!;
  // 他可能刚放了一份库进来：从头查，坏的备份当场就知道
  let next: Parameters<typeof startData>[0] = { check: ['damaged', 'data_missing', 'damage_suspected'].includes(from.reason) };
  let chosen: string | undefined;
  let oldCopy: boolean | undefined;
  if (action === 'choose') {
    const picked = await chooseExistingRoot(window);
    if (!picked) return;
    ({ path: chosen, oldCopy } = picked);
    // 先只是试：连上以后才把指向写下来（rememberOpened），打不开就回到这一页
    next = { check: true, once: true };
    reloadOnConnect = true;
  } else if (action === 'start_over') {
    const stamp = startOverStamp(root);
    if ((await dialog.showMessageBox(window, startOverDialog(root, stamp))).response !== 1) return;
    // 文件夹不见了的，建好以后服务看到的是「数据库不见了」
    next = { mayCreate: true, once: true, repair: { kind: 'start_over', stamp, seen: from.reason === 'damaged' ? 'damaged' : 'data_missing' } };
    reloadOnConnect = true;
  } else if (action === 'rebuild_index') {
    next = { once: true, repair: { kind: 'rebuild_index', stamp: repairStamp(), seen: 'index_damaged' } };
  }
  desktopLog(`recovery: ${action}`);
  attempt = { action, from, chosen, oldCopy, root, log: desktopFile };
  if (chosen) dataRoot = chosen;
  recovery = undefined;
  // 可能换成了另一份库（他照步骤恢复过备份）：旧的事件序号不算数
  client.forgetSeq();
  startData(next);
}

/** 指给 PalDock 数据文件夹挪去了哪：只收里面有数据库的。 */
async function chooseExistingRoot(parent: BrowserWindow): Promise<{ path: string; oldCopy: boolean } | undefined> {
  for (;;) {
    const picked = await dialog.showOpenDialog(parent, { title: '选择原来的 PalDock 数据文件夹（里面有 paldock.db）', properties: ['openDirectory'] });
    const chosen = picked.filePaths[0];
    if (picked.canceled || !chosen) return undefined;
    const reason = rejectExistingRoot(chosen) ?? rejectDataRoot(chosen, installDirOf(app.getPath('exe'), app.isPackaged));
    if (!reason) {
      const box = openedHere(guardPath(), chosen) ? chooseDialog(chosen) : unseenDataDialog(chosen, '取消');
      const { response } = await dialog.showMessageBox(parent, box);
      return response === 0 ? undefined : { path: chosen, oldCopy: response === 2 };
    }
    await dialog.showMessageBox(parent, { type: 'warning', title: '不能使用这个文件夹', message: reason });
  }
}

/**
 * 首次启动选数据目录：默认在安装目录旁边，选到安装目录或系统目录里时说明原因并重选。
 * 里面有和 PalDock 同名的文件夹、没有数据库时当场问：不问的话，启动时会当成数据丢了停下。他说就用这个，等于在这里从头开始。
 */
async function pickDataRoot(): Promise<{ path: string; repair?: DataRepair; oldCopy?: boolean } | undefined> {
  const installDir = installDirOf(app.getPath('exe'), app.isPackaged);
  const suggested = defaultDataRoot(installDir);
  for (;;) {
    const picked = await dialog.showOpenDialog({
      title: '选择 PalDock 数据目录（任务记录、worktree 和备份都放在这里）',
      ...(suggested ? { defaultPath: suggested } : {}),
      buttonLabel: '使用这个目录',
      properties: ['openDirectory', 'createDirectory', 'promptToCreate'],
    });
    const chosen = picked.filePaths[0];
    if (picked.canceled || !chosen) return undefined;
    const reason = isBackupFolder(chosen) ? BACKUP_PICKED : rejectDataRoot(chosen, installDir);
    if (reason) {
      await dialog.showMessageBox({ type: 'warning', title: '不能使用这个目录', message: reason });
      continue;
    }
    const used = usedFolderDialog(chosen);
    if (!used) {
      if (!hasDatabase(chosen) || openedHere(guardPath(), chosen)) return { path: chosen };
      const { response } = await dialog.showMessageBox(unseenDataDialog(chosen, '换一个文件夹'));
      if (response === 0) continue;
      return { path: chosen, oldCopy: response === 2 };
    }
    if ((await dialog.showMessageBox(used)).response === 1) return { path: chosen, repair: { kind: 'start_over', stamp: repairStamp(), seen: 'data_missing' } };
  }
}

function sendToMain(channel: string, payload: unknown): void {
  if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
}

/** 持久事件和连接状态：管理窗口和桌宠都要。 */
function broadcast(channel: string, payload: unknown): void {
  sendToMain(channel, payload);
  pet?.send(channel, payload);
}

// 每次状态变化递增；异步连接完成时若已有更新的状态，丢弃这次结果
let statusGeneration = 0;
let lastStatus: unknown = { state: 'starting' };

function publishStatus(status: unknown): void {
  lastStatus = status;
  broadcast('paldock:status', status);
}

/** 最近一次服务就绪时的连接信息：服务还在、连接断了时按它重连（令牌和管道名只留在主进程）。 */
let lastReady: Extract<HostStatus, { state: 'ready' }> | undefined;

async function onHostStatus(status: HostStatus): Promise<void> {
  const generation = ++statusGeneration;
  connected = false;
  lastReady = status.state === 'ready' ? status : undefined;
  // fatal 是退出之前先报的原因；等进程真的退了再给按钮，免得和它抢锁
  if (status.state === 'stopped' && status.reason !== 'fatal') return stopped(status.reason, status.message);
  // 令牌和管道名只留在主进程
  publishStatus(status.state === 'ready' ? { state: 'ready' } : status);
  if (status.state !== 'ready') return;

  await client.close();
  await client.connect(status.ipcPath, status.token);
  if (generation !== statusGeneration) return;
  connected = true;
  // 连上和重连成功各记一行：文件在就说明日志在工作，排查时有时间线（监督线程 2026-12-04）
  desktopLog(`ipc connected (service ready, ${status.interruptedRuns} interrupted runs)`);
  if (attempt?.restore?.settings) restoreSettings(attempt.restore);
  attempt = undefined;
  rememberOpened();
  publishStatus({ state: 'connected', interruptedRuns: status.interruptedRuns, dataRoot });
  if (reloadOnConnect && window && !window.isDestroyed()) window.webContents.reload();
  reloadOnConnect = false;
  if (status.restoreUndone) tell('上次的恢复没有做完，数据还是恢复之前的样子，需要的话再恢复一次。');
  refreshTray();
}

/**
 * 服务还在、连接断了（2026-12-04：以前只在服务重新就绪时才连，服务没重启就一直断着）：退避着重连，带上收到的最后一个序号补发。
 * 服务本身退出了会有新的状态（重启中、就绪）进来，换了一代就停下，交给 onHostStatus。
 */
async function reconnect(): Promise<void> {
  const generation = statusGeneration;
  if (!lastReady) return;
  connected = false;
  publishStatus({ state: 'reconnecting' });
  for (let attempt = 0; ; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(5000, 300 * 2 ** attempt)));
    const target = lastReady;
    if (generation !== statusGeneration || !target) return;
    try {
      await client.connect(target.ipcPath, target.token);
    } catch {
      continue;
    }
    if (generation !== statusGeneration) return;
    connected = true;
    desktopLog(`ipc reconnected (attempt ${attempt + 1})`);
    // 服务没重启（换代了会在上面返回），没有因为重启而中断的运行：0。渲染端不用这个数（只看 state），不会清掉别的提示
    publishStatus({ state: 'connected', interruptedRuns: 0, dataRoot });
    refreshTray();
    return;
  }
}

function fromOurRenderer(event: IpcMainInvokeEvent): boolean {
  return event.senderFrame?.url.startsWith(`${APP_ORIGIN}/`) ?? false;
}

/** 桌面外壳的设置、选目录只给管理窗口；桌宠页同源，但只用得着服务命令和它自己的几条 IPC。 */
const fromMainWindow = (event: IpcMainInvokeEvent) => fromOurRenderer(event) && !!window && !window.isDestroyed() && event.sender === window.webContents;

/** 另存的结果：存下了带路径；取消了只有 saved: false；写失败带原因。 */
type SaveResult = { saved: true; path: string } | { saved: false; error?: string };
const SAVE_NAME = /^[\w.-]{1,80}\.json$/;
const SAVE_MAX_CHARS = 50 * 1024 * 1024;

function registerIpc(): void {
  ipcMain.handle('paldock:request', async (event, name: unknown, args: unknown): Promise<RendererResult> => {
    if (!fromOurRenderer(event) || typeof name !== 'string' || !RENDERER_COMMANDS.has(name)) {
      throw new Error('不允许的请求');
    }
    if (!connected) return { ok: false, code: 'unavailable', message: NOT_SENT };
    // invoke 抛出的错误会丢掉错误码，所以包成结果对象，由 preload 还原
    try {
      return { ok: true, value: await client.request(name as CommandName, args as never) };
    } catch (error) {
      const { code, message } = error as { code?: unknown; message: string };
      return { ok: false, code: ErrorCode.safeParse(code).data ?? 'internal', message };
    }
  });
  // 窗口重建（刷新页面）后先拿到当前连接状态
  ipcMain.handle('paldock:status', (event) => (fromOurRenderer(event) ? lastStatus : undefined));
  let recovering = false;
  ipcMain.handle('paldock:recovery', async (event, action: unknown) => {
    if (!fromMainWindow(event)) throw new Error('不允许的请求');
    if (recovering) return;
    recovering = true;
    try {
      await recover(action as RecoveryAction);
    } finally {
      recovering = false;
    }
  });
  ipcMain.handle('paldock:backups', (event) => {
    if (!fromMainWindow(event) || !dataRoot) throw new Error('不允许的请求');
    return listBackups(dataRoot);
  });
  ipcMain.handle('paldock:restore', async (event, name: unknown) => {
    if (!fromMainWindow(event)) throw new Error('不允许的请求');
    if (recovering) return;
    recovering = true;
    try {
      await restore(name);
    } finally {
      recovering = false;
    }
  });
  // 选项目目录只能经主进程的系统对话框；渲染进程拿不到任意路径的读写能力
  // parent：新建空项目时选它放在哪个文件夹下（AU-19），只换对话框标题，返回的仍是一个文件夹路径
  ipcMain.handle('paldock:pickProject', async (event, purpose: unknown) => {
    if (!fromMainWindow(event) || !window) return undefined;
    const title = purpose === 'parent' ? '选择新项目放在哪个文件夹下' : '选择项目文件夹（git 仓库或普通文件夹）';
    const picked = await dialog.showOpenDialog(window, { title, properties: ['openDirectory', ...(purpose === 'parent' ? (['createDirectory'] as const) : [])] });
    return picked.canceled ? undefined : picked.filePaths[0];
  });
  // 存文件（P5 个人数据导出）：主进程弹另存对话框、自己写文件，回报真的存下没有；只收简单的 .json 文件名和字符串内容
  ipcMain.handle('paldock:saveFile', async (event, name: unknown, content: unknown): Promise<SaveResult> => {
    if (!fromMainWindow(event) || !window || typeof name !== 'string' || !SAVE_NAME.test(name) || typeof content !== 'string' || content.length > SAVE_MAX_CHARS) {
      throw new Error('不允许的请求');
    }
    const picked = await dialog.showSaveDialog(window, { title: '导出个人数据', defaultPath: name, filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (picked.canceled || !picked.filePath) return { saved: false };
    try {
      await writeFile(picked.filePath, content, 'utf8');
      return { saved: true, path: picked.filePath };
    } catch (error) {
      return { saved: false, error: (error as Error).message };
    }
  });
  // 诊断导出（P6-06）：先给他看每一份的全文，再按他勾的存成 zip；存的是刚才看到的那几份，页面只交名字
  ipcMain.handle('paldock:diagnostics', async (event) => {
    if (!fromMainWindow(event)) throw new Error('不允许的请求');
    return (diagnostics = await collectDiagnostics());
  });
  ipcMain.handle('paldock:diagnostics:save', async (event, names: unknown): Promise<SaveResult> => {
    const picked = diagnostics.filter(({ name }) => Array.isArray(names) && names.includes(name));
    if (!fromMainWindow(event) || !window || picked.length === 0) throw new Error('不允许的请求');
    const now = new Date();
    const target = await dialog.showSaveDialog(window, { title: '保存诊断', defaultPath: `paldock-diagnostics-${repairStamp()}.zip`, filters: [{ name: 'ZIP', extensions: ['zip'] }] });
    if (target.canceled || !target.filePath) return { saved: false };
    try {
      await writeFile(target.filePath, zip(picked.map(({ name, text }) => ({ name, data: Buffer.from(text, 'utf8') })), now));
      return { saved: true, path: target.filePath };
    } catch (error) {
      return { saved: false, error: (error as Error).message };
    }
  });
  // 桌面外壳自己的设置（生命周期模式），不经本地服务
  ipcMain.handle('paldock:desktop:get', (event) => (fromMainWindow(event) ? desktopView() : undefined));
  // 桌宠设置（P4-05）：只收设置页能改的几项，立即生效
  ipcMain.handle('paldock:desktop:setPet', (event, change: unknown) => {
    const parsed = PetChange.safeParse(change);
    if (!fromMainWindow(event) || !parsed.success) throw new Error('不允许的请求');
    updatePet(parsed.data);
  });
  ipcMain.handle('paldock:desktop:importAvatar', async (event) => {
    if (!fromMainWindow(event) || !window) throw new Error('不允许的请求');
    const picked = await dialog.showOpenDialog(window, { title: '选择形象包文件夹（里面有 manifest.json）', properties: ['openDirectory'] });
    const source = picked.filePaths[0];
    if (picked.canceled || !source) return null;
    // 包不合格的原因原样给设置页显示（invoke 抛错会多一串前缀）
    try {
      const info = importAvatar(source, avatarsDir());
      updatePet({ avatar: info.id });
      return { avatar: info };
    } catch (error) {
      return { error: (error as Error).message };
    }
  });
  ipcMain.handle('paldock:desktop:removeAvatar', (event, id: unknown) => {
    if (!fromMainWindow(event) || typeof id !== 'string') throw new Error('不允许的请求');
    removeAvatar(avatarsDir(), id);
    updatePet(settings.pet.avatar === id ? { avatar: null } : {});
  });
  ipcMain.handle('paldock:desktop:setKeepAwake', (event, on: unknown) => {
    if (!fromMainWindow(event) || typeof on !== 'boolean') throw new Error('不允许的请求');
    settings = { ...settings, keepAwakeForJobs: on };
    saveDesktopSettings(settingsPath(), settings);
    // 马上套用：有长任务在跑时开了就阻止睡眠，关了就放开
    onJobs(runningJobs);
  });
  ipcMain.handle('paldock:desktop:setLifecycle', (event, mode: unknown) => {
    if (!fromMainWindow(event) || !LIFECYCLE_MODES.includes(mode as LifecycleMode)) throw new Error('不允许的请求');
    setLifecycle(mode as LifecycleMode);
  });
  // 页面里的链接（3.6）：网址只放 https，打开前问一次、显示完整地址；本地只放任务输出目录、日志、备份和项目目录下的
  ipcMain.handle('paldock:open:url', async (event, raw: unknown) => {
    const url = httpsUrl(raw);
    if (!fromMainWindow(event) || !window || !url) throw new Error('不允许的请求');
    const { response } = await dialog.showMessageBox(window, { type: 'question', buttons: ['打开', '取消'], defaultId: 0, cancelId: 1, message: '在浏览器里打开这个网址？', detail: url });
    if (response === 0) await shell.openExternal(url);
    return response === 0;
  });
  ipcMain.handle('paldock:open:reveal', async (event, raw: unknown) => {
    if (!fromMainWindow(event) || !dataRoot) throw new Error('不允许的请求');
    const projects = connected ? (await client.request('workspace.list', {})).map((w) => w.rootPath) : [];
    // 设置首页「诊断」（AU-07）还要能打开日志和备份文件夹
    const path = revealable(raw, [join(dataRoot, 'artifacts', 'outputs'), join(dataRoot, 'logs'), join(dataRoot, 'backups'), ...projects]);
    if (!path) throw new Error('只能打开任务输出目录、日志、备份和项目目录里的位置');
    shell.showItemInFolder(path);
  });
  if (!app.isPackaged) {
    ipcMain.handle('paldock:debug:crash', (event) => {
      if (fromOurRenderer(event)) host?.crashForTesting();
    });
  }
}

/** 脚本在你正用着的电脑上跑时的开关（主窗口不抢前台、什么都不露），只在没打包的开发构建里认，见 test-switches.ts。 */
const tests = testSwitches(app.isPackaged, process.env);
const surfaced = surfaceRecorder(tests.surfaceLog);

function createWindow(hash = ''): void {
  const web = secureWebPreferences(join(here, 'preload.cjs'));
  window = new BrowserWindow({
    ...(tests.inactive ? { show: false } : {}),
    // 不显示时也不进任务栏，页面不降频（脚本经调试端口照常取数据）
    ...(tests.hidden ? { skipTaskbar: true } : {}),
    width: 1100,
    height: 760,
    minWidth: 720,
    minHeight: 480,
    title: 'PalDock',
    webPreferences: tests.hidden ? { ...web, backgroundThrottling: false } : web,
  });
  lockDown(window);
  if (!tests.hidden) surfaced('window');
  if (tests.inactive && !tests.hidden) window.showInactive();
  // 托盘常驻时关窗口只是隐藏；第一次提示一句服务还在跑
  window.on('close', (event) => {
    const { action, hint } = onWindowClose(settings, quitting);
    if (action === 'quit') {
      // 桌宠窗口还开着，window-all-closed 不会来，直接退出
      if (!quitting) quitFor('window-closed');
      return;
    }
    event.preventDefault();
    window?.hide();
    if (hint) {
      tray?.hint();
      settings = { ...settings, closeHintShown: true };
      saveDesktopSettings(settingsPath(), settings);
    }
  });
  watchSessionEnd(window);
  watchPageCrash(window);
  void window.loadURL(`${RENDERER_URL}${hash}`);
}

let pageCrashes: number[] = [];

/**
 * 主窗口的页面崩了（窗口还在、一片空白）：第一次自己重新载入，回到原来那一页；一分钟内又崩就先问，免得反复闪。
 * 服务在另一个进程里，任务不受影响；没发出去的字只在页面里，找不回来，框里写明。
 */
function watchPageCrash(target: BrowserWindow): void {
  target.webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
    if (quitting || reason === 'clean-exit') return;
    desktopLog(`main window page gone: ${reason} (${exitCode})`);
    const { crashes, rebuild } = recordCrash(pageCrashes, Date.now(), PAGE_RELOADS);
    pageCrashes = crashes;
    if (rebuild) return target.webContents.reload();
    pageCrashes = [];
    // 收在托盘里、没人看着：先关掉，下次点开时重新建
    if (tests.hidden || !target.isVisible()) return target.destroy();
    void dialog.showMessageBox(target, pageCrashDialog()).then(({ response }) => {
      if (response === 1) return quitFor('page-crashed');
      if (!target.isDestroyed()) target.webContents.reload();
    });
  });
}

/** 系统给的时间：Windows 上窗口处理这个消息超过 5 秒就算没响应，会被强行结束。 */
const SESSION_END_WAIT_MS = 4000;
let sessionEnding = false;

/**
 * Windows 关机、重启、注销时不发 before-quit（Electron 45.8.2 的类型说明写明），只有窗口收得到 session-end：
 * 让服务马上把库关好、删掉锁，不然下次开机算没正常退出，要从头查一遍数据库。
 * 从这个回调返回以后系统随时会结束进程，所以就在这里等，等到锁没了或时间到。没赶上就照没正常退出算。
 */
function watchSessionEnd(target: BaseWindow): void {
  target.on('session-end', () => {
    if (sessionEnding || !host || !dataRoot) return;
    sessionEnding = true;
    quitting = true;
    quitReason ??= 'system-shutdown';
    if (!host.endSession()) return;
    const lock = join(dataRoot, LOCK_FILE);
    const started = Date.now();
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while (existsSync(lock) && Date.now() - started < SESSION_END_WAIT_MS) Atomics.wait(pause, 0, 0, 20);
    desktopLog(`session end: ${existsSync(lock) ? 'database not closed in time' : 'database closed'} after ${Date.now() - started} ms`);
  });
}

/** 托盘图标、桌宠、召唤桌宠的快捷键（测试时什么都不露的话不建）。 */
function startSurfaces(): void {
  surfaced('tray');
  tray = new AppTray(STATIC_DIR, {
    open: () => showWindow(),
    quit: () => quitFor('tray-menu'),
    mode: () => settings.lifecycle,
    setMode: setLifecycle,
    focus: () => focus,
    setFocus,
    pet: () => settings.pet.enabled,
    togglePet: () => updatePet({ enabled: !settings.pet.enabled }),
    petClickThrough: () => !!pet?.clickThroughOn,
    togglePetClickThrough: () => pet?.setClickThrough(!pet.clickThroughOn),
  });
  surfaced('pet');
  pet = new PetWindow(PET_URL, join(here, 'preload.cjs'), {
    settings: () => settings.pet,
    update: updatePet,
    open: showWindow,
    focusItem: () => focusMenuItem(focus, setFocus),
    view: petView,
    clickThroughChanged: () => tray?.rebuildMenu(),
    crashedOff: petCrashedOff,
    // 前台全屏算「忙」：只在 Windows 上算（macOS 上永远不忙，P5 第四片）
    fullscreenChanged: (on) => {
      busy = on && process.platform === 'win32';
      if (presence) host?.setPresence({ ...presence, busy });
    },
  });
  pet.apply();
  // 被别的程序占了就算了，设置页照样写着；用托盘和主窗口也能做同样的事
  surfaced('shortcut');
  if (!globalShortcut.register(PET_SHORTCUT, summonPet)) console.warn(`快捷键 ${PET_SHORTCUT} 注册失败`);
}

/** 只用来收 session-end 的窗口；拿着引用，不让它被回收。 */
let sessionWatcher: BaseWindow | undefined;

/** 卸载时问数据留着还是一起删。没选过数据目录、目录不在的，没什么可问。 */
async function askAboutData(userData: string): Promise<void> {
  await app.whenReady();
  const root = fixedRoot ?? readBootstrap(join(userData, 'bootstrap.json'))?.dataRoot;
  if (!root || !existsSync(root)) return;
  const { credentialNames, removeData, surveyData } = await import('@paldock/local-service/dist/remove-data.js');
  await offerDataRemoval(root, userData, { ask: (question) => dialog.showMessageBoxSync(question), survey: surveyData, credentialNames, remove: removeData, forget: deleteCredential });
}

async function boot(): Promise<void> {
  if (uninstalling) return askAboutData(uninstalling).catch((error: unknown) => desktopLog(`uninstall data: ${stack(error)}`)).finally(() => app.exit(0));
  // 带着 --quit-for-install 起的只负责传话：有开着的，它那边会收到；没有就直接退，不打开数据
  if (!app.requestSingleInstanceLock() || process.argv.includes(QUIT_FOR_INSTALL_ARG)) return app.quit();
  app.on('second-instance', (_event, argv) => (argv.includes(QUIT_FOR_INSTALL_ARG) ? quitFor(INSTALLER_QUIT) : showWindow()));
  await app.whenReady();

  const place = await resolveDataRoot();
  if (!place) return app.quit();
  dataRoot = place.path;

  serveRenderer(STATIC_DIR, avatarsDir());
  registerIpc();
  // 测试时什么都不露（test-switches.ts）：没有托盘、桌宠、快捷键，mac 上也不进程序坞
  if (tests.hidden) app.dock?.hide();
  else startSurfaces();
  if (!startsHidden(process.argv, settings.lifecycle)) createWindow();
  // 开机自动启动时一个窗口都没有，收不到 session-end：留一个不显示的
  if (process.platform === 'win32') watchSessionEnd((sessionWatcher = new BaseWindow({ show: false, skipTaskbar: true })));
  startData(place);
  repairLoginItem();
  if (process.env.PALDOCK_DIAGNOSTICS === '1') startPowerDiagnostics(() => dataRoot!);
  watchTimeZone((from, to) => desktopLog(`time zone changed: ${from} → ${to}`));
  watchPresence(powerMonitor, P2_DEFAULTS.idleThresholdSeconds, (next) => {
    // 先让桌宠收起正文，再让服务按新状态投递（锁屏后的打断不会赶在桌宠知道锁屏之前）
    if (next.locked !== locked) {
      locked = next.locked;
      pet?.apply();
    }
    presence = next;
    host?.setPresence({ ...next, busy });
  });
  // 系统关机、注销（macOS、Linux 走 powerMonitor；Windows 走窗口的 session-end，见 createWindow）：只记退出原因
  powerMonitor.on('shutdown', () => void (quitReason ??= 'system-shutdown'));

  // 退出（托盘菜单、随界面退出模式下关窗口、系统关机）：先让服务收尾再退出
  // 收尾期间再来的退出请求（比如关窗口后 window-all-closed 又调一次 app.quit）也要挡住，收尾完才真正退出：
  // 否则主进程先退了，服务还在收尾，锁和套接字没删（2026-12-02 冒烟偶发）
  let asking = false;
  let stopping = false;
  let stopped = false;
  /** 有长任务在跑（AU-14）、有助手在干活：先问「等它做完 / 现在停掉」。返回 false：选了等，不退出，留在托盘。 */
  const mayQuit = async (): Promise<boolean> => {
    // 服务没连上、一时答不上来的不等：照只知道的长任务数问
    const working = connected ? await Promise.race([client.request('service.working', {}).catch(() => []), new Promise<string[]>((resolve) => setTimeout(() => resolve([]), WORKING_WAIT_MS))]) : [];
    const ask = quitDialog(runningJobs, quitReason === INSTALLER_QUIT, working);
    if (!ask) return true;
    surfaced('quit-dialog');
    // 不用会卡住主进程的那种：开着这个框的时候关机、注销，照样来得及把库关好
    if ((await dialog.showMessageBox(ask)).response !== 0) return true;
    quitting = false;
    quitReason = null;
    // 随界面退出模式下窗口已经关了：重新打开，不留一个看不见的进程
    if (!window || window.isDestroyed()) createWindow();
    return false;
  };
  app.on('before-quit', (event) => {
    quitting = true;
    if (stopped) return;
    event.preventDefault();
    if (stopping || asking) return;
    // 测试时不弹框，照常停；系统在关机、注销的不问，问了会卡住关机
    if (tests.hidden || quitReason === 'system-shutdown') return shutDown();
    asking = true;
    void mayQuit()
      .catch((error: unknown) => {
        // 问不成的照退：他要退，不能退不掉
        desktopLog(`quit dialog failed: ${(error as Error).message}`);
        return true;
      })
      .then((go) => {
        asking = false;
        if (go) shutDown();
      });
  });
  const shutDown = (): void => {
    if (stopping) return;
    stopping = true;
    sessionWatcher?.destroy();
    const startedAt = Date.now();
    desktopLog(`quit: ${quitReason ?? 'other'}, stopping local service`);
    tray?.destroy();
    pet?.destroy();
    globalShortcut.unregisterAll();
    void client
      .close()
      .then(() => host?.stop())
      .finally(() => {
        desktopLog(`quit: local service stopped after ${Date.now() - startedAt} ms`);
        stopped = true;
        app.quit();
      });
  };
  // 托盘常驻时窗口全关也不退出
  app.on('window-all-closed', () => {
    if (settings.lifecycle === 'exit') quitFor('window-all-closed');
  });
}

void boot();
