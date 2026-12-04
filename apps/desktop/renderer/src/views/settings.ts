import type {
  AgentOverrideRecord,
  AgentSettings,
  Executor,
  Isolation,
  ChannelAccountRecord,
  ChannelOverview,
  ChannelProvider,
  ChannelState,
  ConversationRecord,
  ExternalClientRecord,
  SessionOverview,
  PairingRecord,
  RemoteApprovalLevel,
  CommandResultOf,
  WorkspaceRecord,
} from '@paldock/contracts';
import { settingsNav } from './prompts.js';
import { bridge, call, type DesktopView, type LifecycleMode, type PetSettings } from '../api.js';
import { field, h, scrollTable } from '../dom.js';
import { EXECUTOR_LABEL, time } from '../format.js';
import { modelInput, modelLists } from './model-picker.js';

const PROVIDER_LABEL: Record<ChannelProvider, string> = { feishu: '飞书', telegram: 'Telegram' };

const STATE_LABEL: Record<ChannelState, string> = {
  stopped: '未启用',
  connecting: '连接中',
  connected: '已连接',
  reconnecting: '重连中',
  error: '出错',
};

const LEVEL_LABEL: Record<RemoteApprovalLevel, string> = {
  L0: 'L0：只在桌面审批',
  L1: 'L1：外部渠道可审批低、中风险',
  L2: 'L2：外部渠道可审批全部（含高风险）',
};

/**
 * 设置页：外部渠道（凭据、代理、启停、状态）、待确认的配对、已绑定账号、群聊白名单、各项目的远程审批等级。
 * 凭据只写不读：输入框留空表示不修改，保存后立即清空。
 */
export async function settingsView(rerender: () => void): Promise<HTMLElement> {
  // 模型列表不等（AU-01②）：先发出去，读到后自己填进页面
  const models = modelLists();
  const [overview, pairings, accounts, groups, workspaces, agents, externalClients] = await Promise.all([
    call('channel.overview', {}),
    call('channel.pairings', {}),
    call('channel.accounts', {}),
    call('channel.groups', {}),
    call('workspace.list', {}),
    call('agent.settings', {}),
    call('external.list', {}),
  ]);
  const [sessions, externalConfig, status] = await Promise.all([
    call('chat.overview', {}).catch(() => [] as SessionOverview[]),
    call('external.config', {}).catch(() => null),
    call('service.status', {}).catch(() => null),
  ]);
  const desktop = await bridge().desktopSettings();
  const overrides = await Promise.all(workspaces.map((w) => call('agent.overrides', { workspaceId: w.id })));
  const error = h('p', { class: 'error', role: 'alert' });
  /** 执行一个修改，失败时显示原因；成功后重绘（拒绝配对等操作不产生事件）。 */
  const act = (run: () => Promise<unknown>) => async () => {
    error.textContent = '';
    try {
      await run();
      rerender();
    } catch (e) {
      error.textContent = (e as Error).message;
    }
  };

  const main = h(
    'section',
    { class: 'set-main set-classic', 'aria-labelledby': 'settings-title' },
    h('h2', { id: 'settings-title' }, '常用设置'),
    error,
    desktop ? lifecycleSection(desktop, act) : null,
    desktop ? petSection(desktop, act) : null,
    agentSection(agents, models, workspaces, overrides, act),
    h('h3', {}, '外部渠道'),
    h('p', { class: 'hint' }, '凭据保存在系统凭据库（Windows 凭据管理器 / macOS 钥匙串），不会显示或写入日志。'),
    ...overview.map((item) => channelForm(item, act)),
    pairingSection(pairings, act),
    accountSection(accounts, act),
    groupSection(groups, act),
    externalSection(externalClients, workspaces, sessions, externalConfig, act, rerender),
    status ? aboutSection(status) : null,
  );
  return h('div', { class: 'att-page set-page' }, settingsNav('main'), main);
}

type Act = (run: () => Promise<unknown>) => () => Promise<void>;

