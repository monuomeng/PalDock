import type { PromptSettingsView, RefreshPlan } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';
import { settingsLink, type SettingsPage } from '../router.js';

/**
 * 设置左边的分页（AU-20；偏好页 P5-04）：常用设置一整页，偏好、系统提示词各单独一页。
 */
export function settingsNav(current: SettingsPage): HTMLElement {
  const item = (page: SettingsPage, label: string) =>
    h('a', { class: 'dir-row set-nav-row', href: settingsLink(page), 'data-e2e': 'settings-nav', 'aria-current': page === current ? 'page' : undefined }, h('span', { class: 'dir-name' }, label));
  return h('nav', { class: 'proj-dir set-nav', 'aria-label': '设置分页' }, h('div', { class: 'dir-head' }, h('h2', {}, '设置')), item('main', '常用设置'), item('prefs', '偏好'), item('prompts', '系统提示词'));
}

/** 使用者档案里还没保存的改动（切走再回来、事件重绘都还在）；null = 没改。 */
let draft: string | null = null;
/** 展开着的块（按块名记着，重绘后还开着）；默认全部收起。 */
const opened = new Set<string>();
let saved = false;

/** 按 UTF-16 码元数，和服务端的上限一个算法（汉字一个算一个）。 */
const count = (text: string) => text.length;
const fmt = (n: number) => n.toLocaleString('en-US');

/**
 * 设置里「系统提示词」页（AU-20 稿 系统提示词 v1）：上面一行几块、合起来大约多大和撤销 / 保存；下面每块一行，默认收起。
 * 基础运行约定只读显示原文（服务端用同一组生成函数拼出来）；使用者档案可编辑；桌宠、记忆使用约定、工作区文件清单只留位置。
 */
export async function promptsView(rerender: () => void): Promise<HTMLElement> {
  const view = await call('prompts.get', {});
  return h('div', { class: 'att-page set-page' }, settingsNav('prompts'), promptsMain(view, rerender));
}

function promptsMain(view: PromptSettingsView, rerender: () => void): HTMLElement {
  const savedBody = view.profile?.body ?? '';
  const body = draft ?? savedBody;
  const dirty = draft !== null && draft !== savedBody;
  const over = (text: string) => count(text) > view.profileMax;
  const error = h('p', { class: 'error', role: 'alert' });
  const save = async () => {
    error.textContent = '';
    try {
      await call('profile.set', { body });
      draft = null;
      saved = true;
      rerender();
    } catch (e) {
      error.textContent = (e as Error).message;
    }
  };
  const undo = () => ((draft = null), (saved = false), rerender());
  const undoButton = h('button', { type: 'button', 'data-e2e': 'prompts-undo', disabled: !dirty, onclick: undo }, '撤销') as HTMLButtonElement;
  const saveButton = h('button', { type: 'button', class: 'primary', 'data-e2e': 'prompts-save', disabled: !dirty || over(body), onclick: () => void save() }, '保存') as HTMLButtonElement;
  // 打字时只让撤销 / 保存跟着亮灭，不重绘整页（光标不跳）
  const onDirty = (text: string) => ((undoButton.disabled = text === savedBody), (saveButton.disabled = text === savedBody || over(text)));
  const total = count(view.base.coordinator) + (body.trim() ? count(body.trim()) : 0);
  return h(
    'section',
    { class: 'proj-main set-main', 'aria-labelledby': 'prompts-title' },
    h(
      'div',
      { class: 'prompts-head' },
      h('div', { class: 'proj-id' }, h('h2', { id: 'prompts-title' }, '系统提示词'), h('span', { class: 'hint', 'data-e2e': 'prompts-size' }, `5 块 · 现在能用 2 块 · 协调助手拿到的最多，合起来大约 ${fmt(total)} 字`)),
      h('div', { class: 'actions' }, undoButton, saveButton),
    ),
    error,
    h(
      'div',
      { class: 'prompts-when' },
      h('strong', {}, '什么时候生效'),
      h(
        'div',
        { class: 'prompts-when-row' },
        h('p', {}, '保存后，每个助手下次开新会话时才用上：这些内容只在会话开头发一次，正在进行的会话还用旧的。要马上用上，点右边：协调助手从你下一句话起用新会话，带上最近的小结和最近几条消息；专业助手下一轮照旧并写小结，再下一轮起用新会话。都不打断正在跑的那一轮。'),
        h('button', { type: 'button', 'data-e2e': 'refresh-open', onclick: () => void openRefresh(error) }, '现在就让助手换新会话…'),
      ),
      saved && !dirty ? h('p', { class: 'hint', role: 'status', 'data-e2e': 'prompts-saved' }, '保存了。') : null,
    ),
    baseBlock(view),
    profileBlock(body, savedBody, view.profileMax, onDirty, rerender),
    reservedBlock('桌宠', '只给桌宠', '桌宠叫什么、说话的口吻、什么时候主动冒泡提醒你。'),
    reservedBlock('记忆使用约定', '所有助手', '什么时候查记忆、什么能记、记之前要不要先问你。项目记忆已经有了（眼下只有 Windows 安装版能用，在项目页「记忆」里看和改），这些约定现在是写定的，在这里改还没做。'),
    reservedBlock('工作区文件清单', '所有助手', '开工时给助手看的项目文件清单，PalDock 自动生成。还没做。'),
    h('p', { class: 'hint prompts-foot' }, '协调助手、单人助手、各专业助手最终拿到的 = 基础运行约定（它那一段）+ 使用者档案；代批席位只拿基础运行约定。'),
  );
}

