import type { AttentionItem, FocusView, PersistentEvent, SessionOverview, TaskSummary } from '@paldock/contracts';
import { bridge, call, type AvatarInfo, type HostStatus, type PetActionName, type PetView } from '../api.js';
import { h } from '../dom.js';
import { shortTime } from '../format.js';
import { bubbleLines, closesOnBlur, isPrivate, PickTracker, LOCKED_TEXT, type BubbleLine, type InterruptEvent } from './bubble.js';
import { DIZZY_IMPACT, isThrow, PokeCounter, RubDetector, VelocityTracker } from './gesture.js';
import { avatarSrc, decide, dwellMs, eyeOffset, faceOf, nextBlinkMs, nextWalkMs, walkDistance, type Decision } from './idle.js';
import { reactionOf, ReactionQueue } from './reactions.js';
import { play, type SoundName } from './sound.js';
import { asksWhatsUp, busySummary, POSE_LABEL, poseOf, type PetPose } from './state.js';
import { statusLine, type RunningTask } from './status.js';

/**
 * 桌宠页面：按服务端状态换姿态（P4-03），点开气泡、快速输入（P4-04），
 * 身体互动、状态气泡、空闲小动作和走动（P4-22）。透明处鼠标穿透：指针进出 .hit 元素时告诉主进程。
 * 「此刻该做什么」只在 idle.ts 的 decide() 里判断，这里每秒问一次。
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
const statusEl = $<HTMLButtonElement>('status');
const hoverEl = $('hover');
const stage = document.querySelector<HTMLElement>('.stage')!;

let connected = false;
let attention: AttentionItem[] = [];
let tasks: TaskSummary[] = [];
let sessions: SessionOverview[] = [];
let focus: FocusView | undefined;
/** 在跑任务的团队动态（P4-22 状态气泡），每次刷新取前几个任务的详情。 */
let running: RunningTask[] = [];
/** 最近一次主动打断（「晚点说」或收起后清掉，事项本身还在「待我处理」和原对话里）。 */
let interrupt: InterruptEvent | undefined;
let reply: { sessionId: string; title: string; body: string } | undefined;
/** 快速输入发出去、还在等回复的会话。 */
let awaiting: string | undefined;
/** 主进程推来的显示设置；第一次推来之前用默认。 */
let view: PetView = { size: 'm', reducedMotion: 'system', avatar: null, locked: false, walk: true, sounds: false, volume: 0.5, bubbleDwell: 'auto', clickThrough: false, fullscreen: false };
const avatar = (): AvatarInfo | null => view.avatar;

// ---- 数据 ----

/** 状态气泡最多看几个在跑的任务。 */
const RUNNING_DETAIL = 3;
const isRunning = (t: TaskSummary) => t.subtaskStatus === 'running' || t.subtaskStatus === 'queued';

/** 任务详情比较重：在跑的任务没变时最多 5 秒取一次。 */
const RUNNING_EVERY_MS = 5_000;
let runningKey = '';
let runningAt = 0;
async function loadRunning(): Promise<RunningTask[]> {
  const active = tasks.filter(isRunning);
  const key = active.map((t) => `${t.task.id}@${t.lastActivityAt}`).join(',');
  if (key === runningKey && Date.now() - runningAt < RUNNING_EVERY_MS) return running;
  runningKey = key;
  runningAt = Date.now();
  const details = await Promise.all(active.slice(0, RUNNING_DETAIL).map((t) => call('task.get', { taskId: t.task.id }).catch(() => undefined)));
  return active.map((t, i) => {
    const d = details[i];
    return { title: t.task.title, states: d?.plan?.timeline?.states ?? d?.timeline?.states ?? [], since: t.lastActivityAt };
  });
}

async function refresh(): Promise<void> {
  if (connected) {
    const loaded = await Promise.all([call('attention.list', {}), call('task.list', { limit: 200 }), call('chat.overview', {}), call('focus.get', {})]).catch(() => undefined);
    if (!loaded) return;
    const wasQuiet = !!focus?.active;
    [attention, tasks, sessions, focus] = loaded;
    // 免打扰刚开始：戴上耳机
    if (focus?.active && !wasQuiet && !view.locked) fidget('don');
    running = await loadRunning();
  }
  showPose();
  fillSessions();
  showStatus();
  syncHoverButtons();
  if (!bubble.hidden) renderBubble();
}