/** 关于：装的是哪一版、数据库升到第几版（验收时对安装包和升级用）。 */
const aboutSection = (status: CommandResultOf<'service.status'>) =>
  h('div', { class: 'about' }, h('h3', {}, '关于'), h('p', { 'data-e2e': 'about-version' }, `PalDock ${status.version} · 数据库第 ${status.dbVersion} 版`));

const ISOLATION_LABEL: Record<Isolation, string> = { read_only: '只读', isolated: '隔离', not_isolated: '不隔离', unverified: '未验证' };
const SOURCE_LABEL: Record<string, string> = {
  configured: '设置里的路径',
  path: 'PATH',
  'npm-shim': 'npm 全局安装',
  standalone: '独立安装',
  'desktop-bundled': 'Claude 桌面版自带',
};

const executorSelect = (label: string, current: Executor | '', withDefault: boolean, onPick: (value: Executor | null) => void) => {
  const select = h(
    'select',
    { 'aria-label': label },
    ...(withDefault ? [h('option', { value: '', selected: current === '' }, '跟随默认')] : []),
    ...(['claude', 'codex'] as const).map((e) => h('option', { value: e, selected: e === current }, EXECUTOR_LABEL[e])),
  );
  select.addEventListener('change', () => onPick((select.value || null) as Executor | null));
  return select;
};

/** 能力检查的原因里写的是「在设置的「助手」里点」（给别的页面和外部渠道看）；人已经在这一页上，改成指向这一页的按钮。 */
const here = (problem: string) => problem.replace('在设置的「助手」里点「重新检测」', '点上面的「重新检测」');

/**
 * 助手：每个角色的默认执行器、能力检查（隔离程度、不能启动的原因），各执行器是否可用，以及按项目覆盖执行器。
 * 「不隔离」是 Windows 实测的结论：可写角色获批的命令能写到 worktree 以外，交付范围只在验收时核对。
 */
function agentSection({ agents, runtimes }: AgentSettings, models: HTMLElement, workspaces: WorkspaceRecord[], overrides: AgentOverrideRecord[][], act: Act): HTMLElement {
  return h(
    'div',
    {},
    h('h3', {}, '助手'),
    h(
      'dl',
      { class: 'facts' },
      ...runtimes.flatMap((d) => [
        h('dt', {}, EXECUTOR_LABEL[d.runtime as Executor] ?? d.runtime),
        h(
          'dd',
          { title: d.executable?.path ?? '' },
          d.available
            ? `可用 ${d.version ?? ''}${d.executable ? `（${SOURCE_LABEL[d.executable.source] ?? d.executable.source}）` : ''}`
            : `${d.reason ?? '不可用，原因未知'}。${d.reason?.startsWith('没找到') ? '装好' : '处理好'}后点下面的「重新检测」`,
        ),
      ]),
    ),
    // 检测结果有缓存（AU-01②）：刚装好、登录或升级执行器后点这里
    h('p', {}, h('button', { type: 'button', onclick: act(() => call('agent.settings', { refresh: true })) }, '重新检测')),
    scrollTable(
      h(
        'table',
        { class: 'agents' },
        h('thead', {}, h('tr', {}, h('th', {}, '角色'), h('th', {}, '执行器'), h('th', {}, '模型'), h('th', {}, '隔离'), h('th', {}, '检查'))),
        h(
          'tbody',
          {},
          ...agents.map(({ profile, check }) =>
            h(
              'tr',
              {},
              h('td', { class: 'nowrap', title: profile.description }, profile.displayName),
              h(
                'td',
                { class: 'nowrap' },
                executorSelect(`${profile.displayName}的执行器`, profile.executor, false, (executor) =>
                  void act(() => call('agent.setExecutor', { role: profile.role, expectedVersion: profile.version, executor: executor!, model: null }))(),
                ),
              ),
              h(
                'td',
                { class: 'nowrap' },
                modelInput(
                  `${profile.displayName}的模型`,
                  profile.executor,
                  profile.model,
                  (model) => void act(() => call('agent.setExecutor', { role: profile.role, expectedVersion: profile.version, executor: profile.executor, model }))(),
                  runtimes.find((d) => d.runtime === profile.executor)?.available === false,
                ),
              ),
              h('td', { class: `nowrap isolation ${check.isolation}` }, ISOLATION_LABEL[check.isolation]),
              h('td', { class: 'grow' }, check.ok ? [...check.warnings].join('；') || '通过' : `不能启动：${check.problems.map(here).join('；')}`),
            ),
          ),
        ),
      ),
    ),
    models,
    h('p', { class: 'hint' }, '模型选「执行器默认」就用执行器自己的默认；换执行器时模型会清空。这里是默认值。每个项目用哪种工作模式、启用哪些角色、每个角色的执行器、隔离方式和审批严格度，在「项目」页里按项目设置。'),
  );
}

