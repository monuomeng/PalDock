import type { AgentRole, RolePromptParts } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';
import { settingsLink } from '../router.js';

const MAX = 2000;
const SECTIONS: { key: keyof RolePromptParts; label: string; placeholder: string }[] = [
  { key: 'duty', label: '职责', placeholder: '这个助手在这个项目里负责什么、不碰什么。空着就只按基础运行约定。' },
  { key: 'habits', label: '做事习惯', placeholder: '例如：先读相关代码和已有测试再动手；改完跑一遍相关的测试。' },
  { key: 'reporting', label: '汇报风格', placeholder: '例如：先说结果（做到了 / 没做到），再列改了哪些文件、怎么验证的。' },
];
const fmt = (n: number) => n.toLocaleString('en-US');
const day = (iso: string) => new Date(iso).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });

/**
 * 项目页「编辑提示词」弹框（AU-21 稿 系统提示词 v1 f / g）：左边基础运行约定（这个助手那一段）和使用者档案只读，各带「去设置里看」；
 * 右边这个助手在这个项目里的三段；底下「最终发给这个助手的内容」点开是拼好的全文（服务端拼，和真正发出去的同一个函数）。
 * 保存后这个项目的这个助手换新会话；onSaved 让项目页重画。
 */
export async function openRolePrompt(workspaceId: string, role: AgentRole, workspaceName: string, onSaved: () => void): Promise<void> {
  const view = await call('rolePrompt.get', { workspaceId, role });
  const saved: RolePromptParts = { duty: view.prompt?.duty ?? '', habits: view.prompt?.habits ?? '', reporting: view.prompt?.reporting ?? '' };
  const inputs = new Map<keyof RolePromptParts, HTMLTextAreaElement>();
  const draft = (): RolePromptParts => ({ duty: inputs.get('duty')!.value, habits: inputs.get('habits')!.value, reporting: inputs.get('reporting')!.value });
  const dirty = () => SECTIONS.some(({ key }) => inputs.get(key)!.value !== saved[key]);
  const message = h('p', { class: 'error', role: 'alert' });
  const save = h('button', { type: 'button', class: 'primary', 'data-e2e': 'role-prompt-save', disabled: true }, '保存') as HTMLButtonElement;

  const finalText = h('pre', { class: 'prompt-text', 'data-e2e': 'role-prompt-final' }, view.final);
  const finalSize = h('span', { class: 'hint', 'data-e2e': 'role-prompt-final-size' });
  const showFinal = (text: string) => ((finalText.textContent = text), (finalSize.textContent = `= 基础运行约定 + 使用者档案 + 这个助手的三段 · 约 ${fmt(text.length)} 字`));
  showFinal(view.final);
  const final = h('details', { class: 'prompt-part role-final' }, h('summary', { 'data-e2e': 'role-prompt-final-toggle' }, h('strong', {}, '最终发给这个助手的内容'), ' ', finalSize), finalText) as HTMLDetailsElement;
  // 改着的时候全文跟着变：停手 300 毫秒后按草稿让服务端拼一次
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refreshFinal = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void call('rolePrompt.get', { workspaceId, role, draft: draft() }).then((v) => showFinal(v.final), () => {}), 300);
  };

  const changed = () => {
    const over = SECTIONS.some(({ key }) => inputs.get(key)!.value.length > MAX);
    save.disabled = !dirty() || over;
    refreshFinal();
  };
  const section = ({ key, label, placeholder }: (typeof SECTIONS)[number]) => {
    const input = h('textarea', { 'aria-label': label, 'data-e2e': 'role-prompt-input', 'data-key': key, rows: 4, placeholder }) as HTMLTextAreaElement;
    input.value = saved[key];
    inputs.set(key, input);
    const size = h('span', { class: 'hint' });
    const show = () => {
      size.textContent = input.value.length > MAX ? `${fmt(input.value.length)} / ${fmt(MAX)} 字，超了 ${fmt(input.value.length - MAX)} 字` : `${fmt(input.value.length)} / ${fmt(MAX)} 字`;
      size.classList.toggle('warn-text', input.value.length > MAX);
    };
    show();
    input.addEventListener('input', () => (show(), changed()));
    return h('label', { class: 'role-part' }, h('span', { class: 'role-part-head' }, h('strong', {}, label), size), input);
  };
  const reset = h(
    'button',
    {
      type: 'button',
      class: 'link',
      'data-e2e': 'role-prompt-reset',
      onclick: () => {
        for (const input of inputs.values()) input.value = '';
        for (const input of inputs.values()) input.dispatchEvent(new Event('input'));
      },
    },
    '恢复默认',
  );

  /** 关掉弹框：改了没保存的先问；选「不」就留着，返回 false。 */
  const leave = (): boolean => {
    if (dirty() && !window.confirm('改的还没保存，确定不要了吗？')) return false;
    clearTimeout(timer);
    dialog.close();
    return true;
  };
  const close = () => void leave();
  // 去设置页也是离开弹框：和关闭走同一个确认，选「不」就不跳
  const toSettings = () => h('a', { href: settingsLink('prompts'), class: 'link', 'data-e2e': 'role-prompt-to-settings', onclick: (e: Event) => leave() || e.preventDefault() }, '去设置里看');
  const coordinator = role === 'coordinator';
  const dialog = h(
    'dialog',
    { class: 'confirm role-prompt-dialog', 'aria-labelledby': 'role-prompt-title', 'data-e2e': 'role-prompt' },
    h(
      'div',
      { class: 'role-prompt-head' },
      h('h2', { id: 'role-prompt-title' }, `${view.roleName}的提示词`),
      h('span', { class: 'hint' }, [`${workspaceName} 项目`, view.prompt ? `第 ${view.prompt.version} 版 · ${day(view.prompt.updatedAt)} 改过` : '还没改过'].join(' · ')),
      h('button', { type: 'button', class: 'icon-close', 'aria-label': '关闭', onclick: close }, '×'),
    ),
    h(
      'div',
      { class: 'role-prompt-body' },
      h(
        'div',
        { class: 'role-prompt-left' },
        h('p', { class: 'hint' }, '左边两块在「设置 → 系统提示词」里，所有项目共用：基础运行约定改不了，使用者档案在那里改。'),
        readonlyBlock(`基础运行约定 · ${view.roleName}这一段`, view.base, toSettings()),
        readonlyBlock('使用者档案', view.profile ?? '还没写。', toSettings()),
      ),
      h(
        'div',
        { class: 'role-prompt-right' },
        h('div', { class: 'role-part-head' }, h('h3', {}, '这个助手的三段'), h('span', { class: 'hint' }, `只管这个项目里的${view.roleName}`), reset),
        coordinator ? h('p', { class: 'hint', 'data-e2e': 'role-prompt-shared' }, '团队模式的协调助手和单人模式的助手共用这三段。') : null,
        ...SECTIONS.map(section),
        h('p', { class: 'hint prompt-secret', 'data-e2e': 'role-prompt-secret' }, '这三段会原样发给 Codex 和 Claude Code，不要写密码、密钥这类内容。'),
      ),
    ),
    final,
    message,
    h(
      'div',
      { class: 'role-prompt-foot' },
      h('p', { class: 'hint' }, coordinator ? `保存后，${view.roleName}从你下一句话起用新会话，带上最近的小结和最近几条消息；正在跑的这一轮不打断。` : `保存后，${view.roleName}下一轮照旧并写小结，再下一轮起用新提示词；正在跑的这一轮不打断。`),
      h('div', { class: 'actions' }, h('button', { type: 'button', onclick: close }, '取消'), save),
    ),
  ) as HTMLDialogElement;
  save.addEventListener('click', async () => {
    save.disabled = true;
    message.textContent = '';
    try {
      await call('rolePrompt.set', { workspaceId, role, ...draft(), expectedVersion: view.prompt?.version ?? 0 });
      clearTimeout(timer);
      dialog.close();
      onSaved();
    } catch (e) {
      message.textContent = (e as Error).message;
      save.disabled = false;
    }
  });
  // Esc 也走「改的还没保存」的确认
  dialog.addEventListener('cancel', (e) => (e.preventDefault(), close()));
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  inputs.get('duty')?.focus();
}

function readonlyBlock(title: string, text: string, link: HTMLElement): HTMLElement {
  return h('section', { class: 'role-readonly' }, h('div', { class: 'role-part-head' }, h('strong', {}, title), h('span', { class: 'tag quiet' }, '在这里只读'), link), h('pre', { class: 'prompt-text' }, text));
}

