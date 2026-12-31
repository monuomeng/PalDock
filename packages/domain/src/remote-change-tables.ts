/**
 * 远程变更（决定 85）认法用到的表：哪些程序是「包装」（后面跟的才是真正要运行的程序）、哪些程序的哪些子命令算远程变更。
 * 只放数据；怎么用见 remote-change.ts。
 */

export type RemoteChangeKind =
  | 'publish'
  | 'deploy'
  | 'remote_login'
  | 'remote_transfer'
  | 'cloud'
  | 'credentials'
  | 'upload'
  | 'forge_write'
  | 'send_message'
  | 'remote_database';

/** 包装或转交：跳过它（和它的选项）以后，后面的词才是要运行的程序。 */
export interface Pass {
  /** 会吃掉一个值的选项。 */
  values?: readonly string[];
  /** 值本身是一整条命令的选项（env -S "…"、su -c "…"）：把值当命令再认一遍。 */
  strings?: readonly string[];
  /** 先要有这个子命令才算转交（uv run、bundle exec；几个词的用空格隔开：uv tool run）；没有就把它当普通程序。 */
  subs?: readonly string[];
  /** 这个选项后面剩下的词就是命令（nix develop -c npm publish）。 */
  command?: readonly string[];
  /** 选项后面紧跟、要再跳过的一个词（timeout 的时长、nvm 的版本号、flock 的锁文件、direnv exec 的目录）。 */
  skip?: RegExp;
  /** cmd 风格的 /x 选项（start /b、runas /user:x）。 */
  slash?: boolean;
  /** 它自己也算一个程序：只用来多认后面的命令，不让「全是只读 git」这类判断因为跳过它而变松。 */
  counts?: boolean;
}

const SUDO_VALUES = ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U'];