const snapshot = () => ({ connected, attention, tasks, sessions, focus });

function showPose(): void {
  const pose = poseOf(snapshot());
  if (pet.dataset.pose !== pose) {
    pet.dataset.pose = pose;
    pet.setAttribute('aria-label', `PalDock 桌宠：${POSE_LABEL[pose]}。回车打开气泡，菜单键打开菜单`);
    poseText.textContent = POSE_LABEL[pose];
  }
  showFace();
}

/** 状态气泡：大气泡开着时不显示；点它打开大气泡。 */
function showStatus(): void {
  const line = bubble.hidden ? statusLine({ connected, locked: view.locked, attention, sessions, focus, running }, Date.now(), shortTime) : null;
  statusEl.hidden = !line;
  if (!line) return;
  if (statusEl.textContent !== line.text) statusEl.textContent = line.text;
  statusEl.dataset.tone = line.tone;
}
statusEl.addEventListener('click', () => openBubble());

/** 选中会话里协调助手的最后一条回复。 */
async function loadReply(sessionId: string): Promise<void> {
  const detail = await call('chat.get', { sessionId, limit: 20 }).catch(() => undefined);
  const last = detail?.messages.filter((m) => m.role === 'assistant').at(-1);
  if (detail && last) reply = { sessionId, title: detail.session.title, body: last.body };
}

// 事件多时合并刷新
let refreshTimer: number | undefined;
function scheduleRefresh(): void {
  if (refreshTimer !== undefined) return;
  refreshTimer = window.setTimeout(() => {
    refreshTimer = undefined;
    void refresh();
  }, 400);
}

