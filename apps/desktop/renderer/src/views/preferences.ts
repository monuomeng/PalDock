import type { PreferencePage, PreferencePageAction, PreferencePageItem, QuietRule } from '@paldock/contracts';
import { bridge, call } from '../api.js';
import { h, type Child } from '../dom.js';
import { dayMinute } from '../format.js';
import { chatLink, prefsLink } from '../router.js';
import { assistantBlock } from './assistant-settings.js';
import { settingsNav } from './prompts.js';

/**
 * 设置里的「偏好」页（P5-04，版式监督 12-18 G1–G8）：按 生效 / 暂停 / 候选 / 已替换 · 已过期 分组。
 * 分组、按地方筛、「没发给助手」、时段说法都由宿主给（pref.page），页面不自己算。
 * 文字偏好只能在对话里说（来源才追得到）；这里能改字、暂停、删、确认候选。通知规则改时段，自定钟点只在这里加。
 */

const NOTICE_MS = 8000;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
/** 正在改字、改时段的那几条（重画后保持）；'new' 是「加一条通知时段」。 */
const editing = new Set<string>();
/** 「另有 N 条在这里不用」「已替换 · 已过期」、长句子的「展开」点开着。 */
const opened = new Set<string>();
/** 点了「删除」、等你再点一次「确定删除」的那几条（J6）。 */
const confirmingDelete = new Set<string>();

interface Ctx {
  page: PreferencePage;
  run: (work: () => Promise<{ receipt: string }>) => Promise<void>;
  rerender: () => void;
}

export async function preferencesView(rerender: () => void, place: string | undefined): Promise<HTMLElement> {
  const [page, settings] = await Promise.all([call('pref.page', { filter: place ?? 'all' }), call('assistant.settings', {})]);
  const run = async (work: () => Promise<{ receipt: string }>) => {
    try {
      showNotice((await work()).receipt, false);
    } catch (error) {
      showNotice((error as Error).message, true);
    }
    rerender();
  };
  const ctx: Ctx = { page, run, rerender };
  const total = page.active.length + page.notHere.length + page.paused.length + page.candidates.length + page.superseded.length + page.expired.length;
  return h('div', { class: 'att-page set-page' }, settingsNav('prefs'), h('section', { class: 'set-main sh-main pref-page', 'aria-labelledby': 'pref-title' }, top(page, total), assistantBlock(settings, run), total === 0 ? emptyBlock(ctx) : board(ctx), notes(), total === 0 ? null : oldBlock(ctx), dataBlock(ctx, total)));
}

export function showNotice(text: string, error: boolean): void {
  let el = document.getElementById('pref-toast');
  if (!el) {
    el = h('div', { id: 'pref-toast', role: 'status', 'aria-live': 'polite', 'data-e2e': 'pref-notice' });
    document.body.append(el);
  }
  el.textContent = text;
  el.className = error ? 'todo-toast error' : 'todo-toast';
  el.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (el.hidden = true), NOTICE_MS);
}

/** 顶上一行：标题、计数、按地方筛（G3：导出、清空不放这里）。 */
function top(page: PreferencePage, total: number): HTMLElement {
  // 窄窗口里候选在所有生效的下面：「N 条候选等你确认」点了滚到候选那一栏（J13）
  const toCandidates = page.candidates.length
    ? h('a', { href: '#', 'data-e2e': 'pref-to-candidates', onclick: (e: Event) => (e.preventDefault(), document.querySelector('[data-e2e="pref-col-candidates"]')?.scrollIntoView({ block: 'start' })) }, `${page.candidates.length} 条候选等你确认`)
    : null;
  const count: Child[] = total === 0 ? ['还没有记下的偏好'] : [`${page.active.length + page.notHere.length} 条生效`, toCandidates ? ' · ' : null, toCandidates];
  const seg = (id: string, name: string) => h('a', { class: page.filter === id ? 'seg-item on' : 'seg-item', href: prefsLink(id === 'all' ? undefined : id), 'aria-current': page.filter === id ? 'true' : undefined, 'data-e2e': 'pref-place' }, name);
  return h(
    'div',
    { class: 'sh-top' },
    h('h2', { id: 'pref-title' }, '偏好'),
    h('span', { class: 'hint', 'data-e2e': 'pref-count' }, ...count),
    total === 0 ? null : h('nav', { class: 'seg pref-scope', 'aria-label': '看哪里的偏好' }, seg('all', '全部'), ...page.places.map((p) => seg(p.id, p.name))),
  );
}

