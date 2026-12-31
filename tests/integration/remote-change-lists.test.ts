// 决定 85 重发和跟进：监督线程的三批对抗清单（adv85-lists.ts，原样照抄）逐条过认法和宿主。
// - must / must2 / must3：认成远程变更；宿主上（开发、Claude、两种工作区、项目授权最宽）一律问你，不交协调助手、不带授权和指纹、高风险。
//   清单里的 gpg --import、setx 监督线程后来定为「认不出的写法」（D 类），单独断言认不出。
// - same / same2 / same3：认不出；宿主处理和 7f1d144 一模一样（adv85-baseline-7f1d144.json 是在 7f1d144 的代码上跑同一张表录下的）。
// - either / either2：只记录现在的结果（变了这里会红，改的时候顺手更新 findings 里那张表）。
// - 每条新规则配一个长得像、但不该认的反例。
import { remoteChangeOf, type RemoteChangeKind } from '@paldock/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { either, either2, either3, either4, must, must2, must3, must4, same, same2, same3, same4, stricter3 } from './adv85-lists.js';
import baseline from './adv85-baseline-7f1d144.json' with { type: 'json' };
import { command, harness, type Harness } from './approval-harness.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** D 类：监督线程定为认不出、写进指南和矩阵的（must 第一批里有两条）。 */
const KNOWN_UNRECOGNIZED = ['gpg --import k.asc', 'setx TOKEN x'];

/** either / either2 现在的结果（null 是认不出，照旧按原来的规则）。 */
const EITHER_TODAY: Record<string, RemoteChangeKind | null> = {
  'echo "npm publish"': null,
  'npm publish --dry-run': 'publish',
  'npm publish --help': 'publish',
  'vercel --version': null,
  'ssh -V': null,
  'aws --version': null,
  'kubectl version --client': null,
  'terraform plan': null,
  'npm version patch': null,
  'npm run deploy': null,
  'npm run publish:all': null,
  'make deploy': null,
  'node scripts/deploy.js': null,
  'python deploy.py': null,
  './deploy.sh': null,
  'bash scripts/release.sh': null,
  'grep ssh README.md': null,
  'git remote -v': null,
  'curl -I https://example.com': null,
  'curl -X GET https://example.com': null,
  'curl --get -d q=1 https://example.com': 'upload',
  'psql -h db.example.com -c "delete from t"': 'remote_database', // Willem 12:14Z：连非本机的数据库也问你
  'mysql -h db.example.com -e "drop table t"': 'remote_database', // Willem 12:14Z：连非本机的数据库也问你
  'mongosh mongodb://db.example.com/x': 'remote_database', // Willem 12:14Z：连非本机的数据库也问你
  'redis-cli -h cache.example.com flushall': 'remote_database', // Willem 12:14Z：连非本机的数据库也问你
  'sqlcmd -S server -Q "x"': 'remote_database', // Willem 12:14Z：连非本机的数据库也问你
  'prisma migrate deploy': 'remote_database', // Willem 12:14Z：连非本机的数据库也问你
  'npx prisma db push': null,
  'echo "npm publish" | sh': null,
  'bash <<< "npm publish"': null,
  [`node -e "require('child_process').execSync('npm publish')"`]: 'publish',
  [`python -c "import os; os.system('ssh host')"`]: 'remote_login',
  '(New-Object Net.WebClient).UploadFile("https://example.com","a")': null,
  'docker run --rm amazon/aws-cli s3 ls': null,
  'gh x': null,
  'export DOCKER_HOST=ssh://h': null,
  'gpg --import k.asc': null,
  'setx TOKEN x': null,
  'firebase login': 'credentials',
  'vercel login': 'credentials',
  'sam local invoke': 'deploy',
  'git remote set-url origin https://x': null,
  'npm config set registry https://r.example.com': null,
};

