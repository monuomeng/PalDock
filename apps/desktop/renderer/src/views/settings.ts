import type {
  ChannelAccountRecord,
  ChannelOverview,
  ChannelProvider,
  ChannelState,
  ConversationRecord,
  ExternalClientView,
  SessionOverview,
  PairingRecord,
  CommandResultOf,
  DiskUse,
  DiskUsePart,
  WorkspaceRecord,
  ProjectGrant,
  ServiceDiagnostics,
} from '@paldock/contracts';
import { settingsNav } from './prompts.js';
import { backupList } from './backup-list.js';
import { diagnosticExport } from './diagnostic-export.js';
import { oldFiles } from './old-files.js';
import { bridge, call, type BackupEntry, type DesktopView, type LifecycleMode, type PetSettings } from '../api.js';
import { field, h, revealButton, scrollTable, type Child } from '../dom.js';
import { shortTime, sizeText, time } from '../format.js';
import { attentionLink, projectLink, settingsLink } from '../router.js';
import { modelLists } from './model-picker.js';
import { approveBlock, block, disturbBlock, executorBlock, kv, opsBlock, type Act } from './settings-home.js';

const PROVIDER_LABEL: Record<ChannelProvider, string> = { feishu: '飞书', telegram: 'Telegram' };

const STATE_LABEL: Record<ChannelState, string> = {
  stopped: '未启用',
  connecting: '连接中',
  connected: '已连接',
  reconnecting: '重连中',
  error: '出错',
};

/** 本页锚点（AU-07）：点了滚到那一块。 */
const NORMAL_ANCHORS = [
  ['approve', '谁替我批'],
  ['disturb', '什么事还会打扰我'],
  ['executors', '执行器'],
] as const;
const ADVANCED_ANCHORS = [
  ['ops', '每类操作'],
  ['channels', '外部渠道'],
  ['pet', '桌宠和启动'],
  ['external', '对外接口'],
  ['mcp', '外部 MCP'],
  ['prepare', '准备命令'],
  ['restore', '从备份恢复'],
  ['diag', '诊断'],
  ['about', '关于'],
] as const;

/**
 * 常用设置（AU-07 设置首页 v1）：普通档只有「谁替我批」「什么事还会打扰我」「执行器」；
 * 高级档是每类操作怎么走（只读）、外部渠道（凭据、配对、已绑定账号、群聊白名单）、桌宠和启动、对外接口、外部 MCP、准备命令、从备份恢复、诊断、关于。
 * 凭据只写不读：输入框留空表示不修改，保存后立即清空。
 */
export async function settingsView(rerender: () => void, advanced = false): Promise<HTMLElement> {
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
  const blocks = advanced ? await advancedBlocks(act, rerender) : await normalBlocks(act, rerender);
  const anchors = advanced ? ADVANCED_ANCHORS : NORMAL_ANCHORS;
  const tier = (on: boolean, label: string) =>
    h('a', { class: `seg-item${on === advanced ? ' on' : ''}`, href: settingsLink('main', on), 'data-e2e': 'settings-tier', 'aria-current': on === advanced ? 'page' : undefined }, label);
  const main = h(
    'section',
    { class: 'set-main sh-main', 'aria-labelledby': 'settings-title' },
    h(
      'div',
      { class: 'sh-top' },
      h('h2', { id: 'settings-title' }, '常用设置'),
      h('nav', { class: 'seg', 'aria-label': '普通还是高级' }, tier(false, '普通'), tier(true, '高级')),
      h('nav', { class: 'sh-anchors', 'aria-label': '这一页的几块' }, ...anchors.map(([id, label]) => h('a', { href: `#${id}`, onclick: (e: Event) => (e.preventDefault(), document.getElementById(id)?.scrollIntoView({ block: 'start' })) }, label))),
    ),
    error,
    ...blocks,
  );
  return h('div', { class: 'att-page set-page' }, settingsNav('main'), main);
}

/** 普通档：谁替我批、什么事还会打扰我、执行器。模型列表不等（AU-01②）：先发出去，读到后自己填进页面。 */
async function normalBlocks(act: Act, rerender: () => void): Promise<HTMLElement[]> {
  const models = modelLists();
  const [workspaces, grants, sessions, focus, agents] = await Promise.all([
    call('workspace.list', {}),
    call('project.grants', {}),
    call('chat.overview', {}).catch(() => [] as SessionOverview[]),
    call('focus.get', {}),
    call('agent.settings', {}),
  ]);
  return [
    approveBlock(workspaces, grants, sessions, rerender),
    disturbBlock(focus, workspaces, rerender),
    executorBlock(agents, models, act, rerender),
    h('p', { class: 'hint sh-more' }, '外部渠道、桌宠和启动、对外接口、诊断这些在', h('a', { href: settingsLink('main', true) }, '「高级」'), '里。'),
  ];
}

