import type { MemoryKind } from '@paldock/contracts';
import type { PreferenceCapture, PreferencePlace } from './preference-capture.js';
import { oneLine } from './preferences.js';

/**
 * 项目记忆的纯规则（P5-12 M1，设计见 /mnt/project-files/p5/p5-12-m1-design.md 和监督审 V1–V26）。
 * 正文规矩和垫片 memshim.py 的 bad_text 一致，宿主先挡一遍，垫片再挡一遍。
 */
export const MEMORY_TEXT_MAX = 300;

/** 查的时候至少要几个共有词：null = 垫片的默认（问句拆出 3 个及以上的词要 2 个，否则 1 个）。runner 的数出来以后再定（监督审 W3）。 */
export const MEMORY_RECALL_MIN_SHARED: number | null = null;
/** 一次查最多回几条。 */
export const MEMORY_RECALL_LIMIT = 5;

/** 项目编号得是 ws_<UUID> 才能有记忆（垫片只认这个，库文件名就是它）；别的形态回一句明白话（监督审 W2）。 */
const PROJECT_ID = /^ws_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const memoryProjectOk = (workspaceId: string): boolean => PROJECT_ID.test(workspaceId);
export const MEMORY_PROJECT_REFUSED = '这个项目用不了记忆（项目编号是旧的写法），别的照常。';

/** 正文的毛病，没毛病回 null。和垫片一致：非空、不超过 300 字、前后没空白、不带换行和控制字符。 */
export function memoryTextProblem(text: string): string | null {
  if (!text.trim()) return '内容是空的';
  if ([...text].length > MEMORY_TEXT_MAX) return `超过 ${MEMORY_TEXT_MAX} 字`;
  if (text !== text.trim()) return '前后有空白';
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text)) return '带换行或控制字符';
  return null;
}

/** 先压成一行再查毛病（工具和页面上写的多半带换行）。 */
export function memoryText(raw: string): { text: string; problem: string | null } {
  const text = oneLine(raw);
  return { text, problem: memoryTextProblem(text) };
}

/** 宿主先认时分种类：命中这些词记 Decision，其余记 Fact（设计 Q1 第 3 条）。 */
const DECISION_WORDS = /决定|定了|选了|选用|改用|采用|就用|统一用|不用|不支持/;
export const memoryKindOf = (text: string): MemoryKind => (DECISION_WORDS.test(text) ? 'Decision' : 'Fact');

export const MEMORY_KIND_TEXT: Record<MemoryKind, string> = { Decision: '决定', Fact: '事实' };

/**
 * 宿主先认的「记住…」落到项目记忆还是偏好（设计 Q1）：待办、通知规则、偏好的词表都先认，一字不改；
 * 只有项目里「分不出种类」的那一支（风格、项目规矩、私事的词都没命中，没说这次 / 这个对话，没有有效期，没带审批、权限这类词）改存记忆。
 * 个人空间照旧进偏好。回 null 就照偏好那边原来的走。
 */
export function memoryOfCapture(c: PreferenceCapture, place: PreferencePlace): { text: string; kind: MemoryKind } | null {
  if (place === 'personal' || c.topic !== null || !c.guessed || c.scope === 'session' || c.validUntil !== null || c.touchesApproval) return null;
  return { text: c.text, kind: memoryKindOf(c.text) };
}