function channelForm({ settings, status, appId, recentlyRecovered }: ChannelOverview, act: Act): HTMLElement {
  const { provider } = settings;
  const id = (name: string) => `${provider}-${name}`;
  const feishu = provider === 'feishu';
  const form: HTMLFormElement = h(
    'form',
    { class: 'panel channel', 'aria-labelledby': id('title') },
    h(
      'div',
      { class: 'section-head' },
      h('h4', { id: id('title') }, PROVIDER_LABEL[provider]),
      h('span', { class: `status channel-${status.state}` }, STATE_LABEL[status.state], status.state !== 'stopped' ? `（${time(status.since)} 起）` : ''),
    ),
    status.detail ? h('p', { class: status.state === 'error' ? 'error' : 'hint' }, status.detail) : null,
    recentlyRecovered ? h('p', { class: 'warning' }, '渠道刚恢复，外部消息可能延迟到达。') : null,
    h('label', {}, h('input', { type: 'checkbox', id: id('enabled'), 'data-keep': id('enabled'), checked: settings.enabled }), ' 启用'),
    ...(feishu
      ? [
          h('label', { for: id('app-id') }, 'App ID'),
          h('input', { id: id('app-id'), 'data-keep': id('app-id'), autocomplete: 'off', placeholder: 'cli_…', value: appId ?? '' }),
        ]
      : []),
    h('label', { for: id('secret') }, feishu ? 'App Secret' : 'Bot Token'),
    h('input', {
      id: id('secret'),
      type: 'password',
      'data-keep': id('secret'),
      autocomplete: 'off',
      placeholder: '留空表示不修改已保存的凭据',
    }),
    ...(feishu
      ? [h('p', { class: 'hint' }, '修改凭据时 App ID 与 App Secret 需要一起填写。')]
      : [
          h('label', { for: id('proxy') }, '代理（可选）'),
          h('input', { id: id('proxy'), 'data-keep': id('proxy'), placeholder: 'http://127.0.0.1:7890', value: settings.proxyUrl ?? '' }),
          h('p', { class: 'hint' }, '只支持 HTTP 代理。申请 bot 的步骤见 docs/ops/telegram-bot.md。'),
        ]),
    h(
      'div',
      { class: 'actions' },
      h('button', { type: 'submit', class: 'primary' }, '保存'),
      h('button', { type: 'button', class: 'danger', onclick: act(() => save(true)) }, '删除凭据'),
    ),
  );

  function save(forgetCredential: boolean): Promise<void> {
    const secret = field<HTMLInputElement>(form, `#${id('secret')}`).value.trim();
    const newAppId = feishu ? field<HTMLInputElement>(form, `#${id('app-id')}`).value.trim() : '';
    // 只在填了 Secret / Token 时更新凭据；飞书只改 App ID 不填 Secret 时不更新
    const credential = secret && !forgetCredential ? { secret, ...(newAppId ? { appId: newAppId } : {}) } : {};
    return call('channel.configure', {
      provider,
      expectedVersion: settings.version,
      enabled: field<HTMLInputElement>(form, `#${id('enabled')}`).checked,
      proxyUrl: feishu ? (settings.proxyUrl ?? '') : field<HTMLInputElement>(form, `#${id('proxy')}`).value,
      forgetCredential,
      ...credential,
    }).then(() => {
      field<HTMLInputElement>(form, `#${id('secret')}`).value = '';
    });
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void act(() => save(false))();
  });
  return form;
}