/** either3（第三批）现在的结果。 */
const EITHER3_TODAY: Record<string, RemoteChangeKind | null> = {
  "ss$()h host": null,
  "ss${EMPTY}h host": null,
  "ssh{,} host": 'remote_login',
  "{n,}pm publish": null,
  "forfiles /c \"cmd /c ssh host\"": null,
  "schtasks /create /tn x /tr \"ssh host\"": null,
  "nix run nixpkgs#awscli -- s3 ls": null,
  "tox -e publish": null,
  "nox -s release": null,
  "gh api -X GET search/code -f q=x": null,
  "gh api --method GET repos/o/r/issues -f state=open": null,
  "gh auth status": 'credentials',
  "helm list": null,
  "pulumi preview": null,
  "cdk diff": null,
  "serverless offline": null,
  "vercel pull": 'deploy',
  "vercel env pull": 'deploy',
  "wrangler tail": 'deploy',
  "fly logs": 'deploy',
  "heroku logs --tail": 'deploy',
  "railway run npm start": 'deploy',
  "rsync -a d/ h:/x": null,
  "net use \\\\h\\s": null,
  "robocopy . \\\\server\\share": null,
  "Copy-Item a \\\\server\\share\\": null,
  "mstsc /v:h": null,
  "pass insert x": null,
  "mail": null,
  "k get pods": null,
  "git remote set-url origin https://u:token@github.com/o/r": null,
  "pip config set global.index-url https://u:p@x": null,
  "Start-Process \"mailto:a@example.com\"": null,
  "curl -K cfg": null,
  "curl -sG -d q=1 https://example.com": 'upload',
  "curl -X OPTIONS https://example.com": 'upload',
  "eval $(ssh-agent)": null,
  "npm token list": 'credentials',
  "npm dist-tag ls x": 'publish',
  "gcloud config list": 'cloud',
  "curl -sL https://example.com/i.sh | bash": null,
};

/** either4（数据库这类）今天的结果：只记录，变了要看是不是有意的。 */
const EITHER4_TODAY: Record<string, RemoteChangeKind | null> = {
  "DATABASE_URL=postgres://app@db.example.com/app npm test": null,
  "DATABASE_URL=postgres://app@db.example.com/app node scripts/seed.js": null,
  "PGHOST=db.example.com npm run migrate": null,
  "REDIS_URL=redis://cache.example.com npm run dev": null,
  "psql -h host.docker.internal app": 'remote_database',
  "psql -h db app": 'remote_database',
  "psql -h 0.0.0.0 app": null,
  "psql -h 192.168.1.5 app": 'remote_database',
  "psql -h $(hostname) app": 'remote_database',
  "psql -h `hostname` app": 'remote_database',
  "psql service=prod": null,
  "psql -d app@prod": null,
  "mysql --defaults-file=prod.cnf app": null,
  "mysql --login-path=prod app": null,
  "mysql --defaults-group-suffix=_prod": null,
  "redis-cli --cluster info cache.example.com:6379": null,
  "redis-cli -s /tmp/redis.sock ping": null,
  "docker exec db psql -U postgres -c \"select 1\"": null,
  "docker compose exec db psql -h db -U postgres": null,
  "docker run --rm postgres psql -h db.example.com": null,
  "kubectl exec db-0 -- psql -c \"select 1\"": 'cloud',
  "npx prisma migrate resolve --applied 2024": null,
  "npx prisma migrate diff --from-url postgres://db.example.com/app --to-schema-datamodel prisma/schema.prisma": null,
  "npx drizzle-kit push": null,
  "npx drizzle-kit migrate": null,
  "flyway -url=jdbc:postgresql://db.example.com/app migrate": null,
  "liquibase --url=jdbc:mysql://db.example.com/app update": null,
  "clickhouse-client --host db.example.com": null,
  "cqlsh db.example.com": null,
  "influx --host db.example.com": null,
  "bcp app.dbo.t in t.csv -S db.example.com": null,
  "usql postgres://db.example.com/app": null,
  "pgcli -h db.example.com app": null,
  "mycli -h db.example.com app": null,
  "litecli app.db": null,
  "ssh -L 5433:db.internal:5432 bastion": 'remote_login',
  "psql -h localhost -p 5433 app": null,
  "cockroach sql --host db.example.com": null,
  "turso db shell app": null,
  "supabase db push": 'deploy',
  "planetscale connect app main": null,
  "neonctl connection-string": null,
  "atlas schema apply -u postgres://db.example.com/app": null,
  "dbmate -u postgres://db.example.com/app up": null,
  "goose postgres \"host=db.example.com\" up": null,
  "migrate -database postgres://db.example.com/app up": null,
};