const COMMON_PASSES: Record<string, Pass> = {
  // shell 里常见的包装
  sudo: { values: SUDO_VALUES },
  doas: { values: ['-u', '-C'] },
  env: { values: ['-u', '-C', '--unset', '--chdir'], strings: ['-S', '--split-string'] },
  command: {},
  builtin: {},
  exec: { values: ['-a'] },
  nohup: {},
  time: {},
  nice: { values: ['-n'] },
  ionice: { values: ['-c', '-n'] },
  timeout: { values: ['-s', '-k', '--signal', '--kill-after'], skip: /^\d/ },
  stdbuf: { values: ['-i', '-o', '-e'] },
  xargs: { values: ['-I', '-n', '-P', '-L', '-d', '-E', '-s', '-a'] },
  setsid: {},
  flock: { values: ['-w', '--timeout', '-E', '--conflict-exit-code'], strings: ['-c', '--command'], skip: /./ },
  watch: { values: ['-n', '--interval'] },
  parallel: { values: ['-j', '--jobs', '-S', '--sshlogin', '--delay', '--joblog'] },
  su: { values: ['-s', '--shell', '-g', '--group', '-G'], strings: ['-c', '--command'] },
  script: { values: ['-t', '-I', '-O', '-B', '-T'], strings: ['-c', '--command'] },
  strace: { values: ['-o', '-e', '-p', '-s', '-u', '-E', '-P'] },
  ltrace: { values: ['-o', '-e', '-p', '-s', '-u'] },
  caffeinate: { values: ['-t', '-w'] },
  unbuffer: {},
  chronic: {},
  winpty: {},
  busybox: {},
  sshpass: { values: ['-p', '-f', '-d', '-P'] },
  'ssh-agent': { values: ['-a', '-E', '-t', '-P'] },
  proxychains: { values: ['-f'] },
  proxychains4: { values: ['-f'] },
  torsocks: { values: ['-u', '-p', '-a', '-P', '--user', '--pass', '--address', '--port'] },
  'xvfb-run': { values: ['-e', '--error-file', '-f', '--auth-file', '-n', '--server-num', '-p', '--xauth-protocol', '-s', '--server-args', '-w', '--wait'], counts: true },
  // 开一个后台窗口去跑：整条命令多半写在一个引号里
  tmux: {
    subs: ['new-session', 'new', 'new-window', 'neww', 'split-window', 'splitw', 'respawn-pane', 'respawnp', 'respawn-window', 'respawnw', 'run-shell', 'run', 'send-keys', 'send'],
    values: ['-L', '-S', '-f', '-s', '-ds', '-n', '-c', '-t', '-x', '-y', '-F', '-e', '-l', '-p', '-N'],
    counts: true,
  },
  screen: { values: ['-S', '-dmS', '-DmS', '-dRS', '-t', '-c', '-h', '-s', '-T', '-e', '-p', '-Logfile'], skip: /^(?:stuff|screen|exec)$/, counts: true },
  nu: { values: ['--config', '--env-config', '--plugin-config'], strings: ['-c', '--commands', '-e', '--execute'], counts: true },
  toolbox: { subs: ['run'], values: ['-c', '--container', '-d', '--distro', '-r', '--release'] },
  // Windows
  start: { slash: true, skip: /^$/, values: ['/d', '/D', '/node', '/affinity', '/machine'] },
  call: {},
  runas: { slash: true },
  '&': {},
  '.': {},
  // 换个 Node / Python / Ruby 环境再运行
  corepack: {},
  'cross-env': {},
  'cross-env-shell': {},
  volta: { subs: ['run'], values: ['--node', '--npm', '--yarn', '--pnpm', '--bundled-npm'] },
  nvm: { subs: ['exec', 'run'], skip: /^(?:v?\d|node$|lts|iojs$|stable$|system$)/ },
  fnm: { subs: ['exec'], values: ['--using'] },
  mise: { subs: ['exec', 'x'], values: ['-C', '--cd', '-E', '--env', '-j', '--jobs'] },
  uv: { subs: ['run', 'tool run'], values: ['--with', '--python', '-p', '--project', '--directory', '--env-file', '--package', '--extra', '--group', '--index', '--from'] },
  poetry: { subs: ['run'], values: ['-C', '--directory', '-P', '--project'] },
  pipenv: { subs: ['run'] },
  pdm: { subs: ['run'], values: ['-p', '--project'] },
  hatch: { subs: ['run'], values: ['-e', '--env'] },
  rye: { subs: ['run'] },
  conda: { subs: ['run'], values: ['-n', '--name', '-p', '--prefix', '--cwd'] },
  mamba: { subs: ['run'], values: ['-n', '--name', '-p', '--prefix', '--cwd'] },
  micromamba: { subs: ['run'], values: ['-n', '--name', '-p', '--prefix', '--cwd'] },
  asdf: { subs: ['exec'] },
  direnv: { subs: ['exec'], skip: /./ },
  'nix-shell': { values: ['-p', '--packages', '-I', '--arg', '--argstr', '-A', '--attr'], strings: ['--run', '--command'] },
  nix: { subs: ['develop', 'shell'], values: ['-f', '--file', '-I'], command: ['-c', '--command'] },
  bundle: { subs: ['exec'], values: ['--gemfile'] },
  // 先注入环境变量或密钥再运行
  dotenv: { values: ['-e', '-c', '-v'] },
  // 旧版的第一个词是文件
  'env-cmd': { values: ['-f', '--file', '-r', '--rc-file', '-e', '--environments'], skip: /(?:^|[\\/])\.env|\.(?:env|json|js|cjs|mjs)$/, counts: true },
  dotenvx: { subs: ['run'], values: ['-f', '--env-file', '-e', '--env', '--convention'] },
  op: { subs: ['run'], values: ['--env-file'] },
  doppler: { subs: ['run'], values: ['-p', '--project', '-c', '--config'], strings: ['--command'] },
};
/** macOS 上用 Homebrew 装的 GNU 工具名字前面多一个 g，用法一样。 */
const GNU = ['env', 'nice', 'nohup', 'stdbuf', 'time', 'timeout', 'xargs'];
export const PASSES: Record<string, Pass> = { ...COMMON_PASSES, ...Object.fromEntries(GNU.map((name) => [`g${name}`, { ...COMMON_PASSES[name]!, counts: true }])) };