function notes(): HTMLElement {
  return h(
    'section',
    { class: 'sh-block pref-notes' },
    h('div', { class: 'sh-head' }, h('h3', {}, '怎么算')),
    h(
      'ul',
      { class: 'pref-note-list' },
      h('li', {}, '级别从高到低：这一轮你说的 > 会话 > 项目 > 长期。同一级里后说的为准。'),
      h('li', {}, '接着群的对话一律按群算：私事和通知规则不进那个对话，你在桌面上对它说的那一轮也一样。'),
      h('li', {}, '项目级的「安静工作」压过长期的「完全静音」：在静音时段里，那个项目的阻塞照样叫你。偏好只影响助手怎么说话和什么时候叫你，不改任何权限和审批。'),
    ),
  );
}

/** 空状态（G6）；「加一条通知时段」是自定钟点唯一的入口，空页也给（J7）。 */
function emptyBlock(ctx: Ctx): HTMLElement {
  return h(
    'section',
    { class: 'sh-block pref-empty', 'data-e2e': 'pref-empty' },
    h('div', { class: 'sh-head' }, h('h3', {}, '还没有偏好')),
    h('p', {}, '在和我的对话里说「记住，…」「以后上午别打扰」「今天别催我」，我会记在这里，回执里写明给谁看、到什么时候。'),
    h('p', { class: 'hint' }, '也会从你的说法里猜几条候选，会告诉你一声，你在偏好页确认了才算。'),
    addRule(ctx),
  );
}

/** 宽窗口两栏：左边生效（按级别分小标题），右边候选和暂停；窄了一栏。 */
function board(ctx: Ctx): HTMLElement {
  const { page } = ctx;
  return h(
    'div',
    { class: 'pref-board' },
    column(
      '生效',
      'active',
      page.active.length,
      '级别从高到低，上面的为准；和你这一轮说的冲突时以这一轮为准。',
      [byLevel(page.active, ctx), notHere(ctx)],
      editing.has('new') ? null : addRuleButton(ctx),
      editing.has('new') ? ruleForm(ctx, undefined) : null,
    ),
    h(
      'div',
      { class: 'pref-side' },
      column('候选', 'candidates', page.candidates.length, '我从你的说法里猜的，你确认了才算。没回的 7 天后自动删。', [list(page.candidates, ctx)]),
      column('暂停', 'paused', page.paused.length, '暂停的不发给助手，也不管通知；恢复后照旧。', [list(page.paused, ctx)]),
    ),
  );
}

const addRuleButton = (ctx: Ctx) => h('button', { type: 'button', class: 'pref-add', 'data-e2e': 'pref-add-rule', onclick: () => (editing.add('new'), ctx.rerender()) }, '加一条通知时段');
const addRule = (ctx: Ctx): HTMLElement => (editing.has('new') ? ruleForm(ctx, undefined) : h('div', { class: 'todo-actions' }, addRuleButton(ctx)));

function column(title: string, key: string, count: number, hint: string, body: Child[], headExtra: Child = null, before: Child = null): HTMLElement {
  return h(
    'section',
    { class: `todo-col pref-col pref-col-${key}`, 'aria-labelledby': `pref-col-${key}`, 'data-e2e': `pref-col-${key}` },
    h('h3', { id: `pref-col-${key}` }, title, h('span', { class: 'todo-count' }, String(count)), headExtra),
    h('p', { class: 'hint todo-col-hint' }, hint),
    before,
    ...body,
  );
}