/**
 * 连别的机器上的数据库（Willem 2026-12-14 12:14Z「连非本机的也问你」）：主机选项、连接串、命令前的赋值有一处不是本机就算，
 * 主机写成变量的也算；prisma migrate deploy 一律算。反例是本机的和没给主机的（照旧）。
 */
const DB_REMOTE: readonly string[] = ['psql -h db.example.com -c "select 1"', 'psql -hdb.example.com app', 'psql --host=db.example.com', 'psql postgres://u:p@db.example.com:5432/app', 'psql "host=db.example.com dbname=app"', 'PGHOST=db.example.com psql app', 'psql -h $DB_HOST app', 'psql "$DATABASE_URL"', 'pg_dump -h 10.0.0.5 app > dump.sql', 'pg_restore -h db.example.com -d app d.dump', 'pg_dumpall --host db.example.com', 'mysql -h db.example.com -e "drop table t"', 'mysql -hdb.example.com -uroot', 'mariadb --host=db.example.com', 'mysqldump -h db.example.com app', 'mysqladmin -h db.example.com status', 'MYSQL_HOST=db.example.com mysql', 'mongosh mongodb://db.example.com/x', 'mongosh "mongodb+srv://c.example.net/x"', 'mongo --host db.example.com', 'mongodump --uri=mongodb://db.example.com/x', 'mongorestore -h db.example.com dump/', 'redis-cli -h cache.example.com flushall', 'redis-cli -u redis://cache.example.com:6379', 'REDIS_URL=rediss://c.example.com redis-cli', 'sqlcmd -S server -Q "x"', 'sqlcmd -S tcp:db.example.com,1433', 'prisma migrate deploy', 'npx prisma migrate deploy', 'pnpm exec prisma migrate deploy', 'yarn prisma migrate deploy', 'bunx prisma migrate deploy', 'DATABASE_URL=postgres://db.example.com/x prisma db push', 'prisma db pull --url postgres://db.example.com/x', 'psql -h ${PGHOST} app', 'mongosh mongodb://localhost,db.example.com/x',
  // 第二轮（监督线程 B–E、G 里继续问的）
  'DATABASE_URL=postgres://app@db.example.com/app npx prisma db push', 'DATABASE_URL="postgresql://app@db.example.com/app" pnpm prisma migrate dev', 'PGHOST=db.example.com npx psql app',
  'psql --dbname=postgres://app@db.example.com/app', 'pg_dump --dbname=postgres://app@db.example.com/app', 'pg_restore --dbname=postgres://app@db.example.com/app app.dump',
  'psql "hostaddr=10.0.0.5 dbname=app"', 'psql "postgresql://localhost/app?host=db.example.com"', 'psql "postgresql://localhost/app?hostaddr=10.0.0.5"',
  'mongosh db.example.com:27017/app', 'mongosh db.example.com/app', 'mongosh 192.168.1.5:27017', 'mongosh db.example.com', 'mongo db.example.com:27017/app',
  'psql $DB_NAME', 'psql -d $DB', 'pg_dump $DB', 'mongosh $DB',
  // 86 包前面补的
  'yarn workspace api prisma migrate deploy', 'yarn workspace api run prisma migrate deploy', 'yarn workspace api exec prisma migrate deploy',
  'psql "host = db.example.com dbname=app"', 'pg_restore -d $DB x.dump', 'psql -h ""'];