function pairingSection(pairings: PairingRecord[], act: Act): HTMLElement {
  return h(
    'div',
    {},
    h('h3', {}, '待确认的配对'),
    h('p', { class: 'hint' }, '在外部渠道私聊机器人会收到配对码；核对配对码与对方一致后再确认。确认后该账号可以给 PalDock 发任务。'),
    pairings.length === 0
      ? h('p', { class: 'empty' }, '没有待确认的配对。')
      : h(
          'ul',
          { class: 'plain-list' },
          ...pairings.map((p) =>
            h(
              'li',
              { class: 'panel' },
              h('strong', { class: 'code' }, `${p.code.slice(0, 4)}-${p.code.slice(4)}`),
              ` ${PROVIDER_LABEL[p.provider]} · ${p.displayName} · ${time(p.expiresAt)} 前有效`,
              h(
                'div',
                { class: 'actions' },
                h('button', { type: 'button', class: 'primary', onclick: act(() => call('channel.decidePairing', { code: p.code, approve: true })) }, '确认绑定'),
                h('button', { type: 'button', onclick: act(() => call('channel.decidePairing', { code: p.code, approve: false })) }, '拒绝'),
              ),
            ),
          ),
        ),
  );
}

const ACCOUNT_LABEL = { unbound: '未绑定', active: '已绑定', revoked: '已解绑' } as const;

function accountSection(accounts: ChannelAccountRecord[], act: Act): HTMLElement {
  const known = accounts.filter((a) => a.status !== 'unbound');
  return h(
    'div',
    {},
    h('h3', {}, '已绑定的账号'),
    known.length === 0
      ? h('p', { class: 'empty' }, '还没有绑定账号。')
      : scrollTable(
          h(
            'table',
            { class: 'tasks compact' },
            h('thead', {}, h('tr', {}, h('th', {}, '渠道'), h('th', {}, '名字'), h('th', {}, '状态'), h('th', {}, ''))),
            h(
              'tbody',
              {},
              ...known.map((a) =>
                h(
                  'tr',
                  {},
                  h('td', { class: 'nowrap' }, PROVIDER_LABEL[a.provider]),
                  h('td', { class: 'mid' }, a.displayName),
                  h('td', { class: `nowrap status account-${a.status}` }, ACCOUNT_LABEL[a.status]),
                  h(
                    'td',
                    { class: 'nowrap' },
                    a.status === 'active'
                      ? h('button', { type: 'button', class: 'danger', onclick: act(() => call('channel.setAccountStatus', { accountId: a.id, expectedVersion: a.version, status: 'revoked' })) }, '解绑')
                      : h('button', { type: 'button', onclick: act(() => call('channel.setAccountStatus', { accountId: a.id, expectedVersion: a.version, status: 'unbound' })) }, '允许重新配对'),
                  ),
                ),
              ),
            ),
          ),
        ),
    h('p', { class: 'hint' }, '解绑后该账号的消息一律拒绝，已发出的按钮也失效。'),
  );
}

function groupSection(groups: ConversationRecord[], act: Act): HTMLElement {
  return h(
    'div',
    {},
    h('h3', {}, '群聊白名单'),
    h('p', { class: 'hint' }, '机器人被拉进群后，群在这里出现；只有勾选的群里、@机器人的消息才会处理，且发起人必须是已绑定账号。'),
    groups.length === 0
      ? h('p', { class: 'empty' }, '机器人还没有收到过群消息。')
      : h(
          'ul',
          { class: 'plain-list' },
          ...groups.map((g) =>
            h(
              'li',
              {},
              h(
                'label',
                { class: 'inline' },
                h('input', {
                  type: 'checkbox',
                  checked: g.groupAllowed,
                  onchange: act(() => call('channel.setGroupAllowed', { conversationId: g.id, expectedVersion: g.version, allowed: !g.groupAllowed })),
                }),
                ` ${PROVIDER_LABEL[g.provider]} · ${g.title || g.chatId}`,
              ),
            ),
          ),
        ),
  );
}

