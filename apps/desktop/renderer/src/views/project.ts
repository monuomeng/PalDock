import type { AgentRole, CleanupRecord, TodoBoardItem, TodoOfProject, CommandArgsOf, Executor, HostedProcessView, Isolation, ProjectAssistantsView, RemoteApprovalLevel, RoleIsolation, WorkspaceRecord, WorkspaceStats } from '@paldock/contracts';
import { call } from '../api.js';
import { dirPath, h, scrollTable } from '../dom.js';
import { EXECUTOR_LABEL, ROLE_DUTY, roleSourceText, keepSig } from '../format.js';
import { attentionLink, chatLink, navigate, projectLink, tasksLink } from '../router.js';
import { modelInput, modelLists } from './model-picker.js';
import { pausedBanner } from './paused.js';
import { countCards, grouped } from './attention-counts.js';
import { projectDir, workspaceRow } from './project-dir.js';
import { cleanupCard, scanView } from './cleanup-card.js';
import { processCard } from './process-card.js';
import { openRolePrompt } from './role-prompt.js';
import { memoryBlock, memoryPage } from './project-memory.js';
import { BOARD_ID, boardMain, boardSummary, forgetNote, forgetStewardPage, inspectBlock, recentBlock, rulesBlock, scrollOnce, stewardData, takeJump } from './steward.js';

type Act = (run: () => Promise<unknown>) => () => Promise<void>;
type ModePatch = Omit<CommandArgsOf<'project.setMode'>, 'workspaceId' | 'expectedVersion' | 'confirmDirect'>;
type RolePatch = Omit<CommandArgsOf<'project.setRole'>, 'workspaceId' | 'role' | 'expectedVersion' | 'confirmDirect'>;
type GrantPatch = Omit<CommandArgsOf<'project.setGrant'>, 'workspaceId' | 'expectedVersion' | 'confirmFull'>;

const ISOLATION_OPTION: Record<RoleIsolation, string> = { worktree: '独立工作目录', direct: '直接在项目目录里改', readonly: '只读' };
/** 「只读」挡不住的两处（2026-12-31 Willem：做不到的要在界面上说明，不能当成强制隔离）。 */
const READONLY_LIMITS =
  '只读有两处挡不住：Claude 运行放行的命令（例如 npm test）时，命令里面写不写文件 PalDock 看不到；Codex 正在跑的那一轮，要到它下一轮才换成只读。';
const ACCESS_OPTION = { project: '当前项目', readonly: '只读', full: '完全访问' } as const;
const APPROVER_OPTION = { coordinator: '协调助手代批', me: '我来批' } as const;
const NETWORK_OPTION = { delegated: '联网安装依赖可由协调助手按任务代批', off: '联网一律问我' } as const;
const FULL_WARNING = '「完全访问」放宽的是执行器本身的访问边界：助手在项目外也能读写，项目外写入也可以由协调助手代批（推送、合并仍然问你）。确定开启吗？';
const CHECK_LABEL: Record<Isolation, string> = { read_only: '只读', isolated: '隔离', not_isolated: '不隔离', unverified: '未验证' };
const LEVEL_LABEL: Record<RemoteApprovalLevel, string> = {
  L0: 'L0：只在桌面审批',
  L1: 'L1：外部渠道可审批低、中风险',
  L2: 'L2：外部渠道可审批全部（含高风险）',
};
const DIRECT_WARNING = '「直接在项目目录里改」会改你当前的分支和工作区（不建独立工作目录、不走集成分支合并），同一时刻只允许一个写入者。确定开启吗？';

function select<T extends string>(label: string, options: Record<T, string>, current: T, onPick: (value: T) => void): HTMLSelectElement {
  const el = h('select', { 'aria-label': label }, ...(Object.keys(options) as T[]).map((value) => h('option', { value, selected: value === current }, options[value]))) as HTMLSelectElement;
  el.addEventListener('change', () => onPick(el.value as T));
  return el;
}

/** 右边各块和快捷跳转（AU-19 稿 v2）：本页锚点，点了滚到那一块、标题短暂高亮。 */
const SECTIONS = [
  ['assistants', '助手'],
  ['status', '项目现况'],
  ['recent', '近况'],
  ['rules', '关注规则'],
  ['inspect', '巡检'],
  ['todos', '待办'],
  ['memory', '记忆'],
  ['grant', '授权'],
  ['other', '其他设置'],
  ['mcp', '外部 MCP'],
  ['resident', '常驻进程'],
] as const;
/** 个人空间页的几块。 */
const PERSONAL_SECTIONS = [
  ['about', '这里能做什么'],
  ['assistants', '助手'],
  ['status', '现况'],
] as const;
type SectionId = (typeof SECTIONS)[number][0] | (typeof PERSONAL_SECTIONS)[number][0];

/** 目录一行右边的数字：任务几个，有事等你写「等你 N」，否则有没结束的写「进行中 N」。 */
function dirBadges(stats: WorkspaceStats | undefined, wait: number): HTMLElement {
  const tasks = stats?.tasks ?? 0;
  return h(
    'span',
    { class: 'att-counts' },
    h('span', { class: 'hint' }, `任务 ${tasks}`),
    wait ? h('span', { class: 'cnt', 'data-e2e': 'cnt-wait' }, `等你 ${wait}`) : stats?.active ? h('span', { class: 'hint' }, `进行中 ${stats.active}`) : null,
  );
}

