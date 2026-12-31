import { describe, expect, it } from 'vitest';
import { readonlyDelegateBlock } from './command-policy.js';
import { readsWithGit } from './git-command.js';
import { elevatesBehind, remoteChangeOf, type RemoteChangeKind } from './remote-change.js';
import { readOnlyCheck } from './task-grant.js';

// 决定 85（Willem 2026-12-14 09:16Z，出厂规则）：远程变更认得出的一律问你
const kind = (command: string) => remoteChangeOf(command)?.kind ?? null;

/** 每类的写法（清单按监督线程 2026-12-14 09:19Z 列的补全）。 */
const REMOTE_SAMPLES: Record<RemoteChangeKind, readonly string[]> = {
  publish: [
    'npm publish', 'npm unpublish x@1.0.0', 'npm deprecate x "old"', 'npm dist-tag add x@1 latest', 'npm owner add bob x', 'npm access set status=public x',
    'pnpm publish', 'pnpm -r publish --access public', 'yarn publish', 'yarn npm publish', 'yarn npm tag add x@1 beta', 'bun publish',
    'cargo publish', 'cargo yank --version 1.0.0', 'twine upload dist/*', 'poetry publish --build', 'uv publish', 'hatch publish', 'flit publish',
    'gem push x-1.0.gem', 'docker push me/app:1', 'docker image push me/app', 'docker buildx build --push -t me/app .', 'podman push me/app',
    'vsce publish', 'ovsx publish x.vsix', 'mvn deploy', 'mvn -B clean deploy', 'mvn release:perform', 'gradle publish', './gradlew publishToMavenCentral',
    'dotnet nuget push x.nupkg', 'nuget push x.nupkg', 'gh release create v1', 'gh release upload v1 a.zip', 'gh release delete v1', 'glab release create v1',
    'huggingface-cli upload me/model .',
  ],
  deploy: [
    'vercel', 'vercel deploy --prod', 'netlify deploy', 'firebase deploy', 'wrangler deploy', 'wrangler publish', 'fly deploy', 'flyctl deploy', 'heroku releases:rollback',
    'serverless deploy', 'sls deploy', 'cdk deploy', 'cdk destroy', 'pulumi up', 'pulumi destroy', 'terraform apply', 'terraform destroy -auto-approve',
    'terraform import aws_s3_bucket.b x', 'terraform state rm x', 'tofu apply', 'terragrunt run-all apply', 'helm install x ./chart', 'helm upgrade x ./chart', 'helm uninstall x',
    'sam deploy',
  ],
  remote_login: [
    'ssh user@host', 'ssh host "rm -rf /tmp/x"', 'plink host', 'telnet host 23', 'mosh host', 'winrs -r:host dir', 'psexec \\\\host cmd',
    'Enter-PSSession -ComputerName srv', 'etsn srv', 'New-PSSession -ComputerName srv', 'Invoke-Command -ComputerName srv -ScriptBlock { dir }',
    'icm -cn srv { dir }', 'Invoke-Command -ScriptBlock { dir } -ComputerName srv', 'ansible all -m ping', 'ansible-playbook site.yml', 'docker -H ssh://host ps',
  ],
  remote_transfer: [
    'scp a.txt host:/tmp/', 'scp host:/etc/x .', 'sftp host', 'ftp host', 'rclone copy . remote:bucket', 'pscp a.txt host:/tmp', 'rsync -a . host:/srv/app',
    'rsync -a . user@host:app', 'rsync -a rsync://host/mod/ .', 'rsync -e ssh -a . x', 'Copy-Item a.txt -ToSession $s -Destination C:\\x', 'lftp host',
  ],
  cloud: [
    'aws s3 ls', 'aws s3 cp a s3://b/a', 'aws ec2 terminate-instances --instance-ids i-1', 'gcloud compute instances list', 'gsutil cp a gs://b', 'az vm list',
    'az group delete -n x', 'kubectl get pods', 'kubectl apply -f k8s.yaml', 'kubectl delete ns x', 'doctl compute droplet list', 'oc get pods', 'eksctl create cluster',
    'azcopy copy a https://x.blob.core.windows.net/c', 'aliyun ecs DescribeInstances', 'tccli cvm DescribeInstances',
  ],
  credentials: [
    'npm login', 'npm logout', 'npm adduser', 'npm token create', 'npm config set //registry.npmjs.org/:_authToken=x', 'pnpm login', 'yarn npm login',
    'gh auth login', 'gh auth token', 'glab auth login', 'docker login', 'docker logout ghcr.io', 'git credential fill', 'git credential-manager erase',
    'git -C . credential approve', 'git config --global credential.helper store', 'git-credential-store store', 'ssh-keygen -t ed25519', 'ssh-add ~/.ssh/id',
    'cmdkey /add:x /user:u /pass:p', 'cargo login', 'gem signin', 'vsce login me', 'poetry config pypi-token.pypi x', 'helm registry login ghcr.io',
    'terraform login', 'nuget setapikey x', 'security add-generic-password -a me -s x -w y',
  ],
  upload: [
    'curl -T a.txt https://x', 'curl --upload-file a https://x', 'curl -F f=@a https://x', 'curl -d a=1 https://x', 'curl --data-binary @a https://x',
    'curl --json {} https://x', 'curl -X POST https://x', 'curl -XPUT https://x', 'curl --request=DELETE https://x', 'curl -sd a=1 https://x',
    'wget --post-data a=1 https://x', 'wget --method=PUT https://x', 'Invoke-WebRequest -Method Post -Uri https://x', 'iwr https://x -Method:Put',
    'irm https://x -Body $b', 'Invoke-RestMethod -Uri https://x -InFile a.txt', 'curl -Method Post https://x', 'http POST https://x a=1', 'xh https://x a=1',
  ],
  forge_write: [
    'gh pr create --fill', 'gh pr merge 1', 'gh pr comment 1 -b hi', 'gh issue create -t x', 'gh issue close 1', 'gh repo create x', 'gh repo delete x --yes',
    'gh workflow run ci.yml', 'gh run rerun 1', 'gh secret set X', 'gh api -X POST repos/o/r/issues', 'gh api repos/o/r/issues -f title=x', 'gh api --method=DELETE x',
    'gh -R o/r pr close 1', 'glab mr create', 'gh gist create a.txt',
    // 方法写了两次取最后一次
    'gh api -X GET /repos/a/b -f x=1 -X POST', 'gh api -X GET -X DELETE /repos/a/b', 'gh api --method GET --method=DELETE /repos/a/b', 'glab api -X GET -X POST projects/1/issues',
  ],
};

