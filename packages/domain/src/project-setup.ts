/**
 * 添加项目（AU-16）：选的文件夹现在是什么样、要做什么，说给你听（你确认后宿主才做）。纯函数，执行在 application/project-setup.ts。
 * 三种方式：选已有的 git 仓库（直接登记）；选普通文件夹或还没提交过的仓库（初始化 / 做第一次提交）；新建空项目。
 */

import { isSensitiveName } from './read-access.js';

/** repo：可以直接用；no_commit：是仓库但还没有提交；folder：普通文件夹。 */
export type FolderState = 'repo' | 'no_commit' | 'folder';

/** 第一次提交的说明。 */
export const FIRST_COMMIT_MESSAGE = 'PalDock：第一次提交';

/** 文件数超过这个就提醒「确认这是项目文件夹」，也不再往下数。 */
export const MANY_FILES = 5000;

/** 密钥文件：已有 .gitignore 时也要挡住（文件夹里真有这种文件、而 .gitignore 里没写的才补）。 */
const SECRET_IGNORE: { rule: string; match: (name: string) => boolean }[] = [
  { rule: '.env', match: (n) => n === '.env' },
  { rule: '.env.*', match: (n) => n.startsWith('.env.') },
];

/** 总是建议忽略的：密钥和本机杂项。 */
const BASE_IGNORE = [...SECRET_IGNORE.map((s) => s.rule), '*.log', '.DS_Store', 'Thumbs.db'];

/** 按文件夹第一层有什么，建议忽略依赖和构建产物。 */
const STACK_IGNORE: { match: (name: string) => boolean; ignore: string[] }[] = [
  { match: (n) => n === 'package.json', ignore: ['node_modules/', 'dist/'] },
  { match: (n) => n === 'pyproject.toml' || n === 'requirements.txt' || n.endsWith('.py'), ignore: ['__pycache__/', '.venv/'] },
  { match: (n) => n === 'Cargo.toml', ignore: ['target/'] },
  { match: (n) => n.endsWith('.csproj') || n.endsWith('.sln'), ignore: ['bin/', 'obj/'] },
  { match: (n) => n === 'pom.xml' || n === 'build.gradle' || n === 'build.gradle.kts', ignore: ['target/', 'build/', '.gradle/'] },
];

/**
 * 建议的忽略规则。existing 是已有 .gitignore 的内容（没有为 null）：已有时别的规则不动，
 * 只补文件夹第一层真有、而里面没写的密钥规则（.env 之类），免得第一次提交把密钥带进去。
 */
export function suggestedIgnore(topLevel: readonly string[], existing: string | null): string[] {
  if (existing !== null) {
    const written = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
    return SECRET_IGNORE.filter((s) => !written.has(s.rule) && topLevel.some(s.match)).map((s) => s.rule);
  }
  const extra = STACK_IGNORE.filter((s) => topLevel.some(s.match)).flatMap((s) => s.ignore);
  return [...new Set([...extra, ...BASE_IGNORE])];
}

/** 一条忽略规则挡不挡得住第一层的这个名字（只认整名、/整名、前缀*、*.后缀这几种简单写法）。 */
const ignores = (rule: string, name: string): boolean => {
  const r = rule.trim().replace(/^\//, '');
  if (r === name) return true;
  if (r.startsWith('*.') && !r.includes('/')) return name.endsWith(r.slice(1));
  return r.endsWith('*') && !r.includes('/') && name.startsWith(r.slice(0, -1));
};

/**
 * 第一层看起来像密钥、又没被忽略的文件（按敏感路径的文件名规则）：第一次提交会把它们带进去，要点名告诉你。
 * 只提醒，不替你忽略。rules 是建议的规则加已有 .gitignore 的行。
 */
export function secretsToCommit(topLevel: readonly string[], rules: readonly string[]): string[] {
  return topLevel.filter((name) => isSensitiveName(name) && !rules.some((r) => ignores(r, name)));
}

/** 数文件时跳过的目录（不进第一次提交的大头）：.git 和建议忽略里的目录。 */
export const isSkippedDir = (name: string, ignore: readonly string[]): boolean => name === '.git' || ignore.includes(`${name}/`);

export interface SetupInput {
  state: Exclude<FolderState, 'repo'>;
  ignore: readonly string[];
  /** 已经有 .gitignore（ignore 是补在它末尾的）。 */
  hasGitignore: boolean;
  /** 第一层看起来像密钥、会被提交进去的文件。 */
  secrets: readonly string[];
  /** 要提交的文件数（数到 MANY_FILES 为止）。 */
  fileCount: number;
  /** 你的 git 配了提交身份（user.name 和 user.email）。 */
  hasIdentity: boolean;
}

/** 确认前给你看的要做的事，一步一句（可以直接用的仓库不用问）。 */
export function setupSteps(input: SetupInput): string[] {
  const files =
    input.fileCount >= MANY_FILES
      ? `把超过 ${MANY_FILES} 个文件做第一次提交（文件很多，请确认这是项目文件夹，不是整个盘或主目录）`
      : input.fileCount === 0
        ? '做第一次提交（文件夹现在是空的）'
        : `把现有的 ${input.fileCount} 个文件做第一次提交`;
  return [
    ...(input.state === 'folder' ? ['在这个文件夹里初始化 git（建一个 .git 子文件夹，别的文件不动）'] : []),
    ...(input.ignore.length === 0 ? [] : input.hasGitignore ? [`在已有的 .gitignore 末尾补上（挡住密钥文件）：${input.ignore.join('、')}`] : [`新建 .gitignore，先不纳入：${input.ignore.join('、')}`]),
    `${files}，说明写「${FIRST_COMMIT_MESSAGE}」`,
    ...(input.secrets.length > 0 ? [`注意：这些看起来像密钥的文件会一起提交进去：${input.secrets.join('、')}。不想提交就先取消，把它们移走或写进 .gitignore 再来`] : []),
    ...(input.hasIdentity ? [] : ['你的 git 还没配置提交人（user.name / user.email），这次用「PalDock」署名；之后可以在 git 里改']),
  ];
}

/** 新建项目的名字：作为文件夹名，不能带路径符号和 Windows 不允许的字符；返回问题，没问题为 null。 */
export function projectNameProblem(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return '请给项目起个名字';
  if (trimmed.length > 80) return '名字太长了，80 个字以内';
  if (/[\\/:*?"<>|]/.test(trimmed) || /[\u0000-\u001f]/.test(trimmed)) return '名字里不能有 \\ / : * ? " < > | 这些符号';
  if (/^\.+$/.test(trimmed) || /[. ]$/.test(trimmed)) return '名字不能只有点，也不能以点或空格结尾';
  if (trimmed.startsWith('-') || trimmed.toLowerCase() === '.git') return '名字不能以「-」开头，也不能叫 .git，换一个';
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(trimmed)) return '这个名字在 Windows 上是保留的设备名，换一个';
  return null;
}