/** 进容器去跑一条命令的：docker run <镜像> 命令、docker compose exec <服务> 命令。 */
export const CONTAINERS = new Set(['docker', 'podman', 'nerdctl', 'docker-compose', 'podman-compose']);
/** 子命令前面带值的选项。 */
export const CONTAINER_GLOBAL_VALUES = [
  '--config', '-c', '--context', '-H', '--host', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey', '--connection', '--url', '--identity', '-n', '--namespace', '--address',
  '-f', '--file', '-p', '--project-name', '--project-directory', '--profile', '--env-file', '--parallel', '--ansi', '--progress',
];
/** run、exec 后面不带值的选项；不在这里也不在下一张表里的，带不带值两种读法都看。 */
export const CONTAINER_FLAGS = /^(?:-[ditTPq]+|-[evwupalhm][^\s-].*|--(?:rm|init|privileged|read-only|detach|interactive|tty|publish-all|quiet|quiet-pull|quiet-build|no-healthcheck|oom-kill-disable|sig-proxy|disable-content-trust|no-deps|no-TTY|no-tty|service-ports|use-aliases|build|remove-orphans|replace|latest|tls-verify|systemd))$/;
export const CONTAINER_VALUES = [
  '-a', '-c', '-e', '-h', '-l', '-m', '-p', '-u', '-v', '-w', '--add-host', '--annotation', '--attach', '--blkio-weight', '--cap-add', '--cap-drop', '--cgroup-parent', '--cgroupns', '--cidfile', '--cpu-period', '--cpu-quota', '--cpu-shares',
  '--cpus', '--cpuset-cpus', '--cpuset-mems', '--detach-keys', '--device', '--dns', '--dns-option', '--dns-search', '--domainname', '--env', '--env-file', '--expose', '--gpus', '--group-add', '--health-cmd', '--health-interval', '--health-retries',
  '--health-start-period', '--health-timeout', '--hostname', '--index', '--ip', '--ip6', '--ipc', '--isolation', '--label', '--label-file', '--link', '--log-driver', '--log-opt', '--mac-address', '--memory', '--memory-swap', '--mount', '--name',
  '--net', '--network', '--network-alias', '--oom-score-adj', '--pid', '--pids-limit', '--platform', '--publish', '--pull', '--restart', '--runtime', '--secret', '--security-opt', '--shm-size', '--stop-signal', '--stop-timeout', '--storage-opt',
  '--sysctl', '--tmpfs', '--ulimit', '--user', '--userns', '--uts', '--volume', '--volume-driver', '--volumes-from', '--workdir',
];

/** 包管理器不认识的子命令、run 后面的名字，都可能是项目装的程序（yarn vercel --prod、pnpm run wrangler deploy）：当程序再认一遍。 */
export const BIN_RUNNERS = new Set(['yarn', 'yarnpkg', 'pnpm', 'bun']);
/** pnpm recursive（multi、m）：和 -r 一样，在每个包里跑后面的子命令。 */
export const PNPM_RECURSIVE = /^(?:recursive|multi|m)$/;
/** yarn workspaces foreach 带值的选项。 */
export const YARN_FOREACH_VALUES = ['--include', '--exclude', '--from', '-j', '--jobs'];

