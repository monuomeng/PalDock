import type { BoardRow, CommandArgsOf, InspectionSettingsView, InspectionWatch, ProjectSteward, RecentItem, RuleView, StewardBoard, StewardHead, WaitingItem, WatchRuleKind, WorkspaceRecord } from '@paldock/contracts';
import { call } from '../api.js';
import { h, scrollTable } from '../dom.js';
import { chatLink, navigate, projectLink } from '../router.js';

/**
 * 项目管家（P5 第三片界面，稿 p5-slice3-screens.md）：看板「全部项目」、项目页「近况」「关注规则」「巡检」三块。
 * 外部文字（命中标题、标签、分支、工作流）宿主已清过、截到 120 字；这里一律当纯文字画（h 只写文本节点），
 * 前面或后面标「来自 GitHub」。改阶段、里程碑、规则、巡检都只在这里点，没有工具、没有渠道命令。
 */

type Act = (run: () => Promise<unknown>) => () => Promise<void>;

/** 看板左列那一行和项目页之间的路由值：#/project?ws=all。 */
export const BOARD_ID = 'all';

const HEALTH_MARK: Record<StewardHead['health'], string> = { ok: '●', risk: '▲', blocked: '■', unknown: '○', stale: '◌' };
const STAGE_OPTION = { iterating: '迭代', pre_release: '待上线', released: '已上线' } as const;
/** 交给助手看看要开一轮模型（监督审 477e50d）：按钮上写明，不用实心按钮。 */
export const HAND_OVER_LABEL = '交给助手看看 · 要叫一次模型';
const FROM_GITHUB = '来自 GitHub';

/**
 * 最近一次动作的结果（审 6dc39c6 U1、U2）：写在他点的地方（那一行、那一块的按钮旁），没做成的是红字。
 * 只留一条：下一次动作（哪一块的都算）换掉，离开这一页（地址变了）清掉；做成和没做成都不靠整页的错误行（那一行重画就没了）。
 */
let note: { page: string; key: string; text: string; error: boolean; fresh: boolean } | null = null;
/** 看板上点了依据或巡检列：到了项目页滚到「近况」。 */
let jumpTo: string | null = null;

/**
 * 他在这一页打开着的编辑处（审 cc2f131 N1）：里程碑编辑框、「加一条」、「换一个」，键是「项目:哪一处」。
 * 事件带来的整页重画照样打开着；框里的字由 data-keep 带过去（main.ts preserveInputs，连焦点一起）。做成了才收起。
 */
const opened = new Set<string>();
/** 「加一条」选的哪一种（选「带某个标签」才出标签框），重画以后照旧。 */
const ruleKind = new Map<string, WatchRuleKind>();
/** 近况往下翻了几页（审 cc2f131 N1、N2）：重画时照样取到这么多页，眼前那一行和它的结果还在。 */
let olderPages: { workspaceId: string; count: number } | null = null;

/** 下一次动作开始时调：上一次的那一句不再留着冒充这一次的结果。 */
export function forgetNote(): void {
  note = null;
}

/** 换页面（地址变了）时调：结果、打开着的编辑处、翻到的页数都不跟过来。 */
export function forgetStewardPage(): void {
  note = null;
  opened.clear();
  ruleKind.clear();
  olderPages = null;
}

/** 这个 details 打开着就记下，重画出来照旧打开。 */
function keepOpen(details: HTMLDetailsElement, key: string): HTMLDetailsElement {
  details.open = opened.has(key);
  details.addEventListener('toggle', () => (details.open ? opened.add(key) : opened.delete(key)));
  return details;
}

/** 页面重画时把框里的字（和焦点）带过去的键：分项目，换项目不串。 */
const keep = (workspaceId: string, what: string) => `steward:${workspaceId}:${what}`;

/**
 * 刚做完的结果第一次真的上了页面时滚到看得见。画这一行时页面还在取别的数据、没换上去，所以每帧看一次，
 * 最多看两秒左右；被更新的一次重画换掉的那份不会上页面，由新的那份来滚。
 * 上了页面以后再等两帧：整页重画会按原来的位置对齐三次（scroll-anchor.ts restoreAnchor），先滚会被对齐回去。
 */
export function scrollOnce(result: { fresh: boolean }, el: HTMLElement, frames = 120): void {
  requestAnimationFrame(() => {
    if (!result.fresh) return;
    if (!el.isConnected) return frames > 0 ? scrollOnce(result, el, frames - 1) : undefined;
    result.fresh = false;
    requestAnimationFrame(() => requestAnimationFrame(() => el.isConnected && el.scrollIntoView({ block: 'nearest' })));
  });
}