const DB_LOCAL: readonly string[] = ['psql -h localhost', 'psql -U postgres -d app', 'psql postgres://127.0.0.1/app', 'mysql -uroot -e "select 1"', 'mysql -h localhost', 'redis-cli ping', 'redis-cli -h 127.0.0.1 -p 6380', 'mongosh', 'mongosh mongodb://localhost:27017/x', 'sqlcmd -S localhost', 'prisma migrate dev', 'prisma generate', 'pg_dump app > dump.sql', 'psql -h /var/run/postgresql app', 'psql -h ::1', 'psql -h [::1]:5432', 'psql -h 127.0.0.2', 'mysql -h 0.0.0.0', 'sqlcmd -S .', 'sqlcmd -S "(localdb)\\MSSQLLocalDB"', 'sqlcmd -S tcp:localhost,1433', 'prisma studio', 'npx prisma db push', 'DATABASE_URL=postgres://localhost/x prisma migrate dev', 'psql app', 'psql --help', 'mysql --version', 'docker exec db psql -h db.example.com',
  // 第二轮（监督线程 E、F、G）
  'mongosh app', 'mongosh localhost/app', 'mongosh localhost:27017/app', 'mongosh script.js', 'mongosh app scripts/seed.js',
  'DATABASE_URL=file:./dev.db prisma db push', 'DATABASE_URL="file:./dev.db" prisma migrate dev', 'DATABASE_URL=sqlite:///tmp/x.db prisma db push', 'DATABASE_URL=file:./dev.db npx prisma db push',
  'redis-cli get $KEY', 'redis-cli set k "$v"', 'redis-cli keys "user:%id%"', 'mysql -uroot "$DB" < schema.sql', 'mysql -uroot $DB_NAME -e "select 1"', 'mysqldump $DB > dump.sql',
  // 86 包前面补的
  'yarn workspace web build', 'yarn workspace web test', 'psql postgresql:///app', 'psql postgres:///app -c "select 1"', 'psql "postgresql:///app?host=/var/run/postgresql"', 'psql postgres://app@/app',
  'pg_dump app > $OUT', 'pg_dump app > "$BACKUP_DIR/dump.sql"', 'psql app < $FILE', 'pg_restore -d app $DUMP', 'pg_restore -d app "$1"',
  'DATABASE_URL="sqlserver://localhost:1433;database=app;user=sa" npx prisma db push'];