/** 高级档：原来设置页上的各节原样搬进来，加只读的「每类操作现在怎么走」、准备命令、外部 MCP 和诊断。 */
async function advancedBlocks(act: Act, rerender: () => void): Promise<HTMLElement[]> {
  const [overview, pairings, accounts, groups, workspaces, grants, externalClients, restored] = await Promise.all([
    call('channel.overview', {}),
    call('channel.pairings', {}),
    call('channel.accounts', {}),
    call('channel.groups', {}),
    call('workspace.list', {}),
    call('project.grants', {}),
    call('external.list', {}),
    call('restore.notice', {}).catch(() => null),
  ]);
  const [sessions, externalConfig, status, diag] = await Promise.all([
    call('chat.overview', {}).catch(() => [] as SessionOverview[]),
    call('external.config', {}).catch(() => null),
    call('service.status', {}).catch(() => null),
    call('service.diagnostics', {}).catch(() => null),
  ]);
  const [desktop, backups] = await Promise.all([bridge().desktopSettings(), bridge().backups().catch(() => null)]);
  const projects = workspaces.filter((w) => w.kind === 'project');
  return [
    opsBlock(workspaces, grants, rerender),
    block(
      { id: 'channels' },
      '外部渠道',
      '凭据保存在系统凭据库（Windows 凭据管理器 / macOS 钥匙串），不会显示或写入日志。',
      ...overview.map((item) => channelForm(item, act)),
      pairingSection(pairings, act),
      accountSection(accounts, new Set(restored?.accounts.map((a) => a.id)), act),
      groupSection(groups, act),
    ),
    block({ id: 'pet' }, '桌宠和启动', '', desktop ? lifecycleSection(desktop, act) : null, desktop ? petSection(desktop, act) : h('p', { class: 'empty' }, '读不到这台电脑上的设置。')),
    block({ id: 'external' }, '对外接口', '', externalSection(externalClients, workspaces, sessions, externalConfig, act, rerender)),
    mcpBlock(),
    prepareBlock(projects),
    restoreBlock(backups, status),
    diagBlock(diag, status),
    status ? aboutSection(status) : block({ id: 'about' }, '关于', '读不到版本。'),
  ];
}

/** 每个项目一行；没有项目时一句「还没有项目」。 */
const perProject = (projects: WorkspaceRecord[], row: (w: WorkspaceRecord) => HTMLElement): HTMLElement[] =>
  projects.length === 0 ? [h('p', { class: 'empty' }, '还没有项目。')] : projects.map(row);

/** 助手用的外部 MCP 还没接上（授权里那一项只存着、没人用），和项目页「外部 MCP」同一个说法；做好了再给入口。 */
const mcpBlock = () => block({ id: 'mcp' }, '外部 MCP', '给助手接别的工具', h('p', { class: 'hint' }, h('strong', {}, '还不能用'), '。以后在项目页按项目开，再选给哪些助手用；默认哪个助手都不给。'));

const prepareBlock = (projects: WorkspaceRecord[]) =>
  block(
    { id: 'prepare' },
    '独立工作目录的准备命令',
    '按项目设，在项目页「其他设置」里改',
    ...perProject(projects, (w) =>
      kv(w.name, w.prepareCommand ? h('code', {}, [w.prepareCommand.executable, ...w.prepareCommand.args].join(' ')) : '没设', ' · ', h('a', { href: projectLink(w.id) }, w.prepareCommand ? '去改' : '去设')),
    ),
  );

/** 从备份恢复（P6-02）：和恢复页同一个列表。 */
const restoreBlock = (backups: BackupEntry[] | null, status: CommandResultOf<'service.status'> | null) =>
  block(
    { id: 'restore' },
    '从备份恢复',
    '选一份，先问你一次；现在的数据会留着，还能恢复回来',
    backups === null ? h('p', { class: 'empty' }, '读不到。') : backups.length === 0 ? h('p', { class: 'empty' }, '还没有备份。在任务页最下面可以手动备份。') : backupList(backups, status?.dbVersion ?? null),
  );

function diagBlock(diag: ServiceDiagnostics | null, status: CommandResultOf<'service.status'> | null): HTMLElement {
  const rows = diag
    ? [
        kv('日志', diag.logDir, ` · 保留 ${diag.logRetentionDays} 天 · `, revealButton(diag.logDir)),
        kv('数据目录', diag.dataRoot, status ? ` · 数据库第 ${status.dbVersion} 版` : '', ` · 升级前和手动的备份 ${diag.backups} 份`, ...(diag.backups > 0 ? [' · ', revealButton(diag.backupDir)] : [])),
        diskUseRow(),
      ]
    : [h('p', { class: 'empty' }, '读不到。')];
  const service = status ? kv('本地服务', `在运行 · ${shortTime(status.startedAt)} 启动 · ${status.interruptedRuns > 0 ? `启动时发现 ${status.interruptedRuns} 个被打断的运行` : '没有被打断的运行'}`) : null;
  return block({ id: 'diag' }, '诊断', '出了问题时给我看的东西', ...rows, service, ...(diag ? [oldFiles(() => recountDisk?.())] : []), diagnosticExport());
}

