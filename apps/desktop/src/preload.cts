// 沙箱化的 preload 只能是 CommonJS，且只能用 electron 的受限子集。
// 渲染进程拿到的是白名单方法，不是 ipcRenderer 本身。
import electron = require('electron');

const { contextBridge, ipcRenderer } = electron;

type Listener = (payload: unknown) => void;

function subscribe(channel: string, listener: Listener): () => void {
  const wrapped = (_event: electron.IpcRendererEvent, payload: unknown) => listener(payload);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.off(channel, wrapped);
}

contextBridge.exposeInMainWorld('paldock', {
  // 返回 { ok, value } 或 { ok: false, code, message }：跨 contextBridge 的异常会丢掉错误码，由渲染进程还原
  request: (name: string, args: unknown) => ipcRenderer.invoke('paldock:request', name, args),
  status: () => ipcRenderer.invoke('paldock:status'),
  // 恢复页上的按钮：主进程只认它现在给出的那几个
  recover: (action: string) => ipcRenderer.invoke('paldock:recovery', action),
  // 从备份恢复：列表和确认框都在主进程，页面只说选了哪一份
  backups: () => ipcRenderer.invoke('paldock:backups'),
  restore: (name: string) => ipcRenderer.invoke('paldock:restore', name),
  pickProject: (purpose?: 'parent') => ipcRenderer.invoke('paldock:pickProject', purpose === 'parent' ? 'parent' : undefined),
  // 另存一个文件（个人数据导出）：对话框和写文件都在主进程，回报存下没有
  saveFile: (name: string, content: string) => ipcRenderer.invoke('paldock:saveFile', name, content),
  // 诊断导出（P6-06）：先拿到每一份的全文，再说要存哪几份
  diagnostics: () => ipcRenderer.invoke('paldock:diagnostics'),
  saveDiagnostics: (names: string[]) => ipcRenderer.invoke('paldock:diagnostics:save', names),
  onEvent: (listener: Listener) => subscribe('paldock:event', listener),
  onEphemeral: (listener: Listener) => subscribe('paldock:ephemeral', listener),
  onStatus: (listener: Listener) => subscribe('paldock:status', listener),
  // 点系统通知后主进程让页面跳到原对话（只给 # 开头的站内地址）
  onNavigate: (listener: Listener) => subscribe('paldock:navigate', listener),
  debugCrashService: () => ipcRenderer.invoke('paldock:debug:crash'),
  desktopSettings: () => ipcRenderer.invoke('paldock:desktop:get'),
  setLifecycle: (mode: string) => ipcRenderer.invoke('paldock:desktop:setLifecycle', mode),
  // 长任务运行时不让电脑自动睡眠（AU-14）
  setKeepAwake: (on: boolean) => ipcRenderer.invoke('paldock:desktop:setKeepAwake', on),
  // 页面里的链接（3.6）：主进程校验后打开网址（先问一次）、在文件夹中显示
  openUrl: (url: string) => ipcRenderer.invoke('paldock:open:url', url),
  reveal: (path: string) => ipcRenderer.invoke('paldock:open:reveal', path),
  // 桌宠设置与形象包（P4-05）
  setPet: (change: unknown) => ipcRenderer.invoke('paldock:desktop:setPet', change),
  importAvatar: () => ipcRenderer.invoke('paldock:desktop:importAvatar'),
  removeAvatar: (id: string) => ipcRenderer.invoke('paldock:desktop:removeAvatar', id),
  // 桌宠窗口（P4-03）：主进程只认桌宠窗口发来的这几条
  pet: {
    hit: (over: boolean) => ipcRenderer.send('paldock:pet:hit', over),
    move: (x: number, y: number) => ipcRenderer.send('paldock:pet:move', x, y),
    moved: () => ipcRenderer.send('paldock:pet:moved'),
    menu: () => ipcRenderer.send('paldock:pet:menu'),
    open: (hash?: string) => ipcRenderer.send('paldock:pet:open', hash),
    onSettings: (listener: Listener) => subscribe('paldock:pet:settings', listener),
    onInterrupt: (listener: Listener) => subscribe('paldock:pet:interrupt', listener),
    onSummon: (listener: Listener) => subscribe('paldock:pet:summon', listener),
    walk: (dx: number) => ipcRenderer.send('paldock:pet:walk', dx),
    fling: (vx: number, vy: number) => ipcRenderer.send('paldock:pet:fling', vx, vy),
    halt: () => ipcRenderer.send('paldock:pet:halt'),
    track: (on: boolean) => ipcRenderer.send('paldock:pet:track', on),
    room: (rect: { x: number; y: number; width: number; height: number } | null, bubble: boolean) => ipcRenderer.send('paldock:pet:room', rect, bubble),
    toggle: (what: 'clickThrough' | 'hide') => ipcRenderer.send('paldock:pet:toggle', what),
    onCursor: (listener: Listener) => subscribe('paldock:pet:cursor', listener),
    onWalked: (listener: Listener) => subscribe('paldock:pet:walked', listener),
    onLanded: (listener: Listener) => subscribe('paldock:pet:landed', listener),
  },
});