/**
 * 「项目」（AU-19，稿 项目页v2）：左边项目目录（「添加项目」在目录头上），右边是选中的项目：
 * 顶上一条快捷跳转（固定），下面依次是助手（角色 / 负责 / 执行器 / 模型，其余每个助手的设置收在下面）、项目现况（点了去对应页面）、
 * 授权（整个项目只配置一次）、其他设置（准备命令、独立工作目录）、外部 MCP（还不能用，没有可点的控件）、常驻进程（AU-14）。
 * 全局设置只当默认值，这里按项目覆盖。
 */
export async function projectView(workspaceId: string | undefined, rerender: () => void): Promise<HTMLElement> {
  const [workspaces, stats, items, board] = await Promise.all([
    call('workspace.list', {}),
    call('workspace.stats', {}),
    call('attention.list', {}).catch(() => []),
    call('steward.board', {}).catch(() => null),
  ]);
  const error = errorLine();
  // 个人空间（AU-16）排在目录第一行；没指定时落在第一个代码项目，一个项目都没有时落在个人空间
  const projects = workspaces.filter((w) => w.kind === 'project');
  const ordered = [...workspaces.filter((w) => w.kind === 'personal'), ...projects];
  // 「全部项目」（P5 第三片看板）：左列最上面一行，有代码项目才有
  const onBoard = workspaceId === BOARD_ID && projects.length > 0;
  const workspace = onBoard ? undefined : (workspaces.find((w) => w.id === workspaceId) ?? projects[0] ?? ordered[0]);
  // 等你几件和待我处理目录同一个算法（同一组审批算一件、通知不算）
  const cards = grouped(items);
  const waitOf = (id: string) => countCards(cards.filter(([i]) => i.workspaceId === id)).wait;
  const statOf = new Map(stats.map((x) => [x.workspaceId, x]));
  const all = projects.length ? { id: BOARD_ID, name: '全部项目', href: projectLink(BOARD_ID), badges: boardSummary(board) } : null;
  const dir = projectDir(
    all,
    // 个人空间不派任务，不写「任务 0」
    ordered.map((w) => workspaceRow(w, projectLink(w.id), w.kind === 'personal' ? null : dirBadges(statOf.get(w.id), waitOf(w.id)))),
    onBoard ? BOARD_ID : (workspace?.id ?? null),
    // 加好后选中新项目（2026-12-04：以前留在原来选中的项目上，紧接着改助手设置就改到了别的项目）
    (added) => navigate(projectLink(added.id)),
    projects.length === 0,
  );
  if (onBoard) return h('div', { class: 'att-page proj-page' }, dir, boardMain(board));
  if (!workspace) {
    return h(
      'div',
      { class: 'att-page proj-page' },
      dir,
      h(
        'section',
        { class: 'proj-main', 'aria-labelledby': 'project-title' },
        h('div', { class: 'att-empty' }, h('h2', { id: 'project-title' }, '还没有项目'), h('p', { class: 'hint' }, '项目就是助手干活的那个文件夹（一个 git 仓库）：它们在里面读代码、改文件、跑测试，每次改动都看得到、能撤回。在左边的项目目录里添加一个。')),
      ),
    );
  }
  const models = modelLists();
  if (workspace.kind === 'personal') return h('div', { class: 'att-page proj-page' }, dir, await personalMain(workspace, projects.length > 0, models, error, rerender));
  const [view, cleanups, processes, todos, memory, steward] = await Promise.all([
    call('project.assistants', { workspaceId: workspace.id }),
    call('cleanup.list', { workspaceId: workspace.id }).catch(() => []),
    call('process.list', { workspaceId: workspace.id }).catch(() => []),
    call('todo.ofProject', { workspaceId: workspace.id }).catch((): TodoOfProject => ({ today: [], rest: [] })),
    memoryPage(workspace.id),
    stewardData(workspace.id),
  ]);
  const act = actWith(error, rerender);
  const main = h(
    'section',
    { class: 'proj-main', 'aria-labelledby': 'project-title' },
    jumpBar(workspace, SECTIONS),
    error,
    pausedBanner(view.workspace, act),
    block('assistants', assistantsHead(view), `「${workspace.name}」里有哪些助手、各用哪个执行器和模型；没单独设置的跟全局走`, assistantsTable(view, act), models, view.settings.mode === 'team' ? rolesSection(view, act) : null),
    block('status', '项目现况', '只看这个项目；点了去对应的页面', statusLinks(workspace, statOf.get(workspace.id), waitOf(workspace.id), processes.length)),
    steward.steward ? block('recent', '近况', '阶段只有你能改；健康按定死的规则算，后面写依据', ...recentBlock(workspace, steward.steward, act)) : null,
    steward.steward ? block('rules', '关注规则', '只读本地证据和巡检命中，不给助手多任何权限；叫你的时候照免打扰的规矩走', ...rulesBlock(workspace, steward.steward.rules, act)) : null,
    steward.inspection ? block('inspect', '巡检', '只读：定时从你的电脑去读 GitHub 上这个仓库；默认关', ...inspectBlock(workspace, steward.inspection, act)) : null,
    block('todos', '这个项目的待办', '只看；要改去待办页，或在对话里说', projectTodos(todos)),
    memory ? block('memory', '记忆', '这个项目的长期记忆：助手干活时会查；能改、能忘掉', ...memoryBlock(workspace, memory, rerender)) : null,
    block('grant', '授权', '对整个项目生效：开发、测试、审阅用 Codex 还是 Claude Code 都遵守', grantSection(view, act)),
    block('other', '其他设置', null, view.settings.mode === 'team' ? kickoffSection(view, act) : null, prepareSection(view.workspace, act), worktreeSection(view.workspace, cleanups, act)),
    block('mcp', '外部 MCP', null, reserved('还不能用。以后在这里按项目开外部 MCP 服务，再选给哪些助手用；默认哪个助手都不给。')),
    block('resident', '常驻进程', '助手交给 PalDock 启动、一直留着的进程和在跑的长任务；任务结束后也在这里，不自动重启', residentList(processes, act)),
  );
  // 从看板点依据或巡检那一列过来的：滚到「近况」
  const jump = takeJump();
  if (jump) requestAnimationFrame(() => document.getElementById(`proj-${jump}`)?.scrollIntoView({ block: 'start' }));
  return h('div', { class: 'att-page proj-page' }, dir, main);
}