/** 一块：左边名字、能不能改、给谁；右边一句说明，点开看内容。 */
function blockRow(key: string, title: string, tags: HTMLElement[], who: string, summary: string, ...body: HTMLElement[]): HTMLElement {
  const details = h('details', { class: 'prompt-body', open: opened.has(key) }, h('summary', { 'data-e2e': 'prompt-toggle', 'data-key': key }, summary), ...body) as HTMLDetailsElement;
  details.addEventListener('toggle', () => (details.open ? opened.add(key) : opened.delete(key)));
  return h('section', { class: 'prompt-block', 'data-key': key, 'data-e2e': 'prompt-block' }, blockMeta(title, tags, who), details);
}

const blockMeta = (title: string, tags: HTMLElement[], who: string) => h('div', { class: 'prompt-meta' }, h('h3', {}, title), h('div', { class: 'prompt-tags' }, ...tags), h('span', { class: 'hint' }, who));
const tag = (text: string, quiet = true) => h('span', { class: quiet ? 'tag quiet' : 'tag' }, text);

function baseBlock(view: PromptSettingsView): HTMLElement {
  const part = (key: string, name: string, duty: string, text: string) => {
    const d = h(
      'details',
      { class: 'prompt-part', open: opened.has(key), 'data-key': key },
      h('summary', { 'data-e2e': 'prompt-toggle', 'data-key': key }, h('strong', {}, name), ' ', h('span', { class: 'hint' }, `${duty} · ${fmt(count(text))} 字`)),
      h('pre', { class: 'prompt-text', 'data-e2e': 'prompt-text' }, text),
    ) as HTMLDetailsElement;
    d.addEventListener('toggle', () => (d.open ? opened.add(key) : opened.delete(key)));
    return d;
  };
  return blockRow(
    'base',
    '基础运行约定',
    [tag('只读')],
    '每个助手拿到自己那一段',
    'PalDock 怎么派活、怎么交接、什么要等你批。改不了：PalDock 靠这些规则认出「做完没做完」、替你守住审批。',
    h('p', { class: 'hint' }, '原样发给助手。里面的英文词（propose_plan、submit_result 这类）是助手调用的工具名，不是给你看的说明。项目名和目录按项目填。'),
    part('base-coordinator', '协调助手', '和你对话、拆计划、派工、汇总', view.base.coordinator),
    part('base-specialist', '专业助手', '开发、测试、文档这些干活的助手共用一段，名字换成各自的', view.base.specialist),
    part('base-reviewer', '审阅助手', '只读，看完交结论', view.base.reviewer),
  );
}

function profileBlock(body: string, savedBody: string, max: number, onDirty: (text: string) => void, rerender: () => void): HTMLElement {
  const input = h('textarea', { class: 'prompt-edit', 'aria-label': '使用者档案', 'data-e2e': 'profile-input', rows: 12, placeholder: '例如：称呼、用什么语言回复、几点以后别打扰、做事和汇报的习惯。空着就是没有档案。' }) as HTMLTextAreaElement;
  input.value = body;
  const size = h('span', { 'data-e2e': 'profile-size' });
  const note = h('span', { class: 'warn-text', 'data-e2e': 'profile-dirty' });
  const show = () => {
    const n = count(input.value);
    size.textContent = n > max ? `${fmt(n)} / ${fmt(max)} 字，超了 ${fmt(n - max)} 字，删短才能保存` : `${fmt(n)} / ${fmt(max)} 字（每个助手每次开新会话都带上）`;
    size.classList.toggle('warn-text', n > max);
    note.textContent = input.value !== savedBody ? '改了，还没保存' : '';
  };
  show();
  input.addEventListener('input', () => {
    draft = input.value;
    saved = false;
    show();
    onDirty(draft);
  });
  const clear = h('button', { type: 'button', class: 'link', 'data-e2e': 'profile-clear', disabled: !body, onclick: () => ((draft = ''), rerender()) }, '恢复为空');
  return blockRow(
    'profile',
    '使用者档案',
    [tag('可编辑', false)],
    '所有项目的协调助手、单人助手和各专业助手，排在基础运行约定后面；代批席位不带',
    '你是谁、怎么称呼、几点别打扰、做事和汇报的习惯。改一次，所有项目里和你对话、替你干活的助手都用上。',
    h('p', { class: 'hint prompt-secret', 'data-e2e': 'profile-secret' }, '档案会原样发给 Codex 和 Claude Code，不要写密码、密钥这类内容。'),
    input,
    h('div', { class: 'prompt-edit-foot' }, size, note, clear),
  );
}

