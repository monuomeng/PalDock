import type { AgentSettings, Executor, FocusView, ProjectGrant, RemoteApprovalLevel, RuntimeDiscovery, SessionOverview, SettingsPreview, WorkspaceRecord } from '@paldock/contracts';
import { call } from '../api.js';
import { h, type Child } from '../dom.js';
import { clockTime as clock, EXECUTOR_LABEL } from '../format.js';
import { projectLink } from '../router.js';
import { modelInput } from './model-picker.js';

/**
 * 设置首页普通档（AU-07，稿 设置首页 v1）：「谁替我批」「什么事还会打扰我」「执行器」三块，加高级档的「每类操作现在怎么走」。
 * 改了先在下面看「保存后会这样」（settings.preview，和实际判断同一套规则），点「保存」才走现有命令；不加存储。
 * 没保存的选择存在这里（重绘、切走再回来都还在），保存或还原才清。
 */

export type Act = (run: () => Promise<unknown>) => () => Promise<void>;

/** 一个项目在「谁替我批」里的四个选择。 */
interface Choice {
  access: ProjectGrant['access'];
  approver: ProjectGrant['approver'];
  network: ProjectGrant['network'];
  remote: RemoteApprovalLevel;
}
type Field = keyof Choice;

const OPTIONS: Record<Field, { label: string; note: string; options: Record<string, string>; short: Record<string, string> }> = {
  access: {
    label: '助手能动哪些文件',
    note: '在项目外读写要另外批',
    options: { project: '当前项目', readonly: '只读', full: '完全访问' },
    short: { project: '当前项目', readonly: '只读', full: '完全访问' },
  },
  approver: {
    label: '需要批准时',
    note: '选「协调助手代批」时，它拿不准还是问你',
    options: { coordinator: '协调助手代批', me: '我来批' },
    short: { coordinator: '协调助手代批', me: '我来批' },
  },
  network: {
    label: '联网',
    note: '装依赖以外的联网，协调助手也会先问你',
    options: { delegated: '联网安装依赖可由协调助手按任务代批', off: '联网一律问我' },
    short: { delegated: '联网可代批', off: '联网一律问我' },
  },
  remote: {
    label: '在飞书 / Telegram 上能批到哪一级',
    note: '碰到凭据、密钥的一律到电脑上批',
    options: { L0: '都到电脑上批，外面只发提醒', L1: '低风险、中风险的能在外面批', L2: '全部都能在外面批（含高风险）' },
    short: { L0: '都到电脑上批', L1: '外面能批低、中风险', L2: '外面能批全部' },
  },
};
const FIELDS = Object.keys(OPTIONS) as Field[];
const FULL_WARNING = '「完全访问」放宽的是执行器本身的访问边界：助手在项目外也能读写，项目外写入也可以由协调助手代批（推送、合并仍然问你）。';
/** 「谁替我批」先列几个最近活跃的项目，其余收起来（打开设置第一屏就能看到「什么事还会打扰我」）。 */
const FIRST_PROJECTS = 5;

const drafts = new Map<string, Choice>();
const savedAt = new Map<string, { at: string; lines: string[] }>();
let openId: string | null = null;
let showAll = false;

const choiceOf = (w: WorkspaceRecord, g: ProjectGrant): Choice => ({ access: g.access, approver: g.approver, network: g.network, remote: w.remoteApprovalLevel });
const changedFields = (a: Choice, b: Choice) => FIELDS.filter((f) => a[f] !== b[f]);
const previewOf = (c: Choice, workspaceId?: string) =>
  call('settings.preview', { ...(workspaceId ? { workspaceId } : {}), access: c.access, approver: c.approver, network: c.network, remoteApprovalLevel: c.remote });

/** 一块卡片：标题一行（标题，右边一句提示；提示可以是现成的元素），下面是内容。attrs 里的 class 加在 sh-block 后面。 */
export function block(attrs: Record<string, string>, title: string, hint: Child, ...body: Child[]): HTMLElement {
  const head = h('div', { class: 'sh-head' }, h('h3', {}, title), typeof hint === 'string' ? (hint ? h('span', { class: 'hint' }, hint) : null) : hint);
  return h('section', { ...attrs, class: attrs.class ? `sh-block ${attrs.class}` : 'sh-block' }, head, ...body);
}

/** 一行：左边名字，右边内容（窄栏只放名字，长内容在右边换行）。 */
export const kv = (key: string, ...value: Child[]) => h('div', { class: 'sh-kv' }, h('span', { class: 'hint' }, key), h('span', {}, ...value));