/**
 * 上一次修改没做成的原因（审 6dc39c6 U1）：以前写进这一页的错误行再整页重画，新页面上那一行是空的，他什么也看不到。
 * 现在记在这里，重画出来的错误行照着写，留到下一次动作或换页面。
 */
let failed: { text: string; fresh: boolean } | null = null;

/** 换了页面（地址变了）就不再留上一页的结果：这里的错误，管家三块里的那一句、打开着的编辑处和翻到的页数。 */
export function forgetPageResults(): void {
  failed = null;
  forgetStewardPage();
}

/** 页面顶上的错误行：有上一次没做成的就写上，刚出的那次滚到看得见。 */
function errorLine(): HTMLElement {
  const el = h('p', { class: 'error', role: 'alert', 'data-e2e': 'page-error' }, failed?.text ?? '');
  if (failed?.fresh) scrollOnce(failed, el);
  return el;
}

/** 执行一个修改，没做成时把原因记下来；成功失败都重绘（重画出来的错误行照着写）。 */
const actWith =
  (error: HTMLElement, rerender: () => void): Act =>
  (run) =>
  async () => {
    failed = null;
    forgetNote();
    error.textContent = '';
    try {
      await run();
    } catch (e) {
      failed = { text: (e as Error).message, fresh: true };
      error.textContent = failed.text;
    }
    rerender();
  };

/** 右边的一块：标题、一句说明、内容；id 也是快捷跳转的锚点。 */
const block = (id: SectionId, title: string, hint: string | null, ...body: (HTMLElement | null)[]) =>
  h('section', { class: 's-card proj-sec', id: `proj-${id}`, 'aria-labelledby': `proj-${id}-title` }, h('div', { class: 'proj-sec-head' }, h('h3', { id: `proj-${id}-title` }, title), hint ? h('span', { class: 'hint' }, hint) : null), ...body);

/**
 * 个人空间（AU-16）：只列用得上的设置。只有协调助手（能改执行器、模型、提示词），没有授权、工作方式、准备命令、工作树、外部 MCP、常驻进程；
 * 上面写清这里能做什么、改代码去哪。
 */
async function personalMain(workspace: WorkspaceRecord, hasProjects: boolean, models: HTMLElement, error: HTMLElement, rerender: () => void): Promise<HTMLElement> {
  const view = await call('project.assistants', { workspaceId: workspace.id });
  const coordinatorOnly = { ...view, roles: view.roles.filter((r) => r.profile.role === 'coordinator') };
  const act = actWith(error, rerender);
  return h(
    'section',
    { class: 'proj-main', 'aria-labelledby': 'project-title' },
    jumpBar(workspace, PERSONAL_SECTIONS),
    error,
    block(
      'about',
      '这里能做什么',
      null,
      h('p', { 'data-e2e': 'personal-about' }, '陪你说话、回答问题、查东西，也能记待办、到点提醒你、记住你的偏好。助手在这个文件夹里只能读，不改文件、不派开发和测试、不提计划、不起进程。'),
      h('p', { class: 'hint' }, hasProjects ? '要让助手改代码，到对应项目的对话里说。' : '要让助手改代码，先在左边的项目目录里添加一个项目。'),
    ),
    block('assistants', '助手 1', '个人空间只有协调助手；可以改它用哪个执行器和模型', assistantsTable(coordinatorOnly, act, true), models),
    block('status', '现况', '点了去对话', h('div', { class: 'stat-links' }, h('a', { class: 'stat-link', href: chatLink({ workspaceId: workspace.id }), 'data-e2e': 'proj-stat' }, '对话 ›'))),
  );
}