/** 跑包里的程序：后面的第一个包名当程序（npx vercel、pnpm dlx vercel）。 */
export const RUNNERS = new Set(['npx', 'bunx', 'uvx', 'pnpx']);
export const RUNNER_SUBS: Record<string, readonly string[]> = { pnpm: ['dlx', 'exec'], yarn: ['dlx', 'exec'], npm: ['exec', 'x'], pipx: ['run'], bun: ['x'] };
export const RUNNER_OPTIONS: Pass = { values: ['-p', '--package', '--spec', '--with', '--from', '--python'], strings: ['-c', '--call'] };
/** 包名换成工具名。 */
export const PACKAGE_TOOLS: Record<string, string> = {
  'firebase-tools': 'firebase',
  'aws-cdk': 'cdk',
  'netlify-cli': 'netlify',
  '@changesets/cli': 'changeset',
  '@electron-forge/cli': 'electron-forge',
  '@vscode/vsce': 'vsce',
  'eas-cli': 'eas',
  'expo-cli': 'expo',
  '@aws-amplify/cli': 'amplify',
};

/** 段首可以跳过的 shell 关键字（if …; then npm publish; fi）。 */
export const KEYWORDS = new Set(['if', 'then', 'do', 'else', 'elif', 'while', 'until', '!', 'coproc']);

/** npm 的命令和别名（npm 按「命令和别名里唯一的前缀」认缩写：npm pu = npm publish）。 */
export const NPM_COMMANDS = [
  'access', 'adduser', 'audit', 'bugs', 'cache', 'ci', 'completion', 'config', 'dedupe', 'deprecate', 'diff', 'dist-tag', 'docs', 'doctor',
  'edit', 'exec', 'explain', 'explore', 'find-dupes', 'fund', 'get', 'help', 'help-search', 'hook', 'init', 'install', 'install-ci-test',
  'install-test', 'link', 'll', 'login', 'logout', 'ls', 'org', 'outdated', 'owner', 'pack', 'ping', 'pkg', 'prefix', 'profile', 'prune',
  'publish', 'query', 'rebuild', 'repo', 'restart', 'root', 'run-script', 'sbom', 'search', 'set', 'shrinkwrap', 'star', 'stars', 'start',
  'stop', 'team', 'test', 'token', 'trust', 'undeprecate', 'uninstall', 'unpublish', 'unstar', 'update', 'version', 'view', 'whoami',
];
export const NPM_ALIASES: Record<string, string> = {
  i: 'install', in: 'install', ins: 'install', inst: 'install', insta: 'install', instal: 'install', isnt: 'install', isnta: 'install',
  isntal: 'install', isntall: 'install', add: 'install', 'install-clean': 'ci', 'isntall-clean': 'ci', ic: 'ci', 'clean-install': 'ci',
  'clean-install-test': 'install-ci-test', cit: 'install-ci-test', sit: 'install-ci-test', it: 'install-test', un: 'uninstall',
  unlink: 'uninstall', remove: 'uninstall', rm: 'uninstall', r: 'uninstall', t: 'test', tst: 'test', up: 'update', upgrade: 'update',
  udpate: 'update', c: 'config', ln: 'link', list: 'ls', la: 'll', s: 'search', se: 'search', find: 'search', x: 'exec', v: 'view',
  info: 'view', show: 'view', view: 'view', issues: 'bugs', author: 'owner', 'dist-tags': 'dist-tag', home: 'docs', run: 'run-script',
  rum: 'run-script', urn: 'run-script', innit: 'init', create: 'init', verison: 'version', why: 'explain', rb: 'rebuild', ddp: 'dedupe',
  hlep: 'help', 'add-user': 'adduser',
};
export const NPM_PUBLISH = new Set(['publish', 'unpublish', 'deprecate', 'undeprecate', 'dist-tag', 'dist-tags', 'owner', 'author', 'access', 'team', 'org', 'hook', 'star', 'unstar', 'trust']);
export const NPM_CREDENTIALS = new Set(['login', 'logout', 'adduser', 'add-user', 'token', 'profile']);
export const NPM_VALUE_OPTIONS = ['--registry', '--tag', '--otp', '--access', '-w', '--workspace', '--prefix', '-C', '--dir', '--filter', '-F', '--userconfig', '--cache', '--scope', '--cwd', '--loglevel'];