/** 真下拉，下面一行写说明或「改了：原来是…」（说明不塞进窄栏）。 */
function pick(label: string, options: Record<string, string>, current: string, below: Child, changed: boolean, onPick: (value: string) => void, extra: Record<string, string> = {}): HTMLElement {
  const select = h('select', { 'aria-label': label, ...extra }, ...Object.entries(options).map(([value, text]) => h('option', { value, selected: value === current }, text))) as HTMLSelectElement;
  select.addEventListener('change', () => onPick(select.value));
  return h('label', { class: `sh-field${changed ? ' changed' : ''}` }, h('span', { class: 'sh-label' }, label), select, below ? h('span', { class: changed ? 'sh-dirty' : 'hint' }, below) : null);
}

/** 要确认的选择（完全访问、外面能批全部）：弹框确认后才选上，还要保存才生效。 */
function confirmPick(title: string, body: string, yes: string): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (ok: boolean) => () => (dialog.close(), resolve(ok));
    const dialog = h(
      'dialog',
      { class: 'confirm', 'aria-labelledby': 'sh-confirm-title', 'data-e2e': 'settings-confirm' },
      h('h2', { id: 'sh-confirm-title' }, title),
      h('p', {}, body),
      h('p', { class: 'hint' }, '点了只是选上，还要在下面点「保存」才生效；保存前「保存后会这样」会写出变化。'),
      h('div', { class: 'actions' }, h('button', { type: 'button', onclick: done(false) }, '不改'), h('button', { type: 'button', class: 'primary', 'data-e2e': 'settings-confirm-yes', onclick: done(true) }, yes)),
    ) as HTMLDialogElement;
    dialog.addEventListener('cancel', () => resolve(false));
    dialog.addEventListener('close', () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
  });
}

/** 项目按最近活跃排（对话里最后一条消息或会话的建立时间），没有对话的排最后。 */
function byActivity(projects: WorkspaceRecord[], sessions: SessionOverview[]): WorkspaceRecord[] {
  const last = new Map<string, string>();
  for (const s of sessions) {
    const at = s.last?.at ?? s.session.createdAt;
    if (at > (last.get(s.session.workspaceId) ?? '')) last.set(s.session.workspaceId, at);
  }
  return [...projects].sort((a, b) => (last.get(b.id) ?? '').localeCompare(last.get(a.id) ?? ''));
}

/** 预览框：保存后会这样；有改动时和保存前的那份比，变了的句子标出来。 */
function previewBox(now: Promise<SettingsPreview>, saved: Promise<SettingsPreview> | null, title: string, lines: (p: SettingsPreview) => string[], e2e: string): HTMLElement {
  const list = h('ul', {}, h('li', { class: 'hint' }, '正在算…'));
  const box = h('div', { class: `sh-preview${saved ? ' pending' : ''}`, 'data-e2e': e2e }, h('strong', { class: 'sh-small' }, title), list);
  void Promise.all([now, saved])
    .then(([p, before]) => {
      const old = new Set(before ? lines(before) : []);
      list.replaceChildren(...lines(p).map((t) => h('li', { class: before && !old.has(t) ? 'diff' : '' }, t)));
      box.dataset.loaded = '1';
    })
    .catch((e: Error) => list.replaceChildren(h('li', { class: 'error' }, `算不出来：${e.message}`)));
  return box;
}

// ---- 谁替我批 ----

export function approveBlock(workspaces: WorkspaceRecord[], grants: ProjectGrant[], sessions: SessionOverview[], rerender: () => void): HTMLElement {
  const projects = byActivity(
    workspaces.filter((w) => w.kind === 'project'),
    sessions,
  );
  const approve = (...body: Child[]) => block({ id: 'approve', 'data-e2e': 'settings-approve' }, '谁替我批', '按项目选：助手能动哪些文件、要批准时谁来批、在手机上能批到哪一级', ...body);
  if (projects.length === 0) {
    return approve(
      h('p', {}, h('strong', {}, '还没有项目')),
      h('p', { class: 'hint' }, '项目就是助手们干活的地方。添加以后，在这里给每个项目选谁替你批。个人空间只读不改，不用设：它读敏感文件时一律问你。'),
      h('button', { type: 'button', class: 'primary', 'data-e2e': 'settings-add-project', onclick: () => (location.hash = projectLink()) }, '添加项目'),
    );
  }
  // 展开着的项目排在后面时也整列显示，不把正在改的藏起来
  const overflow = projects.slice(FIRST_PROJECTS);
  const hidden = showAll || overflow.some((w) => w.id === openId) ? [] : overflow;
  const shown = projects.filter((w) => !hidden.includes(w));
  const rows = shown.map((w) => projectRow(w, grants.find((g) => g.workspaceId === w.id), rerender));
  return approve(
    ...rows,
    hidden.length > 0
      ? h('button', { type: 'button', class: 'link sh-more-projects', 'data-e2e': 'settings-more-projects', onclick: () => ((showAll = true), rerender()) }, `还有 ${hidden.length} 个项目`)
      : null,
    h(
      'div',
      { class: 'sh-proj' },
      h('div', { class: 'sh-proj-head' }, h('div', { class: 'sh-proj-name' }, h('strong', {}, '个人空间'), h('span', { class: 'hint' }, '不是代码项目'))),
      h('div', { class: 'sh-summary hint' }, '只读不改，不用设：读敏感文件时一律问你。'),
    ),
  );
}