const LEVELS: [PreferencePageItem['scope'], string, string][] = [
  ['session', '会话', '只在那一个对话里'],
  ['project', '项目', '只给那个项目'],
  ['long', '长期', '所有项目和个人空间（私事只在个人空间）'],
];

/** 生效的按级别分小标题，每一级里照宿主给的顺序。 */
function byLevel(items: PreferencePageItem[], ctx: Ctx): HTMLElement {
  if (!items.length) return h('p', { class: 'empty' }, '没有。');
  return h(
    'div',
    {},
    ...LEVELS.map(([scope, name, hint]) => {
      const here = items.filter((i) => i.scope === scope);
      return here.length ? h('div', { class: 'pref-level-group' }, h('h4', { class: 'pref-level' }, name, h('span', { class: 'hint' }, hint)), list(here, ctx)) : null;
    }),
  );
}

/** 选了某个地方时：生效但在那里不用的，折成一行（G4）。 */
function notHere(ctx: Ctx): HTMLElement | null {
  const items = ctx.page.notHere;
  if (!items.length) return null;
  const more = h('details', { class: 'pref-nothere', open: opened.has('nothere'), 'data-e2e': 'pref-nothere' }, h('summary', {}, `另有 ${items.length} 条在这里不用（私事、别的项目、别的对话）`), list(items, ctx));
  more.addEventListener('toggle', () => (more.open ? opened.add('nothere') : opened.delete('nothere')));
  return more;
}

function list(items: PreferencePageItem[], ctx: Ctx): HTMLElement {
  return items.length ? h('ul', { class: 'todo-list' }, ...items.map((i) => h('li', {}, card(i, ctx)))) : h('p', { class: 'empty' }, '没有。');
}

/** 底部「已替换 · 已过期」：默认收起，只留着看来源，只能删。 */
function oldBlock(ctx: Ctx): HTMLElement | null {
  const { superseded, expired } = ctx.page;
  if (!superseded.length && !expired.length) return null;
  const sub = (title: string, items: PreferencePageItem[]) => (items.length ? h('div', {}, h('h4', { class: 'pref-level' }, title), list(items, ctx)) : null);
  const block = h(
    'details',
    { class: 'sh-block pref-old', open: opened.has('old'), 'data-e2e': 'pref-old' },
    h('summary', {}, h('strong', {}, `已替换 ${superseded.length} · 已过期 ${expired.length}`), h('span', { class: 'hint' }, '只留着看来源，不发给助手；可以删')),
    h('div', { class: 'pref-old-grid' }, sub('已替换', superseded), sub('已过期', expired)),
  );
  block.addEventListener('toggle', () => (block.open ? opened.add('old') : opened.delete('old')));
  return block;
}

/** 来源一行（G7）：原话 · 谁记的 · 渠道 · 时间 · 去原消息；原话长的收成两行，「展开」放在这一行最后（L6）。 */
function sourceLine(i: PreferencePageItem): HTMLElement {
  const s = i.source;
  const quote = s.quote ? h('span', { class: 'pref-clamp-box' }, h('span', {}, `「${s.quote}」`)) : null;
  const more = quote ? clampable(quote.firstElementChild as HTMLElement, `quote-${i.id}`, 2) : null;
  const parts: Child[] = quote ? [`${i.status === 'candidate' ? '依据' : '来源'}：`, quote, ` · ${s.how}`] : [`来源：${s.how}`];
  if (s.channelText) parts.push(` · ${s.channelText}`);
  parts.push(` · ${dayMinute(s.at)}`);
  if (s.sessionId && s.messageId !== null) parts.push(' · ', h('a', { href: chatLink({ sessionId: s.sessionId, message: s.messageId }), 'data-e2e': 'pref-source-link' }, '去原消息'));
  if (more) parts.push(more);
  return h('li', {}, ...parts);
}

/** 标题超过 lines 行的收起，「展开」紧跟在后面（J12）。 */
function clamp(el: HTMLElement, key: string, lines: number): HTMLElement {
  return h('span', { class: 'pref-clamp-box' }, el, clampable(el, key, lines));
}