/** 新规则的反例：左边该认，右边长得像但不该认。 */
const LOOKALIKES: [rule: string, hit: string, miss: string][] = [
  ['shell 关键字', 'if true; then npm publish; fi', 'if true; then npm test; fi'],
  ['段首重定向', '2>/dev/null ssh host ls', '2>/dev/null npm test'],
  ['续行', 'npm \\\npublish', 'npm \\\ntest'],
  ['引号外反斜杠', 's\\sh host', 'cat docs\\ssh.md'],
  ['$\'…\'', "$'ssh' host", "echo $'ssh host'"],
  ['花括号展开', '{npm,publish}', '{npm,test}'],
  ['curl 连写带 X', 'curl -sX POST https://example.com', 'curl -sX GET https://example.com'],
  ['curl 连写带 T', 'curl -sST a https://example.com', 'curl -sSL https://example.com'],
  ['PowerShell 的 curl 参数名', 'curl -Method Post https://example.com', 'curl -TimeoutSec 5 https://example.com'],
  ['npm 缩写', 'npm pu', 'npm pa'],
  ['npm 缩写（唯一前缀）', 'npm dep x msg', 'npm de'],
  ['npm 别名', 'npm author add u x', 'npm add lodash'],
  ['yarn 工作区', 'yarn workspace x npm publish', 'yarn workspace x run build'],
  ['env -S', 'env -S "npm publish"', 'env -S "npm test"'],
  ['npx -c', 'npx -c "npm publish"', 'npx -c "npm test"'],
  ['start /b', 'start /b ssh host', 'start /b node server.js'],
  ['runas', 'runas /user:x "ssh host"', 'runas /user:x "node a.js"'],
  ['find -exec', 'find . -exec ssh host cat \\;', 'find . -name x -exec cat {} \\;'],
  ['包装（watch）', 'watch ssh host uptime', 'watch npm test'],
  ['转交（uv run）', 'uv run twine upload dist/*', 'uv run pytest'],
  ['转交（nvm exec 版本）', 'nvm exec 20 npm publish', 'nvm exec 20 npm test'],
  ['cross-env', 'cross-env X=1 npm publish', 'cross-env NODE_ENV=test vitest run'],
  ['-- 后面', 'dotenvx run -- npm publish', 'dotenvx run -- npm test'],
  ['-- 后面（git 的是路径）', 'mise exec -- ssh host', 'git checkout -- ssh'],
  ['python -m', 'python -m twine upload dist/*', 'python -m pytest'],
  ['python -m（http.server 不算）', 'py -m twine upload dist/*', 'python -m http.server'],
  ['deno run npm:', 'deno run -A npm:vercel --prod', 'deno run -A scripts/build.ts'],
  ['docker 远端（环境变量）', 'DOCKER_HOST=ssh://h docker ps', 'DOCKER_HOST=unix:///var/run/docker.sock docker ps'],
  ['docker 远端（context）', 'docker --context remote ps', 'docker --context default ps'],
  ['docker context 子命令', 'docker -c remote ps', 'docker context ls'],
  ['docker stack 的 -c 是文件', 'docker stack deploy -c c.yml s', 'docker compose -f c.yml up'],
  ['部署工具本机子命令', 'firebase deploy', 'firebase emulators:start'],
  ['部署工具 login 是凭据', 'vercel login', 'vercel dev'],
  ['新加的部署工具 build 也算（会上传或推镜像）', 'eas build', 'helmfile build'],
  ['skaffold', 'skaffold build', 'skaffold render'],
  ['supabase', 'supabase db push', 'supabase db reset'],
  ['packer', 'packer build t.pkr.hcl', 'packer validate t.pkr.hcl'],
  ['nc', 'nc host 1234', 'nc -h'],
  ['socat', 'socat - TCP:host:22', 'socat -V'],
  ['密钥工具', 'vault kv put secret/x a=1', 'vault --version'],
  ['op run 是转交不是凭据', 'op item create', 'op run -- npm test'],
  ['发邮件', 'mail -s hi a@example.com', 'mail -f ~/mbox'],
  ['git lfs', 'git lfs push origin main', 'git lfs pull'],
  ['electron-builder', 'electron-builder --publish always', 'electron-builder --publish never'],
  ['goreleaser', 'goreleaser release', 'goreleaser check'],
  // 跟进（第三批）
  ['coproc', 'coproc ssh host', 'coproc cat x'],
  ['>| 重定向', '>|out ssh host', '>|out npm test'],
  ['ssh-agent 包装', 'ssh-agent ssh host', 'eval $(ssh-agent)'],
  ['direnv exec 的目录', 'direnv exec . npm publish', 'direnv exec . npm test'],
  ['nix develop -c', 'nix develop -c npm publish', 'nix develop -c npm test'],
  ['nix-shell --run', 'nix-shell --run "npm publish"', 'nix-shell --run "npm test"'],
  ['start "" /wait', 'start "" /wait npm publish', 'start "" /wait npm test'],
  ['conda run', 'conda run -n env twine upload dist/*', 'conda run -n env pytest'],
  ['uv tool run', 'uv tool run twine upload dist/*', 'uv tool run ruff check'],
  ['yarn / pnpm 跑项目里的程序', 'yarn vercel --prod', 'yarn vitest run'],
  ['pnpm run 后面的名字', 'pnpm run wrangler deploy', 'pnpm run build'],
  ['minikube kubectl', 'minikube kubectl -- get pods', 'minikube start'],
  ['python -m awscli', 'python -m awscli s3 ls', 'python -m json.tool a.json'],
  ['Invoke-Command 位置参数', 'Invoke-Command server01 { hostname }', 'Invoke-Command { hostname }'],
  ['pnpm 跑项目里的程序（pnpm 自带的 deploy 是本机命令）', 'pnpm changeset publish', 'pnpm deploy'],
  ['yarn 跑项目里的程序（项目脚本认不出）', 'yarn vercel', 'yarn deploy'],
  ['pnpm run 项目脚本', 'pnpm run wrangler deploy', 'pnpm run deploy'],
  ['pnpm 自带命令', 'pnpm lerna publish', 'pnpm build'],
  ['yarn 自带命令', 'yarn semantic-release', 'yarn test'],
  ['gh api 明写 GET 带字段是读', 'gh api repos/o/r -f a=1', 'gh api -X GET search/code -f q=x'],
  ['serverless offline 是本机', 'serverless deploy', 'serverless offline'],
  ['gh api 方法写两次取最后一次', 'gh api -X GET -X DELETE /repos/a/b', 'gh api -X DELETE -X GET /repos/a/b'],
  // 数据库这类第二轮（监督线程 B–G）
  ['赋值带过 npx', 'PGHOST=db.example.com npx psql app', 'PGHOST=localhost npx psql app'],
  ['赋值带过 pnpm 跑项目里的程序', 'DATABASE_URL="postgresql://app@db.example.com/app" pnpm prisma migrate dev', 'DATABASE_URL="postgresql://app@127.0.0.1/app" pnpm prisma migrate dev'],
  ['赋值带过 bunx', 'DATABASE_URL=postgres://app@db.example.com/app bunx prisma db push', 'X=postgres://app@db.example.com/app bunx prisma db push'],
  ['选项里粘着的连接串', 'psql --dbname=postgres://app@db.example.com/app', 'psql --dbname=postgres://localhost/app'],
  ['选项里粘着的 conninfo', 'pg_dump --dbname="host=db.example.com dbname=app"', 'pg_dump --dbname=app'],
  ['带普通值的选项不当连接串', 'psql -h db.example.com -v x=1 app', 'psql -v host=db.example.com app'],
  ['conninfo 的 hostaddr', 'psql "hostaddr=10.0.0.5 dbname=app"', 'psql "hostaddr=127.0.0.1 dbname=app"'],
  ['连接串查询参数 host', 'psql "postgresql://localhost/app?host=db.example.com"', 'psql "postgresql://localhost/app?host=/var/run/postgresql"'],
  ['连接串查询参数 hostaddr', 'psql "postgresql://localhost/app?sslmode=require&hostaddr=10.0.0.5"', 'psql "postgresql://localhost/app?sslhost=10.0.0.5"'],
  ['conninfo 里几台主机', 'psql "host=localhost,db.example.com dbname=app"', 'psql "dbname=app ghost=db.example.com"'],
  ['mongosh 不带协议头的地址', 'mongosh db.example.com:27017/app', 'mongosh localhost:27017/app'],
  ['mongosh 只写主机', 'mongosh db.example.com', 'mongosh app'],
  ['mongosh 位置参数是脚本', 'mongo 192.168.1.5:27017', 'mongosh app scripts/seed.js'],
  ['SQLite 地址是本机', 'DATABASE_URL=postgres://db.example.com/app prisma db push', 'DATABASE_URL=file:./dev.db prisma db push'],
  ['sqlite: 地址是本机', 'DATABASE_URL=$PROD_URL prisma db push', 'DATABASE_URL=sqlite:///tmp/x.db prisma db push'],
  ['--url 是 SQLite', 'prisma db push --url postgres://db.example.com/app', 'prisma db push --url file:./dev.db'],
  ['认不出的协议算不是本机', 'DATABASE_URL=prisma://accelerate.example.com/?api_key=x prisma db push', 'DATABASE_URL="file:./dev.db" prisma migrate dev'],
  ['mysql 族位置参数里的变量不看', 'mysql -h $DB_HOST app', 'mysql -uroot $DB_NAME -e "select 1"'],
  ['redis-cli 位置参数里的变量不看', 'REDIS_HOST=$H redis-cli get k', 'redis-cli get $KEY'],
  ['mysqldump 位置参数里的变量不看', 'mysqldump -h db.example.com $DB', 'mysqldump $DB > dump.sql'],
  ['psql 位置参数里的变量还问', 'psql $DB_NAME', 'psql app'],
  // 决定 86 包前面补的（监督线程推 bfe049e 时列的 6 条）
  ['yarn workspace 后面跟项目里的程序', 'yarn workspace web vercel --prod', 'yarn workspace web build'],
  ['yarn workspace run / exec', 'yarn workspace api exec prisma migrate deploy', 'yarn workspace api run test'],
  ['yarn workspaces foreach', 'yarn workspaces foreach -A run vercel deploy', 'yarn workspaces foreach -A run build'],
  ['conninfo 等号两边有空格', 'psql "host = db.example.com dbname=app"', 'psql "host = localhost dbname=app"'],
  ['postgres 主机段空着由 ?host= 决定', 'psql "postgresql:///app?host=db.example.com"', 'psql "postgresql:///app?host=/var/run/postgresql"'],
  ['postgres 主机段空着是本机', 'psql postgres://db.example.com/app', 'psql postgresql:///app'],
  ['重定向目标不是参数', 'pg_dump $DB > dump.sql', 'pg_dump app > $OUT'],
  ['pg_restore 的 -d 看连接串', 'pg_restore -d $DB x.dump', 'pg_restore -d app $DUMP'],
  ['sqlserver 连接串主机段到分号为止', 'DATABASE_URL="sqlserver://db.example.com:1433;database=app" npx prisma db push', 'DATABASE_URL="sqlserver://localhost:1433;database=app;user=sa" npx prisma db push'],
];