/** 只在本机、不碰远端的子命令（各个工具通用）。 */
export const HELP = new Set(['help', '--help', '-h', 'version', '--version', '-v', '-V']);
/** 第一版就有的部署工具（vercel、netlify、firebase…）共用的本机子命令；以「:」结尾的按前缀比（firebase emulators:start）。 */
const DEPLOY_LOCAL = ['dev', 'build', 'preview', 'about', 'serve', 'emulators:'];

/**
 * 按子命令认的工具：subs 是从第一个位置参数开始的子命令路径（「registry login」）；没有 subs 的整个命令行都算，除了 HELP、
 * local。部署工具的 login / logout 归到改凭据。
 */
export interface ToolRule {
  kind: RemoteChangeKind;
  subs?: readonly string[];
  local?: readonly string[];
}
const all = (kind: RemoteChangeKind, local: readonly string[] = []): ToolRule => ({ kind, local });
const subs = (kind: RemoteChangeKind, ...list: string[]): ToolRule => ({ kind, subs: list });
/** 部署工具：login / logout 是改凭据，其余除了 local 都算部署。 */
const deploy = (...local: string[]): ToolRule[] => [subs('credentials', 'login', 'logout'), all('deploy', local)];
const hosting = deploy(...DEPLOY_LOCAL);