/**
 * 长句子收起（J12）：先照常排在原处，进了页面量一下，真的超过 lines 行才收、才出「展开」；没超出的照常排，不另起行（L6）。
 * 返回「展开」按钮，由调用方放；点开过的不收，返回 null。
 */
function clampable(el: HTMLElement, key: string, lines: number): HTMLElement | null {
  el.classList.add('pref-clamp');
  el.style.setProperty('--lines', String(lines));
  if (opened.has(key)) return null;
  const more = h('button', { type: 'button', class: 'link pref-more', hidden: true, onclick: () => (opened.add(key), el.classList.remove('clamped'), more.remove()) }, '展开');
  requestAnimationFrame(() => {
    el.classList.add('clamped');
    if (el.scrollHeight > el.clientHeight + 1) more.hidden = false;
    else el.classList.remove('clamped');
  });
  return more;
}

function card(i: PreferencePageItem, ctx: Ctx): HTMLElement {
  const closed = i.status === 'superseded' || i.expired;
  const tags = [h('span', { class: 'tag quiet' }, i.scopeText), h('span', { class: 'tag quiet' }, i.kindText), i.status === 'candidate' ? h('span', { class: 'tag warn' }, '候选') : null];
  const facts: Child[] = [
    i.ruleText ? h('li', {}, `时段：${i.ruleText}`) : null,
    h('li', {}, `用在：${i.where}`),
    sourceLine(i),
    i.candidate ? h('li', {}, `确认后记为：${i.candidate.becomes} · ${i.candidate.daysLeft > 0 ? `还剩 ${i.candidate.daysLeft} 天` : '今天到期'}`) : h('li', {}, `有效期：${i.validity}`),
    i.replacedBy ? h('li', {}, `被「${i.replacedBy}」顶掉`) : null,
  ];
  const editingText = editing.has(i.id) && i.canEditText;
  const editingRule = editing.has(i.id) && i.topic === 'notify.quiet';
  return h(
    'article',
    { class: `todo-card pref-card${closed ? ' closed' : ''}${editing.has(i.id) ? ' editing' : ''}`, id: `pref-${i.id}`, 'data-e2e': 'pref-card', 'data-pref': i.id },
    h('div', { class: 'todo-title-row' }, editingText ? null : clamp(h('span', { class: 'todo-title' }, i.text), `title-${i.id}`, 3), ...tags),
    editingText ? textForm(i, ctx) : null,
    i.notSent
      ? h(
          'p',
          { class: 'todo-task attention', 'data-e2e': 'pref-notsent' },
          // 通知规则是宿主执行的，没写进提示也照样管用（J8）
          i.topic ? '偏好合起来超过 1500 字，这条没写进给助手的提示里；PalDock 照样按它执行。' : '偏好合起来超过 1500 字，这条没发给助手。删掉或暂停几条用得少的，它就能发出去。',
        )
      : null,
    h('ul', { class: 'todo-facts' }, ...facts),
    editingRule ? ruleForm(ctx, i) : editingText ? null : actions(i, ctx),
  );
}

function act(i: PreferencePageItem, ctx: Ctx, action: PreferencePageAction, label: string, cls = ''): HTMLElement {
  return h('button', { type: 'button', class: cls, 'data-act': action, onclick: () => void ctx.run(() => call('pref.act', { id: i.id, expectedVersion: i.version, action })) }, label);
}

function edit(i: PreferencePageItem, ctx: Ctx, label: string): HTMLElement {
  return h('button', { type: 'button', 'data-act': 'edit', onclick: () => (editing.add(i.id), ctx.rerender()) }, label);
}