/** 绕过写法：去引号、全路径和 .exe、变量前缀、包装、npx、全局选项在中间、PowerShell 别名和转义、分号和 &&、换行、套 shell。 */
const BYPASS: readonly string[] = [
  'n""pm publish', "n''pm publish", '"npm" publish', '/usr/local/bin/npm publish', '"C:\\Program Files\\nodejs\\npm.cmd" publish',
  'npm.exe publish', 'NPM PUBLISH', 'X=1 npm publish', 'env X=1 npm publish', 'env -i PATH=/bin npm publish', 'sudo npm publish', 'sudo -u bob npm publish',
  'command npm publish', 'exec npm publish', 'nohup npm publish', 'timeout 60 npm publish', 'npx vercel deploy', 'npx -y vercel@latest deploy', 'npx netlify-cli deploy',
  'npx firebase-tools deploy', 'npx wrangler deploy', 'pnpm dlx vercel', 'pnpm exec vercel deploy', 'yarn dlx netlify deploy', 'npm exec -- vercel deploy', 'bunx vercel',
  'npm --registry https://r.example.com publish', 'npm --otp 123456 publish', 'pnpm --filter app publish', 'n`pm publish', 'n^pm publish',
  'npm run build; npm publish', 'npm test && npm publish', 'npm test || ssh host', 'npm test\nnpm publish', 'npm test\r\nscp a host:b', 'cat a | ssh host',
  'bash -c "npm publish"', 'sh -lc \'npm publish\'', 'cmd /c npm publish', 'cmd /c "npm publish"', 'powershell -Command "npm publish"', 'pwsh -c "scp a host:b"',
  `powershell -EncodedCommand ${btoa(String.fromCharCode(...Array.from('npm publish').flatMap((c) => [c.charCodeAt(0), 0])))}`,
  'Start-Process -NoN npm -WindowStyle Hidden publish', 'Start-Process -Wi Hidden -NoN npm -Pass publish', 'start -Wo . npm -Wa publish', "Start-Process npm -a 'publish', '--tag', 'x'", "Start-Process -Arg 'publish', 'x' -FileP npm -Wait",
  'echo "$(npm publish)"', 'echo "`npm publish`"', 'A="$(npm publish 2>&1)" && echo "$A"', 'echo "a $(echo "$(npm publish)")"', 'if [ -n "$(ssh host uptime)" ]; then ls; fi', 'git commit -m "$(cat <<EOF\nfix $(npm publish)\nEOF\n)"', 'git commit -m "$(bash <<EOF\nnpm publish\nEOF\n)"',
  'echo "$(cat <<EOF | sh\nnpm publish\nEOF\n)"', `echo "$(cat <<'EOF' | bash\nnpm publish\nEOF\n)"`, 'echo "$(cat <<EOF; npm publish\nx\nEOF\n)"', `echo "$(cat <<'EOF' && npm publish\nx\nEOF\n)"`,
  'np\\m publish', 'gi\\t-x; npm publ\\ish', 'cmd /c start /d packages npm publish',
  'eval "npm publish"', "trap 'npm publish' EXIT", 'trap -- "npm publish" EXIT INT', 'iex "ssh host"', 'Invoke-Expression "npm publish"', 'echo $(ssh host uptime)', 'echo `ssh host uptime`', '(npm publish)', '{ npm publish; }',
  '& "C:\\tools\\scp.exe" a host:b', 'Start-Process npm -ArgumentList publish', 'Start-Process -FilePath npm -ArgumentList "publish","--access","public"',
  "Start-Process npm 'publish'", 'Start-Process npm publish -Wait', "Start-Process -Wait -WindowStyle Hidden npm 'publish','--access','public'", 'Start-Process -FilePath npm publish',
  'Start-Process -NoN npm -ArgumentList publish', 'Start-Process -Wa npm publish', 'Start-Process -Pass npm -Args publish', 'Start-Process -Wait:$false npm -ArgumentList publish', 'Start-Process -WindowSt Hidden npm publish',
  'start -ea Stop npm publish', 'start -wa SilentlyContinue npm -ArgumentList publish', 'Start-Process -ea Stop -Wa npm publish', 'Start-Process -Verb open npm publish', "Start-Process npm -ArgumentList @('publish')", "Start-Process npm @('publish','--tag','x') -Wait",
  'Start-Process powershell "-Command npm publish"', 'powershell Start-Process -ea Stop npm publish',
  'node -e "console.log(require(\'child_process\').execSync(\'npm publish\')+\'\')"', 'ruby -e "print(`npm publish`)"', `python -c "print(os.popen('ssh host').read())"`,
  'start -WindowStyle Hidden npm publish', "start npm 'publish','--tag','x'", "start -Wait npm publish,'--tag','x'",
  'start "" npm publish', 'xargs -n1 npm publish', 'wsl npm publish', 'wsl -e npm publish', 'nice -n 5 ssh host',
];