export const TOOL_RULES: Record<string, readonly ToolRule[]> = {
  // 发布包、镜像、扩展
  cargo: [subs('publish', 'publish', 'yank', 'owner'), subs('credentials', 'login', 'logout')],
  twine: [subs('publish', 'upload', 'register')],
  uv: [subs('publish', 'publish')],
  hatch: [subs('publish', 'publish')],
  flit: [subs('publish', 'publish')],
  pdm: [subs('publish', 'publish')],
  gem: [subs('publish', 'push', 'yank', 'owner'), subs('credentials', 'signin', 'signout')],
  vsce: [subs('publish', 'publish', 'unpublish', 'delete-publisher', 'create-publisher'), subs('credentials', 'login', 'logout')],
  ovsx: [subs('publish', 'publish', 'unpublish', 'delete-publisher', 'create-publisher'), subs('credentials', 'login', 'logout')],
  'huggingface-cli': [subs('publish', 'upload', 'repo', 'delete'), subs('credentials', 'login', 'logout')],
  hf: [subs('publish', 'upload', 'repo', 'delete'), subs('credentials', 'login', 'logout')],
  pod: [subs('publish', 'trunk push', 'trunk delete', 'trunk deprecate', 'trunk add-owner', 'trunk remove-owner'), subs('credentials', 'trunk register')],
  flutter: [subs('publish', 'pub publish', 'pub uploader')],
  dart: [subs('publish', 'pub publish', 'pub uploader')],
  mix: [subs('publish', 'hex.publish', 'hex.owner', 'hex.retire'), subs('credentials', 'hex.user')],
  deno: [subs('publish', 'publish'), subs('deploy', 'deploy')],
  jsr: [subs('publish', 'publish')],
  // lerna version 默认会打标签并推上去；nx release 会改版本、打标签、发布
  lerna: [subs('publish', 'publish', 'version')],
  nx: [subs('publish', 'release')],
  rush: [subs('publish', 'publish')],
  changeset: [subs('publish', 'publish')],
  'semantic-release': [all('publish')],
  'release-it': [all('publish')],
  np: [all('publish')],
  'gh-pages': [all('publish')],
  goreleaser: [all('publish', ['check', 'build', 'init', 'healthcheck', 'jsonschema', 'completion', 'man', 'verify-license'])],
  'electron-forge': [subs('publish', 'publish')],
  skopeo: [subs('publish', 'copy', 'sync', 'delete'), subs('credentials', 'login', 'logout')],
  crane: [subs('publish', 'push', 'copy', 'cp', 'delete', 'tag', 'mutate', 'append', 'rebase', 'flatten', 'edit', 'index'), subs('credentials', 'auth')],
  oras: [subs('publish', 'push', 'attach', 'tag', 'copy', 'cp', 'manifest push', 'manifest delete', 'blob push', 'blob delete'), subs('credentials', 'login', 'logout')],
  buildah: [subs('publish', 'push', 'manifest push'), subs('credentials', 'login', 'logout')],
  expo: [subs('publish', 'publish', 'publish:set', 'publish:rollback', 'upload:android', 'upload:ios'), subs('credentials', 'login', 'logout', 'register')],
  // 部署：整个命令行都算，除了只在本机的（eas build、skaffold build 会上传或推镜像，算）
  vercel: hosting,
  now: hosting,
  netlify: hosting,
  firebase: hosting,
  wrangler: hosting,
  fly: hosting,
  flyctl: hosting,
  heroku: hosting,
  serverless: deploy(...DEPLOY_LOCAL, 'offline'),
  sls: deploy(...DEPLOY_LOCAL, 'offline'),
  railway: hosting,
  surge: hosting,
  sam: hosting,
  eb: hosting,
  pulumi: hosting,
  deployctl: deploy(),
  helmfile: deploy('build', 'template', 'lint', 'diff', 'list', 'status', 'repos', 'deps', 'fetch', 'write-values', 'show-dag'),
  argocd: deploy('completion'),
  flux: deploy('build', 'completion', 'check', 'get', 'logs', 'events', 'stats', 'tree', 'diff', 'export', 'envsubst'),
  skaffold: deploy('diagnose', 'fix', 'init', 'render', 'schema', 'survey', 'completion', 'config'),
  eas: deploy('whoami', 'diagnostics', 'config'),
  fastlane: deploy('init', 'env', 'actions', 'action', 'lanes', 'list', 'docs', 'new_action'),
  amplify: deploy('status', 'mock', 'add', 'update', 'remove', 'codegen'),
  sst: deploy('diff', 'telemetry'),
  azd: deploy('init', 'config', 'template', 'show', 'completion'),
  kamal: deploy('init', 'docs'),
  nomad: deploy('fmt', 'agent'),
  helm: [subs('deploy', 'install', 'upgrade', 'uninstall', 'delete', 'rollback', 'push', 'test'), subs('credentials', 'registry login', 'registry logout')],
  cdk: [subs('deploy', 'deploy', 'destroy', 'bootstrap', 'import', 'watch', 'rollback', 'migrate', 'gc')],
  cdktf: [subs('deploy', 'deploy', 'destroy', 'apply')],
  supabase: [
    subs('deploy', 'db push', 'functions deploy', 'functions delete', 'secrets set', 'secrets unset', 'projects create', 'projects delete', 'storage cp', 'storage mv', 'storage rm', 'link', 'branches create', 'branches delete', 'migration repair', 'config push'),
    subs('credentials', 'login', 'logout'),
  ],
  func: [subs('deploy', 'azure')],
  packer: [subs('deploy', 'build')],
  vagrant: [subs('remote_login', 'ssh'), subs('deploy', 'push'), subs('publish', 'cloud publish', 'box upload'), subs('credentials', 'login', 'cloud auth')],
  // 远程登录
  tsh: [all('remote_login')],
  // 存储、云
  s3cmd: [all('cloud')],
  b2: [all('cloud')],
  // 密钥管理（op run、doppler run 是转交，见 PASSES）
  vault: [all('credentials')],
  op: [all('credentials')],
  bw: [all('credentials')],
  doppler: [all('credentials')],
  // 发邮件
  'send-mailmessage': [all('send_message')],
  sendmail: [all('send_message')],
  swaks: [all('send_message')],
};