const DISK_PARTS: readonly (readonly [part: DiskUsePart, label: string])[] = [
  ['database', '数据库'],
  ['backups', '备份'],
  ['worktrees', '工作目录'],
  ['artifacts', '任务的产出'],
  ['logs', '日志'],
  ['memory', '项目记忆'],
  ['personal', '个人空间'],
  ['other', '其余'],
];

/** 最近算的一次和正在算的那次：页面重画后接着用，不用再算。 */
let diskUse: DiskUse | null = null;
let countingDisk: Promise<DiskUse> | null = null;
/** 清完旧文件：算过的重算一次，没算过的不管。 */
let recountDisk: (() => void) | null = null;

/** 各项占多少（P6-04）：要一个个文件看过去，点了才算；算着的时候别的照常能用。 */
function diskUseRow(): HTMLElement {
  const row = h('div', { 'data-e2e': 'disk-use' });
  const paint = (state: 'idle' | 'counting' | 'failed') => {
    const button = h('button', { type: 'button', class: 'link', disabled: state === 'counting', onclick: count }, state === 'counting' ? '在算…' : diskUse ? '再算一次' : '算一下');
    row.replaceChildren(kv('占多少', state === 'failed' ? '没算出来。' : diskUse ? diskUseText(diskUse) : '数据库、备份、工作目录这些各占多少', ' · ', button));
  };
  const count = async () => {
    paint('counting');
    try {
      diskUse = await (countingDisk ??= call('service.diskUse', {}));
      paint('idle');
    } catch {
      paint('failed');
    } finally {
      countingDisk = null;
    }
  };
  recountDisk = () => void (diskUse && count());
  if (countingDisk) void count();
  else paint('idle');
  return row;
}

export function diskUseText({ bytes, unread, free, at }: DiskUse): string {
  const total = Object.values(bytes).reduce((sum, n) => sum + n, 0);
  const parts = DISK_PARTS.filter(([part]) => bytes[part] > 0).sort(([a], [b]) => bytes[b] - bytes[a]);
  return `一共 ${sizeText(total)}：${parts.map(([part, label]) => `${label} ${sizeText(bytes[part])}`).join('、')}${free === null ? '' : `；这个盘还空着 ${sizeText(free)}`}${unread > 0 ? `；有 ${unread} 处没权限看，没算进去` : ''}（${time(at)} 算的）`;
}

/** 关于：装的是哪一版、数据库升到第几版（验收时对安装包和升级用）。 */
const aboutSection = (status: CommandResultOf<'service.status'>) =>
  block({ id: 'about', class: 'about' }, '关于', h('span', { 'data-e2e': 'about-version' }, `PalDock ${status.version} · 数据库第 ${status.dbVersion} 版`));

/** 展开着看「不确定是否送达」的渠道：页面重画后照旧展开。 */
const unsureOpen = new Set<ChannelOverview['settings']['provider']>();