/** 顶上一条：项目名和路径，后面是本页各块的快捷跳转（不改地址，地址是页面路由）。 */
function jumpBar(workspace: WorkspaceRecord, sections: readonly (readonly [SectionId, string])[]): HTMLElement {
  const jump = (id: SectionId) => () => {
    const target = document.getElementById(`proj-${id}`);
    if (!target) return;
    target.scrollIntoView({ block: 'start', behavior: 'smooth' });
    const title = document.getElementById(`proj-${id}-title`);
    title?.classList.add('flash');
    setTimeout(() => title?.classList.remove('flash'), 1500);
  };
  const bar = h(
    'header',
    { class: 'proj-jump' },
    h('div', { class: 'proj-id' }, h('h2', { id: 'project-title' }, workspace.name), dirPath(workspace.rootPath)),
    h('nav', { class: 'chips', 'aria-label': '跳到本页的一块' }, ...sections.map(([id, label]) => h('button', { type: 'button', class: 'chip', 'data-e2e': 'proj-jump', 'data-target': id, onclick: jump(id) }, label))),
  );
  // 跳转条是 sticky 的，窄窗口里标签折成几行：各块滚到的位置按它实际的高度让开（不写死，监督复审 53f9df3 第 5 条）
  new ResizeObserver(() => bar.parentElement?.style.setProperty('--proj-jump-h', `${bar.offsetHeight}px`)).observe(bar);
  return bar;
}

/** 预留的格子：只有一句话，没有任何可点的控件。 */
const reserved = (text: string) => h('p', { class: 'hint reserved', 'data-e2e': 'reserved' }, text);

/** 常驻进程（AU-14）：还在运行、启动中、没确认停掉、等你批准的，每个一张进程卡（带任务链接和停止）。 */
function residentList(processes: readonly HostedProcessView[], act: Act): HTMLElement {
  if (processes.length === 0) return h('p', { class: 'hint' }, '现在没有在运行的。助手要启动一直留着的进程（网页、接口服务）或跑很久的脚本时交给 PalDock 启动，批了以后出现在这里。');
  return h('div', { class: 'process-list' }, ...processes.map((p) => processCard(p, act, { compact: true })));
}

/** 项目现况：对话、任务、等你处理、常驻进程，点了去对应页面（常驻进程跳到本页那一块）。 */
function statusLinks(workspace: WorkspaceRecord, stats: WorkspaceStats | undefined, wait: number, resident: number): HTMLElement {
  const link = (href: string, label: string, n: number, extra = '') => h('a', { class: `stat-link${extra}`, href, 'data-e2e': 'proj-stat' }, label, h('strong', {}, String(n)), ' ›');
  return h(
    'div',
    { class: 'stat-links' },
    link(chatLink({ workspaceId: workspace.id }), '对话 ', stats?.conversations ?? 0),
    link(tasksLink(workspace.id), '任务 ', stats?.tasks ?? 0),
    link(attentionLink(workspace.id), '等你处理 ', wait, wait ? ' waiting' : ''),
    h('a', { class: 'stat-link', href: '#proj-resident', 'data-e2e': 'proj-stat', onclick: (e: Event) => (e.preventDefault(), document.getElementById('proj-resident')?.scrollIntoView({ block: 'start', behavior: 'smooth' })) }, '常驻进程 ', h('strong', {}, String(resident)), ' ›'),
  );
}

/**
 * 「这个项目的待办」（P5，监督 12-18 定）：只读，没有操作按钮。今天的在前（宿主的次序和依据），其余按最早的日子；
 * 一条一行：标题、状态、最近的日子。底下「去待办页」。
 */
function projectTodos({ today, rest }: TodoOfProject): HTMLElement {
  const row = (t: TodoBoardItem) =>
    h(
      'li',
      { class: 'proj-todo', 'data-e2e': 'proj-todo' },
      h('span', { class: 'proj-todo-title' }, t.title),
      h('span', { class: 'tag quiet' }, t.statusText),
      h('span', { class: 'hint' }, [todoWhen(t), t.reasons.join('，')].filter(Boolean).join(' · ')),
    );
  const group = (title: string, items: TodoBoardItem[]) => (items.length ? h('div', {}, h('h4', { class: 'proj-todo-group' }, title), h('ul', { class: 'proj-todos' }, ...items.map(row))) : null);
  return h(
    'div',
    { 'data-e2e': 'proj-todos' },
    today.length || rest.length ? null : h('p', { class: 'hint' }, '这个项目现在没有待办。'),
    group(`今天 ${today.length}`, today),
    group(`其余 ${rest.length}`, rest),
    h('a', { class: 'small-btn', href: '#/todos', 'data-e2e': 'proj-todos-link' }, '去待办页 ›'),
  );
}

/** 一行里写的日子：计划哪天做 > 截止 > 下次提醒 > 周期。 */
function todoWhen(t: TodoBoardItem): string {
  if (t.plannedText) return `${t.plannedText}做`;
  if (t.dueText) return t.overdue ? `已过截止：${t.dueText}` : `截止 ${t.dueText}`;
  if (t.remindText) return `下次提醒 ${t.remindText}`;
  return t.repeatText ? `${t.repeatText} 提醒` : '';
}

/** 助手表：角色 / 负责 / 执行器 / 模型；项目单独设置过的在「负责」下面写一句（全局是什么）。 */
/** 「编辑提示词」（AU-21）：打开弹框；存了以后项目页重画。 */
/** 「助手 4」；有没加或撤掉的写「另有 N 个没加」（AU-22），单人模式只有一个助手在干活，不写。 */
function assistantsHead(view: ProjectAssistantsView): string {
  const on = view.roles.filter((r) => r.setting.enabled).length;
  const off = view.roles.length - on;
  return `助手 ${on}${off && view.settings.mode === 'team' ? `（另有 ${off} 个没加）` : ''}`;
}

