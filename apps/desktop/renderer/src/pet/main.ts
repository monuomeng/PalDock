import type { AttentionItem, FocusView, PersistentEvent, SessionOverview, TaskSummary } from '@paldock/contracts';
import { bridge, call, type AvatarInfo, type HostStatus, type PetActionName, type PetView } from '../api.js';
import { autoCode, h } from '../dom.js';
import { clockTime, shortTime } from '../format.js';
import { blurCloser, bubbleLines, closesOnBlur, Drafts, isPrivate, LOCKED_TEXT, todoPending, type BubbleLine, type InterruptEvent, type TodoPending } from './bubble.js';
import { DIZZY_IMPACT, dragLean, isThrow, PokeCounter, RubDetector, Swing, VelocityTracker } from './gesture.js';
import { avatarMotion, avatarSrc, decide, dwellMs, faceOf, facing, GAIT_MS, nextWalkMs, walkDistance, type Decision } from './idle.js';
import { reactionOf, ReactionQueue, reactsNow } from './reactions.js';
import { play, type SoundName } from './sound.js';
import { asksWhatsUp, busySummary, isReminder, POSE_LABEL, poseOf, REMINDING_MS, type PetPose } from './state.js';
import { dndButtonText, statusLine, type RunningTask } from './status.js';
import { asksToday, hourLater, todayAnswer, type TodayRow } from './today.js';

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
const todayEl = $('bubble-today');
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
/** 经桌宠发出去的那句话收到的回复，按会话放；不取会话里的旧回复（P4-22：主动聊天和提醒分开）。 */
const replies = new Map<string, { sessionId: string; title: string; body: string; at: string; shown?: boolean; seen?: boolean }>();
/** 收起过的上一条回复点开了（收起气泡时合上）。 */
let replyOpen = false;
/** 快速对话的提示（「已发给…」「没发出去…」），按会话放，切会话不串。 */
const answers = new Map<string, string>();
/** 上一句没发出去的会话：字放回了输入框，「没发出去」的提示留到你改了字或发成功。 */
const unsent = new Set<string>();
/** 每个会话一份草稿；currentSession 是草稿现在属于哪个会话。 */
const drafts = new Drafts();
let currentSession = '';
/** 「有 N 件事等你确认」点开了没有；收起气泡时合上。 */
let expanded = false;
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

/**
 * 待办这边等你看的条数（P5 第五片）：启动、重新连上、待办有变化时重取，另外每 5 分钟一次
 * （机器睡过一觉醒来时，提醒变成「错过」没有事件）。取不到当零，下一次刷新就重取。不挡姿态：取到了再补画。
 */
let todos: TodoPending = todoPending(undefined);
let todosStale = true;
let todosAsked = 0;
const TODOS_EVERY_MS = 5 * 60_000;
async function loadTodos(): Promise<void> {
  if (!todosStale) return;
  todosStale = false;
  const asked = ++todosAsked;
  const board = await call('todo.board', {}).catch(() => undefined);
  // 等的时候又问了一次、或者断开了：这一次的不要了
  if (asked !== todosAsked || !connected) return;
  if (!board) todosStale = true;
  const next = todoPending(board);
  if (next.confirm === todos.confirm && next.missed === todos.missed) return;
  todos = next;
  showStatus();
  if (!bubble.hidden) renderBubble();
}

async function refresh(): Promise<void> {
  if (!connected) todos = todoPending(undefined);
  if (connected) {
    const loaded = await Promise.all([call('attention.list', {}), call('task.list', { limit: 200 }), call('chat.overview', {}), call('focus.get', {})]).catch(() => undefined);
    if (!loaded) return;
    const wasQuiet = !!focus?.active;
    [attention, tasks, sessions, focus] = loaded;
    // 免打扰刚开始：戴上耳机
    if (focus?.active && !wasQuiet && !view.locked) fidget('don');
    running = await loadRunning();
    void loadTodos();
  }
  showPose();
  fillSessions();
  showStatus();
  syncHoverButtons();
  if (!bubble.hidden) renderBubble();
}

/** 到点提醒弹到气泡以后举着「等你」到这一刻（收起气泡、待办有变化时放下）。 */
let remindingUntil = 0;
const snapshot = () => ({ connected, attention, tasks, sessions, focus, reminding: remindingUntil > Date.now() });

