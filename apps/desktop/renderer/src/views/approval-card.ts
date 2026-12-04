import type { ApprovalRecord } from '@paldock/contracts';
import { call } from '../api.js';
import { autoCode, codeBlock, h } from '../dom.js';
import { APPROVAL_LABEL, RISK_LABEL, time } from '../format.js';
import { approvalOutcomeText } from '../shared-approval-content.js';

/** 操作失败时把错误显示在页面上（例如版本冲突：别处已处理）。 */
export type Act = (action: () => Promise<unknown>) => () => Promise<void>;

/**
 * 一条审批：请求内容（长命令可展开）、目录、风险、过期时间，待处理时「允许一次 / 拒绝」（带版本，先到者为准）。
 * 任务详情（单子任务的各次 Run、计划节点的执行记录）和「待我处理」共用，所以哪里都能直接处理。
 */
export function approvalView(approval: ApprovalRecord, act: Act, options: { card?: boolean; bare?: boolean } = {}): HTMLElement {
  const pending = approval.status === 'pending';
  const { card = false, bare = false } = options;
  const decide = (decision: 'allow_once' | 'deny', scope: 'once' | 'task' = 'once') =>
    act(() => call('approval.decide', { approvalId: approval.id, expectedVersion: approval.version, decision, ...(scope === 'task' ? { scope } : {}) }));
  const raw = [approval.detail, approval.cwd ? `目录：${approval.cwd}` : null].filter(Boolean).join('\n');
  // 带授权说明的（P4-15）：第一屏只放为了什么、为什么问你、和上次有何不同、影响；命令和路径收进详情。
  // 命令和路径用统一代码块（2026-11-30）：独立框、换行、超过 8 行收起、可复制
  // 任务群里的审批卡（稿 v2.1）：标签 + 一句话，命令用深色块直接摆出来，不收进详情
  // 改文件的（含 PalDock 代存文件，详情里是要写的内容）叫「路径和内容」
  const label = approval.kind === 'file_change' ? '路径和内容' : '命令和路径';
  const block = raw ? codeBlock(raw, approval.purpose && !card ? {} : { label }) : null;
  const detail = block && approval.purpose && !card ? h('details', {}, h('summary', {}, label), block) : block;
  // 代存的内容太长时详情里只有开头（PalDock 写了「共 N 字节，下面是前 M 行」）：「看全文」分段取回来换上
  if (block && approval.kind === 'file_change' && CLIPPED.test(approval.detail ?? '')) block.after(fullTextButton(approval, raw, block, act));
  const purpose = approval.purpose ? h('div', { class: 'approval-purpose' }, ...approval.purpose.split('\n').map((line) => h('p', {}, line))) : null;
  // 执行器自己说的理由、协调助手转给你的原因、谁按什么决定的（P4-19）
  const reason = approval.reason ? h('p', { class: 'hint' }, '执行器说：', ...autoCode(approval.reason)) : null;
  const routed = approval.routedAt ? h('p', { class: 'hint' }, '协调助手转给你：', ...autoCode(approval.routeReason ?? '它没有给出决定')) : null;
  const decided = pending ? null : decidedLine(approval);
  // 决定之后的结果（AU-06）：等待执行 / 执行成功 / 失败（原因）/ 执行器没有回报
  const outcome = approvalOutcomeText(approval);
  const now = outcome ? h('p', { class: 'hint' }, `结果：${outcome}`) : null;
  return h(
    'section',
    { class: `approval risk-${approval.riskLevel} ${pending ? 'pending' : 'decided'}${card ? ' s-card' : ''}`, 'aria-label': `审批：${approval.summary}`, id: `approval-${approval.id}`, 'data-e2e': 'approval', 'data-status': approval.status },
    card
      ? h(
          'div',
          { class: 's-card-head' },
          h('span', { class: `pill ${pending ? 'waiting' : ''}` }, pending ? '等你审批' : APPROVAL_LABEL[approval.status]),
          h('b', { class: 'approval-title' }, approval.summary),
          h('span', { class: 'hint' }, RISK_LABEL[approval.riskLevel]),
        )
      : // bare：待我处理的卡片头上已经写了审批的一句话（AU-18），这里不再重复
        bare
        ? null
        : h('p', {}, h('strong', {}, pending ? '等待审批：' : `${APPROVAL_LABEL[approval.status]}：`), ...autoCode(approval.summary), ` （${RISK_LABEL[approval.riskLevel]}）`),
    purpose,
    reason,
    routed,
    decided,
    now,
    detail,
    pending ? h('p', { class: 'hint' }, `过期时间：${time(approval.expiresAt)}（过期即自动拒绝）`) : null,
    pending && approval.sensitive ? h('p', { class: 'hint' }, '敏感路径（凭据、密钥、.env 之类）：只能由你批准，协调助手不能批。') : null,
    pending && approval.routedTo === 'coordinator'
      ? h('p', { class: 'hint' }, '协调助手正在判断，它拿不准或超时会交给你；你也可以现在直接处理。')
      : null,
    pending
      ? h(
          'div',
          { class: 'actions' },
          h('button', { type: 'button', class: 'primary', 'data-action': 'allow-once', onclick: decide('allow_once') }, '仅此一次'),
          approval.fingerprint
            ? h('button', { type: 'button', onclick: decide('allow_once', 'task'), title: '同一个运行目标、同一份产物、同样的范围，本任务内不再问；换目标、新增上传或扩大范围会重新问你' }, '本任务内同范围都允许')
            : null,
          h('button', { type: 'button', 'data-action': 'deny', onclick: decide('deny') }, '拒绝'),
        )
      : null,
  );
}

