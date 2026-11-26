import type { PersistentEvent } from '@paldock/contracts';
import { bridge, call, type HostStatus } from '../api.js';
import { POSE_LABEL, poseOf, type PetSnapshot } from './state.js';

/**
 * 桌宠页面（P4-03）：按服务端状态换姿态，拖动，右键菜单。
 * 透明处鼠标穿透：指针进出 .hit 元素时告诉主进程。
 */
const pet = document.getElementById('pet') as HTMLButtonElement;
const poseText = document.getElementById('pose')!;

let connected = false;
let snapshot: PetSnapshot = { connected: false, attention: [], tasks: [], sessions: [], focus: undefined };

async function refresh(): Promise<void> {
  if (!connected) return show({ ...snapshot, connected: false });
  const [attention, tasks, sessions, focus] = await Promise.all([
    call('attention.list', {}),
    call('task.list', { limit: 200 }),
    call('chat.overview', {}),
    call('focus.get', {}),
  ]).catch(() => [undefined, undefined, undefined, undefined] as const);
  if (!attention) return;
  show({ connected: true, attention, tasks, sessions, focus });
}

function show(next: PetSnapshot): void {
  snapshot = next;
  const pose = poseOf(next);
  if (pet.dataset.pose === pose) return;
  pet.dataset.pose = pose;
  pet.setAttribute('aria-label', `PalDock 桌宠：${POSE_LABEL[pose]}。回车打开主窗口，菜单键打开菜单`);
  poseText.textContent = POSE_LABEL[pose];
}

// 事件多时合并刷新
let timer: number | undefined;
function scheduleRefresh(): void {
  if (timer !== undefined) return;
  timer = window.setTimeout(() => {
    timer = undefined;
    void refresh();
  }, 400);
}

function onStatus(status: HostStatus | undefined): void {
  connected = status?.state === 'connected';
  scheduleRefresh();
}

// ---- 鼠标穿透 ----
let over = false;
let dragging = false;
document.addEventListener('pointermove', (e) => {
  const now = dragging || (e.target instanceof Element && e.target.closest('.hit') !== null);
  if (now !== over) bridge().pet.hit((over = now));
});
document.addEventListener('pointerleave', () => {
  if (over && !dragging) bridge().pet.hit((over = false));
});

// ---- 拖动；没拖动就是点击 ----
const DRAG_THRESHOLD = 4;
let start: { x: number; y: number; winX: number; winY: number; moved: boolean } | undefined;
pet.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  pet.setPointerCapture(e.pointerId);
  start = { x: e.screenX, y: e.screenY, winX: window.screenX, winY: window.screenY, moved: false };
});
pet.addEventListener('pointermove', (e) => {
  if (!start) return;
  const dx = e.screenX - start.x;
  const dy = e.screenY - start.y;
  if (!start.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
  start.moved = dragging = true;
  bridge().pet.move(start.winX + dx, start.winY + dy);
});
pet.addEventListener('pointerup', () => {
  if (start?.moved) bridge().pet.moved();
  dragging = false;
});
pet.addEventListener('click', () => {
  // 拖完松手也会触发 click，按住拖过的不算
  const moved = start?.moved;
  start = undefined;
  if (!moved) onActivate();
});
pet.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  bridge().pet.menu();
});

function onActivate(): void {
  bridge().pet.open(snapshot.attention.length > 0 ? '#/attention' : '#/chat');
}

bridge().onEvent((_event: PersistentEvent) => scheduleRefresh());
bridge().onStatus(onStatus);
void bridge().status().then(onStatus);
// 免打扰到点、协调助手想完之类不一定有事件，隔一会儿兜底刷新
window.setInterval(scheduleRefresh, 30_000);