const LIFECYCLE_CHOICES: [LifecycleMode, string, string][] = [
  ['tray', '关窗口后留在托盘（默认）', '任务、飞书和 Telegram 继续运行；右键托盘图标「退出」才完全退出。'],
  ['login', '开机启动，直接进托盘', '登录 Windows 后在后台启动，不弹窗口；不会自动恢复高风险任务。'],
  ['exit', '关窗口时退出', '关掉窗口就停止服务，外部渠道也收不到消息。'],
];

/** 运行方式（P4-01）：关窗口后留在托盘、开机启动、关窗口时退出。 */
function lifecycleSection(desktop: DesktopView, act: Act): HTMLElement {
  return h(
    'fieldset',
    { class: 'lifecycle' },
    h('legend', {}, '运行方式'),
    ...LIFECYCLE_CHOICES.map(([mode, label, hint]) =>
      h(
        'label',
        { class: 'choice' },
        h('input', { type: 'radio', name: 'lifecycle', value: mode, checked: mode === desktop.lifecycle, onchange: act(() => bridge().setLifecycle(mode)) }),
        h('span', {}, h('strong', {}, label), h('span', { class: 'hint' }, hint)),
      ),
    ),
    desktop.packaged ? null : h('p', { class: 'hint' }, '开发版不写开机启动项，装好的版本才生效。'),
    h(
      'label',
      { class: 'choice' },
      h('input', { type: 'checkbox', name: 'keep-awake', checked: desktop.keepAwakeForJobs, onchange: (e: Event) => void act(() => bridge().setKeepAwake((e.target as HTMLInputElement).checked))() }),
      h('span', {}, h('strong', {}, '长任务运行时不让电脑自动睡眠'), h('span', { class: 'hint' }, '助手交给 PalDock 跑的长任务（例如几个小时的回归测试）在跑时，电脑不会因为没人操作而睡眠；关屏不受影响。合上盖子、手动睡眠照常。')),
    ),
  );
}

const PET_SIZE_LABEL: Record<PetSettings['size'], string> = { s: '小', m: '中', l: '大' };

/**
 * 桌宠（P4-03 / P4-05）：开关、大小、透明度、置顶、减少动画、形象。都只存在这台电脑上，改了立即生效。
 * 关掉桌宠后，原来走气泡的提醒改走系统通知，托盘和主窗口照常可用。
 */
