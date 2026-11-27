import type { AttentionItem, FocusView, PersistentEvent, SessionOverview, TaskSummary } from '@paldock/contracts';
import { bridge, call, type AvatarInfo, type HostStatus, type PetView } from '../api.js';
import { h } from '../dom.js';
import { shortTime } from '../format.js';
import { bubbleLines, isPrivate, LOCKED_TEXT, type BubbleLine, type InterruptEvent } from './bubble.js';
import { asksWhatsUp, busySummary, POSE_LABEL, poseOf, type PetPose } from './state.js';

/**
 * 桌宠页面：按服务端状态换姿态（P4-03），点开气泡、快速输入（P4-04）。
 * 透明处鼠标穿透：指针进出 .hit 元素时告诉主进程。
 */
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const pet = $<HTMLButtonElement>('pet');
const poseText = $('pose');
const bubble = $('bubble');
const linesEl = $('bubble-lines');
const answerEl = $('bubble-answer');
const sessionSelect = $<HTMLSelectElement>('quick-session');
const input = $<HTMLInputElement>('quick-text');
const avatarImg = $<HTMLImageElement>('avatar');
const builtin = document.getElementById('builtin')!;
let avatar: AvatarInfo | null = null;

let connected = false;
let attention: AttentionItem[] = [];
let tasks: TaskSummary[] = [];
let sessions: SessionOverview[] = [];
let focus: FocusView | undefined;
/** 最近一次主动打断（「晚点说」或收起后清掉，事项本身还在「待我处理」和原对话里）。 */
let interrupt: InterruptEvent | undefined;
let reply: { sessionId: string; title: string; body: string } | undefined;
/** 锁着屏（主进程推来）。 */
let locked = false;
/** 快速输入发出去、还在等回复的会话。 */
let awaiting: string | undefined;

// ---- 数据 ----

async function refresh(): Promise<void> {
  if (connected) {
    const loaded = await Promise.all([call('attention.list', {}), call('task.list', { limit: 200 }), call('chat.overview', {}), call('focus.get', {})]).catch(() => undefined);
    if (!loaded) return;
    [attention, tasks, sessions, focus] = loaded;
  }
  showPose();
  fillSessions();
  if (!bubble.hidden) renderBubble();
}

const snapshot = () => ({ connected, attention, tasks, sessions, focus });

function showPose(): void {
  const pose = poseOf(snapshot());
  showAvatar(pose);
  if (pet.dataset.pose === pose) return;
  pet.dataset.pose = pose;
  pet.setAttribute('aria-label', `PalDock 桌宠：${POSE_LABEL[pose]}。回车打开气泡，菜单键打开菜单`);
  poseText.textContent = POSE_LABEL[pose];
}

/** 导入的形象：按姿态换图；地址没变不重设（免得 GIF 从头播）。 */
function showAvatar(pose: PetPose): void {
  const src = avatar?.poses[pose];
  if (!src) return avatarImg.removeAttribute('src');
  if (avatarImg.getAttribute('src') !== src) avatarImg.src = src;
}