/** 只留位置的块：写「还不能用」，没有可点的东西。 */
function reservedBlock(title: string, who: string, summary: string): HTMLElement {
  return h(
    'section',
    { class: 'prompt-block reserved-block', 'data-e2e': 'prompt-reserved' },
    blockMeta(title, [tag('还不能用')], who),
    h('p', { class: 'hint prompt-reserved-text' }, summary, ' ', h('strong', {}, '还不能用')),
  );
}

/** 「现在就让助手换新会话」（AU-20）：先列出哪些项目的哪些助手会换、哪个正在跑一轮要等跑完，确认后记下。 */
async function openRefresh(error: HTMLElement): Promise<void> {
  error.textContent = '';
  let plan: RefreshPlan;
  try {
    plan = await call('sessions.refreshPlan', {});
  } catch (e) {
    error.textContent = (e as Error).message;
    return;
  }
  const message = h('p', { class: 'error', role: 'alert' });
  const confirm = h('button', { type: 'button', class: 'primary', 'data-e2e': 'refresh-confirm' }, `换新会话（${plan.projects.length} 个项目、${plan.sessions} 个会话）`) as HTMLButtonElement;
  const project = (p: RefreshPlan['projects'][number]) => {
    const who = [...(p.conversations ? [`协调助手（${p.conversations} 个对话）`] : []), ...p.roles.map((r) => r.name)].join('、');
    const busy = p.roles.filter((r) => r.busy).map((r) => r.name);
    return h(
      'li',
      { class: 'refresh-project', 'data-e2e': 'refresh-project' },
      h('strong', {}, p.name),
      h('span', {}, who),
      busy.length ? h('span', { class: 'warn-text' }, `${busy.join('、')}正在跑一轮，不打断它`) : null,
    );
  };
  const dialog = h(
    'dialog',
    { class: 'confirm refresh-dialog', 'aria-labelledby': 'refresh-title' },
    h('h2', { id: 'refresh-title' }, '现在就让助手换新会话'),
    ...(plan.sessions
      ? [
          h('p', {}, '下面这些助手会换新会话：协调助手从你下一句话起用新会话，带上最近的小结和最近几条消息；专业助手下一轮照旧并写小结，再下一轮起用新会话。新会话开头带上新的使用者档案。'),
          h('ul', { class: 'refresh-list' }, ...plan.projects.map(project)),
          h('p', { class: 'hint' }, '还没开过会话的助手不用换，下次开工自然用新的。'),
        ]
      : [h('p', { 'data-e2e': 'refresh-none' }, '现在没有开过会话的助手，不用换：下次开工自然用新的。')]),
    message,
    h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => dialog.close() }, plan.sessions ? '先不换' : '知道了'), plan.sessions ? confirm : null),
  ) as HTMLDialogElement;
  confirm.addEventListener('click', async () => {
    confirm.disabled = true;
    try {
      const done = await call('sessions.refresh', {});
      dialog.close();
      // 结果只写在这一次打开的页面上（不跟着页面存下来）
      const status = document.querySelector('[data-e2e="refresh-done"]') ?? document.querySelector('.prompts-when')?.appendChild(h('p', { class: 'hint', role: 'status', 'data-e2e': 'refresh-done' }));
      if (status) status.textContent = `记下了 ${done.sessions} 个会话：协调助手从你下一句话起用新会话，带上最近的小结和最近几条消息；专业助手下一轮照旧并写小结，再下一轮起用新会话。`;
    } catch (e) {
      message.textContent = (e as Error).message;
      confirm.disabled = false;
    }
  });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  dialog.querySelector<HTMLButtonElement>('button')?.focus();
}