function onEvent(event: PersistentEvent): void {
  scheduleRefresh();
  stir();
  react(event);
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

// ---- 声音：设置开着、没免打扰、没锁屏才响 ----

function sound(name: SoundName): void {
  if (view.sounds && !view.locked && !focus?.active) play(name, view.volume);
}

// ---- 动作和脸（P4-22） ----

const queue = new ReactionQueue(() => showFace());
let walking = false;
let flinging = false;
/** 当前该演的动作：一次性动作优先，其次被拎着、在走。 */
function currentAction(): PetActionName | null {
  return queue.current ?? (flinging || drag?.moved ? 'lifted' : walking ? 'walk' : null);
}

let vigil: Decision['vigil'] = 'awake';
function showFace(): void {
  const pose = (pet.dataset.pose ?? 'idle') as PetPose;
  const action = currentAction();
  const face = faceOf(pose, action, vigil);
  pet.dataset.eyes = face.eyes;
  pet.dataset.mouth = face.mouth;
  pet.dataset.mark = face.mark;
  pet.dataset.vigil = vigil;
  pet.toggleAttribute('data-brows', face.brows);
  if (action) pet.dataset.action = action;
  else delete pet.dataset.action;
  showAvatar(pose, action);
}

/** 导入的形象：动作或困意有配图就换，没有用姿态的图；地址没变不重设（免得 GIF 从头播）。 */
function showAvatar(pose: PetPose, action: PetActionName | null): void {
  const a = avatar();
  const src = a ? avatarSrc(a, pose, action, vigil) : undefined;
  if (!src) return avatarImg.removeAttribute('src');
  if (avatarImg.getAttribute('src') !== src) avatarImg.src = src;
}

/** 宿主事件直接变成身体语言；锁屏时不演。 */
function react(event: PersistentEvent): void {
  if (view.locked) return;
  const action = reactionOf(event);
  if (!action) return;
  if (action === 'cheer') sound('done');
  // 有事就停下、转过来对着你
  stopWalk();
  delete pet.dataset.face;
  queue.push(action);
}

/** 戳、摸、晕这类反射：立刻演，打断别的。 */
function reflex(action: PetActionName, tone?: SoundName): void {
  if (view.locked) return;
  if (tone) sound(tone);
  queue.push(action, true);
}

// ---- 空闲、困意、小动作、走动（P4-22） ----

let lastStir = Date.now();
/** 有动静（事件、点击、鼠标靠近）：重新计时，困了就醒。 */
function stir(): void {
  lastStir = Date.now();
}

const reducedMotion = () => view.reducedMotion === 'always' || matchMedia('(prefers-reduced-motion: reduce)').matches;
let decision: Decision = { vigil: 'awake', canWalk: false, track: false, fidget: false };
let tracking = false;
let nextWalkAt = Date.now() + nextWalkMs(Math.random);

function tick(): void {
  const prev = vigil;
  decision = decide({
    pose: (pet.dataset.pose ?? 'idle') as PetPose,
    locked: view.locked,
    bubbleOpen: !bubble.hidden,
    dragging: !!drag?.moved || flinging,
    fullscreen: view.fullscreen,
    reducedMotion: reducedMotion(),
    walkEnabled: view.walk,
    visible: document.visibilityState === 'visible',
    idleMs: Date.now() - lastStir,
  });
  vigil = decision.vigil;
  if (vigil !== prev) {
    if (vigil !== 'awake') queue.clear();
    else if (decision.fidget) fidget('stretch');
    showFace();
  }
  if (decision.track !== tracking) bridge().pet.track((tracking = decision.track));
  if (!decision.track) lookAt(null);
  if (walking && !decision.canWalk) stopWalk();
  else if (!walking && decision.canWalk && Date.now() >= nextWalkAt) startWalk();
  showStatus();
}

/** 眨眼、伸懒腰、戴耳机：给 .pet 挂一个类，放完摘掉。 */
const FIDGET_MS = { blink: 160, stretch: 1200, don: 900 } as const;
function fidget(name: keyof typeof FIDGET_MS): void {
  pet.classList.add(name);
  window.setTimeout(() => pet.classList.remove(name), FIDGET_MS[name]);
}

/** 张望：光标几秒没动时，偶尔左右看一眼（光标在动时眼睛跟着光标）。 */
let lastCursorAt = 0;
function glance(): void {
  const dx = Math.random() < 0.5 ? -2.5 : 2.5;
  pet.style.setProperty('--ex', `${dx}px`);
  pet.style.setProperty('--ey', '-0.5px');
  window.setTimeout(() => {
    if (Date.now() - lastCursorAt > 3_000) lookAt(null);
  }, 900);
}

function scheduleBlink(): void {
  window.setTimeout(() => {
    if (decision.fidget && !currentAction()) {
      if (Math.random() < 0.25 && Date.now() - lastCursorAt > 3_000) glance();
      else fidget('blink');
    }
    scheduleBlink();
  }, nextBlinkMs(Math.random));
}

function startWalk(): void {
  // availLeft 是 Chromium 的扩展；主进程还会再夹一次工作区，这里粗算就行
  const left = (screen as Screen & { availLeft?: number }).availLeft ?? 0;
  const room = { left: window.screenX - left, right: left + screen.availWidth - (window.screenX + window.outerWidth) };
  const dx = walkDistance(Math.random, room);
  nextWalkAt = Date.now() + nextWalkMs(Math.random);
  if (dx === 0) return;
  walking = true;
  pet.dataset.face = dx < 0 ? 'left' : 'right';
  showFace();
  bridge().pet.walk(dx);
}
function stopWalk(): void {
  if (!walking) return;
  bridge().pet.halt();
  walkEnded();
}
function walkEnded(): void {
  walking = false;
  showFace();
}

/** 眼睛跟着光标（只动自带形象的瞳孔）；光标离桌宠近也算有动静。 */
const NEAR_PX = 120;
function lookAt(cursor: { x: number; y: number } | null): void {
  const rect = builtin.getBoundingClientRect();
  if (!cursor || rect.width === 0) {
    pet.style.removeProperty('--ex');
    pet.style.removeProperty('--ey');
    return;
  }
  const scale = rect.width / 120;
  const centre = { x: rect.left + 60 * scale, y: rect.top + 56 * scale };
  if (Math.hypot(cursor.x - centre.x, cursor.y - centre.y) < NEAR_PX) stir();
  if (!decision.fidget) return lookAt(null);
  const at = { x: (cursor.x - rect.left) / scale, y: (cursor.y - rect.top) / scale };
  const { dx, dy } = eyeOffset(at, { x: 60, y: 56 });
  // 朝左时整个图是镜像的
  pet.style.setProperty('--ex', `${pet.dataset.face === 'left' ? -dx : dx}px`);
  pet.style.setProperty('--ey', `${dy}px`);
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

/** 打字机：一秒约 40 个字，点一下直接出全文；减少动画时直接出。 */
const TYPE_MS = 25;
let typing: { el: HTMLElement; text: string; timer: number } | undefined;
function typeInto(el: HTMLElement, text: string): void {
  finishTyping();
  if (reducedMotion() || text.length < 8) {
    el.textContent = text;
    return;
  }
  el.textContent = '';
  el.classList.add('typing');
  // 读屏只念打完的全文
  el.setAttribute('aria-busy', 'true');
  let shown = 0;
  const timer = window.setInterval(() => {
    shown = Math.min(text.length, shown + 1);
    el.textContent = text.slice(0, shown);
    if (shown === text.length) finishTyping();
  }, TYPE_MS);
  typing = { el, text, timer };
}
function finishTyping(): void {
  if (!typing) return;
  window.clearInterval(typing.timer);
  typing.el.textContent = typing.text;
  typing.el.classList.remove('typing');
  typing.el.removeAttribute('aria-busy');
  typing = undefined;
}
bubble.addEventListener('click', (e) => {
  if (typing && e.target instanceof Node && typing.el.contains(e.target)) {
    e.preventDefault();
    e.stopPropagation();
    finishTyping();
  }
}, true);

/** 已经打过字的回复（同一条回复刷新时不重打）。 */
let typedReply = '';
function lineEl(line: BubbleLine): HTMLElement {
  const text = h('span', {}, line.text);
  const content = [text, line.detail ? h('small', {}, line.detail) : null];
  const inner = line.link ? h('button', { type: 'button', onclick: () => bridge().pet.open(line.link) }, ...content) : h('p', {}, ...content);
  if (line.kind === 'reply' && typedReply !== line.text) {
    typedReply = line.text;
    typeInto(text, line.text);
  } else if (line.kind === 'reply' && typing?.text === line.text) typing.el = text;
  return h('li', { class: line.kind }, inner);
}

function renderBubble(): void {
  const lines = bubbleLines({ ...snapshot(), interrupt, reply, locked: view.locked }, shortTime);
  // 锁屏时下拉里的会话标题、快速输入的回答也不露
  const hide = isPrivate({ locked: view.locked, interrupt });
  sessionSelect.hidden = hide;
  if (hide) answerEl.hidden = true;
  linesEl.replaceChildren(...(lines.length > 0 ? lines.map(lineEl) : [h('li', {}, h('p', {}, '没什么要你处理的。'))]));
}

let collapseTimer: number | undefined;
/** 一会儿没人碰就收起；指针在气泡上、焦点在里面、输入框里有字时不收。 */
function scheduleCollapse(ms: number): void {
  window.clearTimeout(collapseTimer);
  collapseTimer = window.setTimeout(() => {
    if (bubble.matches(':hover') || bubble.contains(document.activeElement) || input.value.trim() || awaiting || typing) return scheduleCollapse(5_000);
    closeBubble();
  }, ms);
}

/** 停留多久：设置里的档位；自动档按气泡里的字数。 */
const bubbleDwell = () => {
  // 打字机还没打完的部分也算进字数，不然长回复刚打开就按很短的字数计时
  const pending = typing ? typing.text.length - (typing.el.textContent?.length ?? 0) : 0;
  return dwellMs(view.bubbleDwell, (bubble.textContent?.length ?? 0) + pending);
};

function openBubble(ms?: number): void {
  stopWalk();
  void loadReplyIfMissing();
  renderBubble();
  bubble.hidden = false;
  pet.setAttribute('aria-expanded', 'true');
  showStatus();
  scheduleCollapse(ms ?? bubbleDwell());
}

async function loadReplyIfMissing(): Promise<void> {
  if (!sessionSelect.value || reply?.sessionId === sessionSelect.value) return;
  reply = undefined;
  await loadReply(sessionSelect.value);
  if (!bubble.hidden) renderBubble();
}

/** 收起（×、「晚点说」、Esc、超时）：打断过的事项还在原对话和「待我处理」里，再点桌宠还能接着处理。 */
function closeBubble(): void {
  window.clearTimeout(collapseTimer);
  finishTyping();
  bubble.hidden = true;
  interrupt = undefined;
  answerEl.hidden = true;
  pet.setAttribute('aria-expanded', 'false');
  showStatus();
  if (over) bridge().pet.hit((over = false));
}

function say(text: string): void {
  typeInto(answerEl, isPrivate({ locked: view.locked, interrupt }) ? '锁着屏，解锁后再看。' : text);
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
  // 选完了：弹层已关，焦点回到输入框，接着打字
  picker.closed();
  input.focus();
  try {
    localStorage.setItem(SESSION_KEY, sessionSelect.value);
  } catch {
    // 记不住就每次用第一个
  }
  void loadReplyIfMissing();
});
$('later').addEventListener('click', closeBubble);
// 点到别处（别的程序、桌面）时桌宠窗口失焦：收起气泡
const picker = new PickTracker();
sessionSelect.addEventListener('pointerdown', () => picker.opened());
sessionSelect.addEventListener('keydown', (e) => {
  if (e.key === ' ' || e.key === 'F4' || (e.altKey && e.key === 'ArrowDown')) picker.opened();
});
sessionSelect.addEventListener('blur', () => picker.closed());
window.addEventListener('blur', () => {
  if (closesOnBlur({ open: !bubble.hidden, dragging: !!drag?.moved, picking: picker.takeBlur() })) closeBubble();
});
$('bubble-close').addEventListener('click', closeBubble);
$('open-main').addEventListener('click', () => bridge().pet.open());
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !bubble.hidden) {
    closeBubble();
    pet.focus();
  }
});