function channelForm({ settings, status, appId, recentlyRecovered, unsure }: ChannelOverview, act: Act): HTMLElement {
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
    unsure.length > 0
      ? h(
          'details',
          { class: 'unsure', open: unsureOpen.has(provider), ontoggle: (e: Event) => void unsureOpen[(e.target as HTMLDetailsElement).open ? 'add' : 'delete'](provider) },
          h('summary', { class: 'hint' }, `有 ${unsure.length} 条不确定是否送达`),
          h('p', { class: 'hint' }, '发出去以后没等到平台的回话：可能到了，也可能没到。没有重发，免得你收到两遍。只列 7 天内的。'),
          h('ul', {}, ...unsure.map((u) => h('li', {}, `${time(u.at)} ${u.title}`))),
        )
      : null,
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
    h('h4', {}, '待确认的配对'),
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

function accountSection(accounts: ChannelAccountRecord[], waiting: ReadonlySet<string>, act: Act): HTMLElement {
  const known = accounts.filter((a) => a.status !== 'unbound');
  return h(
    'div',
    {},
    h('h4', {}, '已绑定的账号'),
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
                  h('td', { class: `nowrap status account-${a.status}` }, waiting.has(a.id) ? '停用，等你确认' : ACCOUNT_LABEL[a.status]),
                  h(
                    'td',
                    { class: 'nowrap' },
                    waiting.has(a.id)
                      ? h('a', { href: attentionLink() }, '去「待我处理」确认')
                      : a.status === 'active'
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
    h('h4', {}, '群聊白名单'),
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

// 说明不写系统名：Windows 和 macOS 显示同一句
export const LIFECYCLE_CHOICES: [LifecycleMode, string, string][] = [
  ['tray', '关窗口后留在托盘（默认）', '任务、飞书和 Telegram 继续运行；右键托盘图标「退出」才完全退出。'],
  ['login', '开机启动，直接进托盘', '登录电脑后在后台启动，不弹窗口；不会自动恢复高风险任务。'],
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
 * 刚生成、还没点「完成」的令牌：事件重画这一页时照样显示（库里只有哈希，丢了就只能作废重来）。
 * 只放在这个窗口的内存里，点「完成」或离开这一页（main.ts 的 hashchange）就清；不写存储、不写日志。
 */
let issued: { token: string; config: string | null } | null = null;
export const forgetIssuedToken = (): void => void (issued = null);

/**
 * 对外接口（试验）：给外部 MCP 客户端（Claude Desktop、claude CLI）用的令牌。令牌只在生成时显示一次，
 * 库里只存哈希；每个令牌限定能看到的项目，可随时作废。外部客户端只能读、给会话发话，不能审批或确认计划。
 */
function externalSection(clients: ExternalClientView[], workspaces: WorkspaceRecord[], sessions: SessionOverview[], config: string | null, act: Act, rerender: () => void): HTMLElement {
  const name = h('input', { type: 'text', placeholder: '例如：Claude Desktop', 'aria-label': '令牌名称', maxlength: '100', 'data-keep': 'ext-name' });
  // 外部客户端只开放代码项目，个人空间（AU-16）不列
  const picks = workspaces.filter((w) => w.kind === 'project').map((w) => ({ w, box: h('input', { type: 'checkbox', 'aria-label': `开放 ${w.name}`, 'data-keep': `ext-open-${w.id}` }) }));
  // 只绑定一个会话（P4-06）：选了会话就只开放它，项目勾选不再起作用
  const bound = h(
    'select',
    { 'aria-label': '只绑定一个会话', 'data-keep': 'ext-bound' },
    h('option', { value: '' }, '不绑定（按上面勾选的项目）'),
    ...sessions.filter((s) => picks.some((p) => p.w.id === s.session.workspaceId)).map((s) => h('option', { value: s.session.sessionId }, `${s.workspaceName} · ${s.session.title}`)),
  ) as HTMLSelectElement;
  const result = h('div', {});
  const copyBlock = (label: string, text: string) => {
    const area = h('textarea', { readonly: true, rows: String(Math.min(14, text.split('\n').length + 1)), 'aria-label': label, class: 'config' }, text) as HTMLTextAreaElement;
    return h('div', {}, area, h('button', { type: 'button', onclick: () => void navigator.clipboard.writeText(text) }, '复制'));
  };
  // 生成好了：清掉填的，重画时不带到下一个令牌上
  const done = () => {
    issued = null;
    name.value = bound.value = '';
    for (const p of picks) p.box.checked = false;
    rerender();
  };
  const showIssued = () => {
    if (!issued) return;
    result.replaceChildren(
      h('p', { class: 'hint' }, '令牌只显示这一次。把下面整段配置粘进 Claude Desktop 的 claude_desktop_config.json（已带上令牌），重启 Claude Desktop 即可。'),
      issued.config ? copyBlock('Claude Desktop 配置', issued.config) : copyBlock('新令牌', issued.token),
      h('button', { type: 'button', onclick: done }, '完成'),
    );
  };
  showIssued();
  const create = async () => {
    const from = location.hash;
    issued = null;
    result.replaceChildren();
    try {
      const workspaceIds = picks.filter((p) => p.box.checked).map((p) => p.w.id);
      const made = await call('external.create', {
        name: name.value.trim() || '外部客户端',
        workspaceIds,
        ...(bound.value ? { sessionId: bound.value } : {}),
      });
      // 等结果时已经离开这一页的不留；还在这一页、但重画过的，在新画的那一块里显示
      if (location.hash !== from) return;
      issued = { token: made.token, config: made.config };
      if (result.isConnected) showIssued();
      else rerender();
    } catch (e) {
      result.replaceChildren(h('p', { class: 'error', role: 'alert' }, (e as Error).message));
    }
  };
  const label = (c: ExternalClientView) => {
    const projects = c.workspaceIds.map((id) => workspaces.find((w) => w.id === id)?.name ?? '（已删除的项目）').join('、') || '（没有开放项目）';
    if (!c.sessionId) return projects;
    const session = sessions.find((s) => s.session.sessionId === c.sessionId);
    return `只绑定会话「${session?.session.title ?? '已删除的会话'}」（${projects}）`;
  };
  return h(
    'div',
    {},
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
              !c.revokedAt && c.personalClosed ? h('span', { class: 'error' }, '已不能用：个人空间不再对外开放 ') : null,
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