function projectRow(w: WorkspaceRecord, grant: ProjectGrant | undefined, rerender: () => void): HTMLElement {
  const saved = grant ? choiceOf(w, grant) : null;
  const open = openId === w.id && !!grant;
  const summary = saved ? FIELDS.map((f) => OPTIONS[f].short[saved[f]]).join(' · ') : '读不到这个项目的授权';
  const toggle = h(
    'button',
    { type: 'button', class: 'sh-edit', 'aria-expanded': String(open), 'data-e2e': 'settings-project-edit', 'data-ws': w.id, disabled: !grant, onclick: () => ((openId = open ? null : w.id), rerender()) },
    open ? '收起' : '改',
  );
  const dirty = !!saved && changedFields(drafts.get(w.id) ?? saved, saved).length > 0;
  return h(
    'div',
    { class: `sh-proj${open ? ' open' : ''}`, 'data-e2e': 'settings-project', 'data-ws': w.id },
    h('div', { class: 'sh-proj-head' }, h('div', { class: 'sh-proj-name' }, h('strong', {}, w.name), dirty && !open ? h('span', { class: 'sh-dirty' }, '改了还没保存') : null), toggle),
    h('div', { class: 'sh-path hint' }, w.rootPath),
    h('div', { class: 'sh-summary' }, summary),
    open ? projectEditor(w, grant!, saved!, rerender) : null,
  );
}

function projectEditor(w: WorkspaceRecord, grant: ProjectGrant, saved: Choice, rerender: () => void): HTMLElement {
  const draft = drafts.get(w.id) ?? saved;
  const changed = changedFields(draft, saved);
  const error = h('p', { class: 'error', role: 'alert' });
  const set = (field: Field, value: string) => {
    const next = { ...draft, [field]: value };
    if (changedFields(next, saved).length === 0) drafts.delete(w.id);
    else drafts.set(w.id, next);
    savedAt.delete(w.id);
    rerender();
  };
  const onPick = async (field: Field, value: string) => {
    const warn = confirmOf(field, value, saved, w.name);
    if (warn && !(await confirmPick(warn.title, warn.body, warn.yes))) return rerender();
    set(field, value);
  };
  const save = async () => {
    error.textContent = '';
    try {
      const lines = await saveChoice(w, grant, saved, draft);
      drafts.delete(w.id);
      savedAt.set(w.id, { at: new Date().toISOString(), lines });
      rerender();
    } catch (e) {
      error.textContent = (e as Error).message;
    }
  };
  const done = savedAt.get(w.id);
  return h(
    'div',
    { class: 'sh-editor' },
    h(
      'div',
      { class: 'sh-fields' },
      ...FIELDS.map((f) =>
        pick(
          OPTIONS[f].label,
          OPTIONS[f].options,
          draft[f],
          changed.includes(f) ? `改了：原来是「${OPTIONS[f].options[saved[f]]}」` : OPTIONS[f].note,
          changed.includes(f),
          (v) => void onPick(f, v),
          { 'data-field': f },
        ),
      ),
    ),
    previewBox(
      previewOf(draft, w.id),
      changed.length > 0 ? previewOf(saved, w.id) : null,
      changed.length > 0 ? '改了以后会变成这样（和现在不一样的标了出来，点「保存」才生效）' : done ? '已保存，现在是这样' : '现在是这样',
      (p) => [...p.approve, p.remote],
      'settings-approve-preview',
    ),
    error,
    h(
      'div',
      { class: 'sh-foot' },
      editorFoot(changed.length, done),
      h('span', { class: 'sh-spacer' }),
      h('button', { type: 'button', 'data-e2e': 'settings-undo', disabled: changed.length === 0, onclick: () => (drafts.delete(w.id), rerender()) }, '还原'),
      h('button', { type: 'button', class: 'primary', 'data-e2e': 'settings-save', disabled: changed.length === 0, onclick: () => void save() }, '保存'),
    ),
  );
}