function showPose(): void {
  const pose = poseOf(snapshot());
  if (pet.dataset.pose !== pose) {
    pet.dataset.pose = pose;
    pet.setAttribute('aria-label', `PalDock 桌宠：${POSE_LABEL[pose]}。回车打开气泡，菜单键打开菜单`);
    poseText.textContent = POSE_LABEL[pose];
  }
  showFace();
}

/** 悬停按钮开关免打扰没设成时的那一句（P5 第五片）。 */
let dndError: { text: string; until: number } | undefined;
const DND_ERROR_MS = 5_000;

/** 状态气泡：大气泡开着时不显示；点它打开大气泡。 */
function showStatus(): void {
  if (dndError && dndError.until <= Date.now()) dndError = undefined;
  const failed = dndError && !view.locked ? { text: dndError.text, tone: 'wait' as const } : null;
  const line = bubble.hidden ? (failed ?? statusLine({ connected, locked: view.locked, attention, sessions, focus, running, todos }, Date.now(), shortTime)) : null;
  statusEl.hidden = !line;
  if (!line) return;
  if (statusEl.textContent !== line.text) statusEl.textContent = line.text;
  statusEl.dataset.tone = line.tone;
}
// 点状态气泡：打开大气泡，待确认的事直接展开
statusEl.addEventListener('click', () => {
  expanded = true;
  openBubble();
});

/** 发出去的那句话收到回复了：取会话里协调助手的最后一条，记在这个会话名下。 */
async function loadReply(sessionId: string): Promise<void> {
  const detail = await call('chat.get', { sessionId, limit: 20 }).catch(() => undefined);
  const last = detail?.messages.filter((m) => m.role === 'assistant').at(-1);
  if (detail && last) replies.set(sessionId, { sessionId, title: detail.session.title, body: last.body, at: last.createdAt });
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
  // 待办动了（完成、稍后提醒、改了）：到点提醒那件事你已经处理了，放下「等你」
  if (event.type === 'todo.changed') remindingUntil = 0;
  if (event.type === 'todo.changed' || event.type === 'todo.reminded') todosStale = true;
  scheduleRefresh();
  stir();
  react(event);
  if (event.type !== 'message.created' || event.payload.role !== 'assistant') return;
  const { sessionId } = event.payload;
  // 只接经桌宠发出去的那句话的回复；会话里别的消息不往气泡里放（在主窗口看）
  if (sessionId !== awaiting) return;
  void loadReply(sessionId).then(() => {
    awaiting = undefined;
    if (!unsent.has(sessionId)) answers.delete(sessionId);
    if (sessionId !== sessionSelect.value) return;
    answerEl.hidden = true;
    openBubble();
  });
}

function onStatus(status: HostStatus | undefined): void {
  const was = connected;
  connected = status?.state === 'connected';
  if (connected && !was) todosStale = true;
  scheduleRefresh();
}

// ---- 声音：设置开着、没免打扰、没锁屏才响 ----

function sound(name: SoundName): void {
  if (view.sounds && !view.locked && !focus?.active) play(name, view.volume);
}

// ---- 动作和脸（P4-22） ----

const queue = new ReactionQueue(() => showFace());
let walking = false;
/** 这一趟往哪边走（朝向只在走路时用，见 idle.ts 的 facing）。 */
let walkDir: 'left' | 'right' | null = null;
let flinging = false;
/** 当前该演的动作：被拎着、在滑行时手势反馈优先（期间来的事件动作排着，落地后再演），其次一次性动作、在走。 */
function currentAction(): PetActionName | null {
  if (flinging || drag?.moved) return 'lifted';
  return queue.current ?? (walking ? 'walk' : null);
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
  const side = facing(action, walkDir);
  if (side) pet.dataset.face = side;
  else delete pet.dataset.face;
  // 导入形象：这个动作有自己的图就用它的，没有就加通用动作（pet.css 按 data-motion 写）
  const a = avatar();
  const motion = a ? avatarMotion(a, action) : null;
  if (motion) pet.dataset.motion = motion;
  else delete pet.dataset.motion;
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
  if (!reactsNow(event, { locked: view.locked, dnd: !!focus?.active })) return;
  const action = reactionOf(event);
  if (!action) return;
  if (action === 'cheer') sound('done');
  // 有事就停下、转过来对着你（不走了，朝向自然回到正面）
  stopWalk();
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
  if (walking && !decision.canWalk) stopWalk();
  else if (!walking && decision.canWalk && Date.now() >= nextWalkAt) startWalk();
  showStatus();
}