/** 「编辑提示词」按钮；这个项目里给它写过补充的，按钮下面标「已改」（不加宽这一列），不用逐个点开看。 */
const editPromptButton = (workspace: WorkspaceRecord, role: AgentRole, edited: boolean, act: Act, label = '编辑提示词') => [
  h('button', { type: 'button', 'data-e2e': 'role-prompt-open', 'data-role': role, onclick: () => void act(() => openRolePrompt(workspace.id, role, workspace.name, () => void act(async () => {})()))() }, label),
  edited ? h('span', { class: 'tag quiet', 'data-e2e': 'role-prompt-edited' }, '已改') : null,
];

/** personal：个人空间（AU-16）里协调助手只陪你说话，「负责」照实写，不写怎么来的。 */
function assistantsTable(view: ProjectAssistantsView, act: Act, personal = false): HTMLElement {
  const { workspace } = view;
  if (view.settings.mode === 'solo')
    return h('p', { class: 'hint' }, `单人模式：一个助手全权接管（${EXECUTOR_LABEL[view.soloExecutor]}），不拆计划。在下面「授权」的「团队还是单人」里改。`, ' ', ...editPromptButton(workspace, 'coordinator', !!view.roles.find((r) => r.profile.role === 'coordinator')?.promptEdited, act, '编辑单人助手的提示词'));
  return scrollTable(
    h(
      'table',
      { class: 'agents proj-agents' },
      h('thead', {}, h('tr', {}, h('th', {}, '角色'), h('th', {}, '负责'), h('th', {}, '执行器'), h('th', {}, '模型'), h('th', {}, h('span', { class: 'sr-only' }, '提示词')))),
      h(
        'tbody',
        {},
        ...view.roles.map(({ profile, setting, executor, override, model, promptEdited, sourceTaskTitle }) =>
          h(
            'tr',
            { class: setting.enabled ? '' : 'disabled', 'data-e2e': 'proj-role' },
            h('td', { class: 'nowrap' }, h('strong', {}, profile.displayName)),
            // 怎么来的（AU-22）写在宽的「负责」列里，不挤在角色名下面
            h(
              'td',
              { class: 'grow' },
              personal ? '和你说话、回答问题、查东西' : ROLE_DUTY[profile.role],
              personal ? null : h('div', { class: 'hint', 'data-e2e': 'role-source' }, roleSourceText(setting, sourceTaskTitle)),
              override ? h('div', { class: 'hint' }, `本项目单独设置（全局是 ${EXECUTOR_LABEL[profile.executor]}）`) : null,
            ),
            h(
              'td',
              { class: 'nowrap' },
              select(`${profile.displayName}的执行器`, { '': `跟随全局（${EXECUTOR_LABEL[profile.executor]}）`, codex: EXECUTOR_LABEL.codex, claude: EXECUTOR_LABEL.claude }, override ?? '', (value) =>
                void act(() => call('agent.setOverride', { workspaceId: workspace.id, role: profile.role, executor: (value || null) as Executor | null, model: null }))(),
              ),
            ),
            // 模型跟着执行器整组覆盖：改模型时把当前实际的执行器一起写成项目覆盖
            h('td', { class: 'nowrap' }, modelInput(`${profile.displayName}的模型`, executor, model, (next) => void act(() => call('agent.setOverride', { workspaceId: workspace.id, role: profile.role, executor, model: next }))())),
            h('td', { class: 'prompt-cell' }, ...editPromptButton(workspace, profile.role, promptEdited, act)),
          ),
        ),
      ),
    ),
  );
}

/** 用户在确认框里取消：把下拉框恢复成原来的值。 */
function rerenderSelect(el: HTMLSelectElement, value: string): void {
  el.value = value;
}