/** 放宽到这两档先弹确认框（用项目页那句原话）；点了只是选上，还要保存。 */
function confirmOf(field: Field, value: string, saved: Choice, name: string): { title: string; body: string; yes: string } | null {
  if (field === 'access' && value === 'full' && saved.access !== 'full') return { title: `确定给「${name}」开「完全访问」吗？`, body: FULL_WARNING, yes: '选上「完全访问」' };
  if (field === 'remote' && value === 'L2' && saved.remote !== 'L2') {
    return {
      title: `确定让飞书 / Telegram 也能批准「${name}」的高风险操作吗？`,
      body: '高风险的包括推送、合并、改写提交历史这类改了就难撤回的操作。凭据、密钥这类敏感路径仍然只能在电脑上批。',
      yes: '选上「全部都能在外面批」',
    };
  }
  return null;
}

/** 保存一个项目的选择：授权三项走 project.setGrant，外部渠道等级走 workspace.setRemoteApprovalLevel；返回保存后那几句（settings.preview 的 saved）。 */
async function saveChoice(w: WorkspaceRecord, grant: ProjectGrant, saved: Choice, draft: Choice): Promise<string[]> {
  const grantPatch = Object.fromEntries((['access', 'approver', 'network'] as const).filter((f) => draft[f] !== saved[f]).map((f) => [f, draft[f]]));
  const notes = await previewOf(draft, w.id).then((p) => p.saved);
  const lines: string[] = [];
  if (Object.keys(grantPatch).length > 0) {
    await call('project.setGrant', { workspaceId: w.id, expectedVersion: grant.version, ...grantPatch, ...(draft.access === 'full' && saved.access !== 'full' ? { confirmFull: true } : {}) });
    lines.push(notes.grant);
  }
  if (draft.remote !== saved.remote) {
    await call('workspace.setRemoteApprovalLevel', { workspaceId: w.id, expectedVersion: w.version, level: draft.remote });
    lines.push(notes.remote);
  }
  return lines;
}

function editorFoot(changed: number, done: { at: string; lines: string[] } | undefined): HTMLElement {
  if (changed > 0) return h('span', { class: 'sh-dirty', 'data-e2e': 'settings-dirty' }, `改了 ${changed} 处，还没保存`);
  if (done) return h('span', { class: 'sh-saved', role: 'status', 'data-e2e': 'settings-saved' }, `✓ 已保存 · ${clock(done.at)} · ${done.lines.join('')}`);
  return h('span', { class: 'hint' }, '项目页的「授权」是同一份设置，哪边改都一样。');
}

// ---- 什么事还会打扰我 ----

type Preset = 'normal' | 'quiet' | 'silent';
type ExceptionPick = { kind: 'all' } | { kind: 'workspace' | 'task'; id: string };
/**
 * 在设置首页选「安静工作」时默认的例外：所有项目里卡住的事（监督线程 2026-12-04 16:46Z 定，Willem 不同意就改这里）。
 * 托盘、桌宠菜单、/dnd 开的免打扰照旧不带例外。
 */
export const QUIET_DEFAULT: readonly ExceptionPick[] = [{ kind: 'all' }];
const DURATIONS: [number, string][] = [
  [30, '30 分钟'],
  [60, '1 小时'],
  [120, '2 小时'],
  [240, '4 小时'],
  [480, '8 小时'],
];
const PRESETS: [Preset, string, string][] = [
  ['normal', '正常提醒', '要你决定的事和卡住的事立刻提醒；结果和进度在你没看着时提醒'],
  ['quiet', '安静工作，但紧急事项仍提醒我', '先攒着、结束时给你摘要；下面选的地方卡住了仍立刻提醒'],
  ['silent', '完全静音', '什么都不打断，结束时给你摘要'],
];

/** 没保存的免打扰选择；minutes 为 null 表示时长照现在的（还剩多久就多久）。 */
interface FocusDraft {
  preset: Preset;
  minutes: number | null;
  exceptions: ExceptionPick[];
}
let focusDraft: FocusDraft | null = null;
let focusSavedAt: string | null = null;

const presetOf = (f: FocusView): Preset => (!f.active ? 'normal' : f.mode === 'silent' ? 'silent' : 'quiet');
const picksOf = (f: FocusView): ExceptionPick[] => f.exceptions.map((e) => (e.kind === 'all' ? { kind: 'all' } : { kind: e.kind, id: e.id }));
const sameKey = (e: ExceptionPick) => (e.kind === 'all' ? 'all' : `${e.kind}:${e.id}`);