// ---- 悬停按钮（P4-22）：在身上停 0.4 秒出来，离开 0.6 秒收起 ----

let hoverTimer: number | undefined;
function hoverOn(inside: boolean): void {
  window.clearTimeout(hoverTimer);
  if (inside === !hoverEl.hidden) return;
  hoverTimer = window.setTimeout(() => (hoverEl.hidden = !inside), inside ? 400 : 600);
}
// 键盘：焦点到桌宠或按钮上时立刻出来，焦点离开这一块再收
stage.addEventListener('focusin', (e) => {
  // 鼠标点一下也会拿到焦点，那时按悬停的规矩来
  if (!(e.target instanceof Element && e.target.matches(':focus-visible'))) return;
  window.clearTimeout(hoverTimer);
  hoverEl.hidden = false;
});
stage.addEventListener('focusout', (e) => {
  if (!(e.relatedTarget instanceof Node && stage.contains(e.relatedTarget))) hoverOn(false);
});
function syncHoverButtons(): void {
  hoverEl.querySelector('[data-do="dnd"]')?.setAttribute('aria-pressed', String(!!focus?.active));
  hoverEl.querySelector('[data-do="through"]')?.setAttribute('aria-pressed', String(view.clickThrough));
}
async function toggleDnd(): Promise<void> {
  await (focus?.active ? call('focus.end', {}) : call('focus.set', { minutes: 60, mode: 'exceptions', exceptions: [] })).catch(() => undefined);
  await refresh();
}
hoverEl.addEventListener('click', (e) => {
  const what = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-do]')?.dataset.do : undefined;
  if (what === 'talk') {
    openBubble();
    input.focus();
  } else if (what === 'dnd') void toggleDnd();
  else if (what === 'through') bridge().pet.toggle('clickThrough');
  else if (what === 'hide') bridge().pet.toggle('hide');
});