/** 这个位置的结果（有的话）；刚做完的那次画出来以后滚到看得见。 */
function noteLine(page: string, key: string): HTMLElement | null {
  if (!note || note.page !== page || note.key !== key) return null;
  const el = h('p', { class: `steward-receipt${note.error ? ' error' : ' hint'}`, role: note.error ? 'alert' : 'status', 'data-e2e': 'steward-receipt', 'data-error': String(note.error) }, note.text);
  if (note.fresh) scrollOnce(note, el);
  return el;
}

/**
 * 点了以后把宿主的回执记在这个位置；宿主回「没做成」或命令被拒，同样记在这里、标成红字（prefix 写在原因前面）。
 * 不往外抛：页面的错误行一重画就空了，他看不到。
 */
const say =
  (page: string, key: string, run: () => Promise<{ ok?: boolean; text: string }>, prefix = '') =>
  async () => {
    note = null;
    try {
      const r = await run();
      note = { page, key, text: r.ok === false ? `${prefix}${r.text}` : r.text, error: r.ok === false, fresh: true };
    } catch (e) {
      note = { page, key, text: `${prefix}${(e as Error).message}`, error: true, fresh: true };
    }
    return !note.error;
  };

export const fromGithub = () => h('span', { class: 'tag quiet', 'data-e2e': 'from-github' }, FROM_GITHUB);

/** 去 GitHub：只给宿主核对过是这个仓库的网址，点了经主进程问一次再开浏览器。 */
export const githubLink = (url: string) => h('button', { type: 'button', class: 'link', title: url, 'data-e2e': 'steward-github', onclick: () => void window.paldock.openUrl(url).catch(() => {}) }, '去 GitHub ›');

/** 项目页加载完以后要滚到的那一块（看板上点过来的），只用一次。 */
export function takeJump(): string | null {
  const id = jumpTo;
  jumpTo = null;
  return id;
}

const toProject = (workspaceId: string, section: string | null) => (e: Event) => {
  e.preventDefault();
  jumpTo = section;
  navigate(projectLink(workspaceId));
};

// ---- 看板 ----

/** 左列最上面「全部项目」那一行右边的字。 */
export const boardSummary = (board: StewardBoard | null) => h('span', { class: 'hint', 'data-e2e': 'board-summary' }, board?.summary ?? '看板');

/** 没有依据时那句（纸面看板图）：不替他判，照实说没有。 */
const NO_BASIS = '没有可用的证据';

/** 健康的依据：有的点了去那个项目的「近况」；没有的写一句灰字。prefix 是窄窗口另起一行时的「依据：」。 */
function basisOf(head: StewardHead, workspaceId: string, prefix = '', e2e = 'health-basis'): HTMLElement {
  if (!head.basis) return h('span', { class: 'health-basis hint', 'data-e2e': `${e2e}-none` }, `${prefix}${NO_BASIS}`);
  return h('a', { class: 'health-basis', href: projectLink(workspaceId), 'data-e2e': e2e, onclick: toProject(workspaceId, 'recent') }, `${prefix}${head.basis.atText} ${head.basis.text}`);
}

/** 宽窗口：依据写在健康下面；窄窗口（审 6dc39c6 U3）这一格只写健康，依据另起一行横跨后面几列，六列都看得见。 */
function healthCell(head: StewardHead, workspaceId: string): HTMLElement {
  return h('td', { class: 'grow' }, h('span', { class: `health ${head.health}`, 'data-e2e': 'health' }, `${HEALTH_MARK[head.health]} ${head.healthText}`), h('div', { class: 'board-wide' }, basisOf(head, workspaceId)));
}

const INSPECT_LINKED = new Set(['hits', 'recovered']);

function boardRows(row: BoardRow): HTMLElement[] {
  const inspect = INSPECT_LINKED.has(row.inspect.state)
    ? h('a', { href: projectLink(row.workspaceId), 'data-e2e': 'board-inspect', onclick: toProject(row.workspaceId, 'recent') }, `${row.inspect.text} ›`)
    : h('span', { class: row.inspect.state === 'none' || row.inspect.state === 'off' ? 'hint' : '', 'data-e2e': 'board-inspect' }, row.inspect.text);
  return [
    h(
      'tr',
      { 'data-e2e': 'board-row', 'data-ws': row.workspaceId },
      h('td', {}, h('a', { href: projectLink(row.workspaceId), class: 'board-name' }, row.name)),
      h('td', {}, h('span', { class: 'board-stage' }, row.stageText), row.stageNote ? h('div', { class: 'hint' }, row.stageNote) : null),
      healthCell(row, row.workspaceId),
      h('td', {}, row.milestone?.text ?? '—'),
      h('td', { class: 'num' }, String(row.waiting)),
      h('td', { 'data-e2e': 'board-inspect-cell' }, inspect),
    ),
    h('tr', { class: 'board-narrow board-basis', 'data-ws': row.workspaceId }, h('td', {}), h('td', { colspan: 5 }, basisOf(row, row.workspaceId, '依据：', 'health-basis-row'))),
  ];
}