export function disturbBlock(focus: FocusView, workspaces: WorkspaceRecord[], rerender: () => void): HTMLElement {
  const current = presetOf(focus);
  const draft = focusDraft;
  const preset = draft?.preset ?? current;
  const picks = draft ? draft.exceptions : picksOf(focus);
  const remaining = focus.active && focus.until ? Math.max(1, Math.ceil((Date.parse(focus.until) - Date.now()) / 60_000)) : null;
  const error = h('p', { class: 'error', role: 'alert' });
  const change = (next: Partial<FocusDraft>) => {
    focusDraft = { preset, minutes: draft?.minutes ?? (remaining && preset !== 'normal' ? null : 60), exceptions: picks, ...next };
    if (focusDraft.preset === 'normal' && current === 'normal') focusDraft = null;
    focusSavedAt = null;
    rerender();
  };
  const choosePreset = (p: Preset) => {
    if (p === current && p !== 'normal') return ((focusDraft = null), rerender());
    change({ preset: p, minutes: current === 'normal' || p !== current ? 60 : null, exceptions: p === 'quiet' ? (current === 'quiet' ? picksOf(focus) : [...QUIET_DEFAULT]) : [] });
  };
  const save = async () => {
    if (!draft) return;
    error.textContent = '';
    try {
      const args = focusArgs(draft, remaining);
      await (args ? call('focus.set', args) : call('focus.end', {}));
      focusDraft = null;
      focusSavedAt = new Date().toISOString();
      rerender();
    } catch (e) {
      error.textContent = (e as Error).message;
    }
  };
  const projects = workspaces.filter((w) => w.kind === 'project');
  const labelOf = (e: ExceptionPick) =>
    e.kind === 'all' ? '所有项目里卡住的事' : (projects.find((w) => w.id === e.id)?.name ?? focus.exceptions.find((x) => x.kind === e.kind && x.id === e.id)?.label ?? '（已删除）');
  // 照现在的时长（还剩多久就多久）：正在免打扰时才有这一项
  const keep = remaining && current !== 'normal' ? focus.until! : null;
  const quietFields =
    preset === 'normal'
      ? null
      : h(
          'div',
          { class: 'sh-fields two' },
          durationPick(keep, draft?.minutes, (minutes) => change({ minutes })),
          preset === 'quiet' ? exceptionsField(picks, projects, labelOf, (exceptions) => change({ exceptions })) : null,
        );
  return block(
    { id: 'disturb', 'data-e2e': 'settings-disturb' },
    '什么事还会打扰我',
    h('span', { class: 'hint', 'data-e2e': 'settings-focus-now' }, focusStatus(focus)),
    presetGroup(preset, choosePreset),
    quietFields,
    previewBox(
      focusPreview(draft ? focusArgs(draft, remaining) : undefined),
      draft ? focusPreview(undefined) : null,
      draft ? '改了以后这段时间会这样（点「保存」才生效）' : preset === 'normal' ? '现在是这样' : '这段时间会这样',
      (p) => p.disturb,
      'settings-disturb-preview',
    ),
    error,
    h(
      'div',
      { class: 'sh-foot' },
      focusFoot(!!draft),
      h('span', { class: 'sh-spacer' }),
      h('button', { type: 'button', disabled: !draft, onclick: () => ((focusDraft = null), rerender()) }, '还原'),
      h('button', { type: 'button', class: 'primary', 'data-e2e': 'settings-focus-save', disabled: !draft, onclick: () => void save() }, '保存'),
    ),
    h('p', { class: 'hint' }, '「卡住」指任务的某一步停下来了（失败、阻塞），要你处理才能往下走；要你决定的事（审批、计划）在免打扰时先攒着，审批照常按时过期。'),
  );
}

/** 这个选择要发的 focus.set 参数；正常提醒是 null（发 focus.end）。时长照现在的取还剩多久。 */
function focusArgs(d: FocusDraft, remaining: number | null) {
  if (d.preset === 'normal') return null;
  return { minutes: d.minutes ?? remaining ?? 60, mode: d.preset === 'silent' ? ('silent' as const) : ('exceptions' as const), exceptions: d.preset === 'silent' ? [] : d.exceptions };
}

/** 「这段时间会这样」：settings.preview 的 disturb 两句。不带 focus 是现在的，带了是这个选择的（授权几项只是凑参数，用不到）。 */
const focusPreview = (args: ReturnType<typeof focusArgs> | undefined) =>
  call('settings.preview', { access: 'project', approver: 'coordinator', network: 'delegated', remoteApprovalLevel: 'L0', ...(args === undefined ? {} : { focus: args }) });

function focusStatus(focus: FocusView): string {
  if (!focus.active || !focus.until) return '现在：正常提醒';
  if (focus.rules.length) return `现在：${focus.rules.join('；')}（偏好里的通知规则；选「正常提醒」并保存 = 这次先关掉）`;
  const how = focus.mode === 'silent' ? '，完全静音' : focus.exceptions.length ? `，${focus.exceptions.map((e) => e.label).join('、')}除外` : '，没有例外（等于完全静音）';
  return `现在：免打扰到 ${clock(focus.until)}${how}`;
}

