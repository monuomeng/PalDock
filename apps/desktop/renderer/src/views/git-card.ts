import type { CommitHunk, GitOpRecord } from '@paldock/contracts';
import { REVERT_BASELINE, revertKeptText } from '../shared-approval-content.js';
import { call } from '../api.js';
import { codeBlock, h } from '../dom.js';
import { keepSig, time } from '../format.js';
import type { Act } from './approval-card.js';

const STATUS_LABEL: Record<GitOpRecord['status'], string> = { proposed: '待你确认', done: '已完成', failed: '没成功', cancelled: '已取消', stale: '已作废' };
const KIND_LABEL: Record<GitOpRecord['kind'], string> = { commit: '提交', push: '推送', merge: '合并', index: '暂存区', revert: '撤回助手的改动' };

/**
 * 提交 / 推送 / 合并卡片（默认在当前仓库协作，2026-11-26 已定）：助手只提出，你在这里确认后才由 PalDock 执行。
 * 提交卡片逐块列出改动：有写入证据的（能和助手的写入记录核对上）默认勾选，其余标为「本轮期间发生的改动」，默认不勾。
 */
export function gitCard(op: GitOpRecord, act: Act): HTMLElement {
  const pending = op.status === 'proposed';
  const header = h('p', {}, h('strong', {}, `${KIND_LABEL[op.kind]}卡片 · `), h('span', { class: `status git-${op.status}` }, STATUS_LABEL[op.status]), h('span', { class: 'hint' }, ` ${time(op.createdAt)}`));
  const result = op.result ? h('p', { class: op.status === 'done' ? 'hint' : 'error' }, op.result) : null;
  const decide = (decision: 'confirm' | 'cancel', hunkIds?: string[]) =>
    act(() => call('gitop.decide', { opId: op.id, expectedVersion: op.version, decision, ...(hunkIds ? { hunkIds } : {}) }));
  const request = op.request;
  // 0.3.7 之前的卡片格式不同（升级时都已结束或作废）：只显示状态和结果
  const legacy = (request.kind === 'commit' && !request.scope) || (request.kind === 'push' && !request.targets) || (request.kind === 'merge' && !request.sourceSha);
  if (legacy) return h('section', { class: 'panel git-card', 'aria-label': `${KIND_LABEL[op.kind]}卡片` }, header, result);
  if (request.kind === 'commit' || request.kind === 'revert') {
    const commit = request.kind === 'commit';
    const verb = commit ? '提交' : '撤回';
    // 事件重画时保住勾选；块的编号是按次序给的，键里带上卡片版本和每块的内容，换了就回到默认
    const keep = `git-${op.id}-${op.version}-${keepSig(...request.hunks.flatMap((x) => [x.id, x.path, x.patch]))}`;
    const boxes = request.hunks.map((hunk) => {
      const box = h('input', { type: 'checkbox', checked: hunk.evidenced, disabled: !pending, 'data-keep': pending ? `${keep}-${hunk.id}` : undefined, 'aria-label': `${verb} ${hunk.path} 的这一块` }) as HTMLInputElement;
      return { hunk, box };
    });
    const facts = commit
      ? [
          h('p', {}, `范围：${request.scope.label} · 分支 ${request.branch}（HEAD ${request.head.slice(0, 10)}）· 提交说明：${request.message}`),
          h('p', { class: 'hint' }, '只列这个范围内的改动块；每一行都和助手的写入记录核对上的块默认勾选，其余默认不勾。要看整个项目的改动，请在对话里明确说。'),
          request.staged.length > 0 ? h('p', { class: 'hint' }, `你已暂存的文件（提交后仍保持暂存）：${request.staged.join('、')}`) : null,
        ]
      : [
          h('p', {}, `范围：${request.scope.label}（HEAD ${request.head.slice(0, 10)}）`),
          h('p', { class: 'hint' }, `${REVERT_BASELINE}。确认后只在工作区里撤掉勾选的块，暂存区不动；动手前先留一份，7 天内可以恢复。`),
          request.kept && revertKeptText(request.kept) ? h('p', { class: 'hint' }, revertKeptText(request.kept)) : null,
          h('p', { class: 'hint' }, '提出之后文件又被改过、被你暂存了，或者有助手正在项目目录里干活，这张卡片作废、什么都不改。'),
        ];
    const row = ({ hunk, box }: { hunk: CommitHunk; box: HTMLInputElement }) =>
      h(
        'details',
        {},
        h(
          'summary',
          {},
          box,
          ` ${hunk.path}`,
          h('span', { class: 'hint' }, ` · ${hunk.note}`),
          hunk.stagedByUser ? h('span', { class: 'hint' }, ' · 这个文件你也暂存过') : null,
        ),
        codeBlock(hunk.patch),
      );
    // 撤回卡片里整个文件的块单列一组（AU-10）：助手新建的文件撤回 = 删除，助手删掉的文件撤回 = 恢复；
    // 这一轮期间变的、来源不确定的再单列一组，默认不勾（可能有你自己改的，只能在这里勾）
    const sure = boxes.filter((b) => !b.hunk.uncertain);
    const unsure = boxes.filter((b) => b.hunk.uncertain);
    const groups: [string | null, typeof boxes][] = commit
      ? [[null, boxes]]
      : [
          [unsure.length > 0 ? '助手写的' : null, sure.filter((b) => !b.hunk.change)],
          ['删除这个新建的文件', sure.filter((b) => b.hunk.change === 'created')],
          ['恢复这个被删掉的文件', sure.filter((b) => b.hunk.change === 'deleted')],
          ['这一轮期间变的，来源不确定（命令写的、你同时改的都在这里；默认不勾，勾了才撤）', unsure],
        ];
    const confirmRevert = revertConfirm(boxes, () => decide('confirm', boxes.filter((b) => b.box.checked).map((b) => b.hunk.id))());
    return h(
      'section',
      { class: 'panel git-card', 'aria-label': `${KIND_LABEL[op.kind]}卡片` },
      header,
      ...facts,
      ...groups
        .filter(([, list]) => list.length > 0)
        .map(([title, list]) => h('div', { class: 'git-group' }, title ? h('p', {}, h('strong', {}, title)) : null, ...list.map(row))),
      result,
      pending
        ? h(
            'div',
            { class: 'actions' },
            h(
              'button',
              { type: 'button', class: 'primary', onclick: () => (commit ? void decide('confirm', boxes.filter((b) => b.box.checked).map((b) => b.hunk.id))() : confirmRevert.ask()) },
              `${verb}勾选的改动`,
            ),
            h('button', { type: 'button', onclick: decide('cancel') }, '取消'),
          )
        : null,
      commit ? null : confirmRevert.panel,
    );
  }
  if (request.kind === 'index') {
    return h(
      'section',
      { class: 'panel git-card', 'aria-label': '暂存区卡片' },
      header,
      h('p', {}, `这一轮里暂存区变了，项目已暂停。暂存状态变了的文件：${request.paths.join('、') || '（无）'}`),
      h('p', { class: 'hint' }, '「恢复」只把暂存区改回这一轮开始前的样子，工作区里的文件不动；弹卡之后你又改过暂存区的话，这张卡片作废、不会覆盖你的操作。'),
      result,
      pending
        ? h(
            'div',
            { class: 'actions' },
            h('button', { type: 'button', onclick: decide('cancel') }, '保留现在的暂存区'),
            h('button', { type: 'button', onclick: decide('confirm') }, '恢复到这一轮开始前'),
          )
        : null,
    );
  }
  const more = (shown: number, total: number) => (total > shown ? `（共 ${total} 个，下面列出最近 ${shown} 个）` : `（共 ${total} 个）`);
  const facts =
    request.kind === 'push'
      ? [
          `把 ${request.branch} 的提交 ${request.head.slice(0, 10)} 推到 ${request.remote} 的 ${request.remoteBranch}，不强推。确认时再核对一次，远端或本地变了就作废。`,
          `要推的提交${more(request.commits.length, request.totalCommits)}：`,
        ]
      : [
          `本地合并：把 ${request.source}@${request.sourceSha.slice(0, 10)} 合进 ${request.target}@${request.targetSha.slice(0, 10)}${request.fastForward ? '（可以快进）' : ''}。任一边变了就作废，冲突时不落地。`,
          `要合入的提交${more(request.commits.length, request.totalCommits)}：`,
        ];
  return h(
    'section',
    { class: 'panel git-card', 'aria-label': `${KIND_LABEL[op.kind]}卡片` },
    header,
    h('p', {}, facts[0]!),
    request.kind === 'push'
      ? h(
          'div',
          {},
          h('p', {}, request.targets.length > 1 ? `会写入这 ${request.targets.length} 个地址：` : '会写入的地址：'),
          h('ul', {}, ...request.targets.map((t) => h('li', {}, `${t.url}（${request.remoteBranch} 现在：${t.remoteSha ? t.remoteSha.slice(0, 10) : '还没有这个分支，会新建'}）`))),
        )
      : null,
    h('details', {}, h('summary', {}, facts[1]!), codeBlock(request.commits.join('\n') || '（没有）')),
    request.kind === 'push' ? h('p', { class: 'hint' }, '推送是高风险操作，只能在桌面确认；用你本机已有的 git 凭据。') : null,
    result,
    pending
      ? h(
          'div',
          { class: 'actions' },
          h('button', { type: 'button', class: 'primary', onclick: decide('confirm') }, request.kind === 'push' ? '确认推送' : '确认合并'),
          h('button', { type: 'button', onclick: decide('cancel') }, '取消'),
        )
      : null,
  );
}