/** 「全部项目」（看板）：每个项目一行，要你看的在前（宿主排好）；健康的依据点了去那个项目的「近况」。 */
export function boardMain(board: StewardBoard | null): HTMLElement {
  const body = !board
    ? h('p', { class: 'error', role: 'alert' }, '看板没读出来，稍后再打开一次。')
    : board.empty
      ? h('p', { class: 'hint', 'data-e2e': 'board-empty' }, board.empty)
      : scrollTable(
          h(
            'table',
            { class: 'agents board', 'data-e2e': 'board' },
            // 窄窗口只让最长的「下一个里程碑」折行，短表头不拆字（审 cc2f131 小 4）
            h('thead', {}, h('tr', {}, ...['项目', '阶段', '健康', '下一个里程碑', '等跟进', '巡检'].map((t) => h('th', t === '下一个里程碑' ? { class: 'board-wrap' } : {}, t)))),
            h('tbody', {}, ...board.rows.flatMap(boardRows)),
          ),
        );
  return h(
    'section',
    { class: 'proj-main', 'aria-labelledby': 'project-title' },
    h(
      'section',
      { class: 's-card proj-sec', 'data-e2e': 'board-card' },
      h('div', { class: 'proj-sec-head' }, h('h2', { id: 'project-title' }, '全部项目'), h('span', { class: 'hint' }, '要你看的排在前面；健康的依据点了去那个项目的「近况」')),
      body,
      board && !board.empty ? h('p', { class: 'hint' }, '不替你判故障：看不到证据就写「未知」「待确认上线」「待更新」。巡检那一列点了去那个项目的命中记录。') : null,
    ),
  );
}

// ---- 近况 ----

/** 「交给助手看看」：开一轮协调助手，跳到回复所在的对话（「已经交给助手了」同样跳过去）。 */
function handOver(workspaceId: string, hitId: string) {
  return say(workspaceId, `hit:${hitId}`, async () => {
    const result = await call('steward.handOver', { hitId });
    if (result.sessionId) navigate(chatLink({ workspaceId, sessionId: result.sessionId }));
    return result;
  });
}

/**
 * 一条命中上的动作。做成的结果写在这一行上（审 6dc39c6 U2）：点过「知道了」的那一行宿主已经写明、按钮收掉；
 * 记成过待办的写「已记成待办」、按钮收掉；别的回执、没做成的红字写在这一行下面。
 */
function hitActions(workspaceId: string, hitId: string, opts: { acknowledged: boolean; url: string | null; toTodo: boolean; todoDone: boolean }, act: Act): HTMLElement {
  const key = `hit:${hitId}`;
  return h(
    'span',
    { class: 'steward-actions' },
    opts.acknowledged ? null : h('button', { type: 'button', class: 'small-btn', 'data-e2e': 'hit-ack', onclick: act(say(workspaceId, key, () => call('steward.acknowledge', { hitId }))) }, '知道了'),
    opts.todoDone ? h('span', { class: 'hint', 'data-e2e': 'hit-todo-done' }, '已记成待办') : null,
    opts.toTodo && !opts.todoDone ? h('button', { type: 'button', class: 'small-btn', 'data-e2e': 'hit-todo', onclick: act(say(workspaceId, key, () => call('steward.hitToTodo', { hitId }))) }, '记成待办') : null,
    h('button', { type: 'button', class: 'small-btn', 'data-e2e': 'hit-hand-over', title: '开一轮协调助手看这一条，要叫一次模型', onclick: act(handOver(workspaceId, hitId)) }, HAND_OVER_LABEL),
    opts.url ? githubLink(opts.url) : null,
  );
}

/** 这一行下面那句结果（有的话），横跨整行。 */
const rowNote = (workspaceId: string, key: string) => {
  const line = noteLine(workspaceId, key);
  return line ? h('div', { class: 'steward-row-note' }, line) : null;
};

