import type { PreflightIssue } from '@paldock/contracts';

/**
 * 开工预检（管理端改版 AU-00）：独立工作目录里只有已提交的内容。你的原话、任务目标和节点里提到的路径，
 * 如果没被 git 跟踪、被忽略或有没提交的改动，工作树里就没有或是旧的（tree.cjs 案例）。
 * 只认 git status 里真的列出来的路径，不猜语义；这里是纯函数，跑 git 在应用层。
 */

/** 最多拿多少个候选词去比、最多列多少个问题。 */
const PREFLIGHT_MAX_CANDIDATES = 200;
const PREFLIGHT_MAX_ISSUES = 20;

const URL = /[a-z][a-z0-9+.-]*:\/\/\S+/gi;

/**
 * 文本里像路径的词：ASCII 字母数字和 . / \ - _ 组成、至少 2 个字符；去掉开头的 ,;: 和 ./、结尾的标点，反斜杠统一成 /。
 * 开头的点保留（.env.local、.github/workflows/ci.yml）；结尾带 / 或 \ 的（tools/）保留一个 /，表示说的是目录。
 * 绝对路径、带 .. 的、URL 不算（只查项目里的）。保持出现顺序、去重。
 */
export function pathCandidates(texts: readonly string[]): string[] {
  const out = new Set<string>();
  for (const text of texts) {
    for (const raw of text.replace(URL, ' ').match(/[A-Za-z0-9_.\-/\\]+/g) ?? []) {
      const word = raw.replaceAll('\\', '/').replace(/^[,;:]+/, '').replace(/[.,;:]+$/, '').replace(/^(?:\.\/)+/, '');
      const path = word.replace(/\/+$/, '');
      if (path.length < 2 || word.startsWith('/') || /^[A-Za-z]:/.test(word) || path.split('/').includes('..')) continue;
      out.add(path === word ? path : `${path}/`);
      if (out.size >= PREFLIGHT_MAX_CANDIDATES) return [...out];
    }
  }
  return [...out];
}

/** git status --porcelain=v1 -z 的输出 → 条目；改名 / 复制的条目后面跟着原路径，跳过它。 */
export function parsePorcelainZ(out: string): { xy: string; path: string }[] {
  const tokens = out.split('\0');
  const entries: { xy: string; path: string }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.length < 4) continue;
    const xy = token.slice(0, 2);
    entries.push({ xy, path: token.slice(3) });
    if (/[RC]/.test(xy)) i++;
  }
  return entries;
}

/**
 * 原文里提到了哪些路径。candidates：pathCandidates 的结果；texts：原文（反斜杠统一成 /），用来认中文和带空格的路径；
 * dirs：候选词里不带 / 结尾、但在项目里正好是个目录的（tools、src）。
 */
export type PathMentions = { candidates: readonly string[]; texts: readonly string[]; dirs: ReadonlySet<string> };

/** 中文、空格等不在候选词字符集里的路径：原文里写了完整路径，或写了至少 4 个字的文件名。 */
const PLAIN_PATH = /^[A-Za-z0-9_.\-/]+$/;
function mentionedVerbatim(entry: string, texts: readonly string[]): boolean {
  const name = entry.slice(entry.lastIndexOf('/') + 1);
  return texts.some((t) => t.includes(entry) || ([...name].length >= 4 && t.includes(name)));
}

/**
 * 提到的词对上 git status 的条目：同一个路径、提到的在这个（未跟踪或被忽略的）目录里面、提到的目录（带 / 结尾或带 /，
 * 或项目里真有的目录名）里面有这个条目，或者只写了文件名（tree.cjs）而条目是某处的同名文件。
 * 只写目录名、没带 / 的（「tools 目录里的脚本」）只算未跟踪和被忽略的条目：一提 src 就问每个有改动的文件太吵。
 */
function mentions(candidate: string, entry: string, xy: string, dirs: ReadonlySet<string>): boolean {
  const path = candidate.replace(/\/$/, '');
  if (path === entry || path.startsWith(`${entry}/`)) return true;
  if (candidate.includes('/')) return entry.startsWith(`${path}/`);
  if (dirs.has(candidate) && (xy === '??' || xy === '!!') && entry.startsWith(`${candidate}/`)) return true;
  return candidate.includes('.') && entry.endsWith(`/${candidate}`);
}

/**
 * 条目 → 问题：只列被提到的。XY 为 ?? 未跟踪、!! 被忽略、其余为有改动（已暂存或未暂存）。
 * rebuildable：被忽略但能重建的产物（node_modules、dist 等，判断和工作树清理共用），这类不问你。
 */
export function preflightIssues(entries: readonly { xy: string; path: string }[], mentioned: PathMentions, rebuildable: (path: string) => boolean): PreflightIssue[] {
  const issues: PreflightIssue[] = [];
  for (const { xy, path } of entries) {
    const clean = path.replace(/\/+$/, '');
    const hit = PLAIN_PATH.test(clean) ? mentioned.candidates.some((c) => mentions(c, clean, xy, mentioned.dirs)) : mentionedVerbatim(clean, mentioned.texts);
    if (!hit) continue;
    if (xy === '!!' && rebuildable(clean)) continue;
    issues.push({ path: clean, problem: xy === '??' ? 'untracked' : xy === '!!' ? 'ignored' : 'uncommitted' });
    if (issues.length >= PREFLIGHT_MAX_ISSUES) break;
  }
  return issues;
}

const PROBLEM_TEXT: Record<PreflightIssue['problem'], string> = {
  untracked: '没有提交进仓库',
  ignored: '被 .gitignore 忽略',
  uncommitted: '有还没提交的改动（工作目录里是旧内容）',
};

/** 问题清单的说明行：哪些路径、为什么独立工作目录里拿不到。选项由卡片按钮给出。 */
export function preflightLines(issues: readonly PreflightIssue[]): string[] {
  return [
    '开工预检：这个任务用独立工作目录（只有已提交的内容），下面这些提到的文件在工作目录里没有或是旧的：',
    ...issues.map((i) => `· ${i.path}：${PROBLEM_TEXT[i.problem]}`),
  ];
}