function presetGroup(preset: Preset, choose: (p: Preset) => void): HTMLElement {
  return h(
    'div',
    { class: 'sh-presets', role: 'radiogroup', 'aria-label': '什么事还会打扰我' },
    ...PRESETS.map(([p, title, text]) =>
      h(
        'label',
        { class: `sh-preset${p === preset ? ' on' : ''}`, 'data-e2e': 'settings-preset', 'data-preset': p },
        h('input', { type: 'radio', name: 'sh-focus', value: p, checked: p === preset, onchange: () => choose(p) }),
        h('span', {}, h('strong', {}, title), h('span', { class: 'hint' }, text)),
      ),
    ),
  );
}

/** 多久：keep 是正在免打扰时的结束时间（多一项「照现在的」）；minutes 为 null 表示选的是照现在的。 */
function durationPick(keep: string | null, minutes: number | null | undefined, onPick: (minutes: number | null) => void): HTMLElement {
  return pick(
    '多久',
    { ...(keep ? { keep: `照现在的（到 ${clock(keep)}）` } : {}), ...Object.fromEntries(DURATIONS.map(([m, t]) => [String(m), t])) },
    minutes == null && keep ? 'keep' : String(minutes ?? 60),
    null,
    false,
    (v) => onPick(v === 'keep' ? null : Number(v)),
    { 'data-e2e': 'settings-focus-minutes' },
  );
}

function focusFoot(dirty: boolean): HTMLElement {
  if (dirty) return h('span', { class: 'sh-dirty' }, '改了，还没保存');
  if (focusSavedAt) return h('span', { class: 'sh-saved', role: 'status' }, `✓ 已保存 · ${clock(focusSavedAt)} · 马上生效`);
  return h('span', { class: 'hint' }, '也可以在图标栏最下面的免打扰、桌宠右键、飞书发 /dnd 里开关；那几处开的不带例外，等于完全静音。');
}

/** 「安静工作」的例外：默认所有项目；可以收窄到点名的项目。都去掉时写明等于完全静音。 */
function exceptionsField(picks: ExceptionPick[], projects: WorkspaceRecord[], labelOf: (e: ExceptionPick) => string, onChange: (next: ExceptionPick[]) => void): HTMLElement {
  const all = picks.some((e) => e.kind === 'all');
  const chosen = new Set(picks.map(sameKey));
  const add = h(
    'select',
    { class: 'sh-add', 'aria-label': all ? '只提醒这些项目' : '再加一个项目', 'data-e2e': 'settings-focus-add' },
    h('option', { value: '' }, all ? '只提醒这些项目…' : '再加一个项目…'),
    ...projects.filter((w) => !chosen.has(`workspace:${w.id}`)).map((w) => h('option', { value: w.id }, w.name)),
    ...(all ? [] : [h('option', { value: '*' }, '改回所有项目')]),
  ) as HTMLSelectElement;
  add.addEventListener('change', () => {
    if (!add.value) return;
    const named: ExceptionPick[] = [...picks.filter((e) => e.kind !== 'all'), { kind: 'workspace', id: add.value }];
    onChange(add.value === '*' ? [{ kind: 'all' }] : named.slice(0, 10));
  });
  const chip = (e: ExceptionPick) =>
    h(
      'span',
      { class: 'chip on', 'data-e2e': 'settings-focus-chip' },
      labelOf(e),
      e.kind === 'all' ? null : h('button', { type: 'button', class: 'chip-x', 'aria-label': `去掉${labelOf(e)}`, onclick: () => onChange(picks.filter((x) => sameKey(x) !== sameKey(e))) }, '×'),
    );
  return h(
    'div',
    { class: 'sh-field' },
    h('span', { class: 'sh-label' }, '这些地方卡住了仍提醒我'),
    h('div', { class: 'sh-chips' }, ...picks.map(chip), add),
    picks.length === 0 ? h('span', { class: 'sh-dirty' }, '没选：等于完全静音') : null,
  );
}

// ---- 执行器 ----

const testing = new Set<string>();
const SOURCE_LABEL: Record<string, string> = {
  // 指定路径只能用环境变量 PALDOCK_CODEX_PATH / PALDOCK_CLAUDE_PATH，设置页没有这一项
  configured: '环境变量指定的路径',
  path: '在系统路径里找到',
  native: '在系统路径里找到',
  'npm-shim': 'npm 全局安装',
  'npm-native': 'npm 全局安装',
  standalone: '独立安装',
  'desktop-bundled': 'Claude 桌面版自带',
};
const versionParts = (v: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number) ?? [0, 0, 0];
const older = (a: string, b: string) => {
  const [x, y] = [versionParts(a), versionParts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]!;
  return false;
};