function waitingRow(workspaceId: string, item: WaitingItem, act: Act): HTMLElement {
  if (item.kind === 'assigned')
    return h(
      'li',
      { class: 'steward-row', 'data-e2e': 'waiting-item' },
      h('span', { class: 'hint steward-when' }, `${item.sinceText} 起`),
      h(
        'span',
        { class: 'steward-text' },
        item.text,
        ' ',
        fromGithub(),
        item.notChecking ? h('div', { class: 'hint', 'data-e2e': 'not-checking' }, '巡检没在查，这条可能已经变了。') : null,
      ),
      hitActions(workspaceId, item.hitId, { acknowledged: false, url: item.url, toTodo: false, todoDone: false }, act),
      rowNote(workspaceId, `hit:${item.hitId}`),
    );
  return h(
    'li',
    { class: 'steward-row', 'data-e2e': 'waiting-item' },
    h('span', { class: 'hint steward-when' }, `${item.sinceText} 起`),
    h('span', { class: 'steward-text' }, h('span', { class: 'tag quiet' }, item.label), ' ', item.text, item.fromGithub ? ' ' : null, item.fromGithub ? fromGithub() : null, item.waitingOn ? h('span', { class: 'hint' }, ` · 等 ${item.waitingOn}`) : null),
    h('span', { class: 'steward-actions' }, h('a', { class: 'small-btn', href: '#/todos' }, '去待办 ›')),
  );
}

function recentRow(workspaceId: string, item: RecentItem, act: Act): HTMLElement {
  return h(
    'li',
    { class: 'steward-row', 'data-e2e': 'recent-item', 'data-key': item.key },
    h('span', { class: 'hint steward-when' }, item.atText),
    h('span', { class: 'steward-text' }, item.text),
    item.hit && item.ref ? hitActions(workspaceId, item.ref, { acknowledged: item.hit.acknowledged, url: item.hit.url, toTodo: true, todoDone: item.hit.todo }, act) : null,
    h('span', { class: 'hint steward-source' }, item.sourceText),
    item.ref ? rowNote(workspaceId, `hit:${item.ref}`) : null,
  );
}

/** 阶段（只有你能改）、健康和依据、下一个里程碑（「改」「定一个」点开才是输入框）。 */
function headRows(workspace: WorkspaceRecord, data: ProjectSteward, act: Act): HTMLElement {
  const say_ = (run: () => Promise<{ ok?: boolean; text: string }>) => say(workspace.id, 'head', run);
  const stage = h('select', { 'aria-label': '阶段', 'data-e2e': 'steward-stage' }, ...(Object.keys(STAGE_OPTION) as (keyof typeof STAGE_OPTION)[]).map((v) => h('option', { value: v, selected: v === data.stage }, STAGE_OPTION[v]))) as HTMLSelectElement;
  stage.addEventListener('change', () => void act(say_(() => call('steward.setStage', { workspaceId: workspace.id, stage: stage.value as keyof typeof STAGE_OPTION })))());
  const milestone = h('span', { class: 'steward-milestone' });
  const editing = `${workspace.id}:milestone`;
  const show = () => {
    opened.delete(editing);
    milestone.replaceChildren(
      data.milestone ? h('span', { 'data-e2e': 'milestone' }, data.milestone.text) : h('span', { class: 'hint' }, '没定'),
      ' ',
      h('button', { type: 'button', class: 'link', 'data-e2e': 'milestone-edit', onclick: () => edit(true) }, data.milestone ? '改' : '定一个'),
    );
  };
  function edit(focus: boolean): void {
    opened.add(editing);
    const title = h('input', { type: 'text', maxlength: 120, placeholder: '里程碑叫什么', 'aria-label': '里程碑名字', value: data.milestone?.title ?? '', 'data-keep': keep(workspace.id, 'milestone-title'), 'data-e2e': 'milestone-title' }) as HTMLInputElement;
    const on = h('input', { type: 'date', 'aria-label': '里程碑日期', value: data.milestone?.on ?? '', 'data-keep': keep(workspace.id, 'milestone-on') }) as HTMLInputElement;
    // 存成了才收起编辑框；没存成（比如没选日期）框和字都留着，红字写在下面
    const save = (clear: boolean) =>
      act(async () => {
        if (await say_(() => call('steward.setMilestone', { workspaceId: workspace.id, title: clear ? null : title.value.trim() || null, on: clear ? null : on.value || null }))()) opened.delete(editing);
      })();
    milestone.replaceChildren(
      title,
      on,
      h('button', { type: 'button', 'data-e2e': 'milestone-save', onclick: () => void save(false) }, '保存'),
      ...(data.milestone ? [h('button', { type: 'button', class: 'quiet', onclick: () => void save(true) }, '清掉')] : []),
      h('button', { type: 'button', class: 'quiet', onclick: show }, '取消'),
    );
    if (focus) title.focus();
  }
  if (opened.has(editing)) edit(false);
  else show();
  return h(
    'div',
    { class: 'steward-head' },
    h('span', { class: 'grant-label' }, '阶段'),
    h('span', {}, stage, data.stageNote ? h('span', { class: 'hint' }, ` ${data.stageText}：${data.stageNote}`) : null),
    h('span', { class: 'grant-label' }, '健康'),
    h(
      'span',
      {},
      h('span', { class: `health ${data.health}`, 'data-e2e': 'health' }, `${HEALTH_MARK[data.health]} ${data.healthText}`),
      data.basis ? h('span', { class: 'health-basis', 'data-e2e': 'health-basis' }, ` ${data.basis.atText} ${data.basis.text}`) : h('span', { class: 'health-basis hint', 'data-e2e': 'health-basis-none' }, ` 依据：${NO_BASIS}`),
    ),
    h('span', { class: 'grant-label' }, '下一个里程碑'),
    milestone,
    rowNote(workspace.id, 'head'),
  );
}