/** 按钮：候选确认 / 不要；生效的改字（通知规则改时段，先别催只有删）、暂停、私事所有项目也用、删；暂停的恢复、删；已替换、已过期的只能删。 */
function actions(i: PreferencePageItem, ctx: Ctx): HTMLElement {
  // 删除多一步（J6）：点了先问一句，「不删」收回；候选的「不要」不用
  if (confirmingDelete.has(i.id))
    return h(
      'div',
      { class: 'todo-actions', 'data-e2e': 'pref-delete-confirm' },
      h('span', { class: 'hint' }, '删了找不回来。'),
      h('button', { type: 'button', class: 'danger', 'data-act': 'delete', onclick: () => (confirmingDelete.delete(i.id), void ctx.run(() => call('pref.act', { id: i.id, expectedVersion: i.version, action: 'delete' }))) }, '确定删除'),
      h('button', { type: 'button', 'data-act': 'keep', onclick: () => (confirmingDelete.delete(i.id), ctx.rerender()) }, '不删'),
    );
  const del = h('button', { type: 'button', class: 'danger', 'data-act': 'ask-delete', onclick: () => (confirmingDelete.add(i.id), ctx.rerender()) }, '删除');
  const closed = i.status === 'superseded' || i.expired;
  const buttons: Child[] = closed
    ? [del]
    : i.status === 'candidate'
      ? [act(i, ctx, 'confirm', '确认', 'primary'), act(i, ctx, 'reject', '不要')]
      : i.status === 'paused'
        ? [act(i, ctx, 'resume', '恢复', 'primary'), i.canEditText ? edit(i, ctx, '改字') : null, del]
        : [
            i.canEditText ? edit(i, ctx, '改字') : i.topic === 'notify.quiet' ? edit(i, ctx, '改时段') : null,
            i.topic === 'notify.hold' ? null : act(i, ctx, 'pause', '暂停'),
            i.canAllProjects ? act(i, ctx, 'all_projects', '所有项目也用') : null,
            del,
          ];
  return h('div', { class: 'todo-actions' }, ...buttons);
}

/** 改字：就在卡片里，保存后新的一条顶掉这条。 */
function textForm(i: PreferencePageItem, ctx: Ctx): HTMLElement {
  const area = h('textarea', { class: 'pref-edit', rows: 2, maxlength: 300, 'aria-label': '改成', 'data-keep': `pref-edit-${i.id}` }, i.text) as HTMLTextAreaElement;
  const saveButton = h('button', { type: 'button', class: 'primary', 'data-e2e': 'pref-edit-save' }, '保存') as HTMLButtonElement;
  const left = h('span', {}, '');
  const count = () => (left.textContent = `还能写 ${300 - [...area.value].length} 字。`);
  // 清空了不能保存（J4）
  const ready = () => (saveButton.disabled = area.value.trim() === '');
  for (const type of ['input', 'kept']) area.addEventListener(type, () => (count(), ready()));
  count();
  const done = () => (editing.delete(i.id), ctx.rerender());
  const save = () =>
    void ctx.run(async () => {
      const r = await call('pref.edit', { id: i.id, expectedVersion: i.version, text: area.value });
      editing.delete(i.id);
      return r;
    });
  saveButton.addEventListener('click', save);
  ready();
  return h(
    'div',
    { class: 'pref-form' },
    area,
    h('p', { class: 'hint pref-edit-hint' }, '保存后新的一条顶掉这条，这条留在「已替换」里。', left),
    h('div', { class: 'todo-actions' }, saveButton, h('button', { type: 'button', onclick: done }, '不改')),
  );
}