function rolesSection(view: ProjectAssistantsView, act: Act): HTMLElement {
  const { workspace } = view;
  return h(
    'details',
    { class: 'proj-more' },
    h('summary', {}, '每个助手的更多设置：启用、隔离方式、跳过审阅、能力检查'),
    h('p', { class: 'hint' }, '新项目只有协调和审阅；计划用到别的助手，你确认计划时自动加上。撤掉的再被用到，计划要你点确认。换执行器不改变下面的授权范围。'),
    scrollTable(
      h(
        'table',
        { class: 'agents' },
        h(
          'thead',
          {},
          h('tr', {}, h('th', {}, '启用'), h('th', {}, '角色'), h('th', {}, '隔离方式'), h('th', {}, '跳过审阅'), h('th', {}, '检查')),
        ),
        h(
          'tbody',
          {},
          ...view.roles.filter(({ profile }) => profile.role !== 'coordinator').map(({ profile, setting, executor, skipReview, check, gaps, lockReason }) => {
            const setRole = (patch: RolePatch, direct = false) =>
              act(() => call('project.setRole', { workspaceId: workspace.id, role: profile.role, expectedVersion: setting.version, ...patch, ...(direct ? { confirmDirect: true } : {}) }))();
            // 不能撤的（审阅助手、还有步骤没做完的）勾选框点不了，旁边写原因（AU-22）
            const enabled = h('input', { type: 'checkbox', checked: setting.enabled, disabled: !!lockReason, 'aria-label': `启用${profile.displayName}` }) as HTMLInputElement;
            enabled.addEventListener('change', () => void setRole({ enabled: enabled.checked }));
            const isolation = select(`${profile.displayName}的隔离方式`, ISOLATION_OPTION, setting.isolation, (value) => {
              if (value === 'direct' && !window.confirm(DIRECT_WARNING)) return rerenderSelect(isolation, setting.isolation);
              void setRole({ isolation: value }, value === 'direct');
            });
            const skip = h('input', { type: 'checkbox', checked: skipReview, disabled: profile.role === 'reviewer', 'aria-label': `${profile.displayName}跳过审阅` }) as HTMLInputElement;
            skip.addEventListener('change', () => {
              const roles = workspace.autoPolicy.skipReviewRoles;
              const next = skip.checked ? [...roles, profile.role] : roles.filter((r) => r !== profile.role);
              void act(() => call('workspace.setAutoPolicy', { workspaceId: workspace.id, expectedVersion: workspace.version, policy: { skipReviewRoles: next } }))();
            });
            const label = setting.isolation === 'direct' ? '不隔离（直接改项目目录）' : CHECK_LABEL[check.isolation];
            const gapNote = gaps.length > 0 ? h('div', { class: 'hint gaps' }, `${EXECUTOR_LABEL[executor]}在这台电脑上：${gaps.join('；')}`) : null;
            return h(
              'tr',
              { class: setting.enabled ? '' : 'disabled' },
              h('td', { class: 'nowrap' }, enabled),
              h('td', { class: 'nowrap', title: profile.description }, profile.displayName),
              h('td', { class: 'nowrap' }, isolation),
              h('td', { class: 'nowrap' }, skip),
              h(
                'td',
                { class: `grow isolation ${check.isolation}` },
                // 为什么点不了启用（AU-22）：放在宽的这一列最前面
                lockReason ? h('div', { class: 'hint role-lock', 'data-e2e': 'role-lock' }, `启用：${lockReason}`) : null,
                label,
                h('div', { class: 'hint' }, check.ok ? check.warnings.join('；') : `不能启动：${check.problems.join('；')}`),
                gapNote,
              ),
            );
          }),
        ),
      ),
    ),
  );
}

/** 授权表里点了「改」、还没保存的行（按项目和行记着，事件重绘后还开着、选的值还在）。 */
const editing = new Map<string, string>();

/**
 * 授权表的一行（AU-19 稿 v2）：平时只写现在的值；点「改」才展开下拉，选好按「保存」才生效，「取消」收起。
 * 这些是审批规则，不能滚轮或键盘一碰就变。consequence：保存前写出改成这个值以后会怎样；confirm：要再确认一次的写在这里。
 */
interface Choice<T extends string> {
  key: string;
  label: string;
  options: Record<T, string>;
  current: T;
  save: (value: T) => Promise<unknown>;
  consequence?: (value: T) => string | null;
  confirm?: (value: T) => string | null;
}

function choiceRow<T extends string>(workspaceId: string, c: Choice<T>, act: Act): HTMLElement {
  const id = `${workspaceId}:${c.key}`;
  const value = h('div', { class: 'grant-value' });
  const draw = (): void => {
    const picked = editing.get(id) as T | undefined;
    if (picked === undefined) {
      value.replaceChildren(
        h('span', { class: 'grant-now' }, c.options[c.current], ' ', h('button', { type: 'button', class: 'link', 'data-e2e': 'grant-edit', 'data-key': c.key, onclick: () => (editing.set(id, c.current), draw()) }, '改')),
      );
      return;
    }
    const el = h('select', { 'aria-label': c.label }, ...(Object.keys(c.options) as T[]).map((v) => h('option', { value: v, selected: v === picked }, c.options[v]))) as HTMLSelectElement;
    const note = h('p', { class: 'hint grant-consequence', 'data-e2e': 'grant-consequence' });
    const explain = () => (note.textContent = el.value !== c.current ? (c.consequence?.(el.value as T) ?? '') : '');
    el.addEventListener('change', () => (editing.set(id, el.value), explain()));
    explain();
    const save = () => {
      const next = el.value as T;
      if (next === c.current) return editing.delete(id), draw();
      const warning = c.confirm?.(next);
      if (warning && !window.confirm(warning)) return;
      editing.delete(id);
      void act(() => c.save(next))();
    };
    value.replaceChildren(
      el,
      note,
      h(
        'div',
        { class: 'actions' },
        h('button', { type: 'button', class: 'primary', 'data-e2e': 'grant-save', onclick: save }, '保存'),
        h('button', { type: 'button', onclick: () => (editing.delete(id), draw()) }, '取消'),
      ),
    );
  };
  draw();
  return h('div', { class: 'grant-row', 'data-key': c.key }, h('span', { class: 'grant-label' }, c.label), value);
}