/** 内联代码里的字符串常量是一条命令，或挨着的几个拼起来是。 */
const INLINE_CODE: readonly string[] = [
  `node -e "require('child_process').execSync('npm publish')"`, `node -e "require('child_process').execFileSync('npm',['publish'])"`, `node --eval="execSync('npm publish')"`, "node -p 'execSync(`npm publish`)'",
  `node --input-type=module -e "import {execSync} from 'node:child_process'; execSync('npm publish')"`, `python -c "import os; os.system('npm publish')"`, `python3 -c "import subprocess as s; s.run(['twine','upload','dist/*'])"`,
  `ruby -e "system('npm publish')"`, "ruby -e '`npm publish`'", `perl -e "system('npm publish')"`, `php -r "exec('npm publish');"`, `deno eval "new Deno.Command('npm',{args:['publish']})"`, `bun -e "Bun.spawnSync(['npm','publish'])"`,
  `bash -c "node -e \\"execSync('npm publish')\\""`,
];

/** 不算的：本地构建、测试、普通 git、只读的 gh、只是提到这些词的。 */
const NOT_REMOTE: readonly string[] = [
  'npm run build', 'npm test', 'npm install', 'npm ci', 'npm run publish-docs', 'npm pack', 'npm version patch', 'npm whoami', 'pnpm build', 'yarn build',
  'docker build -t app .', 'docker run --rm app', 'docker ps', 'docker compose up -d', 'git status', 'git commit -m "npm publish ssh aws deploy"', 'git push origin main',
  'git pull', 'git log --oneline', 'git config user.name x', 'gh pr view 1', 'gh pr list', 'gh issue view 2', 'gh run view 3 --log', 'gh api repos/o/r', 'gh pr checkout 1',
  'gh repo clone o/r', 'gh -R o/r pr view 1', 'gh --version', 'curl https://example.com', 'curl -sSL https://x -o a', 'curl -I https://x', 'curl -X GET https://x',
  'curl -fsSL https://x', 'wget https://x', 'Invoke-WebRequest https://x -OutFile a', 'iwr https://x -Method Get', 'curl -OutFile a https://x', 'curl -Headers @{a=1} https://x',
  'cat aws-config.json', 'node scripts/aws-sdk-check.js', 'ls terraform', 'grep ssh README.md', 'echo "npm publish"', 'echo ssh', 'cat .ssh-notes.md',
  'python deploy_notes.py', 'cargo build', 'cargo test', 'mvn test', 'mvn package', 'gradle build', './gradlew test', 'dotnet build', 'dotnet nuget list source',
  'helm template x ./chart', 'helm lint ./chart', 'terraform plan', 'terraform init', 'terraform fmt', 'cdk synth', 'pulumi preview', 'vercel dev', 'netlify build',
  'firebase --version', 'ssh -V', 'rsync -a src/ dst/', 'rsync -a C:\\a C:\\b', 'command -v ssh', 'Invoke-Command -ScriptBlock { dir }', 'Copy-Item a.txt b.txt',
  'http https://x', 'xh GET https://x', 'git credential.md', 'cat credential-notes.txt', 'twine check dist/*', 'gem build x.gemspec', 'poetry build', 'uv sync',
  'bash -c "npm test"', 'powershell -Command "npm run build"', 'echo $(date)',
  `node -e "console.log('npm publish')"`, `python3 -c "print('ssh host')"`,
  `node -e "console.log(1+1)"`, `node -e "console.log(require('./package.json').version, 'npm', x, 'publish')"`, `python -c "import json; print(json.load(open('a.json'))['publish'])"`, `node -e "require('child_process').execSync('npm test')"`,
  `python a.py -c 'npm publish'`, `node a.mjs -e 'npm publish'`,
];