/**
 * 撤回前的确认一步：勾了「来源不确定」那组的块，或者会删掉新文件时，先写明「其中 N 块可能有你自己改的」「会删掉的新文件 N 个」（列出相对路径），
 * 再点一次才撤。两样都没有时直接撤（和以前一样）。
 */
function revertConfirm(boxes: { hunk: CommitHunk; box: HTMLInputElement }[], go: () => void): { panel: HTMLElement; ask: () => void } {
  const panel = h('div', { class: 'git-confirm', 'data-e2e': 'revert-confirm', hidden: true });
  // 面板上的数字按出面板时勾的算：之后任何一个勾选框变了就收起，要重新点「撤回勾选的改动」再出
  for (const { box } of boxes) box.addEventListener('change', () => (panel.hidden = true));
  const ask = () => {
    const checked = boxes.filter((b) => b.box.checked).map((b) => b.hunk);
    const unsure = checked.filter((x) => x.uncertain).length;
    const created = [...new Set(checked.filter((x) => x.change === 'created').map((x) => x.path))];
    if (unsure === 0 && created.length === 0) return go();
    const lines = [
      unsure > 0 ? h('p', { 'data-e2e': 'revert-confirm-unsure' }, `其中 ${unsure} 块来源不确定，可能有你自己改的；撤掉之前会先留一份，7 天内可以恢复。`) : null,
      created.length > 0 ? h('p', { 'data-e2e': 'revert-confirm-created' }, `会删掉的新文件 ${created.length} 个：${created.join('、')}`) : null,
    ].filter((x): x is HTMLParagraphElement => x !== null);
    panel.replaceChildren(
      ...lines,
      h(
        'div',
        { class: 'actions' },
        h('button', { type: 'button', class: 'primary', 'data-e2e': 'revert-confirm-yes', onclick: go }, '确认撤回'),
        h('button', { type: 'button', onclick: () => (panel.hidden = true) }, '再看看'),
      ),
    );
    panel.hidden = false;
  };
  return { panel, ask };
}