/** 一个执行器现在的状态（卡片右上角）和各行。 */
export function executorRows(d: RuntimeDiscovery, roles: string[], tested: RuntimeDiscovery | undefined): { status: string; tone: 'ok' | 'waiting'; rows: [string, string, boolean?][] } {
  // Codex 的登录只在测试连接时查，检测结果里没有，从最近一次测试结果里补上
  const loggedIn = d.loggedIn ?? tested?.loggedIn;
  const name = EXECUTOR_LABEL[d.runtime as Executor] ?? d.runtime;
  const low = !!d.version && !!d.minimumVersion && older(d.version, d.minimumVersion);
  // 能用但查到没登录（只靠环境变量里的 key 也能开工）：不写「正常」，两边对不上要看得出来
  const status = d.available ? (loggedIn === false ? '能用，但查到没登录' : '正常') : !d.executable ? '没找到' : low ? '版本太低' : loggedIn === false ? '没登录' : '不可用';
  const rows: [string, string, boolean?][] = [];
  rows.push(['程序', d.executable ? `${d.executable.path}（${SOURCE_LABEL[d.executable.source] ?? d.executable.source}）` : `没找到 ${name}。装好后点「测试连接」`, !d.executable]);
  if (d.executable) {
    const login =
      loggedIn === true
        ? '已登录'
        : loggedIn === false
          ? `没登录。怎么办：打开终端运行一次 ${d.runtime === 'claude' ? 'claude' : d.runtime}，按提示登录，回来再点「测试连接」`
          : low || !d.version
            ? '没查（版本不对，没往下查）'
            : d.runtime === 'codex' && !tested
              ? '没查（Codex 的登录点「测试连接」时才查）'
              : '没查出来（登录状态命令没给结果）';
    rows.push(['登录', login, loggedIn === false]);
    rows.push([
      '版本',
      !d.version ? '读不到版本（运行 --version 失败）' : low ? `${d.version}，太低：至少要 ${d.minimumVersion}。更低的版本 PalDock 没测过，不会用它开工` : `${d.version}${d.minimumVersion ? `，够用（至少要 ${d.minimumVersion}）` : ''}`,
      low || !d.version,
    ]);
    if (d.testedVersion) rows.push(['没测过', `PalDock 只实测到 ${d.testedVersion}，这一版更新，没测过。照常能用；出了问题，报的时候带上这个版本号`]);
    if (low) rows.push(['怎么办', d.runtime === 'codex' ? '更新 Codex（命令行版在终端里更新，桌面版自带的跟着桌面版更新），更新后点「测试连接」' : '更新 Claude Code，更新后点「测试连接」']);
  }
  if (!d.available && roles.length > 0) rows.push(['影响', `${roles.join('、')}现在开不了工；已经在跑的不受影响`]);
  return { status, tone: d.available && loggedIn !== false ? 'ok' : 'waiting', rows };
}