/** 「近况」：阶段、健康、里程碑；等跟进；带日期的近况（只列最近 30 天，「更早的」接着往下翻）。 */
export function recentBlock(workspace: WorkspaceRecord, data: ProjectSteward, act: Act): (HTMLElement | null)[] {
  const list = h('ul', { class: 'steward-list', 'data-e2e': 'recent-list' }, ...data.recent.items.map((i) => recentRow(workspace.id, i, act)));
  const more = h('div', { class: 'steward-more' });
  const page = (next: string | null, note: string) => {
    more.replaceChildren(
      ...(next
        ? [h(
            'button',
            {
              type: 'button',
              class: 'link',
              'data-e2e': 'recent-more',
              onclick: async () => {
                const older = await call('steward.project', { workspaceId: workspace.id, before: next }).catch(() => null);
                if (!older) return;
                olderPages = { workspaceId: workspace.id, count: (olderPages?.workspaceId === workspace.id ? olderPages.count : 0) + 1 };
                list.append(...older.recent.items.map((i) => recentRow(workspace.id, i, act)));
                page(older.recent.next, older.recent.note);
              },
            },
            '▸ 更早的',
          )]
        : []),
      h('span', { class: 'hint' }, ` ${note}`),
    );
  };
  page(data.recent.next, data.recent.note);
  return [
    headRows(workspace, data, act),
    h('h4', { class: 'steward-sub' }, `等跟进（${data.waiting.length}）`),
    data.waiting.length
      ? h('ul', { class: 'steward-list', 'data-e2e': 'waiting-list' }, ...data.waiting.map((w) => waitingRow(workspace.id, w, act)))
      : h('p', { class: 'hint', 'data-e2e': 'waiting-empty' }, '现在没有等跟进的。'),
    h('h4', { class: 'steward-sub' }, '带日期的近况'),
    data.recent.items.length ? list : h('p', { class: 'hint', 'data-e2e': 'recent-empty' }, '最近 30 天还没有近况。'),
    more,
  ];
}

// ---- 关注规则 ----

/** 每一类会怎么打扰你（监督答复第二节）。 */
const RULE_KINDS: Record<WatchRuleKind, { label: string; tier: string }> = {
  local_check: { label: '本地检查再失败就叫我', tier: '会叫你，不在电脑前发单聊' },
  actions: { label: '默认分支 Actions 运行失败就叫我', tier: '会叫你，不在电脑前发单聊' },
  new_issue: { label: '有新 issue 就告诉我', tier: '只在桌面告诉你' },
  assigned: { label: '指派给我就告诉我', tier: '只在桌面告诉你' },
  label: { label: '带某个标签就叫我', tier: '带这些标签的升成叫你，不单独报' },
};
const GITHUB_KINDS = new Set<WatchRuleKind>(['actions', 'new_issue', 'assigned', 'label']);

