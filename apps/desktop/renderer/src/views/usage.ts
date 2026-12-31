import type { ReworkGroup, ReworkReport, UsageDimension, UsageReport, UsageRow, UsageTotals } from '@paldock/contracts';
import { call } from '../api.js';
import { h, scrollTable } from '../dom.js';
import { chatLink, navigate, taskLink, usageLink, type UsageRoute } from '../router.js';

/** 时间范围：今天、近 7 天、近 30 天按这台电脑的本地日期算到现在；自定义按选的两天（含结束那天）。 */
const RANGE_LABEL = { today: '今天', '7d': '近 7 天', '30d': '近 30 天', custom: '自定义' } as const;
export type UsageRange = keyof typeof RANGE_LABEL;

const BY_LABEL: Record<UsageDimension, string> = { project: '项目', task: '任务', member: '成员', role: '角色', executor: '执行器', model: '模型' };

/** 一次最多列多少行（按成员一年能有几千行）；多出的写一句。 */
const MAX_ROWS = 200;

/** 地址里的「执行器默认、没回报模型」：model 参数写成这个。 */
export const DEFAULT_MODEL = '-';

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
/** 本地日期 yyyy-mm-dd（日期框的值）。 */
const dayText = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parseDay = (s: string | undefined) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00`) : undefined);

/** 范围换成 [from, to)：今天 / 近 N 天到现在为止；自定义到结束那天的次日零点。 */
export function rangeOf(route: UsageRoute, now = new Date()): { from: Date; to: Date } {
  const today = startOfDay(now);
  if (route.range === 'custom') {
    const from = parseDay(route.from) ?? addDays(today, -6);
    const to = parseDay(route.to) ?? today;
    return to < from ? { from: to, to: addDays(from, 1) } : { from, to: addDays(to, 1) };
  }
  const days = route.range === '30d' ? 30 : route.range === '7d' ? 7 : 1;
  return { from: addDays(today, 1 - days), to: new Date(now.getTime() + 1) };
}

const int = new Intl.NumberFormat('zh-CN');
/** token 数：上万写「万」，看得快。 */
export const tokens = (n: number) => (n >= 10_000 ? `${(n / 10_000).toFixed(n >= 1_000_000 ? 0 : 1)} 万` : int.format(n));
/** 美元：0.01 以上一律两位小数；不到 0.01 才用到四位、去掉末尾的 0（$0.0035）。 */
const usd = (n: number) => `$${n >= 0.01 ? n.toFixed(2) : String(Number(n.toFixed(4)))}`;

/** 费用一格：没有金额写「未上报」，只有部分运行有金额时写覆盖了几次。缺金额的不算成 0。 */
export function costText(t: Pick<UsageTotals, 'costUsd' | 'costRuns' | 'runs'>): string {
  if (t.costUsd === null) return '未上报';
  return t.costRuns < t.runs ? `${usd(t.costUsd)}（${t.costRuns}/${t.runs} 次）` : usd(t.costUsd);
}

/** 合计那一句：「已知费用合计 $X，覆盖 a/b 次运行」；一次都没有金额时说未上报。 */
export function costSummary(t: UsageTotals): string {
  if (t.runs === 0) return '这段时间没有运行。';
  if (t.costUsd === null) return `已知费用：都未上报（${t.runs} 次运行里没有一次回报金额）。`;
  return `已知费用合计 ${usd(t.costUsd)}，覆盖 ${t.costRuns}/${t.runs} 次运行。`;
}

/**
 * 用量（AU-11）：这段时间哪个项目、哪个任务、哪个助手用得多。时间范围、按什么拆、按模型筛记在地址里；
 * 每行能点回任务（对话的行点回对话）；开工会单独成行。费用口径写在页面上：金额是执行器自报的估算，Codex 不回报。
 */
export async function usageView(route: UsageRoute): Promise<HTMLElement> {
  const { from, to } = rangeOf(route);
  const model = route.model === undefined ? undefined : route.model === DEFAULT_MODEL ? null : route.model;
  const query = { from: from.toISOString(), to: to.toISOString() };
  // 模型下拉的选项：同一范围按模型拆一次（不筛模型）
  const [report, models, rework] = await Promise.all([
    call('usage.report', { ...query, by: route.by, ...(model !== undefined ? { model } : {}) }),
    route.by === 'model' && model === undefined ? Promise.resolve(null) : call('usage.report', { ...query, by: 'model' }),
    call('usage.rework', query),
  ]);
  const modelRows = (models ?? report).rows;
  const go = (patch: Partial<UsageRoute>) => navigate(usageLink({ ...route, ...patch }));
  return h(
    'article',
    { class: 'usage-page', 'aria-labelledby': 'usage-title' },
    h('h2', { id: 'usage-title' }, '用量'),
    controls(route, modelRows, go),
    summary(report),
    reworkCard(rework),
    rowsTable(report),
    h(
      'p',
      { class: 'hint usage-note', 'data-e2e': 'usage-note' },
      '口径：按运行开始的时间算。token 只合计回报了用量的运行；输入不含缓存，缓存命中（读）和缓存写入单列。金额是执行器自己报的估算：Claude Code 按它的价目估，用订阅登录时不等于你实际付的钱；Codex 不回报金额，标「未上报」。缺金额的不算成 0。',
    ),
  );
}

function controls(route: UsageRoute, modelRows: readonly UsageRow[], go: (patch: Partial<UsageRoute>) => void): HTMLElement {
  const chip = (range: UsageRange) =>
    h('button', { type: 'button', class: 'chip', 'aria-pressed': String(route.range === range), 'data-e2e': 'usage-range', 'data-range': range, onclick: () => go({ range, ...(range === 'custom' ? defaultsForCustom(route) : {}) }) }, RANGE_LABEL[range]);
  const by = h('select', { 'aria-label': '按什么拆分', 'data-e2e': 'usage-by' }, ...Object.entries(BY_LABEL).map(([value, label]) => h('option', { value, selected: value === route.by }, `按${label}`))) as HTMLSelectElement;
  by.addEventListener('change', () => go({ by: by.value as UsageDimension }));
  // 模型：同一范围里出现过的；选中的就算这段时间没出现也留着，免得选了以后下拉里找不到
  const seen = new Map(modelRows.map((r) => [r.key ?? DEFAULT_MODEL, r.key ?? '执行器默认（没回报具体模型）']));
  if (route.model && !seen.has(route.model)) seen.set(route.model, route.model === DEFAULT_MODEL ? '执行器默认（没回报具体模型）' : route.model);
  const model = h(
    'select',
    { 'aria-label': '按模型筛选', 'data-e2e': 'usage-model' },
    h('option', { value: '', selected: !route.model }, '全部模型'),
    ...[...seen].map(([value, label]) => h('option', { value, selected: value === route.model }, label)),
  ) as HTMLSelectElement;
  model.addEventListener('change', () => go({ model: model.value || undefined }));
  const custom =
    route.range === 'custom'
      ? (() => {
          const { from, to } = rangeOf(route);
          const start = h('input', { type: 'date', 'aria-label': '从哪天', value: dayText(from), 'data-e2e': 'usage-from' }) as HTMLInputElement;
          const end = h('input', { type: 'date', 'aria-label': '到哪天（含这天）', value: dayText(addDays(to, -1)), 'data-e2e': 'usage-to' }) as HTMLInputElement;
          const apply = () => start.value && end.value && go({ from: start.value, to: end.value });
          start.addEventListener('change', apply);
          end.addEventListener('change', apply);
          return h('span', { class: 'usage-dates' }, start, ' 到 ', end);
        })()
      : null;
  return h('div', { class: 'usage-controls' }, h('div', { class: 'chips', role: 'group', 'aria-label': '时间范围' }, ...(Object.keys(RANGE_LABEL) as UsageRange[]).map(chip)), custom, by, model);
}

/** 切到自定义时先填上现在看的这段（近 7 天就是那 7 天）。 */
function defaultsForCustom(route: UsageRoute): Partial<UsageRoute> {
  if (route.range === 'custom') return {};
  const { from, to } = rangeOf(route);
  return { from: dayText(from), to: dayText(startOfDay(new Date(to.getTime() - 1))) };
}

function summary(report: UsageReport): HTMLElement {
  const { total, byCategory } = report;
  const kickoff = byCategory.kickoff;
  const reply = byCategory.reply;
  return h(
    'section',
    { class: 's-card usage-summary', 'data-e2e': 'usage-summary' },
    h(
      'div',
      { class: 'usage-figures' },
      figure('运行', `${int.format(total.runs)} 次`),
      figure('输入', tokens(total.inputTokens)),
      figure('输出', tokens(total.outputTokens)),
      figure('缓存命中', tokens(total.cacheReadTokens)),
      figure('缓存写入', tokens(total.cacheWriteTokens)),
      figure('已知费用（执行器估算）', total.costUsd === null ? '未上报' : usd(total.costUsd)),
    ),
    h('p', { 'data-e2e': 'usage-cost' }, costSummary(total), total.runs > 0 ? ` token 来自其中 ${total.usageRuns} 次回报了用量的运行。` : ''),
    kickoff ? h('p', { class: 'hint', 'data-e2e': 'usage-kickoff' }, `其中开工会 ${kickoff.runs} 次：输入 ${tokens(kickoff.inputTokens)}、输出 ${tokens(kickoff.outputTokens)}，${costSummary(kickoff)}`) : null,
    reply ? h('p', { class: 'hint', 'data-e2e': 'usage-reply' }, `其中答复轮 ${reply.runs} 次：输入 ${tokens(reply.inputTokens)}、输出 ${tokens(reply.outputTokens)}，${costSummary(reply)}`) : null,
    h('p', { class: 'hint', 'data-e2e': 'usage-older' }, '0.6.0-p6.2 以前，Claude Code 续着同一个会话干活时，每次运行记的是整个会话到那时的累计，加起来偏高；从那一版起每次只记自己的。以前记下的数没有改。'),
  );
}

/** 一组任务少于这么多时只供参考（平均数看不出什么）。 */
const FEW_TASKS = 5;

/** 合计和平均：「3 次 · 平均 0.6」；没有任务写「—」。 */
export function perTask(count: number, tasks: number): string {
  if (tasks === 0) return '—';
  return `${int.format(count)} 次 · 平均 ${(count / tasks).toFixed(1)}`;
}

/**
 * 开工后的来回（AU-13 衡量）：开过开工会和没开的两组，开工后被退回几次（按谁退回分三种）、助手问协调助手几次；
 * 开过的那组旁边写开工会花了多少，一眼看出花了多少换来少了多少。口径和页面其余部分不同（按任务创建时间），写在卡上。
 */
function reworkCard(r: ReworkReport): HTMLElement {
  const row = (label: string, g: ReworkGroup) =>
    h(
      'tr',
      { 'data-e2e': 'rework-row', 'data-kickoff': String(g.kickoff) },
      h('td', { class: 'grow' }, label, g.tasks > 0 && g.tasks < FEW_TASKS ? h('span', { class: 'tag quiet', 'data-e2e': 'rework-few' }, '任务太少，仅供参考') : null),
      h('td', { class: 'nowrap num' }, int.format(g.tasks)),
      h('td', { class: 'nowrap num' }, perTask(g.reviewerReworks, g.tasks)),
      h('td', { class: 'nowrap num' }, perTask(g.checkReworks, g.tasks)),
      h('td', { class: 'nowrap num' }, perTask(g.userReworks, g.tasks)),
      h('td', { class: 'nowrap num' }, perTask(g.asks, g.tasks)),
    );
  const { withKickoff: on, withoutKickoff: off } = r;
  const unknown = on.unknownReworks + off.unknownReworks;
  const k = on.kickoffUsage;
  return h(
    'section',
    { class: 's-card usage-rework', 'data-e2e': 'usage-rework', 'aria-labelledby': 'usage-rework-title' },
    h('h3', { id: 'usage-rework-title' }, '开工后的来回'),
    on.tasks + off.tasks === 0
      ? h('p', { class: 'empty' }, '这段时间没有建过两步以上的计划任务。')
      : scrollTable(
          h(
            'table',
            { class: 'tasks usage-rework-rows' },
            h('thead', {}, h('tr', {}, h('th', {}, ''), h('th', { class: 'num' }, '任务'), h('th', { class: 'num' }, '审阅退回'), h('th', { class: 'num' }, '检查没过自动退回'), h('th', { class: 'num' }, '你退回'), h('th', { class: 'num' }, '助手问协调助手'))),
            h('tbody', {}, row('开过开工会', on), row('没开开工会', off)),
          ),
        ),
    k.runs > 0 ? h('p', { class: 'hint', 'data-e2e': 'rework-kickoff-cost' }, `开过的那组，开工会花了 ${k.runs} 次运行：输入 ${tokens(k.inputTokens)}、输出 ${tokens(k.outputTokens)}，${costSummary(k)}`) : null,
    unknown > 0 ? h('p', { class: 'hint', 'data-e2e': 'rework-unknown' }, `另有 ${unknown} 次退回是改版前的，当时没记是谁退回的，没算进上面三种。`) : null,
    h(
      'p',
      { class: 'hint', 'data-e2e': 'rework-note' },
      '口径：只比两步以上的计划任务；按任务创建时间落在所选范围里算（页面其余部分按运行开始时间）；助手问协调助手只算开工之后的，开工会里的提问不算；只有一步的任务本来就不开开工会，不放进来。',
    ),
  );
}

const figure = (label: string, value: string) => h('div', { class: 'usage-figure' }, h('span', { class: 'hint' }, label), h('strong', {}, value));

/** 行：多的在前（输入 + 输出），开工会那一行标出来；任务点回任务，对话点回对话。 */
function rowsTable(report: UsageReport): HTMLElement {
  if (report.rows.length === 0) return h('p', { class: 'empty' }, '这段时间没有运行。');
  const rows = [...report.rows].sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) || b.runs - a.runs);
  const shown = rows.slice(0, MAX_ROWS);
  return h(
    'div',
    {},
    scrollTable(
      h(
        'table',
        { class: 'tasks usage-rows' },
        h('thead', {}, h('tr', {}, h('th', {}, BY_LABEL[report.by]), h('th', { class: 'num' }, '运行'), h('th', { class: 'num' }, '输入'), h('th', { class: 'num' }, '输出'), h('th', { class: 'num' }, '缓存命中'), h('th', { class: 'num' }, '缓存写入'), h('th', { class: 'num' }, '已知费用（执行器估算）'))),
        h(
          'tbody',
          {},
          ...shown.map((r) =>
            h(
              'tr',
              { 'data-e2e': 'usage-row', 'data-category': r.category },
              h('td', { class: 'grow' }, rowLabel(r), r.category === 'kickoff' ? h('span', { class: 'tag quiet' }, '开工会') : r.category === 'reply' ? h('span', { class: 'tag quiet' }, '答复轮') : null),
              h('td', { class: 'nowrap num' }, int.format(r.runs)),
              h('td', { class: 'nowrap num' }, tokens(r.inputTokens)),
              h('td', { class: 'nowrap num' }, tokens(r.outputTokens)),
              h('td', { class: 'nowrap num' }, tokens(r.cacheReadTokens)),
              h('td', { class: 'nowrap num' }, tokens(r.cacheWriteTokens)),
              h('td', { class: `nowrap num${r.costUsd === null ? ' quiet' : ''}` }, costText(r)),
            ),
          ),
        ),
      ),
    ),
    rows.length > MAX_ROWS ? h('p', { class: 'hint' }, `只列了用得最多的 ${MAX_ROWS} 行，共 ${rows.length} 行；缩短时间范围或按模型筛选看其余的。`) : null,
  );
}

/** 行的名字：任务点回任务页，对话点回对话；项目、角色、执行器、模型只写名字。 */
function rowLabel(r: UsageRow): HTMLElement {
  const name = r.label || '（没有名字）';
  if (r.taskId) return h('a', { href: taskLink(r.taskId), 'data-e2e': 'usage-link' }, name);
  if (r.sessionId) return h('a', { href: chatLink({ sessionId: r.sessionId }), 'data-e2e': 'usage-link' }, name);
  return h('span', {}, name);
}