export function executorBlock(settings: AgentSettings, models: HTMLElement, act: Act, rerender: () => void): HTMLElement {
  const test = (executor: Executor) => async () => {
    testing.add(executor);
    rerender();
    try {
      await call('agent.testConnection', { executor });
    } finally {
      testing.delete(executor);
      rerender();
    }
  };
  const cards = settings.runtimes.map((d) => {
    const roles = settings.agents.filter((a) => a.profile.executor === d.runtime).map((a) => a.profile.displayName);
    const done = settings.tests[d.runtime];
    const { status, tone, rows } = executorRows(d, roles, done?.discovery);
    const busy = testing.has(d.runtime);
    return h(
      'div',
      { class: 'sh-exe', 'data-e2e': 'settings-executor', 'data-executor': d.runtime, 'data-status': status },
      h(
        'div',
        { class: 'sh-exe-head' },
        h('strong', {}, EXECUTOR_LABEL[d.runtime as Executor] ?? d.runtime),
        h('span', { class: `pill ${tone}` }, status),
        h('span', { class: 'sh-spacer' }),
        busy
          ? h('span', { class: 'hint', role: 'status' }, h('span', { class: 'sh-spinner' }), '正在测试…')
          : h('button', { type: 'button', 'data-e2e': 'test-connection', 'data-executor': d.runtime, onclick: () => void test(d.runtime as Executor)() }, '测试连接'),
      ),
      ...rows.map(([k, v, bad]) => h('div', { class: 'sh-kv' }, h('span', { class: 'hint' }, k), h('span', { class: bad ? 'warn-text' : '' }, v))),
      h(
        'div',
        { class: 'sh-kv' },
        h('span', { class: 'hint' }, done ? '测完' : '上次测'),
        h('span', { 'data-e2e': 'test-done' }, done ? `${clock(done.testedAt)} · 用了 ${(done.ms / 1000).toFixed(1)} 秒 · 没发模型请求，没花额度` : '这次打开 PalDock 以来还没点过「测试连接」；上面是自动检测的结果'),
      ),
    );
  });
  const roleRows = settings.agents.map(({ profile, check }) => {
    const unavailable = settings.runtimes.find((d) => d.runtime === profile.executor)?.available === false;
    const executor = h(
      'select',
      { 'aria-label': `${profile.displayName}的执行器` },
      ...(['claude', 'codex'] as const).map((e) => h('option', { value: e, selected: e === profile.executor }, EXECUTOR_LABEL[e])),
    ) as HTMLSelectElement;
    executor.addEventListener('change', () => void act(() => call('agent.setExecutor', { role: profile.role, expectedVersion: profile.version, executor: executor.value as Executor, model: null }))());
    const model = modelInput(`${profile.displayName}的模型`, profile.executor, profile.model, (m) => void act(() => call('agent.setExecutor', { role: profile.role, expectedVersion: profile.version, executor: profile.executor, model: m }))(), unavailable);
    const notes = check.ok ? check.warnings : check.problems.map((p) => `不能启动：${p.replace('在设置的「执行器」里点「测试连接」', '点上面的「测试连接」')}`);
    return h(
      'div',
      { class: 'sh-role', 'data-e2e': 'settings-role', 'data-role': profile.role },
      h('span', { title: profile.description }, profile.displayName),
      executor,
      model,
      notes.length > 0 ? h('span', { class: `sh-role-note ${check.ok ? 'hint' : 'warn-text'}` }, notes.join('；')) : null,
    );
  });
  return block(
    { id: 'executors', 'data-e2e': 'settings-executors' },
    '执行器',
    '「测试连接」只查程序在不在、登没登录、版本够不够；不发模型请求，不花额度',
    ...cards,
    h(
      'div',
      { class: 'sh-roles' },
      h('strong', { class: 'sh-small' }, '每个助手默认用哪个'),
      ...roleRows,
      models,
      h('p', { class: 'hint' }, '模型选「执行器默认」就用执行器自己的默认；换执行器时模型会清空。这里是默认值，项目页「助手」里可以按项目另外改。'),
    ),
  );
}

// ---- 高级：每类操作现在怎么走 ----

let opsWorkspace: string | null = null;
const ROUTE: Record<'allow' | 'coordinator' | 'user' | 'fixed', [string, string]> = {
  allow: ['ok', '助手直接做'],
  coordinator: ['run', '协调助手判断'],
  user: ['waiting', '问你'],
  fixed: ['waiting', '总是问你'],
};

/** 和 domain settings-preview 的 ROLES_NOTE 同一句（页面引用不了 @paldock/domain，用例对两边）。 */
export const ROLES_NOTE = '以上按开发助手说；审阅、调研助手只读，改文件一律问你。';

export function opsBlock(workspaces: WorkspaceRecord[], grants: ProjectGrant[], rerender: () => void): HTMLElement {
  const projects = workspaces.filter((w) => w.kind === 'project' && grants.some((g) => g.workspaceId === w.id));
  const ops = (...body: Child[]) => block({ id: 'ops' }, '每类操作现在怎么走', '由「谁替我批」的选择算出来，这里只看不改', ...body);
  if (projects.length === 0) return ops(h('p', { class: 'empty' }, '还没有项目。'));
  const w = projects.find((p) => p.id === opsWorkspace) ?? projects[0]!;
  const list = h('div', { class: 'sh-ops', 'data-e2e': 'settings-ops' }, h('p', { class: 'hint' }, '正在算…'));
  void previewOf(choiceOf(w, grants.find((g) => g.workspaceId === w.id)!), w.id)
    .then((p) => {
      list.replaceChildren(
        ...p.rules.map((r) => {
          const [tone, text] = ROUTE[r.fixed ? 'fixed' : r.route];
          return h('div', { class: 'sh-op', 'data-op': r.op }, h('span', {}, r.name), h('span', { class: `pill ${tone}` }, text), h('span', { class: 'hint sh-op-why' }, r.fixed ? '规则定的，项目设置改不了' : r.reason));
        }),
      );
      list.dataset.loaded = '1';
    })
    .catch((e: Error) => list.replaceChildren(h('p', { class: 'error' }, e.message)));
  return ops(
    pick('看哪个项目', Object.fromEntries(projects.map((p) => [p.id, p.name])), w.id, null, false, (v) => ((opsWorkspace = v), rerender())),
    list,
    h('p', { class: 'hint' }, ROLES_NOTE),
  );
}