/** 选中会话里协调助手的最后一条回复。 */
async function loadReply(sessionId: string): Promise<void> {
  const detail = await call('chat.get', { sessionId, limit: 20 }).catch(() => undefined);
  const last = detail?.messages.filter((m) => m.role === 'assistant').at(-1);
  if (detail && last) reply = { sessionId, title: detail.session.title, body: last.body };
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

function onEvent(event: PersistentEvent): void {
  scheduleRefresh();
  if (event.type !== 'message.created' || event.payload.role !== 'assistant') return;
  const { sessionId } = event.payload;
  if (sessionId === awaiting) {
    void loadReply(sessionId).then(() => {
      awaiting = undefined;
      answerEl.hidden = true;
      openBubble();
    });
  } else if (sessionId === sessionSelect.value) {
    // 气泡收着时先不取，打开时再取
    reply = undefined;
    if (!bubble.hidden) void loadReplyIfMissing();
  }
}

function onStatus(status: HostStatus | undefined): void {
  connected = status?.state === 'connected';
  scheduleRefresh();
}

// ---- 气泡 ----

const SESSION_KEY = 'paldock.pet.session';
const remembered = () => {
  try {
    return localStorage.getItem(SESSION_KEY);
  } catch {
    return null;
  }
};

/** 会话下拉：按项目 · 标题；默认上次选的，没有就第一个。 */
let sessionsKey = '';
function fillSessions(): void {
  // 没变就不重建，免得打开着的下拉被关掉
  const key = sessions.map((s) => `${s.session.sessionId}\u0000${s.workspaceName}\u0000${s.session.title}`).join('\u0001');
  if (key === sessionsKey) return;
  sessionsKey = key;
  const current = sessionSelect.value || remembered();
  sessionSelect.replaceChildren(...sessions.map((s) => h('option', { value: s.session.sessionId }, `${s.workspaceName} · ${s.session.title}`)));
  if (current && sessions.some((s) => s.session.sessionId === current)) sessionSelect.value = current;
}

function lineEl(line: BubbleLine): HTMLElement {
  const content = [line.text, line.detail ? h('small', {}, line.detail) : null];
  const inner = line.link ? h('button', { type: 'button', onclick: () => bridge().pet.open(line.link) }, ...content) : h('p', {}, ...content);
  return h('li', { class: line.kind }, inner);
}

function renderBubble(): void {
  const lines = bubbleLines({ ...snapshot(), interrupt, reply, locked }, shortTime);
  // 锁屏时下拉里的会话标题、快速输入的回答也不露
  const hide = isPrivate({ locked, interrupt });
  sessionSelect.hidden = hide;
  if (hide) answerEl.hidden = true;
  linesEl.replaceChildren(...(lines.length > 0 ? lines.map(lineEl) : [h('li', {}, h('p', {}, '没什么要你处理的。'))]));
}

let collapseTimer: number | undefined;
/** 一会儿没人碰就收起；指针在气泡上、焦点在里面、输入框里有字时不收。 */
function scheduleCollapse(ms: number): void {
  window.clearTimeout(collapseTimer);
  collapseTimer = window.setTimeout(() => {
    if (bubble.matches(':hover') || bubble.contains(document.activeElement) || input.value.trim() || awaiting) return scheduleCollapse(5_000);
    closeBubble();
  }, ms);
}

function openBubble(ms = 15_000): void {
  void loadReplyIfMissing();
  renderBubble();
  bubble.hidden = false;
  pet.setAttribute('aria-expanded', 'true');
  scheduleCollapse(ms);
}

async function loadReplyIfMissing(): Promise<void> {
  if (!sessionSelect.value || reply?.sessionId === sessionSelect.value) return;
  reply = undefined;
  await loadReply(sessionSelect.value);
  if (!bubble.hidden) renderBubble();
}

/** 收起（「晚点说」、Esc、超时）：打断过的事项还在原对话和「待我处理」里，再点桌宠还能接着处理。 */
function closeBubble(): void {
  window.clearTimeout(collapseTimer);
  bubble.hidden = true;
  interrupt = undefined;
  answerEl.hidden = true;
  pet.setAttribute('aria-expanded', 'false');
  if (over) bridge().pet.hit((over = false));
}

function say(text: string): void {
  answerEl.textContent = isPrivate({ locked, interrupt }) ? '锁着屏，解锁后再看。' : text;
  answerEl.hidden = false;
}

async function send(text: string): Promise<void> {
  if (asksWhatsUp(text)) {
    await refresh();
    return say(busySummary(snapshot(), shortTime));
  }
  const sessionId = sessionSelect.value;
  const target = sessions.find((s) => s.session.sessionId === sessionId);
  if (!target) return say('还没有可以发的会话，先在主窗口加一个项目。');
  try {
    await call('chat.send', { sessionId, text, idempotencyKey: `pet-${crypto.randomUUID()}` });
  } catch (error) {
    return say(`没发出去：${(error as Error).message}`);
  }
  awaiting = sessionId;
  say(`已发给「${target.session.title}」，等协调助手回复…`);
}

$<HTMLFormElement>('quick').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  void send(text);
});
sessionSelect.addEventListener('change', () => {
  try {
    localStorage.setItem(SESSION_KEY, sessionSelect.value);
  } catch {
    // 记不住就每次用第一个
  }
  void loadReplyIfMissing();
});
$('later').addEventListener('click', closeBubble);
$('open-main').addEventListener('click', () => bridge().pet.open());
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !bubble.hidden) {
    closeBubble();
    pet.focus();
  }
});

// ---- 鼠标穿透 ----
// 拖动时指针被 #pet 捕获，事件都落在 .hit 上，不会误判成离开
let over = false;
document.addEventListener('pointermove', (e) => {
  const now = e.target instanceof Element && e.target.closest('.hit:not([hidden])') !== null;
  if (now !== over) bridge().pet.hit((over = now));
});
document.addEventListener('pointerleave', () => {
  if (over && !start?.moved) bridge().pet.hit((over = false));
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
  start.moved = true;
  bridge().pet.move(start.winX + dx, start.winY + dy);
});
pet.addEventListener('pointerup', () => {
  if (start?.moved) bridge().pet.moved();
});
pet.addEventListener('click', () => {
  // 拖完松手也会触发 click，按住拖过的不算
  const moved = start?.moved;
  start = undefined;
  if (moved) return;
  if (bubble.hidden) {
    openBubble();
    input.focus();
  } else closeBubble();
});
pet.addEventListener('dblclick', () => bridge().pet.open());
pet.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  bridge().pet.menu();
});

/** 设置变了（P4-05）：大小、减少动画、换形象。 */
function applyView(next: PetView): void {
  avatar = next.avatar;
  if (locked !== next.locked) {
    locked = next.locked;
    if (!bubble.hidden) renderBubble();
  }
  document.body.classList.remove('size-s', 'size-m', 'size-l');
  document.body.classList.add(`size-${next.size}`);
  document.body.classList.toggle('reduced-motion', next.reducedMotion === 'always');
  avatarImg.hidden = !next.avatar;
  builtin.toggleAttribute('hidden', !!next.avatar);
  showAvatar(poseOf(snapshot()));
}

bridge().pet.onSettings(applyView);
// 全局快捷键：打开气泡、焦点到输入框
bridge().pet.onSummon(() => {
  if (bubble.hidden) openBubble();
  input.focus();
});

// 主进程判断要打断你、且桌宠开着时，打断走气泡而不是系统通知（P4-04）
bridge().pet.onInterrupt((event) => {
  interrupt = event;
  poseText.textContent = event.sensitive ? LOCKED_TEXT : `${event.title}：${event.body}`;
  openBubble(30_000);
});
bridge().onEvent(onEvent);
bridge().onStatus(onStatus);
void bridge().status().then(onStatus);
// 免打扰到点、协调助手想完之类不一定有事件，隔一会儿兜底刷新
window.setInterval(scheduleRefresh, 30_000);
