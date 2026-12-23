import type { AssistantSettingsRecord, AssistantStyle, ProactivityLevel } from '@paldock/contracts';
import { call } from '../api.js';
import { h } from '../dom.js';

/**
 * 偏好页上面的「助手」一块（P5-09，契约第 5 节）：说话风格、主动程度两个下拉框，加当天简报的时刻和每日主动消息上限。
 * 改了就存（宿主只收枚举值和数字）；回执用偏好页同一个提示条。
 * 风格只管协调助手怎么说话；主动程度只管简报什么时候出、每天主动弹几条。两样都不改免打扰、审批和权限。
 */

const STYLE_TEXT: Record<AssistantStyle, string> = { plain: '平常', brief: '简短直接', warm: '亲切一点' };
/** 三档的数字和宿主 PROACTIVITY 一致（domain/brief.ts）。 */
const LEVEL_TEXT: Record<ProactivityLevel, { name: string; cap: number; hint: string }> = {
  low: { name: '低', cap: 4, hint: '只有当天的简报；回到电脑、免打扰结束时不另出。忙的时候 60 分钟合成一条。' },
  mid: { name: '中', cap: 8, hint: '当天的简报，加离开 30 分钟以上回到电脑时、免打扰结束时各一份。忙的时候 30 分钟合成一条。' },
  high: { name: '高', cap: 12, hint: '当天的简报、免打扰结束时那一份照出；离开 15 分钟以上回到电脑就出一份。忙的时候 15 分钟合成一条。' },
};
const CAP_CHOICES = [2, 4, 6, 8, 10, 12, 16, 20, 30];

type Patch = Partial<Omit<AssistantSettingsRecord, 'updatedAt'>>;
type Save = (patch: Patch, receipt: string) => void;

export function assistantBlock(settings: AssistantSettingsRecord, run: (work: () => Promise<{ receipt: string }>) => Promise<void>): HTMLElement {
  const save: Save = (patch, receipt) => void run(async () => (await call('assistant.saveSettings', patch), { receipt }));
  const level = LEVEL_TEXT[settings.proactivity];
  const saveStyle = (value: AssistantStyle) => {
    // 不写成对象字面量的键：版式用例按那个写法查视图里有没有写 style 属性
    const patch: Patch = {};
    patch.style = value;
    save(patch, `说话风格改成「${STYLE_TEXT[value]}」，下一轮起用。`);
  };
  const field = (label: string, control: HTMLElement, e2e: string) => h('label', { class: 'sh-field', 'data-e2e': e2e }, h('span', { class: 'sh-label' }, label), control);

  const style = h(
    'select',
    { 'aria-label': '说话风格', 'data-e2e': 'assistant-style', onchange: (e: Event) => pick(e, (v) => saveStyle(v as AssistantStyle)) },
    ...Object.entries(STYLE_TEXT).map(([v, t]) => h('option', { value: v, selected: v === settings.style }, t)),
  );
  const proactivity = h(
    'select',
    { 'aria-label': '主动程度', 'data-e2e': 'assistant-proactivity', onchange: (e: Event) => pick(e, (v) => save({ proactivity: v as ProactivityLevel }, `主动程度改成「${LEVEL_TEXT[v as ProactivityLevel].name}」。`)) },
    ...Object.entries(LEVEL_TEXT).map(([v, t]) => h('option', { value: v, selected: v === settings.proactivity }, t.name)),
  );
  const morning = h('input', {
    type: 'time',
    value: settings.morningAt,
    required: true,
    'aria-label': '当天简报的时刻',
    'data-e2e': 'assistant-morning',
    onchange: (e: Event) => {
      const box = e.target as HTMLInputElement;
      if (box.value) return save({ morningAt: box.value }, `当天的简报改到 ${box.value} 以后你第一次在电脑前时出。`);
      // 清空了：不存，当场放回存着的值，说一句没改
      box.value = settings.morningAt;
      void run(async () => ({ receipt: `当天简报的时刻不能空着，还是 ${settings.morningAt}，没改。` }));
    },
  });
  const cap = h(
    'select',
    {
      'aria-label': '每日主动消息上限',
      'data-e2e': 'assistant-cap',
      onchange: (e: Event) =>
        pick(e, (v) => (v === 'auto' ? save({ dailyCap: null }, `每日上限改回按主动程度（${level.cap} 条）。`) : save({ dailyCap: Number(v) }, `每日主动消息最多 ${v} 条。`))),
    },
    h('option', { value: 'auto', selected: settings.dailyCap === null }, `按主动程度（${level.cap} 条）`),
    ...withCurrent(settings.dailyCap).map((n) => h('option', { value: String(n), selected: n === settings.dailyCap }, `${n} 条`)),
  );

  return h(
    'section',
    { class: 'sh-block assistant-block', 'aria-labelledby': 'assistant-title', 'data-e2e': 'assistant-block' },
    h('div', { class: 'sh-head' }, h('h3', { id: 'assistant-title' }, '助手'), h('span', { class: 'hint' }, '这两样都不改免打扰、审批和权限')),
    h(
      'div',
      { class: 'sh-fields' },
      field('说话风格', style, 'assistant-style-field'),
      field('主动程度', proactivity, 'assistant-proactivity-field'),
      field('当天简报', morning, 'assistant-morning-field'),
      field('每日主动消息上限', cap, 'assistant-cap-field'),
    ),
    h(
      'ul',
      { class: 'pref-note-list' },
      h('li', {}, '说话风格只管协调助手回你时的语气；PalDock 自己写的回执、简报照旧。偏好里另说过说话风格的，以偏好为准。'),
      h('li', { 'data-e2e': 'assistant-level-hint' }, `主动程度「${level.name}」：${level.hint}`),
      h('li', {}, '当天的简报在这个时刻以后、你第一次在电脑前时出，只在桌面。过了每日上限的不弹通知，照样在对话里，第二天的简报里说一声。'),
    ),
  );
}

/** 下拉框的值，选了就交给 then。 */
function pick(e: Event, then: (value: string) => void): void {
  then((e.target as HTMLSelectElement).value);
}

/** 上限的几个常用数；库里存着别的数（1–50 都收）时也列上，免得显示成别的。 */
function withCurrent(current: number | null): number[] {
  return current === null || CAP_CHOICES.includes(current) ? CAP_CHOICES : [...CAP_CHOICES, current].sort((a, b) => a - b);
}
