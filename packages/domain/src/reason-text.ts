import type { RuntimeErrorKind } from '@paldock/contracts';

/**
 * 给人看的原因（原因文案清单第一、四部分，docs/phases/admin-ux/glossary.md 的叫法）：
 * 两层，第一句写发生了什么、要你做什么，细节放原文。存库仍是一个字符串，用 DETAIL_MARK 隔开；
 * 桌面把细节收起来，飞书 / Telegram 只发第一句（headline）。
 */
export const DETAIL_MARK = '\n\n细节：';

export function withDetail(text: string, detail?: string | null): string {
  const extra = detail?.trim();
  return extra ? `${text}${DETAIL_MARK}${extra}` : text;
}

export function splitReason(reason: string): { text: string; detail?: string } {
  const at = reason.indexOf(DETAIL_MARK);
  return at < 0 ? { text: reason } : { text: reason.slice(0, at), detail: reason.slice(at + DETAIL_MARK.length) };
}

/** 只要第一句（渠道卡片、通知、列表里的一行）。 */
export const headline = (reason: string): string => splitReason(reason).text;

const RUNTIME_LABEL: Record<string, string> = { codex: 'Codex', claude: 'Claude Code' };
/** 执行器给人看的名字；不认识的原样。 */
export const runtimeLabel = (runtime: string): string => RUNTIME_LABEL[runtime] ?? runtime;

/** 报错类别的说法（不带主语）；other 不加说法，只说「报错了」。 */
const KIND_TEXT: Record<RuntimeErrorKind, string> = {
  quota: '额度或调用频率到上限了',
  auth: '登录失效了，需要重新登录',
  network: '连不上网络',
  exited: '它意外退出了',
  timeout: '它没有回应',
  other: '',
};
const withKind = (text: string, kind: RuntimeErrorKind, quota?: string) => (quota || KIND_TEXT[kind] ? `${text}：${quota ?? KIND_TEXT[kind]}` : text);

/** 暂存区变了而暂停（git-ops 按它判断卡片处理完要不要恢复写入）；老版本写的是「这一轮里暂存区变了」，一起认。 */
export const INDEX_PAUSE = '这一轮里 git 暂存的改动变了';
export const isIndexPause = (reason: string | null | undefined): boolean => !!reason && (reason.startsWith(INDEX_PAUSE) || reason.startsWith('这一轮里暂存区变了'));

/** 续做失败（协调助手据此不再续用那个原生会话）；老版本写的是「续做失败：…」，一起认。 */
const RESUME_PHRASE = '没能接着上次继续';
export const isResumeFailure = (reason: string | null | undefined): boolean => !!reason && (headline(reason).includes(RESUME_PHRASE) || reason.startsWith('续做失败'));

export const REASON = {
  // ---- 执行器报错（第四部分）----
  // quota：额度用完时的那半句（quota-reset.ts 的 quotaSaid，带恢复时间）；这个文件直接给页面用，不能引别的，由调用方算好
  runFailed: (runtime: string, kind: RuntimeErrorKind, raw: string, quota?: string) => withDetail(`${runtimeLabel(runtime)} 这一轮没做完：${quota ?? (KIND_TEXT[kind] || '它报错了')}`, raw),
  startFailed: (runtime: string, kind: RuntimeErrorKind, raw: string, quota?: string) => withDetail(withKind(`没能启动 ${runtimeLabel(runtime)}`, kind, quota), raw),
  resumeFailed: (runtime: string, kind: RuntimeErrorKind, raw: string, quota?: string) => withDetail(withKind(`${runtimeLabel(runtime)} ${RESUME_PHRASE}`, kind, quota), raw),
  resumeBlocked: (runtime: string, reason: string) => `${runtimeLabel(runtime)} ${RESUME_PHRASE}：${reason}`,
  sessionReset: (raw: string) => withDetail('助手没能接着之前的对话，换了一个新对话继续（之前的记录还在）', raw),
  disconnected: (runtime: string, started: boolean, raw?: string) =>
    withDetail(started ? `和 ${runtimeLabel(runtime)} 的连接断了，不确定这一轮做完没有` : `${runtimeLabel(runtime)} 还没开始就断开了`, raw),
  interrupted: '这一轮被中断了，可以继续或重新开始',
  // 重启恢复时交付还没过闸门、重走判定也没结论（AU-18 监督线程第 2 条）
  gateLost: 'PalDock 重启后重新判定这次交付，没能得出结论，交给你看一下',
  resultLost: '这一步交付了，但 PalDock 重启后找不到这次交付的结果，交给你看一下',
  exitUnconfirmed: (runtime: string, seconds: number) => `等了 ${seconds} 秒，${runtimeLabel(runtime)} 还没确认已经停下`,
  // ---- PalDock 自己（第一部分）----
  internalError: (raw?: string) => withDetail('PalDock 处理这一轮时出了错，这一步停下了。可以点「重新开始」再试', raw),
  evidenceFailed: (raw: string) => withDetail('没能整理出这一轮改了什么', raw),
  snapshotMissing: (raw: string) => withDetail('停下时没能确认还有哪些程序在跑', raw),
  detachedHead: '项目现在没有停在任何分支上，请先切到一个分支再让助手改',
  // 下面两条只写发生了什么；去哪里处理由用的地方接（项目页、对话里的暂存区卡片），免得一句话里指两处
  branchChanged: (from: string | null, to: string | null) => `项目的分支从 ${from ?? '（没在分支上）'} 换成了 ${to ?? '（没在分支上）'}，PalDock 暂停了助手改文件`,
  indexChanged: (paths: string[]) => `${INDEX_PAUSE}（${paths.join('、')}），先暂停`,
  indexUnreadable: (raw: string) => withDetail('读不出项目的 git 暂存区（常见原因是有没解决的合并冲突），先在项目里处理好再让助手改', raw),
  indexUncheckable: (raw: string) => withDetail('这一轮结束时读不出 git 暂存区，没法核对助手有没有改它，先暂停；处理好之后在「项目」页选择继续', raw),
  unknownRuntime: (runtime: string) => `设置里选的执行器「${runtime}」PalDock 不认识，请在设置的「执行器」里换一个`,
  taskBranchMissing: (branch: string) => `这个任务的工作分支 ${branch} 找不到了（可能被删了），没法给助手准备独立工作目录`,
  noCommits: '项目还没有任何提交，先提交一次再派活',
  continuedBranchMissing: (branch: string) => `要接着做的那个任务的分支 ${branch} 找不到了，没法接着做`,
  deliveryMissing: '找不到这一步的改动，没法合到任务里，交给你看',
  noMerge: '这个任务不用合并',
  directEdit: '直接改在项目目录里，不用合并',
  readOnly: '这个助手只读不改，不用审',
  goalMissing: withDetail('这一轮助手没有明确说目标达成没有，不能算完成', '没有通过交接工具报告结果'),
} as const;

/** 本身就是给人看的原因的错误（PalDock 自己的检查没过）：启动失败时原样显示，不再包一层「没能启动 …」。 */
export class ReasonError extends Error {
  override name = 'ReasonError';
}