// ---- 鼠标穿透 ----
// 拖动时指针被 #pet 捕获，事件都落在 .hit 上，不会误判成离开。
// 开了「鼠标穿透」时只有打开的气泡接鼠标；指针在身上时变淡，看得出点不到它。
let over = false;
function hitAt(target: EventTarget | null): boolean {
  const hit = target instanceof Element ? target.closest('.hit:not([hidden])') : null;
  return !!hit && (!view.clickThrough || bubble.contains(hit));
}
document.addEventListener('pointermove', (e) => {
  const now = hitAt(e.target);
  if (now !== over) bridge().pet.hit((over = now));
  const onBody = e.target instanceof Element && stage.contains(e.target);
  document.body.classList.toggle('ghost', view.clickThrough && onBody);
  if (!view.clickThrough && !drag) hoverOn(onBody);
});
document.addEventListener('pointerleave', () => {
  document.body.classList.remove('ghost');
  hoverOn(false);
  rub.reset();
  if (over && !drag?.moved) bridge().pet.hit((over = false));
});

// ---- 摸头：不按键在头上来回划 ----
const rub = new RubDetector();
pet.addEventListener('pointermove', (e) => {
  if (e.buttons !== 0 || drag) return;
  const rect = builtin.getBoundingClientRect();
  if (e.clientY - rect.top > rect.height * 0.45) return rub.reset();
  stir();
  if (rub.feed(e.clientX, e.timeStamp)) reflex('happy', 'touch');
});