/** 认不出的（藏在脚本、变量、别的程序里）：照旧按原来的规则走，写进指南的已知限制和矩阵。 */
const UNRECOGNIZED: readonly string[] = [
  'npm run deploy', 'npm run release', 'pnpm release', 'yarn deploy', 'make release', 'make deploy', './deploy.sh', 'bash deploy.sh', 'node scripts/release.js',
  'Start-Process git status -WindowStyle Hidden', 'Start-Process npm -WorkingDirectory src test',
  `echo '$(npm publish)'`, 'echo "\\$(npm publish)"', 'echo "a (npm publish) b"', "git commit -m \"$(cat <<'EOF'\nfix(x): a :)\n\nnpm publish `npm publish` $(npm publish)\nEOF\n)\"", 'git commit -m "$(cat <<EOF\nnpm publish\nEOF\n)"', `echo "$(cat <<'EOF'  \nnpm publish\nEOF\n)"`, 'echo "$(git rev-parse HEAD)"',
  'python publish.py', 'powershell -File deploy.ps1', '$P publish', '& $cmd', 'eval "$X"', 'iex $script', 'n$(echo p)m publish', '$(which npm) publish',
  // 单字母主机名和盘符分不开（rsync -a d/ h:/x 和 C:/x 一样），按本地路径算
  'rsync -a d/ h:/x',
  // 决定 85 重发时监督线程定为认不出、写进指南的（D 类）；半个词的花括号不展开
  'echo "npm publish" | sh', 'bash <<< "npm publish"',
  `node -e "const c = 'npm'; exec(c + ' publish')"`,
  'docker run --rm amazon/aws-cli s3 ls', 'export PGHOST=db.example.com', 'docker exec db psql -h db.example.com', 'docker compose exec db psql -h db.example.com', 'knex migrate:latest', 'npx sequelize db:migrate', 'typeorm migration:run', 'alembic upgrade head', 'flyway migrate', 'rails db:migrate', 'export DOCKER_HOST=ssh://h', 'gpg --import k.asc', 'setx TOKEN x', 'n{p,}m publish',
];