export const CLOUD_TOOLS = new Set(['aws', 'awscli', 'gcloud', 'gsutil', 'bq', 'az', 'azcopy', 'kubectl', 'oc', 'doctl', 'eksctl', 'ibmcloud', 'aliyun', 'tccli', 'hcloud', 'oci', 'scw', 'linode-cli', 'vultr-cli']);
export const REMOTE_LOGIN = new Set([
  'ssh', 'slogin', 'autossh', 'plink', 'putty', 'kitty', 'telnet', 'mosh', 'rsh', 'rlogin', 'winrs', 'psexec', 'psexec64', 'paexec',
  'enter-pssession', 'etsn', 'new-pssession', 'nsn', 'ansible', 'ansible-playbook', 'ansible-pull', 'ssh-copy-id',
]);
export const REMOTE_TRANSFER = new Set(['scp', 'sftp', 'ftp', 'tftp', 'lftp', 'rclone', 'pscp', 'psftp', 'smbclient']);
/** 直接连网络端口的工具：带了主机（或端口）就算往外发。 */
export const SOCKET_TOOLS = new Set(['nc', 'ncat', 'netcat']);
export const SOCKET_VALUES = ['-p', '-s', '-w', '-i', '-e', '-c', '-x', '-X', '-q', '-g', '-G', '-O', '-T', '-V'];
/**
 * 数据库客户端（决定 85，Willem 2026-12-14 12:14Z「连非本机的也问你」）：host 是写主机的选项（-h 可以粘连：-hdb.example.com），
 * values 是别的带值选项（跳过它们的值，免得把值当成连接串）。连接串和命令前的赋值见 DB_URL、DB_ENV。
 * connection 是值可以是连接串的选项（psql 族的 -d / --dbname），值里的连接串和变量看。
 * positional：位置参数可以是连接串或地址（psql、pg_dump、pg_dumpall、mongosh / mongo），位置参数里的连接串和变量才看；
 * 别的客户端位置参数是库名、键、命令、文件（pg_restore 的位置参数是备份文件），只看主机选项、连接串选项和赋值。
 */
export const DB_CLIENTS: Record<string, { host: readonly string[]; values: readonly string[]; connection?: readonly string[]; positional?: true }> = {
  psql: { positional: true, connection: ['-d', '--dbname'], host: ['-h', '--host'], values: ['-U', '--username', '-p', '--port', '-c', '--command', '-f', '--file', '-o', '--output', '-v', '--set', '--variable', '-P', '--pset'] },
  pg_dump: { positional: true, connection: ['-d', '--dbname'], host: ['-h', '--host'], values: ['-U', '--username', '-p', '--port', '-f', '--file', '-F', '--format', '-n', '--schema', '-t', '--table', '-j', '--jobs'] },
  pg_dumpall: { positional: true, connection: ['-d', '--dbname'], host: ['-h', '--host'], values: ['-U', '--username', '-p', '--port', '-f', '--file', '-l', '--database'] },
  pg_restore: { connection: ['-d', '--dbname'], host: ['-h', '--host'], values: ['-U', '--username', '-p', '--port', '-f', '--file', '-F', '--format', '-n', '--schema', '-t', '--table', '-j', '--jobs'] },
  mysql: { host: ['-h', '--host'], values: ['-u', '--user', '-P', '--port', '-e', '--execute', '-D', '--database', '-S', '--socket'] },
  mariadb: { host: ['-h', '--host'], values: ['-u', '--user', '-P', '--port', '-e', '--execute', '-D', '--database', '-S', '--socket'] },
  mysqldump: { host: ['-h', '--host'], values: ['-u', '--user', '-P', '--port', '-r', '--result-file', '-S', '--socket'] },
  mysqladmin: { host: ['-h', '--host'], values: ['-u', '--user', '-P', '--port', '-S', '--socket'] },
  mongosh: { positional: true, host: ['--host', '--uri'], values: ['-u', '--username', '-p', '--password', '--port', '--eval', '-f', '--file', '--authenticationDatabase'] },
  mongo: { positional: true, host: ['--host', '--uri'], values: ['-u', '--username', '-p', '--password', '--port', '--eval', '--authenticationDatabase'] },
  mongodump: { host: ['-h', '--host', '--uri'], values: ['-u', '--username', '-p', '--password', '--port', '-d', '--db', '-c', '--collection', '-o', '--out', '--authenticationDatabase'] },
  mongorestore: { host: ['-h', '--host', '--uri'], values: ['-u', '--username', '-p', '--password', '--port', '-d', '--db', '-c', '--collection', '--authenticationDatabase', '--dir'] },
  'redis-cli': { host: ['-h', '-u'], values: ['-p', '-a', '-n', '--user', '--pass', '-s', '-r', '-i'] },
  sqlcmd: { host: ['-S'], values: ['-U', '-P', '-d', '-Q', '-q', '-i', '-o', '-v'] },
};
/** 数据库连接串（在客户端的参数里、prisma 的 --url、命令前的赋值里）。 */
export const DB_URL = /^(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|sqlserver):\/\//i;
/** 命令前写库地址的赋值（PGHOST=db.example.com psql、DATABASE_URL=… prisma …）。 */
export const DB_ENV = /^(PGHOST|PGHOSTADDR|MYSQL_HOST|MYSQL_TCP_HOST|DATABASE_URL|DB_URL|DB_HOST|REDIS_URL|REDIS_HOST|MONGODB_URI|MONGO_URL|MONGO_URI|SQLCMDSERVER)=(.*)$/s;