function petSection(desktop: DesktopView, act: Act): HTMLElement {
  const { pet, avatars } = desktop;
  const set = (change: Partial<PetSettings>) => act(() => bridge().setPet(change));
  const check = (label: string, checked: boolean, key: 'enabled' | 'alwaysOnTop' | 'walk' | 'sounds') =>
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked, onchange: (e: Event) => void set({ [key]: (e.target as HTMLInputElement).checked })() }), label);
  const opacity = h('input', { type: 'range', min: 40, max: 100, step: 5, value: Math.round(pet.opacity * 100), 'aria-label': '透明度（不透明的百分比）' });
  opacity.addEventListener('change', () => void set({ opacity: Number(opacity.value) / 100 })());
  const volume = h('input', { type: 'range', min: 0, max: 100, step: 10, value: Math.round(pet.volume * 100), disabled: !pet.sounds, 'aria-label': '音量（百分比）' });
  volume.addEventListener('change', () => void set({ volume: Number(volume.value) / 100 })());
  const select = <T extends string>(label: string, current: T, options: [T, string][], onPick: (value: T) => void) => {
    const el = h('select', { 'aria-label': label }, ...options.map(([v, text]) => h('option', { value: v, selected: v === current }, text)));
    el.addEventListener('change', () => onPick(el.value as T));
    return h('label', {}, `${label} `, el);
  };
  const importPack = act(async () => {
    const result = await bridge().importAvatar();
    if (result && 'error' in result) throw new Error(`没导入：${result.error}`);
  });
  return h(
    'fieldset',
    { class: 'pet-settings' },
    h('legend', {}, '桌宠'),
    check('显示桌宠', pet.enabled, 'enabled'),
    h(
      'div',
      { class: 'row' },
      select('大小', pet.size, (['s', 'm', 'l'] as const).map((v) => [v, PET_SIZE_LABEL[v]]), (size) => void set({ size })()),
      h('label', {}, '不透明度 ', opacity),
      select('减少动画', pet.reducedMotion, [['system', '跟随系统设置'], ['always', '一直减少']], (reducedMotion) => void set({ reducedMotion })()),
    ),
    check('总在最前面', pet.alwaysOnTop, 'alwaysOnTop'),
    h(
      'div',
      { class: 'row' },
      check('空闲时走动', pet.walk, 'walk'),
      check('音效', pet.sounds, 'sounds'),
      h('label', {}, '音量 ', volume),
    ),
    h(
      'div',
      { class: 'row' },
      select(
        '气泡停留',
        String(pet.bubbleDwell),
        [['auto', '按字数自动'], ...[5, 10, 20, 30, 60].map((n): [string, string] => [String(n), `${n} 秒`])],
        (v) => void set({ bubbleDwell: v === 'auto' ? 'auto' : Number(v) })(),
      ),
      select('别的程序全屏时', pet.fullscreen, [['fade', '变淡'], ['hide', '隐藏'], ['none', '不管']], (fullscreen) => void set({ fullscreen })()),
    ),
    h(
      'div',
      { class: 'row' },
      select('形象', pet.avatar ?? '', [['', '港口信使飞鼠（内置）'], ...avatars.map((a): [string, string] => [a.id, a.name])], (id) => void set({ avatar: id || null })()),
      h('button', { type: 'button', onclick: importPack }, '导入形象包…'),
      pet.avatar ? h('button', { type: 'button', class: 'link', onclick: act(() => bridge().removeAvatar(pet.avatar!)) }, '删掉这个形象') : null,
    ),
    ...avatars.filter((a) => a.id === pet.avatar && (a.author || a.license)).map((a) => h('p', { class: 'hint' }, [a.author && `作者：${a.author}`, a.license && `许可：${a.license}`].filter(Boolean).join('　'))),
    h(
      'p',
      { class: 'hint' },
      `${desktop.shortcut.replace('CommandOrControl', 'Ctrl')} 随时叫出桌宠的输入框（桌宠关着时打开对话页）。拖动换位置、甩一下会滑出去，戳它、摸头它有反应；鼠标停在身上出现说话、免打扰、穿透、隐藏四个按钮；右键有菜单，双击打开主窗口。鼠标穿透只在本次运行有效，托盘和右键菜单里能关。 `,
      '形象包是一个文件夹：manifest.json 写名字和各姿态的图（png / gif / webp / svg，至少要有 idle），也可以在 actions 里给欢呼、担心、举手、被戳、开心、拎起、晕、打盹、睡着、走路、停下配图，导入时复制一份。',
    ),
  );
}

/**
 * 对外接口（试验）：给外部 MCP 客户端（Claude Desktop、claude CLI）用的令牌。令牌只在生成时显示一次，
 * 库里只存哈希；每个令牌限定能看到的项目，可随时作废。外部客户端只能读、给会话发话，不能审批或确认计划。
 */