const WORKSPACE_MODE = { current: '当前工作区：助手直接改这个目录，提交和推送由你指挥', worktree: '独立工作目录：每个任务一份，只有已提交的内容，做完合进集成分支' } as const;
const TEAM_MODE = { team: '团队：协调助手拆计划、派给各个助手', solo: '单人：一个助手全权接管，不拆计划' } as const;
const AUTO_OPTION = { on: '开：你在电脑上或手机单聊里说的事，只有 1 步、不带检查命令的新计划，提出 30 秒后自动确认（期间可以在对话里撤回）', off: '关：每个计划都等你确认' } as const;
const SOLO_REVIEW = { on: '要：改完让审阅助手看一遍，结论作为一条消息出现在对话里', off: '不要' } as const;

/**
 * 授权（P4-14，2026-11-27 Willem 定）：整个项目只配置一次——助手能碰的范围、需要批准时谁来决定、联网、工作方式、
 * 团队还是单人、简单计划自动确认、手机上能批到哪（AU-19 稿 v2 把原来分散的几块收成一张表）；单人时多出单人助手的三行。
 * 协调助手在这个范围内分工，宿主负责执行边界；不用逐个配置开发、测试、审阅。
 */
function grantSection(view: ProjectAssistantsView, act: Act): HTMLElement {
  const { grant, workspace, settings } = view;
  const setGrant = (patch: GrantPatch, confirmFull = false) => call('project.setGrant', { workspaceId: workspace.id, expectedVersion: grant.version, ...patch, ...(confirmFull ? { confirmFull: true } : {}) });
  const setMode = (patch: ModePatch, direct = false) => call('project.setMode', { workspaceId: workspace.id, expectedVersion: settings.version, ...patch, ...(direct ? { confirmDirect: true } : {}) });
  const row = <T extends string>(c: Choice<T>) => choiceRow(workspace.id, c, act);
  const soloExecutor = { '': `跟随协调助手（${EXECUTOR_LABEL[view.soloExecutor]}）`, codex: EXECUTOR_LABEL.codex, claude: EXECUTOR_LABEL.claude };
  return h(
    'div',
    { class: 'grant' },
    h('p', { class: 'rule' }, view.grantRule),
    row({ key: 'access', label: '助手能碰的范围', options: ACCESS_OPTION, current: grant.access, confirm: (v) => (v === 'full' ? FULL_WARNING : null), save: (access) => setGrant({ access }, access === 'full') }),
    grant.access === 'readonly' ? h('p', { class: 'hint' }, READONLY_LIMITS) : null,
    row({ key: 'approver', label: '需要批准时', options: APPROVER_OPTION, current: grant.approver, save: (approver) => setGrant({ approver }) }),
    row({ key: 'network', label: '联网', options: NETWORK_OPTION, current: grant.network, save: (network) => setGrant({ network }) }),
    row({
      key: 'workspaceMode',
      label: '工作方式',
      options: WORKSPACE_MODE,
      current: workspace.workspaceMode,
      consequence: (v) =>
        v === 'current'
          ? '改了以后：助手直接改这个目录（你当前的分支和工作区），你在编辑器里马上看到改动；同一项目同一时刻只跑一个助手；提交、推送由你在对话里指挥。'
          : '改了以后：每个任务一份独立工作目录，只有已提交的内容（没提交的文件助手看不到）；做完合进任务的集成分支，显示「待合并」。',
      confirm: (v) => (v === 'current' ? '改成当前工作区：助手会直接改这个目录（你当前的分支和工作区），同一项目同一时刻只跑一个助手。确定吗？' : null),
      save: (mode) => call('workspace.setMode', { workspaceId: workspace.id, expectedVersion: workspace.version, mode }),
    }),
    row({
      key: 'mode',
      label: '团队还是单人',
      options: TEAM_MODE,
      current: settings.mode,
      consequence: (v) =>
        v === 'solo'
          ? `改了以后：你在对话里直接和一个助手说话，它读代码、改代码、跑测试，不拆计划、不派给别的助手${settings.soloIsolation === 'direct' ? '；它直接在项目目录里改（你当前的分支和工作区）' : ''}。`
          : '改了以后：协调助手和你对话、拆计划，派给开发、测试、审阅这些助手；每一步要过审阅。',
      confirm: (v) => (v === 'solo' && settings.soloIsolation === 'direct' ? DIRECT_WARNING : null),
      save: (mode) => setMode({ mode }, mode === 'solo' && settings.soloIsolation === 'direct'),
    }),
    ...(settings.mode === 'solo'
      ? [
          row({ key: 'soloExecutor', label: '单人助手用', options: soloExecutor, current: settings.soloExecutor ?? '', save: (v) => setMode({ soloExecutor: (v || null) as Executor | null }) }),
          row({
            key: 'soloIsolation',
            label: '单人助手改在哪',
            options: ISOLATION_OPTION,
            current: settings.soloIsolation,
            confirm: (v) => (v === 'direct' ? DIRECT_WARNING : null),
            save: (soloIsolation) => setMode({ soloIsolation }, soloIsolation === 'direct'),
          }),
          row({ key: 'soloReview', label: '单人改完要审阅', options: SOLO_REVIEW, current: settings.soloReview ? 'on' : 'off', save: (v) => setMode({ soloReview: v === 'on' }) }),
        ]
      : []),
    row({
      key: 'auto',
      label: '简单计划自动确认',
      options: AUTO_OPTION,
      current: workspace.autoPolicy.autoConfirmSimplePlans ? 'on' : 'off',
      save: (v) => call('workspace.setAutoPolicy', { workspaceId: workspace.id, expectedVersion: workspace.version, policy: { skipReviewRoles: workspace.autoPolicy.skipReviewRoles, autoConfirmSimplePlans: v === 'on' } }),
    }),
    row({
      key: 'remote',
      label: '手机上能批到哪',
      options: LEVEL_LABEL,
      current: workspace.remoteApprovalLevel,
      confirm: (v) => (v === 'L2' ? `确定让外部渠道也能批准「${workspace.name}」的高风险操作吗？` : null),
      save: (level) => call('workspace.setRemoteApprovalLevel', { workspaceId: workspace.id, expectedVersion: workspace.version, level }),
    }),
    h('p', { class: 'hint' }, '审批先在桌面等待；桌面 3 分钟无人处理、或锁屏、空闲时才发到已绑定的单聊，权限类审批始终只能在桌面处理。某个执行器在这台电脑上挡不住的限制写在上面「每个助手的更多设置」里，派单前会再提醒。'),
    h('p', { class: 'hint' }, 'PalDock 按命令里写出来的内容判断要不要问你。写在脚本文件或代码里面的操作它看不到，可能不问就执行。'),
  );
}