function ruleRow(workspaceId: string, rule: RuleView, act: Act): HTMLElement {
  const key = `rule:${rule.id}`;
  return h(
    'li',
    { class: `steward-row rule${rule.paused ? ' paused' : ''}`, 'data-e2e': 'rule-item' },
    h('span', { class: 'steward-text' }, rule.text, GITHUB_KINDS.has(rule.kind) ? ' ' : null, GITHUB_KINDS.has(rule.kind) ? fromGithub() : null, h('div', { class: 'hint' }, RULE_KINDS[rule.kind].tier, rule.paused ? ' · 暂停着' : '')),
    h('span', { class: 'hint steward-source' }, rule.sourceText),
    h(
      'span',
      { class: 'steward-actions' },
      h('button', { type: 'button', class: 'small-btn', 'data-e2e': 'rule-pause', onclick: act(say(workspaceId, key, () => call('steward.rulePause', { ruleId: rule.id, paused: !rule.paused }))) }, rule.paused ? '接着盯' : '暂停'),
      h('button', { type: 'button', class: 'small-btn danger', 'data-e2e': 'rule-remove', onclick: act(say(workspaceId, 'rules', () => call('steward.ruleRemove', { ruleId: rule.id }))) }, '删'),
    ),
    rowNote(workspaceId, key),
  );
}

/** 「关注规则」：每条一行（那一句、怎么叫你、谁加的、暂停 / 删）；「加一条」只给固定几种，不写自由文字（标签那一类写标签名）。 */
export function rulesBlock(workspace: WorkspaceRecord, rules: RuleView[], act: Act): (HTMLElement | null)[] {
  const id = workspace.id;
  const chosen = ruleKind.get(id) ?? 'local_check';
  const kind = h('select', { 'aria-label': '加哪一种', 'data-e2e': 'rule-kind' }, ...(Object.keys(RULE_KINDS) as WatchRuleKind[]).map((k) => h('option', { value: k, selected: k === chosen }, RULE_KINDS[k].label))) as HTMLSelectElement;
  const label = h('input', { type: 'text', maxlength: 120, placeholder: '标签名，比如 bug', 'aria-label': '标签名', hidden: chosen !== 'label', 'data-keep': keep(id, 'rule-label'), 'data-e2e': 'rule-label' }) as HTMLInputElement;
  const tier = h('span', { class: 'hint' }, RULE_KINDS[chosen].tier);
  kind.addEventListener('change', () => {
    ruleKind.set(id, kind.value as WatchRuleKind);
    label.hidden = kind.value !== 'label';
    tier.textContent = RULE_KINDS[kind.value as WatchRuleKind].tier;
  });
  // 加成了才收起「加一条」、清掉标签框（不然重画时 data-keep 又把字带回来）
  const add = async () => {
    const k = kind.value as WatchRuleKind;
    const added = await say(id, 'rules', () => call('steward.ruleAdd', { workspaceId: id, kind: k, ...(k === 'label' ? { label: label.value.trim() } : {}) }))();
    if (!added) return;
    opened.delete(`${id}:add`);
    ruleKind.delete(id);
    label.value = '';
  };
  return [
    rules.length ? h('ul', { class: 'steward-list', 'data-e2e': 'rule-list' }, ...rules.map((r) => ruleRow(workspace.id, r, act))) : h('p', { class: 'hint', 'data-e2e': 'rule-empty' }, '还没有规则。在对话里说「替我盯着 …」，或在下面加一条。'),
    keepOpen(
      h(
        'details',
        { class: 'steward-add' },
        h('summary', { 'data-e2e': 'rule-add-open' }, '加一条'),
        h('div', { class: 'row' }, kind, label, h('button', { type: 'button', 'data-e2e': 'rule-add', onclick: act(add) }, '加上'), tier),
      ) as HTMLDetailsElement,
      `${id}:add`,
    ),
    noteLine(workspace.id, 'rules'),
  ];
}

// ---- 巡检 ----

const WATCH_KINDS: { key: Exclude<keyof InspectionWatch, 'urgentLabels'>; label: string; tier: string }[] = [
  { key: 'issues', label: '新 issue', tier: '只在桌面告诉你' },
  { key: 'prs', label: '新 PR', tier: '只在桌面告诉你' },
  { key: 'assigned', label: '指派给我', tier: '只在桌面告诉你' },
  { key: 'actions', label: '默认分支 Actions 运行失败', tier: '会叫你，不在电脑前发单聊' },
];