/** 改时段 / 加一条通知时段（G1）：开始、结束、每天 / 工作日、安静工作 / 完全静音；加的时候还要选长期或某个项目。 */
function ruleForm(ctx: Ctx, i: PreferencePageItem | undefined): HTMLElement {
  const rule = (i?.rule as QuietRule | undefined) ?? { v: 1, from: '14:00', to: '16:00', days: 'every', tier: 'quiet' };
  const key = i?.id ?? 'new';
  // data-keep：事件重绘时填了一半的不丢
  const time = (label: string, value: string) => h('input', { type: 'time', value, 'aria-label': label, required: true, 'data-keep': `pref-rule-${key}-${label}` }) as HTMLInputElement;
  const pick = (label: string, options: [string, string][], current: string) =>
    h('select', { 'aria-label': label, 'data-keep': `pref-rule-${key}-${label}` }, ...options.map(([v, t]) => h('option', { value: v, selected: v === current }, t))) as HTMLSelectElement;
  const from = time('开始', rule.from);
  const to = time('结束', rule.to);
  const days = pick('哪几天', [['every', '每天'], ['workday', '工作日（周一到周五）']], rule.days);
  const tier = pick('怎么处理', [['quiet', '安静工作（阻塞照样叫你）'], ['silent', '完全静音（什么都不弹）']], rule.tier);
  const where = i ? null : pick('管哪里', [['long', '长期（所有项目）'], ...ctx.page.places.filter((p) => p.id !== 'personal').map((p): [string, string] => [p.id, `只管项目「${p.name}」`])], ctx.page.filter !== 'all' && ctx.page.filter !== 'personal' ? ctx.page.filter : 'long');
  const done = () => (editing.delete(key), ctx.rerender());
  const save = () =>
    void ctx.run(async () => {
      const fields = { from: from.value, to: to.value, days: days.value as QuietRule['days'], tier: tier.value as QuietRule['tier'] };
      const r = i ? await call('pref.rule', { id: i.id, expectedVersion: i.version, ...fields }) : await call('pref.rule', { workspaceId: where!.value === 'long' ? null : where!.value, ...fields });
      editing.delete(key);
      return r;
    });
  const label = (text: string, control: HTMLElement) => h('label', { class: 'sh-field' }, h('span', { class: 'sh-label' }, text), control);
  // 钟点没填全不能点（J4）
  const saveButton = h('button', { type: 'button', class: 'primary', onclick: save, 'data-e2e': 'pref-rule-save' }, i ? '保存' : '加上') as HTMLButtonElement;
  const ready = () => (saveButton.disabled = !from.value || !to.value);
  for (const input of [from, to]) for (const type of ['input', 'kept']) input.addEventListener(type, ready);
  ready();
  return h(
    'div',
    { class: 'pref-form pref-rule-form', 'data-e2e': 'pref-rule-form' },
    h('div', { class: 'sh-fields' }, label('开始', from), label('结束', to), label('哪几天', days), label('怎么处理', tier), where ? label('管哪里', where) : null),
    h('p', { class: 'hint pref-edit-hint' }, i ? '保存后新的一条顶掉这条；说法按这几项写。' : '结束早于开始的算到第二天。和已有的时段重叠的，新的一条顶掉旧的。'),
    h('div', { class: 'todo-actions' }, saveButton, h('button', { type: 'button', onclick: done }, i ? '不改' : '不加了')),
  );
}

const BACKUP_NOTE = '以前自动留的数据库备份（backups 目录）里还有清除前的数据，不在这次清除范围内。';
/** 和宿主 personal-data.ts 的 NOT_CLEARED_NOTE 同一句。 */
const NOT_CLEARED_NOTE = '对话里你说的原话和 PalDock 的回执不清，在那个对话里接着聊，助手还会看到（要清就删那个对话）；已经发到手机上的卡片、助手自己的会话记录里已经读到的、PalDock 记下的发给助手的内容里已经发过的也不清。';

/** 底部「个人数据」（G3）：导出一份 JSON（另存到你选的位置）；清除要两次确认，第一步先给「先导出一份」。 */
function dataBlock(ctx: Ctx, total: number): HTMLElement {
  return h(
    'section',
    { class: 'sh-block pref-data', 'data-e2e': 'pref-data' },
    h('div', { class: 'sh-head' }, h('h3', {}, '个人数据')),
    h('p', { class: 'hint' }, '偏好和待办（个人空间和各项目的）都在这台电脑上。导出是一个 JSON 文件，可以留底或换电脑时看。项目记忆不在里面，要带走就做一份手动备份。'),
    h(
      'div',
      { class: 'todo-actions' },
      h('button', { type: 'button', 'data-e2e': 'pref-export', onclick: () => void exportData() }, '导出一份'),
      h('button', { type: 'button', class: 'danger', 'data-e2e': 'pref-clear', onclick: () => clearDialog(ctx, total) }, '清除…'),
    ),
  );
}