const KICKOFF_OPTION = {
  on: '开：确认计划后先不派，每个干活的助手先看计划提问题，协调助手作答，拿不准的合成一张问你一次；每个角色要多花一轮用量',
  off: '关：确认计划就派',
} as const;

/** 开工前先开会（AU-13，默认开）：只在团队模式下有；简单计划不开。 */
function kickoffSection({ workspace, settings }: ProjectAssistantsView, act: Act): HTMLElement {
  return h(
    'div',
    { class: 'grant' },
    choiceRow(
      workspace.id,
      {
        key: 'kickoff',
        label: '开工前先开会',
        options: KICKOFF_OPTION,
        current: settings.kickoff ? 'on' : 'off',
        save: (v) => call('project.setMode', { workspaceId: workspace.id, expectedVersion: settings.version, kickoff: v === 'on' }),
      },
      act,
    ),
  );
}

function prepareSection(workspace: WorkspaceRecord, act: Act): HTMLElement {
  // 写了一半时事件重画不丢；键里带现在存着的命令，存好了就按存好的显示
  const keep = `prepare-${workspace.id}-${keepSig(JSON.stringify(workspace.prepareCommand ?? null))}`;
  const exe = h('input', { type: 'text', value: workspace.prepareCommand?.executable ?? '', placeholder: 'pnpm', 'aria-label': '准备命令', 'data-keep': `${keep}-exe` }) as HTMLInputElement;
  const args = h('textarea', { rows: 2, placeholder: '每行一个参数', 'aria-label': '准备命令参数', 'data-keep': `${keep}-args` }, (workspace.prepareCommand?.args ?? []).join('\n')) as HTMLTextAreaElement;
  const save = () => {
    const executable = exe.value.trim();
    const command = executable ? { executable, args: args.value.split(/\r?\n/).filter((line) => line !== '') } : null;
    return act(() => call('workspace.setPrepareCommand', { workspaceId: workspace.id, expectedVersion: workspace.version, command }))();
  };
  return h(
    'div',
    {},
    h('h4', {}, '独立工作目录的准备命令'),
    h('p', { class: 'hint' }, '新建的独立工作目录跑检查命令前先执行一次（例如 pnpm，参数 install）。以你的账户权限运行，可以联网。留空表示不需要。'),
    exe,
    args,
    h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => void save() }, '保存')),
  );
}

/**
 * 工作树（P4-17）：只读盘点本仓库登记的工作树（不改任何东西、不用审批），或提出一张清理卡片，确认后由 PalDock 执行。
 * 最近一张没处理的卡片、最近一次清理的结果显示在这里（对话里提出的卡片也在对话页里）。
 */
function worktreeSection(workspace: WorkspaceRecord, cleanups: CleanupRecord[], act: Act): HTMLElement {
  const result = h('div', {});
  const scan = async () => {
    result.replaceChildren(h('p', { class: 'hint' }, '正在盘点…'));
    try {
      result.replaceChildren(scanView(await call('cleanup.scan', { workspaceId: workspace.id })));
    } catch (e) {
      result.replaceChildren(h('p', { class: 'error' }, (e as Error).message));
    }
  };
  const latest = cleanups[0];
  return h(
    'div',
    {},
    h('h4', {}, '独立工作目录'),
    h('p', { class: 'hint' }, '盘点只读：分成可直接删、含未提交改动、有独有提交、必须保留四类，每项写明依据。清理要你确认；执行前哪个目录有了变化，就跳过那一项并告诉你原因。清理不新建工作目录。'),
    h(
      'div',
      { class: 'actions' },
      h('button', { type: 'button', onclick: () => void scan() }, '盘点（只读）'),
      h('button', { type: 'button', onclick: act(() => call('cleanup.propose', { workspaceId: workspace.id })) }, '清理…'),
    ),
    result,
    latest ? cleanupCard(latest, act) : null,
  );
}
