/**
 * 输入框把一条消息交给谁（AU-04 定规则，界面在第二步接上）：三种状态同一时刻只处于一种。
 * - @ 了成员：交给被 @ 的成员（@ 多个就分别投递）；这时即使刚点了「回复 Qn」也以 @ 为准；
 * - 正在回复编号问题（「正在回复 Qn」，可取消）：作为这个问题的回答；
 * - 都没有：交给协调助手（已定的「普通输入给协调助手」）。
 * @ 认成员 ID：按显示名在文字里找「@名字」，名字里可以有空格（「开发助手 A」），先认长的名字。
 * 名字后面紧跟英文字母、数字、下划线就不算（「@开发助手Z」）；紧跟中文照常算——中文不用空格断词（「@审阅助手你怎么看」）。
 */

export interface MentionCandidate {
  id: string;
  name: string;
}

export type ComposeTarget = { kind: 'coordinator' } | { kind: 'members'; memberIds: string[] } | { kind: 'answer'; questionId: string };

/** 文字里 @ 到的成员 ID，按出现顺序、去重；@ 后面不是哪个成员的名字就不算。 */
export function mentionsIn(text: string, members: readonly MentionCandidate[]): string[] {
  const byLength = [...members].filter((m) => m.name).sort((a, b) => b.name.length - a.name.length);
  const ids: string[] = [];
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    const rest = text.slice(at + 1);
    const hit = byLength.find((m) => rest.startsWith(m.name) && !/^[A-Za-z0-9_]/.test(rest.slice(m.name.length)));
    if (hit && !ids.includes(hit.id)) ids.push(hit.id);
  }
  return ids;
}

export function composeTarget(text: string, members: readonly MentionCandidate[], replyingTo: string | null): ComposeTarget {
  const memberIds = mentionsIn(text, members);
  if (memberIds.length > 0) return { kind: 'members', memberIds };
  if (replyingTo) return { kind: 'answer', questionId: replyingTo };
  return { kind: 'coordinator' };
}