/** 「巡检」：没接时一句说明和「打开巡检」（没打开一次请求都不发）；接过以后来源、状态、看什么、用户名、要叫我的标签、令牌。 */
export function inspectBlock(workspace: WorkspaceRecord, view: InspectionSettingsView, act: Act): (HTMLElement | null)[] {
  const id = workspace.id;
  const key = 'inspect';
  const enable = h('button', { type: 'button', 'data-e2e': 'inspect-enable', onclick: act(say(id, key, () => call('inspection.enable', { workspaceId: id }))) }, '打开巡检');
  if (!view.connected)
    return [
      h('p', { 'data-e2e': 'inspect-off' }, '这个项目还没打开巡检。打开以后，PalDock 会定时从你的电脑去读 GitHub 上这个仓库的公开信息，GitHub 看得到你的 IP 和仓库名。'),
      h('div', { class: 'actions end' }, enable),
      noteLine(id, key),
    ];
  type Patch = Omit<CommandArgsOf<'inspection.configure'>, 'workspaceId'>;
  const configureAs = (at: string, prefix = '') => (patch: Patch) => act(say(id, at, () => call('inspection.configure', { workspaceId: id, ...patch }), prefix));
  const configure = configureAs(key);
  // 存令牌：存成了才收起「换一个」
  const saveToken = (token: string) =>
    act(async () => {
      if (await say(id, 'token', () => call('inspection.configure', { workspaceId: id, token }), TOKEN_FAILED)()) opened.delete(`${id}:swap`);
    })();
  const watch = (patch: Partial<InspectionWatch>) => configure({ watch: { ...view.watch, ...patch } });
  const boxes = WATCH_KINDS.map(({ key: k, label, tier }) => {
    const box = h('input', { type: 'checkbox', checked: view.watch[k], 'data-e2e': `watch-${k}` }) as HTMLInputElement;
    box.addEventListener('change', () => void watch({ [k]: box.checked })());
    // 「指派给我」旁边写用户名（没填就写先填用户名）
    const who = k === 'assigned' ? h('span', { class: 'hint', 'data-e2e': 'watch-login' }, view.login ? `（${view.login}）` : '（先填用户名）') : null;
    return h('label', { class: 'steward-watch', title: tier }, box, ` ${label}`, who, h('span', { class: 'hint' }, ` · ${tier}`));
  });
  const login = h('input', { type: 'text', maxlength: 100, placeholder: '不填就没有「指派给我」这一类', 'aria-label': '你的 GitHub 名', value: view.login ?? '', 'data-keep': keep(id, 'login'), 'data-e2e': 'inspect-login' }) as HTMLInputElement;
  const labelInput = h('input', { type: 'text', maxlength: 120, placeholder: '加一个标签', 'aria-label': '加一个要叫我的标签', 'data-keep': keep(id, 'urgent'), 'data-e2e': 'urgent-input' }) as HTMLInputElement;
  // 点了加就清掉框（不然重画时 data-keep 又把字带回来）
  const addLabel = () => {
    const added = labelInput.value.trim();
    if (!added) return labelInput.focus();
    labelInput.value = '';
    void watch({ urgentLabels: [...view.watch.urgentLabels, added] })();
  };
  const labels = h(
    'span',
    { class: 'steward-labels' },
    ...view.watch.urgentLabels.map((l) =>
      h('span', { class: 'tag quiet', 'data-e2e': 'urgent-label' }, l, ' ', h('button', { type: 'button', class: 'link', 'aria-label': `去掉标签 ${l}`, onclick: watch({ urgentLabels: view.watch.urgentLabels.filter((x) => x !== l) }) }, '×')),
    ),
    labelInput,
    h('button', { type: 'button', class: 'small-btn', 'data-e2e': 'urgent-add', onclick: addLabel }, '＋'),
  );
  const interval = view.intervalMinutes === null ? null : `现在每 ${view.intervalMinutes} 分钟查一次`;
  const status = [view.hasToken ? '令牌已存（系统凭据库）' : '不带令牌查', view.enabled ? view.status.text : '关着', interval].filter(Boolean).join(' · ');
  const row = (label: string, ...body: (HTMLElement | string | null)[]) => h('div', { class: 'grant-row' }, h('span', { class: 'grant-label' }, label), h('div', { class: 'grant-value' }, ...body));
  return [
    row('来源', `GitHub · github.com/${view.repo ?? ''}（从这个项目的 origin 读的）`),
    row('状态', h('span', { 'data-e2e': 'inspect-status' }, status)),
    view.intervalMinutes !== null && view.intervalMinutes > 60 ? h('p', { class: 'hint', 'data-e2e': 'inspect-slow' }, '项目多了，不带令牌查得慢。私有和常看的项目可以加只读令牌，加了以后按令牌自己的次数算。') : null,
    row('看什么', h('div', { class: 'steward-watches' }, ...boxes)),
    row('你的 GitHub 名', login, h('button', { type: 'button', class: 'small-btn', 'data-e2e': 'inspect-login-save', onclick: () => void configure({ login: login.value.trim() || null })() }, '存')),
    row('标签算「要叫我」', labels, h('div', { class: 'hint' }, '带这些标签的升成叫你；标签只是记号，后来才打上的不报。')),
    tokenRow(id, view, configureAs('token', TOKEN_FAILED), saveToken, row),
    h(
      'div',
      { class: 'actions end' },
      view.enabled ? h('button', { type: 'button', 'data-e2e': 'inspect-check', onclick: act(say(id, key, () => call('inspection.checkNow', { workspaceId: id }))) }, '查一次') : null,
      view.enabled ? h('button', { type: 'button', 'data-e2e': 'inspect-disable', onclick: act(say(id, key, () => call('inspection.disable', { workspaceId: id }))) }, '关掉巡检') : enable,
    ),
    noteLine(id, key),
  ];
}