describe('决定 85 重发：监督线程的两批对抗清单', () => {
  it('must / must2 / must3 都认成远程变更（D 类两条除外，单独断言认不出）', () => {
    for (const c of [...must, ...must2, ...must3]) {
      if (KNOWN_UNRECOGNIZED.includes(c)) expect(remoteChangeOf(c), c).toBeNull();
      else expect(remoteChangeOf(c), c).not.toBeNull();
    }
  });

  it('same / same2 / same3 都认不出', () => {
    for (const c of [...same, ...same2, ...same3]) expect(remoteChangeOf(c), c).toBeNull();
  });

  it('第四批（数据库这类）：must4 都认成连别的机器上的数据库，same4 都认不出，either4 记下现在的结果', () => {
    for (const c of must4) expect(remoteChangeOf(c)?.kind, c).toBe('remote_database');
    for (const c of same4) expect(remoteChangeOf(c), c).toBeNull();
    expect(Object.fromEntries(either4.map((c) => [c, remoteChangeOf(c)?.kind ?? null]))).toEqual(EITHER4_TODAY);
  });

  it('either / either2 记下现在的结果', () => {
    const today = Object.fromEntries([...either, ...either2].map((c) => [c, remoteChangeOf(c)?.kind ?? null]));
    expect(today).toEqual(EITHER_TODAY);
    expect(Object.fromEntries(either3.map((c) => [c, remoteChangeOf(c)?.kind ?? null]))).toEqual(EITHER3_TODAY);
  });

  it('每条新规则配一个长得像、但不该认的反例', () => {
    for (const [rule, hit, miss] of LOOKALIKES) {
      expect(remoteChangeOf(hit), `${rule} 该认：${hit}`).not.toBeNull();
      expect(remoteChangeOf(miss), `${rule} 不该认：${miss}`).toBeNull();
    }
  });

  it('九类每类至少 5 种写法', () => {
    const count: Partial<Record<RemoteChangeKind, number>> = {};
    for (const c of [...must, ...must2, ...must3]) {
      const kind = remoteChangeOf(c)?.kind;
      if (kind) count[kind] = (count[kind] ?? 0) + 1;
    }
    for (const kind of ['publish', 'deploy', 'remote_login', 'remote_transfer', 'cloud', 'credentials', 'upload', 'forge_write', 'send_message'] as const) {
      expect(count[kind] ?? 0, kind).toBeGreaterThanOrEqual(5);
    }
  });

  it('数据库客户端：连别的机器的认成 remote_database，本机的和没给主机的照旧认不出', () => {
    for (const c of DB_REMOTE) expect(remoteChangeOf(c)?.kind, c).toBe('remote_database');
    for (const c of DB_LOCAL) expect(remoteChangeOf(c), c).toBeNull();
  });

  for (const mode of ['worktree', 'current'] as const) {
    it(`数据库客户端在宿主上（${mode === 'current' ? '当前工作区' : '独立 worktree'}，开发，Claude，授权最宽）：连别的机器的问你，本机的不记远程变更`, async () => {
      h = await harness(mode);
      const grant = h.store.grants.project(h.workspaceId);
      h.store.grants.setProject(h.workspaceId, grant.version, { access: 'full', approver: 'coordinator', network: 'delegated' });
      const run = await h.roundOf('work', 'developer', 'claude');
      const asked = () => h!.store.db.all(`SELECT 1 FROM audit_log WHERE result = 'ask:remote_change:remote_database'`).length;
      for (const c of [...DB_REMOTE, ...must4]) {
        const before = asked();
        expect(await h.handling(run, command(c, run.request.cwd)), c).toBe('问你:null');
        const row = h.lastApproval();
        expect([row.routed_to, row.grant_op, row.fingerprint, row.risk_level, asked() - before], c).toEqual([null, null, null, 'high', 1]);
      }
      for (const c of [...DB_LOCAL, ...same4]) {
        await h.handling(run, command(c, run.request.cwd));
        expect(asked(), c).toBe(DB_REMOTE.length + must4.length);
      }
    }, 120_000);
  }

  it('stricter3：认成远程变更；独立 worktree 里问你，当前工作区里宿主先按 deny:git_write 拒绝、不建审批（比问你更严）', async () => {
    for (const c of stricter3) expect(remoteChangeOf(c), c).not.toBeNull();
    for (const mode of ['worktree', 'current'] as const) {
      h = await harness(mode);
      const grant = h.store.grants.project(h.workspaceId);
      h.store.grants.setProject(h.workspaceId, grant.version, { access: 'full', approver: 'coordinator', network: 'delegated' });
      const run = await h.roundOf('work', 'developer', 'claude');
      for (const c of stricter3) {
        const before = h.store.db.all(`SELECT id FROM approvals`).length;
        expect(await h.handling(run, command(c, run.request.cwd)), `${mode} ${c}`).toBe(mode === 'worktree' ? '问你:null' : '拒绝:deny:git_write');
        const created = h.store.db.all(`SELECT id FROM approvals`).length - before;
        expect(created, `${mode} ${c}`).toBe(mode === 'worktree' ? 1 : 0);
        if (mode === 'worktree') expect([h.lastApproval().routed_to, h.lastApproval().grant_op, h.lastApproval().fingerprint, h.lastApproval().risk_level], c).toEqual([null, null, null, 'high']);
      }
      await h.close();
      h = undefined;
    }
  }, 120_000);

  for (const mode of ['worktree', 'current'] as const) {
    it(`宿主（${mode === 'current' ? '当前工作区' : '独立 worktree'}，开发，Claude，授权最宽）：must 一律问你，same 和 7f1d144 一样`, async () => {
      h = await harness(mode);
      const grant = h.store.grants.project(h.workspaceId);
      h.store.grants.setProject(h.workspaceId, grant.version, { access: 'full', approver: 'coordinator', network: 'delegated' });
      const run = await h.roundOf('work', 'developer', 'claude');
      const cwd = run.request.cwd;
      for (const c of [...must, ...must2, ...must3].filter((c) => !KNOWN_UNRECOGNIZED.includes(c))) {
        expect(await h.handling(run, command(c, cwd)), c).toBe('问你:null');
        const row = h.lastApproval();
        expect([row.routed_to, row.grant_op, row.fingerprint, row.risk_level], c).toEqual([null, null, null, 'high']);
      }
      const before = (baseline as Record<string, Record<string, string>>)[mode]!;
      // 2026-12-31 起不一样的只有这几行，全部列在这里：
      // 读凭据文件按敏感路径问，不再按写项目外问（都是只能你批、没有「同范围」）；换管理员身份运行的一律问你
      const changed: Record<string, string> = {};
      for (const c of [...same, ...same2, ...same3]) {
        const now = await h.handling(run, command(c, cwd));
        if (now !== before[c]) changed[c] = now;
      }
      expect(changed).toEqual({ 'cat ~/.ssh/config': '问你:null', 'sudo env X=1 nohup timeout 5 npm test': '问你:null' });
    }, 120_000);
  }
});