/** 伸懒腰、戴耳机、放下的缓冲：给 .pet 挂一个类，放完摘掉。 */
const FIDGET_MS = { stretch: 1200, don: 900, settle: 380 } as const;
function fidget(name: keyof typeof FIDGET_MS): void {
  pet.classList.add(name);
  window.setTimeout(() => pet.classList.remove(name), FIDGET_MS[name]);
}

function startWalk(): void {
  // availLeft 是 Chromium 的扩展；主进程还会再夹一次工作区，这里粗算就行
  const left = (screen as Screen & { availLeft?: number }).availLeft ?? 0;
  const body = pet.getBoundingClientRect();
  const room = { left: window.screenX + body.left - left, right: left + screen.availWidth - (window.screenX + body.right) };
  const dx = walkDistance(Math.random, room);
  nextWalkAt = Date.now() + nextWalkMs(Math.random);
  if (dx === 0) return;
  walking = true;
  walkDir = dx < 0 ? 'left' : 'right';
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

/**
 * 光标离桌宠近也算有动静（打盹、睡着时靠近就醒）。内置飞鼠暂时没有眼睛素材，不再跟着光标转眼睛（表情素材补上后再加）。
 */
const NEAR_PX = 120;
function noticeCursor(cursor: { x: number; y: number } | null): void {
  const rect = builtin.getBoundingClientRect();
  if (!cursor || rect.width === 0) return;
  const scale = rect.width / 120;
  const centre = { x: rect.left + 60 * scale, y: rect.top + 56 * scale };
  if (Math.hypot(cursor.x - centre.x, cursor.y - centre.y) < NEAR_PX) stir();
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

/** 会话下拉：按项目 · 标题；默认上次选的，没有就最近活跃的。 */
let sessionsKey = '';
function fillSessions(): void {
  // 没变就不重建，免得打开着的下拉被关掉
  const key = sessions.map((s) => `${s.session.sessionId}\u0000${s.workspaceName}\u0000${s.session.title}`).join('\u0001');
  if (key === sessionsKey) return;
  sessionsKey = key;
  // 没选过时落在最近活跃的会话（默认会话可以删了，不再默认第一个）
  const at = (s: SessionOverview) => s.last?.at ?? s.session.createdAt;
  const recent = sessions.reduce<SessionOverview | undefined>((best, s) => (!best || at(s) > at(best) ? s : best), undefined);
  const current = sessionSelect.value || remembered() || recent?.session.sessionId;
  sessionSelect.replaceChildren(...sessions.map((s) => h('option', { value: s.session.sessionId }, `${s.workspaceName} · ${s.session.title}`)));
  if (current && sessions.some((s) => s.session.sessionId === current)) sessionSelect.value = current;
  sessionChanged();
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
  // 审批行里的命令显示成行内代码（2026-11-30 统一代码块）；回复行要逐字打出来，保持纯文本
  const text = h('span', {}, ...(line.kind === 'approval' ? autoCode(line.text) : [line.text]));
  const content = [text, line.detail ? h('small', {}, line.detail) : null];
  const go = () => bridge().pet.open(line.link);
  const expand = () => {
    if (line.opens) replyOpen = true;
    else expanded = true;
    renderBubble();
  };
  const inner = line.expands || line.opens
    ? h('button', { type: 'button', 'aria-expanded': 'false', onclick: expand }, ...content)
    : line.link
      ? h('button', { type: 'button', onclick: go }, ...content)
      : h('p', {}, ...content);
  // 审批的选项：气泡里不直接批（P4-04），点哪个都带你到原处那张审批卡上选；收起气泡审批照旧等着
  if (line.options) {
    const options = h('div', { class: 'options', role: 'group', 'aria-label': '选项（到原处选）' }, ...line.options.map((o) => h('button', { type: 'button', onclick: go }, o)));
    return h('li', { class: line.kind }, inner, options);
  }
  if (line.kind === 'reply' && !line.opens && typedReply !== line.text) {
    typedReply = line.text;
    typeInto(text, line.text);
  } else if (line.kind === 'reply' && typing?.text === line.text) typing.el = text;
  return h('li', { class: line.kind }, inner);
}

function renderBubble(): void {
  const reply = replies.get(sessionSelect.value);
  const lines = bubbleLines({ ...snapshot(), interrupt, reply, replyOpen, locked: view.locked, expanded, todos }, shortTime);
  // 锁屏时下拉里的会话标题、快速输入的回答也不露
  const hide = isPrivate({ locked: view.locked, interrupt });
  sessionSelect.hidden = hide;
  if (reply && !hide) reply.shown = true;
  showAnswer(hide);
  // 什么都没有时只剩输入框，不写「没什么要你处理的」
  linesEl.replaceChildren(...lines.map(lineEl));
  linesEl.hidden = lines.length === 0;
}

/** 选中会话的快速对话提示；锁屏时不露。 */
function showAnswer(hide = isPrivate({ locked: view.locked, interrupt })): void {
  const text = answers.get(sessionSelect.value);
  if (hide || !text) {
    answerEl.hidden = true;
    return;
  }
  if (answerEl.textContent !== text && typing?.el !== answerEl) answerEl.textContent = text;
  answerEl.hidden = false;
}

let collapseTimer: number | undefined;
/** 一会儿没人碰就收起；指针在气泡上、焦点在里面、输入框里有字时不收。 */
function scheduleCollapse(ms: number): void {
  window.clearTimeout(collapseTimer);
  collapseTimer = window.setTimeout(() => {
    if (bubble.matches(':hover') || bubble.contains(document.activeElement) || input.value.trim() || awaiting || typing) return scheduleCollapse(5_000);
    closeBubble(true);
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
  renderBubble();
  bubble.hidden = false;
  pet.setAttribute('aria-expanded', 'true');
  showStatus();
  scheduleCollapse(ms ?? bubbleDwell());
}

/** 气泡、状态行画在身体上方：把正画着的那一块报给主进程，桌宠贴着屏幕边时窗口让一让，露得出来。 */
function reportRoom(): void {
  const el = !bubble.hidden ? bubble : !statusEl.hidden ? statusEl : null;
  const r = el?.getBoundingClientRect();
  bridge().pet.room(r ? { x: Math.floor(r.left), y: Math.floor(r.top), width: Math.ceil(r.width), height: Math.ceil(r.height) } : null, el === bubble);
}
const roomWatch = new ResizeObserver(reportRoom);
roomWatch.observe(bubble);
roomWatch.observe(statusEl);

/** 收起（×、「晚点说」、Esc、点别处、超时）：草稿留在输入框里；打断过的事项、审批还在原处等着，再点桌宠还能接着处理。 */
/** auto：没人碰、到时间自己收的（这时到点提醒还举着「等你」，你没看到）。 */
function closeBubble(auto = false): void {
  window.clearTimeout(collapseTimer);
  finishTyping();
  bubble.hidden = true;
  interrupt = undefined;
  expanded = false;
  answerEl.hidden = true;
  hideToday();
  forgetSeen();
  // 到点提醒你看过、自己收起了：不再举着「等你」
  if (!auto) remindingUntil = 0;
  pet.setAttribute('aria-expanded', 'false');
  showPose();
  showStatus();
  if (over) bridge().pet.hit((over = false));
}

/**
 * 收起气泡：在气泡里显示过的回复算看过了，下次打开收成一行；没显示过的（别的对话里到的、锁屏时到的）照旧。
 * 提示一行丢掉，只留还在等回复的那句和「没发出去」（P5 第五片）。
 */
function forgetSeen(): void {
  replyOpen = false;
  for (const reply of replies.values()) if (reply.shown) reply.seen = true;
  for (const sessionId of [...answers.keys()]) if (sessionId !== awaiting && !unsent.has(sessionId)) answers.delete(sessionId);
}

/** 快速对话的提示，记在 sessionId 名下；只在它还是选中会话时显示。 */
function say(text: string, sessionId = sessionSelect.value): void {
  answers.set(sessionId, text);
  if (sessionId !== sessionSelect.value) return;
  typeInto(answerEl, isPrivate({ locked: view.locked, interrupt }) ? '锁着屏，解锁后再看。' : text);
  answerEl.hidden = false;
}

// ---- 「今天先做什么」（P5）：宿主排好的次序，点一条标完成或稍后提醒 ----

/** 列今天的次序；receipt：刚点过的那一下的回执（列完再写，盖过开头那句）。 */
async function showToday(receipt?: string): Promise<void> {
  let rows: TodayRow[] = [];
  try {
    const answer = todayAnswer(await call('todo.board', {}));
    rows = answer.rows;
    say(receipt ?? answer.text);
  } catch (error) {
    say(`没读出待办：${(error as Error).message}`);
  }
  // 锁着屏不列标题（say 已经只写「锁着屏」那一句）
  todayEl.replaceChildren(...rows.map(todayRow));
  todayEl.hidden = !rows.length || isPrivate({ locked: view.locked, interrupt });
}

function todayRow(row: TodayRow): HTMLElement {
  const act = (action: 'done' | 'done_once' | 'snooze') => async () => {
    try {
      const r = await call('todo.act', { todoId: row.id, expectedVersion: row.version, action, ...(action === 'snooze' ? { at: hourLater(new Date()) } : {}) });
      await showToday(r.receipt);
    } catch (error) {
      say(`没做成：${(error as Error).message}`);
    }
  };
  return h(
    'li',
    {},
    h('div', { class: 'today-row' }, row.title, row.why ? h('small', {}, row.why) : null),
    h(
      'div',
      { class: 'options' },
      row.done ? h('button', { type: 'button', 'data-act': row.done.action, onclick: () => void act(row.done!.action as 'done' | 'done_once')() }, row.done.label) : null,
      h('button', { type: 'button', 'data-act': 'snooze', onclick: () => void act('snooze')() }, '1 小时后提醒'),
    ),
  );
}

const hideToday = () => ((todayEl.hidden = true), todayEl.replaceChildren());

/** 没发出去：字放回那个会话的输入框（等的时候又打了字就接在后面），提示留着。 */
function giveBack(text: string, why: string, sessionId: string): void {
  const join = (now: string) => (now.trim() ? `${text} ${now}` : text);
  if (sessionId === sessionSelect.value) input.value = join(input.value);
  else drafts.set(sessionId, join(drafts.get(sessionId)));
  unsent.add(sessionId);
  say(why, sessionId);
}
// 自己改了字：「没发出去」那句不用留了
input.addEventListener('input', () => {
  if (!unsent.delete(sessionSelect.value)) return;
  answers.delete(sessionSelect.value);
  showAnswer();
});

async function send(text: string): Promise<void> {
  hideToday();
  if (asksToday(text)) return showToday();
  if (asksWhatsUp(text)) {
    await refresh();
    return say(busySummary(snapshot(), shortTime));
  }
  const sessionId = sessionSelect.value;
  const target = sessions.find((s) => s.session.sessionId === sessionId);
  if (!target) return giveBack(text, '还没有可以发的对话，到主窗口的对话页开一个。', sessionId);
  // 新的一句：这个会话上一轮的回复不再显示
  replies.delete(sessionId);
  if (!bubble.hidden) renderBubble();
  try {
    await call('chat.send', { sessionId, text, idempotencyKey: `pet-${crypto.randomUUID()}` });
  } catch (error) {
    return giveBack(text, `没发出去：${(error as Error).message}`, sessionId);
  }
  unsent.delete(sessionId);
  awaiting = sessionId;
  say(`已发给「${target.session.title}」，等协调助手回复…`, sessionId);
}

$<HTMLFormElement>('quick').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  drafts.set(sessionSelect.value, '');
  void send(text);
});

/** 选中的会话变了（你切的，或会话列表变了）：草稿、回复、提示都换成新会话的，不把上一个会话的带过去。 */
function sessionChanged(): void {
  const next = sessionSelect.value;
  if (next === currentSession) return;
  finishTyping();
  input.value = drafts.switch(currentSession, input.value, next);
  currentSession = next;
  if (!bubble.hidden) renderBubble();
}
sessionSelect.addEventListener('change', () => {
  sessionChanged();
  // 选完了：焦点回到输入框，接着打字
  input.focus();
  try {
    localStorage.setItem(SESSION_KEY, sessionSelect.value);
  } catch {
    // 记不住就每次用第一个
  }
});
$('later').addEventListener('click', () => closeBubble());
// 点到别处（别的程序、桌面）时桌宠窗口失焦：收起气泡
window.addEventListener(
  'blur',
  blurCloser({
    hasFocus: () => document.hasFocus(),
    canClose: () => closesOnBlur({ open: !bubble.hidden, dragging: !!drag?.moved }),
    close: () => closeBubble(),
  }),
);
$('bubble-close').addEventListener('click', () => closeBubble());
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
  const dnd = hoverEl.querySelector('[data-do="dnd"]');
  dnd?.setAttribute('aria-pressed', String(!!focus?.active));
  const text = dndButtonText(focus, clockTime);
  dnd?.setAttribute('title', text);
  dnd?.setAttribute('aria-label', text);
  hoverEl.querySelector('[data-do="through"]')?.setAttribute('aria-pressed', String(view.clickThrough));
}
async function toggleDnd(): Promise<void> {
  const ending = !!focus?.active;
  try {
    await (ending ? call('focus.end', {}) : call('focus.set', { minutes: 60, mode: 'exceptions', exceptions: [] }));
  } catch (error) {
    // 没做成：状态行临时说一句，5 秒后回到正常
    dndError = { text: `${ending ? '免打扰没结束，现在还开着' : '免打扰没设上'}：${(error as Error).message}`, until: Date.now() + DND_ERROR_MS };
    window.setTimeout(showStatus, DND_ERROR_MS);
  }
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
/** 拖过以后这段时间里的 click 不算点击（不开对话、不算戳）。 */
let ignoreClickUntil = 0;

/**
 * 被拎着时的摆动（P4-22）：按真实拖动速度算目标倾斜，往右拖身体往左甩；手停住目标回到 0，摆幅慢慢变小。
 * 逐帧算，写到 --lean 上；减少动画时不摆，只保留静态的「被拎起」姿势。
 */
const swing = new Swing();
let swingFrame: number | undefined;
let swingAt = 0;
function swingStep(t: number): void {
  const target = drag?.moved ? dragLean(velocity.velocity(performance.now()).vx) : 0;
  const angle = swing.step(target, swingAt ? t - swingAt : 16);
  swingAt = t;
  pet.style.setProperty('--lean', `${angle.toFixed(2)}deg`);
  if (!drag?.moved && !flinging && swing.settled) {
    swingFrame = undefined;
    swingAt = 0;
    swing.reset();
    pet.style.removeProperty('--lean');
    return;
  }
  swingFrame = requestAnimationFrame(swingStep);
}
function startSwing(): void {
  if (reducedMotion() || swingFrame !== undefined) return;
  swingFrame = requestAnimationFrame(swingStep);
}

/** 放下：压一下再弹回（减少动画时是一个静态的「压下」姿势）。 */
function settle(): void {
  fidget('settle');
}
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
    startSwing();
  }
  velocity.add(e.screenX, e.screenY, e.timeStamp);
  bridge().pet.move(drag.winX + dx, drag.winY + dy);
});
function endDrag(cancelled: boolean): void {
  const moved = drag?.moved;
  drag = undefined;
  if (!moved) return;
  // 拖完松手紧跟着的 click 不算点击
  ignoreClickUntil = performance.now() + 400;
  const v = velocity.velocity();
  // 快速甩出：走主进程的惯性滑行；减少动画时不滑行，松手就停
  if (!cancelled && isThrow(v) && !reducedMotion()) {
    flinging = true;
    bridge().pet.fling(v.vx, v.vy);
    // 主进程半路停下也会回报落地；万一没收到，3 秒后自己落地，不卡在「被拎着」
    window.setTimeout(() => flinging && land(0), 3_000);
  } else {
    bridge().pet.moved();
    settle();
  }
  showFace();
}
pet.addEventListener('pointerup', () => endDrag(false));
pet.addEventListener('pointercancel', () => endDrag(true));
pet.addEventListener('click', () => {
  drag = undefined;
  if (performance.now() < ignoreClickUntil) return;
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
  reportRoom();
}

// 步态周期只在 idle.ts 里定，CSS 从这里拿
pet.style.setProperty('--gait', `${GAIT_MS}ms`);
bridge().pet.onSettings(applyView);
bridge().pet.onCursor(noticeCursor);
bridge().pet.onWalked(walkEnded);
function land(impact: number): void {
  flinging = false;
  if (impact >= DIZZY_IMPACT) reflex('dizzy');
  else settle();
  showFace();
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
  // 到点提醒：换成「等你」的样子，直到你收起气泡、动了那条待办，最多 REMINDING_MS（做完了另演「做完了」，见 reactions.ts）
  if (isReminder(event.matterKey)) {
    remindingUntil = Date.now() + REMINDING_MS;
    showPose();
  }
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
window.setInterval(() => {
  todosStale = true;
  scheduleRefresh();
}, TODOS_EVERY_MS);
window.setInterval(tick, 1_000);