/** PalDock 存文件审批的详情被截了时写的那句（application 的 PREVIEW_NOTE）。 */
const CLIPPED = /下面是前 \d+ 行；全文点「看全文」/;

/** 一段一段取全文（每段一帧），取完把代码块换成全文。 */
function fullTextButton(approval: ApprovalRecord, raw: string, block: HTMLElement, act: Act): HTMLElement {
  const button = h('button', { type: 'button', 'data-e2e': 'approval-full-text' }, '看全文') as HTMLButtonElement;
  button.addEventListener(
    'click',
    act(async () => {
      button.disabled = true;
      button.textContent = '正在取…';
      const parts: string[] = [];
      for (let offset: number | null = 0; offset !== null; ) {
        const chunk: { text: string; next: number | null } = await call('output.text', { approvalId: approval.id, offset });
        parts.push(chunk.text);
        offset = chunk.next;
      }
      const head = raw.slice(0, raw.indexOf('\n\n'));
      block.replaceWith(codeBlock(`${head.replace(CLIPPED, '全文如下。')}\n\n${parts.join('')}`, { label: '路径和内容（全文）' }));
      button.remove();
    }),
  );
  return button;
}

const DECIDED_BY: Record<string, string> = { coordinator: '协调助手', policy: 'PalDock', desktop: '你（桌面）', feishu: '你（飞书）', telegram: '你（Telegram）' };

/** 已决定的审批：谁决定的；协调助手代批的写它的依据。 */
function decidedLine(approval: ApprovalRecord): HTMLElement | null {
  if (!approval.decidedVia) return null;
  const by = DECIDED_BY[approval.decidedVia] ?? approval.decidedVia;
  const note = approval.decidedVia === 'coordinator' && approval.decisionNote ? `；依据：${approval.decisionNote}` : '';
  return h('p', { class: 'hint' }, `由${by}决定${note}`);
}

/**
 * 同一次 Run 短时间内的几个审批合成一张卡（2026-11-26 已定）：逐项列出，可以「全部允许一次」「全部拒绝」，也可以逐项处理；
 * 各项仍独立审计、独立过期。
 */
export function approvalGroupView(approvals: readonly ApprovalRecord[], act: Act): HTMLElement {
  const pending = approvals.filter((a) => a.status === 'pending');
  const all = (decision: 'allow_once' | 'deny') =>
    act(async () => {
      for (const a of pending) await call('approval.decide', { approvalId: a.id, expectedVersion: a.version, decision });
    });
  return h(
    'section',
    { class: 'approval-group', 'aria-label': `${approvals.length} 个审批` },
    h('p', {}, h('strong', {}, `这次执行有 ${approvals.length} 个审批`), pending.length < approvals.length ? `（还有 ${pending.length} 个待处理）` : ''),
    pending.length > 1
      ? h(
          'div',
          { class: 'actions' },
          h('button', { type: 'button', class: 'primary', onclick: all('allow_once') }, `全部允许一次（${pending.length}）`),
          h('button', { type: 'button', onclick: all('deny') }, `全部拒绝（${pending.length}）`),
        )
      : null,
    ...approvals.map((a) => approvalView(a, act)),
  );
}