function externalSection(clients: ExternalClientRecord[], workspaces: WorkspaceRecord[], sessions: SessionOverview[], config: string | null, act: Act, rerender: () => void): HTMLElement {
  const name = h('input', { type: 'text', placeholder: '例如：Claude Desktop', 'aria-label': '令牌名称', maxlength: '100' });
  // 外部客户端只开放代码项目，个人空间（AU-16）不列
  const picks = workspaces.filter((w) => w.kind === 'project').map((w) => ({ w, box: h('input', { type: 'checkbox', 'aria-label': `开放 ${w.name}` }) }));
  // 只绑定一个会话（P4-06）：选了会话就只开放它，项目勾选不再起作用
  const bound = h(
    'select',
    { 'aria-label': '只绑定一个会话' },
    h('option', { value: '' }, '不绑定（按上面勾选的项目）'),
    ...sessions.map((s) => h('option', { value: s.session.sessionId }, `${s.workspaceName} · ${s.session.title}`)),
  ) as HTMLSelectElement;
  const result = h('div', {});
  const copyBlock = (label: string, text: string) => {
    const area = h('textarea', { readonly: true, rows: String(Math.min(14, text.split('\n').length + 1)), 'aria-label': label, class: 'config' }, text) as HTMLTextAreaElement;
    return h('div', {}, area, h('button', { type: 'button', onclick: () => void navigator.clipboard.writeText(text) }, '复制'));
  };
  const create = async () => {
    result.replaceChildren();
    try {
      const workspaceIds = picks.filter((p) => p.box.checked).map((p) => p.w.id);
      const { token, config: filled } = await call('external.create', {
        name: name.value.trim() || '外部客户端',
        workspaceIds,
        ...(bound.value ? { sessionId: bound.value } : {}),
      });
      result.replaceChildren(
        h('p', { class: 'hint' }, '令牌只显示这一次。把下面整段配置粘进 Claude Desktop 的 claude_desktop_config.json（已带上令牌），重启 Claude Desktop 即可。'),
        filled ? copyBlock('Claude Desktop 配置', filled) : copyBlock('新令牌', token),
        h('button', { type: 'button', onclick: rerender }, '完成'),
      );
    } catch (e) {
      result.replaceChildren(h('p', { class: 'error', role: 'alert' }, (e as Error).message));
    }
  };
  const label = (c: ExternalClientRecord) => {
    const projects = c.workspaceIds.map((id) => workspaces.find((w) => w.id === id)?.name ?? '（已删除的项目）').join('、') || '（没有开放项目）';
    if (!c.sessionId) return projects;
    const session = sessions.find((s) => s.session.sessionId === c.sessionId);
    return `只绑定会话「${session?.session.title ?? '已删除的会话'}」（${projects}）`;
  };
  return h(
    'div',
    {},
    h('h3', {}, '对外接口'),
    h(
      'p',
      { class: 'hint' },
      '让 Claude Desktop 等外部 MCP 客户端读项目、会话和任务，并给协调助手发话。外部客户端不能审批、确认计划或改文件；每次调用都记审计。',
    ),
    clients.length === 0
      ? h('p', { class: 'empty' }, '还没有令牌。')
      : h(
          'div',
          { class: 'facts' },
          ...clients.flatMap((c) => [
            h('dt', {}, c.name),
            h(
              'dd',
              {},
              `${label(c)} · 生成于 ${time(c.createdAt)}${c.lastUsedAt ? ` · 最近使用 ${time(c.lastUsedAt)}` : ''} `,
              c.revokedAt
                ? h('span', { class: 'hint' }, `已作废（${time(c.revokedAt)}）`)
                : h('button', { type: 'button', class: 'danger', onclick: act(() => call('external.revoke', { id: c.id })) }, '作废'),
            ),
          ]),
        ),
    h(
      'fieldset',
      { class: 'ext-new' },
      h('legend', {}, '生成新令牌'),
      h('label', {}, '名称 ', name),
      picks.length === 0
        ? h('p', { class: 'empty' }, '还没有项目。')
        : h('div', { role: 'group', 'aria-labelledby': 'ext-projects' }, h('p', { class: 'field-title', id: 'ext-projects' }, '开放的项目'), h('div', { class: 'check-list' }, ...picks.map(({ w, box }) => h('label', {}, box, w.name)))),
      sessions.length > 0 ? h('label', {}, '或者只开放一个会话 ', bound) : null,
      h('div', { class: 'form-actions' }, h('button', { type: 'button', class: 'primary', onclick: () => void create() }, '生成')),
      result,
    ),
    config
      ? h('details', { class: 'config-template' }, h('summary', {}, 'Claude Desktop 配置模板（令牌处要换成你生成的令牌）'), copyBlock('Claude Desktop 配置模板', config))
      : null,
  );
}