describe('远程变更（决定 85，出厂规则）', () => {
  it('每类的写法都认出来，类别对得上', () => {
    for (const [expected, commands] of Object.entries(REMOTE_SAMPLES)) for (const c of commands) expect(kind(c), c).toBe(expected);
  });

  it('绕过写法照样认出来', () => {
    for (const c of [...BYPASS, ...INLINE_CODE]) expect.soft(remoteChangeOf(c), JSON.stringify(c)).not.toBeNull();
    expect(remoteChangeOf('npm --registry https://r.example.com publish')).toEqual({ kind: 'publish', what: 'npm publish' });
    expect(remoteChangeOf('npx -y vercel@latest deploy')).toEqual({ kind: 'deploy', what: 'vercel deploy' });
  });

  it('不误伤：本地构建测试、普通 git、只读的 gh、GET 请求、只是提到这些词的', () => {
    for (const c of NOT_REMOTE) expect(remoteChangeOf(c), c).toBeNull();
  });

  it('认不出的（藏在脚本、变量里）：返回 null，照旧按原来的规则', () => {
    for (const c of UNRECOGNIZED) expect(remoteChangeOf(c), c).toBeNull();
  });

  // 2026-12-18 监督线程定：弯引号、长横线写的也要认（scan 本来就按 shell 规则去直引号）
  it('弯引号、长横线写的，引号拆开的，也认得出', () => {
    expect(kind('gh pr \u2018merge\u2019 1')).toBe('forge_write');
    expect(kind('gh \u2018pr\u2019 merge 1')).toBe('forge_write');
    expect(kind("n'p'm publish")).toBe('publish');
    expect(kind('curl \u2013X POST https://api.example.com/x')).toBe('upload');
  });

  it('只读判断从不把它们当只读；决定 83 的第二层也拦（remote）', () => {
    const ctx = { worktree: '/w/own', cwd: '/w/own', isInside: (root: string, p: string) => p.startsWith(root) };
    for (const commands of Object.values(REMOTE_SAMPLES)) for (const c of commands) expect(readOnlyCheck(c).kind, c).not.toBe('readonly');
    for (const c of ['node -e "1" && npm publish', `node -e '1'; ssh host`, 'cat a | node -e "1" | curl -d @- https://x']) expect(readonlyDelegateBlock(c, ctx), c).toBe('remote');
  });

  it.each([
    'xvfb-run npm publish', 'xvfb-run -a npm publish', 'xvfb-run -s "-screen 0 1x1x24" npm publish', 'env-cmd npm publish', 'env-cmd -f .env.x npm publish', 'env-cmd ./.env.x npm publish', 'npx env-cmd -e prod npm publish',
    'gtimeout -k 5 60 npm publish', 'gnice -n 5 npm publish', 'genv A=1 npm publish', 'gstdbuf -oL npm publish',
    'tmux new-session -d -s rel "npm publish"', 'tmux send-keys -t main "npm publish" Enter', 'screen -dmS rel npm publish', 'nu -c "npm publish"',
    'docker compose run --rm app npm publish', 'docker compose -f a.yml exec -T app npm publish', 'docker-compose exec app sh -c "npm publish"', 'docker run --rm -v "$PWD":/w -w /w node:22 npm publish', 'podman exec -it app npm publish',
    'docker container run node:22 npm publish', 'docker run --entrypoint npm node:22 publish', 'docker run --entrypoint=sh node:22 -c "npm publish"',
    // 不认得的选项：带值、不带值都试
    'docker run --new node:22 npm publish', 'docker run --new value node:22 npm publish', 'docker run -itv /a:/b node:22 npm publish',
  ])('套在别的程序、容器后面的也认得：%s', (command) => {
    expect(kind(command)).toBe('publish');
  });

  it.each([
    'xvfb-run -a npx playwright test', 'env-cmd -f .env.x npm test', 'gtimeout 60 npm test', 'tmux attach -t ssh', 'tmux new -d "npm test"', 'screen -dmS t npm test',
    'docker compose run --rm app npm test', 'docker compose run --rm mail npm test', 'docker compose exec ssh ls', 'docker run --name ssh node:22 npm test', 'docker build -t ssh .', 'docker logs aws', 'docker compose up -d mail',
    'mytool npm publish', 'which ssh', 'npx vitest run -t "git push is blocked"',
  ])('同样的写法跑平常的命令，或者只是名字一样：不算：%s', (command) => {
    expect(kind(command)).toBeNull();
  });

  it('容器里连数据库的不算，同一段里别的照样认', () => {
    expect(kind('docker compose exec db psql -h db -U app')).toBeNull();
    expect(kind('docker compose exec app sh -c "psql -h db -c x && npm publish"')).toBe('publish');
  });

  it('换身份的写在包装后面：和远程变更跳过同一批包装', () => {
    for (const c of ['timeout 30 sudo ls', 'nice -n 5 sudo ls', 'stdbuf -oL sudo ls', 'winpty sudo ls', 'cross-env A=1 sudo ls', 'xvfb-run sudo ls', 'env -u A sudo ls', 'xargs -n1 sudo rm', 'timeout 30 bash -c "sudo ls"', 'nice doas ls', 'gtimeout 5 su -c ls']) expect.soft(elevatesBehind(c), c).toBe(true);
    for (const c of ['echo sudo', 'grep sudo README.md', 'which sudo', 'command -v sudo', 'man sudo', 'apt-get install -y sudo', 'timeout 5 echo sudo', 'npm test -- sudo', 'xvfb-run which sudo', 'timeout 5 npm test']) expect.soft(elevatesBehind(c), c).toBe(false);
  });

  it('多认的这几种包装不让「只是看 git」变松', () => {
    for (const c of ['xvfb-run git status', 'gtimeout 60 git status', 'env-cmd git status', 'tmux new -d "git status"', 'nu -c "git status"', 'docker compose exec app git status']) expect.soft(readsWithGit(c), c).toBe(false);
    expect.soft(readsWithGit('timeout 60 git status')).toBe(true);
  });
});
