/**
 * 项目外只读访问的分层（2026-11-26 已定，0.3.7）。纯函数，不碰文件系统。
 * - 助手这一轮自己生成的文件：自动放行（调用方按文件创建时间判断）；
 * - 敏感路径：只能由你批（协调助手不能批）；
 * - 其余项目外只读：交协调助手判断，它批不了、不确定或超时就回到你这里。
 * 写入、shell 类的权限扩展不走这里，一律由你批。
 */

/** 统一成小写、正斜杠、不带末尾斜杠，便于比较（Windows 路径不分大小写）。 */
const norm = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** 家目录下的敏感位置（凭据、密钥、浏览器配置、执行器自己的配置）。 */
const SENSITIVE_UNDER_HOME = [
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.kube',
  '.docker',
  '.password-store',
  '.config/gh',
  '.config/gcloud',
  '.config/git/credentials',
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
  '.codex',
  '.claude',
  'appdata/roaming/microsoft/credentials',
  'appdata/roaming/microsoft/protect',
  'appdata/roaming/microsoft/vault',
  'appdata/local/microsoft/credentials',
  'appdata/local/microsoft/vault',
  'appdata/local/google/chrome/user data',
  'appdata/local/microsoft/edge/user data',
  'appdata/local/bravesoftware/brave-browser/user data',
  'appdata/roaming/mozilla/firefox/profiles',
  'library/keychains',
  'library/application support/google/chrome',
  '.mozilla/firefox',
  '.config/google-chrome',
];

/** 不论在哪都算敏感：仓库的 .git/config（远端地址可能带令牌）、.git/credentials（credential.helper store --file 常用的位置）、.git-credentials、.netrc。 */
// 第四轮探测（监督线程 12:05Z）：.git 下任何一层的 config、config.worktree、credentials、FETCH_HEAD（子模块、工作树的配置，FETCH_HEAD 带远端地址）；
// 路径里有一段是 .aws、.ssh、.gnupg、.kube、.azure 的，不看是不是在家目录下（项目里的 .ssh/config 也算）；.docker 只认 .docker/config.json（项目里常有 .docker/ 放 Dockerfile）
const SENSITIVE_ANYWHERE =
  /(?:^|\/)\.git\/(?:.*\/)?(?:config|config\.worktree|credentials|fetch_head)$|(?:^|\/)(?:\.git-credentials|[._]netrc)$|(?:^|\/)\.(?:aws|ssh|gnupg|kube|azure)\/|(?:^|\/)\.docker\/config\.json$/;

/** .env.example 这类样例里没有真值，不算（按真实路径另判一次，链到 .env 的照旧算）。 */
const SENSITIVE_NAME = /^(\.env(?!\.(?:example|sample|template|dist)$)(\..*)?|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|key|p12|pfx|kdbx|keychain))$/;
/**
 * 第四轮探测：包管理器、数据库、容器的凭据文件，Java 密钥库，名字是 credentials、secrets、secret 的数据文件
 * （没有扩展名，或是 json、yml、toml、ini、env 这类配置格式；源码 credentials.ts 不算）。不分大小写。
 */
const SENSITIVE_FILE =
  /^(?:\.npmrc|\.yarnrc(?:\.yml)?|\.pypirc|\.pgpass|\.htpasswd|\.dockercfg|(?:credentials|secrets?)(?:\.(?:json|ya?ml|toml|ini|txt|xml|properties|env|cfg|conf|csv))?|.*\.(?:jks|keystore))$/i;
/** 文件名看起来像密钥（.env*、*.pem、*.key、私钥文件、.npmrc、secrets.json……），不看位置。 */
export const isSensitiveName = (name: string): boolean => SENSITIVE_NAME.test(name) || SENSITIVE_FILE.test(name);

/**
 * 敏感路径：家目录下的凭据 / 密钥 / 浏览器配置 / ~/.codex、~/.claude，任何位置的 .env*、*.pem、*.key、私钥文件，
 * 以及 extraRoots（PalDock 自己的数据目录之类）。
 */
export function isSensitivePath(path: string, home: string, extraRoots: readonly string[] = []): boolean {
  const p = norm(path);
  const name = p.slice(p.lastIndexOf('/') + 1);
  if (isSensitiveName(name)) return true;
  // 任何位置的 git 凭据：仓库配置里的远端地址可能带令牌（2026-11-30 Willem 定）
  if (SENSITIVE_ANYWHERE.test(p)) return true;
  const h = norm(home);
  const roots = [...SENSITIVE_UNDER_HOME.map((s) => `${h}/${s}`), ...extraRoots.map(norm)];
  return roots.some((root) => p === root || p.startsWith(`${root}/`));
}

/** 一次项目外只读请求怎么处理。 */
export type ReadRoute = 'inside' | 'own_output' | 'sensitive' | 'coordinator' | 'user';

/**
 * 分层：有敏感路径（项目里的也算）→ sensitive（只能你批）；都在项目里 → inside；都是这一轮生成的 → own_output（自动放行）；
 * 协调助手能判断（发起读取的不是协调助手自己、项目有主会话）→ coordinator；其余 → user。
 */
export function routeRead(input: {
  paths: readonly string[];
  inside: (path: string) => boolean;
  sensitive: (path: string) => boolean;
  createdThisRun: (path: string) => boolean;
  coordinatorAvailable: boolean;
}): ReadRoute {
  // 项目里的凭据也只能你批（2026-12-31 Willem 决定 3）
  if (input.paths.some(input.sensitive)) return 'sensitive';
  const outside = input.paths.filter((p) => !input.inside(p));
  if (input.paths.length > 0 && outside.length === 0) return 'inside';
  if (input.paths.length === 0) return 'user';
  if (outside.every(input.createdThisRun)) return 'own_output';
  return input.coordinatorAvailable ? 'coordinator' : 'user';
}

/**
 * 你在对话里的一句话是不是明确的决定（0.3.8 宿主兜底；判断主要靠协调助手读懂整句）：
 * 提问（问号结尾，或以为什么 / 怎么 / 是不是 / 能不能 / 要不要 开头）或带否定、拖延（还没 / 没说 / 不是说 / 先别 / 先不 / 等等 / 等一下 / 再说）的，
 * 不算同意。返回不算的原因；算同意时返回 undefined。只用来挡「允许」，拒绝不经这里。
 */
/** 明确、无条件的确认（去掉标点和空白、转小写后整条完全匹配）；带具体选择的回复不算（0.3.10）。 */
const PLAIN_CONFIRMATIONS = new Set(['可以', '确认', '确认提交', '提交', '好', '好的', '行', '按刚才的选择提交', 'ok', 'yes']);

/** 整条回复是不是明确的无条件确认：选择性提交只在这种回复下执行冻结的选择；「可以，提交第二块」这类只能用来改问题。 */
export function isPlainConfirmation(text: string): boolean {
  return PLAIN_CONFIRMATIONS.has(text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, ''));
}

export function notAConsent(text: string): string | undefined {
  const t = text.trim();
  if (/[?？]\s*$/.test(t) || /^(为什么|为啥|怎么|是不是|能不能|要不要|可不可以|会不会)/.test(t)) return '这句话是在提问';
  if (/还没|没说|没有说|不是说|先别|先不|等等|等一下|再说吧|别急/.test(t)) return '这句话带着否定或还没决定';
  return undefined;
}