// ---- 拖动（拎起来）、甩出去；没拖动就是点击（戳一下） ----
const DRAG_THRESHOLD = 4;
let drag: { x: number; y: number; winX: number; winY: number; moved: boolean } | undefined;
const velocity = new VelocityTracker();
const pokes = new PokeCounter();
pet.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  pet.setPointerCapture(e.pointerId);
  drag = { x: e.screenX, y: e.screenY, winX: window.screenX, winY: window.screenY, moved: false };
  velocity.reset();
  stir();
});
pet.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.screenX - drag.x;
  const dy = e.screenY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
  if (!drag.moved) {
    drag.moved = true;
    stopWalk();
    queue.clear();
    hoverEl.hidden = true;
    showFace();
  }
  velocity.add(e.screenX, e.screenY, e.timeStamp);
  bridge().pet.move(drag.winX + dx, drag.winY + dy);
});
pet.addEventListener('pointerup', () => {
  if (!drag?.moved) return;
  const v = velocity.velocity();
  // 减少动画时不滑行，松手就停
  if (isThrow(v) && !reducedMotion()) {
    flinging = true;
    bridge().pet.fling(v.vx, v.vy);
    // 主进程半路停下也会回报落地；万一没收到，3 秒后自己落地，不卡在「被拎着」
    window.setTimeout(() => flinging && land(0), 3_000);
  } else bridge().pet.moved();
});
pet.addEventListener('click', () => {
  // 拖完松手也会触发 click，按住拖过的不算
  const moved = drag?.moved;
  drag = undefined;
  showFace();
  if (moved) return;
  stir();
  if (pokes.poke(performance.now())) reflex('dizzy');
  else reflex('poke', 'touch');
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

/** 设置变了（P4-05 / P4-22）：大小、减少动画、换形象、锁屏、穿透、全屏。 */
function applyView(next: PetView): void {
  const lockedChanged = view.locked !== next.locked;
  view = next;
  if (view.locked) queue.clear();
  if (lockedChanged && !bubble.hidden) renderBubble();
  if (!view.clickThrough) document.body.classList.remove('ghost');
  document.body.classList.remove('size-s', 'size-m', 'size-l');
  document.body.classList.add(`size-${next.size}`);
  document.body.classList.toggle('reduced-motion', next.reducedMotion === 'always');
  avatarImg.hidden = !next.avatar;
  builtin.toggleAttribute('hidden', !!next.avatar);
  syncHoverButtons();
  tick();
  showFace();
}

bridge().pet.onSettings(applyView);
bridge().pet.onCursor((at) => {
  lastCursorAt = Date.now();
  lookAt(at);
});
bridge().pet.onWalked(walkEnded);
function land(impact: number): void {
  flinging = false;
  if (impact >= DIZZY_IMPACT) reflex('dizzy');
  else showFace();
}
bridge().pet.onLanded(({ impact }) => land(impact));
// 全局快捷键：打开气泡、焦点到输入框
bridge().pet.onSummon(() => {
  stir();
  if (bubble.hidden) openBubble();
  input.focus();
});

// 主进程判断要打断你、且桌宠开着时，打断走气泡而不是系统通知（P4-04）
bridge().pet.onInterrupt((event) => {
  interrupt = event;
  poseText.textContent = event.sensitive ? LOCKED_TEXT : `${event.title}：${event.body}`;
  stir();
  sound('alert');
  if (!view.locked) queue.push('raise');
  openBubble(Math.max(30_000, bubbleDwell()));
});
bridge().onEvent(onEvent);
bridge().onStatus(onStatus);
void bridge().status().then(onStatus);
// 免打扰到点、协调助手想完之类不一定有事件，隔一会儿兜底刷新
window.setInterval(scheduleRefresh, 30_000);
window.setInterval(tick, 1_000);
scheduleBlink();