/** Invoke-Command 带值的参数（其余位置参数是机器名：Invoke-Command server01 { … }）。 */
export const INVOKE_COMMAND_VALUES = ['-scriptblock', '-filepath', '-argumentlist', '-inputobject', '-credential', '-port', '-authentication', '-configurationname', '-applicationname', '-jobname', '-throttlelimit', '-sessionoption'];
/** 带收件人就算发邮件的。 */
export const MAIL_TOOLS = new Set(['mail', 'mailx', 'mutt', 'msmtp', 'neomutt']);
export const MAIL_VALUES = ['-s', '-c', '-b', '-a', '-r', '-S', '-q', '-u', '-F', '-e', '-C', '--account', '-f', '--file'];

/** gh / glab 只读的动作和只在本机的命令。 */
export const FORGE_READ = new Set(['list', 'ls', 'view', 'status', 'diff', 'checks', 'download', 'watch', 'browse', 'clone', 'search', 'checkout']);
export const FORGE_LOCAL = new Set(['help', '--help', '-h', 'version', '--version', 'completion', 'config', 'alias', 'extension', 'search', 'browse', 'status']);
export const FORGE_VALUE_OPTIONS = ['-R', '--repo', '--hostname', '-H', '--header', '-X', '--method', '-f', '-F', '--field', '--raw-field', '--input', '-q', '--jq', '-t', '--template'];

/** curl 会吃一个值的短选项；T、F、d 是上传，X 是方法。 */
export const CURL_VALUE_SHORTS = new Set('AbcCdDeEFHKmoPQrtTuUwxXYyz'.split(''));
/** PowerShell 里 curl 是 Invoke-WebRequest 的别名：这些参数名（可缩写）不当 curl 的连写短选项。 */
export const WEB_REQUEST_PARAMS = [
  'uri', 'method', 'body', 'headers', 'infile', 'outfile', 'contenttype', 'usebasicparsing', 'timeoutsec', 'credential', 'useragent',
  'websession', 'sessionvariable', 'maximumredirection', 'proxy', 'proxycredential', 'form', 'resume', 'skipcertificatecheck', 'passthru',
  'authentication', 'token', 'transferencoding', 'disablekeepalive', 'custommethod', 'certificate', 'certificatethumbprint',
];