/**
 * 令牌（接过巡检以后才显示，审 0490f63）：存好以后只写「令牌已存」，不显示原文；输入框的字点了存就清掉，不留在页面上。
 * 权限照纸面第 7 节列三项；只给两项够不够等第一次接私有仓库时实测（未核实）。
 */
/** 存令牌没成（审 6dc39c6 U1）：明说没存上，后面跟宿主给的原因。 */
const TOKEN_FAILED = '令牌没存上：';

function tokenRow(
  id: string,
  view: InspectionSettingsView,
  configure: (patch: { token: string | null }) => () => Promise<void>,
  saveToken: (token: string) => Promise<void>,
  row: (label: string, ...body: (HTMLElement | string | null)[]) => HTMLElement,
): HTMLElement {
  // 框里的字重画时带过去（只在这一页的输入框里，不进日志、不回宿主），点了存就清掉
  const input = h('input', { type: 'password', autocomplete: 'off', maxlength: 500, placeholder: 'github_pat_…', 'aria-label': 'GitHub 只读令牌', 'data-keep': keep(id, 'token'), 'data-e2e': 'token-input' }) as HTMLInputElement;
  const save = () => {
    const token = input.value.trim();
    input.value = '';
    if (token) void saveToken(token);
  };
  const box = h('span', { class: 'steward-token' }, input, h('button', { type: 'button', 'data-e2e': 'token-save', onclick: save }, '存进系统凭据库'));
  const perms = h('div', { class: 'hint' }, '公开仓库不用填。私有仓库：在 GitHub 上建一个只读令牌，只给这个仓库，权限 Issues 只读、Pull requests 只读、Actions 只读。');
  const result = noteLine(id, 'token');
  if (!view.hasToken) return row('令牌', box, perms, result);
  const swap = keepOpen(h('details', { class: 'steward-swap' }, h('summary', { 'data-e2e': 'token-swap' }, '换一个'), box) as HTMLDetailsElement, `${id}:swap`);
  return row('令牌', h('span', { 'data-e2e': 'token-saved' }, '令牌已存（系统凭据库），不显示原文。'), ' ', swap, h('button', { type: 'button', class: 'small-btn danger', 'data-e2e': 'token-remove', onclick: configure({ token: null }) }, '删掉令牌'), result);
}

/** 项目页上这三块要的数据；读不到的那块不画（不挡别的块）。 */
export async function stewardData(workspaceId: string): Promise<{ steward: ProjectSteward | null; inspection: InspectionSettingsView | null }> {
  const [steward, inspection] = await Promise.all([call('steward.project', { workspaceId }).catch(() => null), call('inspection.view', { workspaceId }).catch(() => null)]);
  return { steward: steward && (await withOlderPages(workspaceId, steward)), inspection };
}

/** 他往下翻过几页，重画时就接着取几页（每页用上一页给的记号，新来的条目挤到前面也接得上），接到近况后面。 */
async function withOlderPages(workspaceId: string, data: ProjectSteward): Promise<ProjectSteward> {
  const pages = olderPages?.workspaceId === workspaceId ? olderPages.count : 0;
  let recent = data.recent;
  for (let i = 0; i < pages && recent.next; i++) {
    const older = await call('steward.project', { workspaceId, before: recent.next }).catch(() => null);
    if (!older) break;
    recent = { ...older.recent, items: [...recent.items, ...older.recent.items] };
  }
  return recent === data.recent ? data : { ...data, recent };
}