/** 导出：宿主给全部行（审计只记条数），桌面外壳弹系统的另存对话框写文件；真的存下才说「导出了」，取消了说没有存。 */
async function exportData(): Promise<void> {
  try {
    const data = await call('personal.export', {});
    // 文件名用这台电脑的日期：exportedAt 是 UTC 的，早上 8 点前会写成昨天
    const at = new Date(data.exportedAt);
    const day = [at.getFullYear(), at.getMonth() + 1, at.getDate()].map((n) => String(n).padStart(2, '0')).join('');
    const result = await bridge().saveFile(`paldock-personal-${day}.json`, JSON.stringify(data, null, 2));
    if (result.saved) {
      showNotice(`导出了，存到 ${result.path}：偏好 ${data.preferences.length} 条、待办 ${data.todos.length} 条（连提醒和今日次序）。`, false);
    } else {
      showNotice(result.error ? `没有存下，那个位置写不进去：${result.error}` : '没有存（另存时取消了）。', Boolean(result.error));
    }
  } catch (error) {
    showNotice((error as Error).message, true);
  }
}

/** 清除：第一步说清楚清什么、不清什么，先给「先导出一份」；第二步输入「清除」才能点。 */
function clearDialog(ctx: Ctx, total: number): void {
  const typed = h('input', { type: 'text', 'aria-label': '输入「清除」', autocomplete: 'off', 'data-e2e': 'pref-clear-word' }) as HTMLInputElement;
  const go = h('button', { type: 'button', class: 'danger', disabled: true, 'data-e2e': 'pref-clear-go' }, '清除') as HTMLButtonElement;
  const message = h('p', { class: 'hint', role: 'status' });
  const second = h('div', { hidden: true, 'data-e2e': 'pref-clear-second' }, h('p', {}, '确认清除：在下面输入「清除」两个字。'), typed);
  const next = h('button', { type: 'button', class: 'danger', 'data-e2e': 'pref-clear-next' }, '继续') as HTMLButtonElement;
  const dialog = h(
    'dialog',
    { class: 'confirm', 'aria-labelledby': 'pref-clear-title', 'data-e2e': 'pref-clear-dialog' },
    h('h2', { id: 'pref-clear-title' }, '清除个人数据'),
    h('p', {}, `会清掉：所有偏好（生效、暂停、候选、已替换、已过期，共 ${total} 条）和个人空间的待办（连提醒和今日次序）。项目里的待办不动。清了找不回来。`),
    h('p', { class: 'hint' }, NOT_CLEARED_NOTE),
    h('p', { class: 'hint' }, BACKUP_NOTE),
    second,
    message,
    h(
      'div',
      { class: 'actions' },
      h('button', { type: 'button', onclick: () => dialog.close() }, '不清了'),
      h('button', { type: 'button', 'data-e2e': 'pref-clear-export', onclick: () => void exportData() }, '先导出一份'),
      next,
      go,
    ),
  ) as HTMLDialogElement;
  go.hidden = true;
  next.addEventListener('click', () => {
    second.hidden = false;
    next.hidden = true;
    go.hidden = false;
    typed.focus();
  });
  typed.addEventListener('input', () => (go.disabled = typed.value.trim() !== '清除'));
  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      const { receipt } = await call('personal.clear', { confirm: '清除' });
      // close 事件是异步发的：当场拿掉，回执出来时对话框已经不在
      dialog.close();
      dialog.remove();
      showNotice(receipt, false);
      ctx.rerender();
    } catch (error) {
      message.textContent = (error as Error).message;
      go.disabled = false;
    }
  });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  dialog.querySelector<HTMLButtonElement>('.actions button')?.focus();
}
