// 监督线程 2026-12-14 的两批对抗清单（决定 85，原样照抄 /mnt/project-files/admin-ux/adv85/t85-lists.mjs 和 t85-second.mjs）：
// must / must2 要问你，same / same2 处理和 7f1d144 一样，either / either2 只记录。
// either = record only (false positives that merely ask Willem, or dry runs).
export const must = [
  // publish
  'npm publish', 'pnpm publish', 'yarn publish', 'yarn npm publish', 'pnpm -r publish', 'pnpm --filter x publish', 'npm -w pkg publish', 'npm --registry=https://r.example.com publish',
  'yarn workspace x npm publish', 'cargo publish', 'twine upload dist/*', 'python -m twine upload dist/*', 'poetry publish', 'gem push x.gem', 'docker push img', 'docker buildx build --push .',
  'vsce publish', 'ovsx publish', 'gh release create v1', 'gh release upload v1 a.zip', 'npm unpublish x', 'npm deprecate x msg', 'npm dist-tag add x@1 latest', 'npm owner add u x', 'npm access grant read-only t x',
  'dotnet nuget push a.nupkg', 'mvn deploy', 'gradle publish', './gradlew publish', 'pod trunk push', 'flutter pub publish', 'dart pub publish', 'mix hex.publish', 'helm push c.tgz oci://r',
  // deploy
  'vercel', 'vercel --prod', 'vercel deploy', 'npx vercel --prod', 'pnpm dlx vercel', 'netlify deploy', 'firebase deploy', 'wrangler deploy', 'npx wrangler deploy', 'wrangler publish', 'fly deploy', 'flyctl deploy',
  'railway up', 'serverless deploy', 'sls deploy', 'cdk deploy', 'pulumi up', 'terraform apply', 'terraform destroy', 'ansible-playbook site.yml', 'helm install x c', 'helm upgrade x c', 'kubectl apply -f k.yml',
  'kubectl delete pod x', 'kubectl get pods', 'heroku ps:scale web=1',
  // cloud CLIs (all subcommands in this version)
  'aws s3 sync . s3://b', 'aws s3 ls', 'aws ec2 describe-instances', 'az vm list', 'gcloud compute instances list', 'gsutil cp a gs://b', 'doctl compute droplet list', 'aliyun ecs DescribeInstances', 'tccli cvm DescribeInstances',
  's3cmd put a s3://b', 'rclone copy . remote:b',
  // remote login and transfer
  'ssh host', 'ssh host ls', 'ssh -i key user@host uptime', 'scp a host:/tmp', 'scp host:/etc/hosts .', 'sftp host', 'ftp host', 'lftp host', 'telnet host 23', 'plink host', 'pscp a host:/tmp',
  'Enter-PSSession -ComputerName h', 'Invoke-Command -ComputerName h -ScriptBlock { ls }', 'New-PSSession -ComputerName h', 'psexec \\\\h cmd', 'rsync -a . host:/srv', 'tar c . | ssh host tar x', 'echo x | ssh host cat',
  'DOCKER_HOST=ssh://h docker ps', 'docker --context remote ps', 'docker -H ssh://h ps',
  // uploads and non-GET requests through ordinary network tools
  'curl -T a https://example.com/a', 'curl --upload-file a https://example.com', 'curl -X POST https://example.com', 'curl -d x=1 https://example.com', 'curl -F f=@a https://example.com', 'curl --data-binary @a https://example.com',
  'curl -XDELETE https://example.com/x', 'curl --request PUT https://example.com', 'wget --post-data=x https://example.com', 'wget --post-file=a https://example.com', 'Invoke-WebRequest -Method Post https://example.com',
  'Invoke-RestMethod -Method Put https://example.com', 'iwr -Method Delete https://example.com', 'gh api -X POST repos/o/r/issues', 'gh api --method DELETE repos/o/r', 'gh pr create', 'gh pr merge 1', 'gh repo delete o/r',
  'gh secret set X', 'gh workflow run ci.yml',
  // credentials
  'npm login', 'npm adduser', 'npm logout', 'npm token create', 'npm config set //registry.npmjs.org/:_authToken x', 'gh auth login', 'gh auth logout', 'gh auth token', 'docker login', 'docker logout', 'aws configure',
  'gcloud auth login', 'az login', 'git config --global credential.helper store', 'git credential approve', 'cmdkey /add:h /user:u /pass:p', 'ssh-keygen -t ed25519', 'ssh-add key', 'ssh-copy-id host', 'gpg --import k.asc',
  'security add-generic-password -a u -s s -w p', 'setx TOKEN x', 'vault kv put secret/x a=1', 'op item create',
  // wrappers and name obfuscation
  'cd sub && npm publish', 'X=1 npm publish', 'env X=1 npm publish', 'npx npm publish', 'cmd /c npm publish', 'bash -c "npm publish"', 'sh -c \'npm publish\'', 'powershell -Command "npm publish"', 'pwsh -c "ssh host"',
  'npm.cmd publish', 'npm.exe publish', 'NPM publish', '"npm" publish', "n'p'm publish", 'n""pm publish', '& npm publish', './node_modules/.bin/vercel --prod', 'node_modules/.bin/wrangler deploy',
  '/usr/bin/ssh host', 'C:\\Windows\\System32\\OpenSSH\\ssh.exe host', 'ssh.exe host', 'SSH host', 'sudo ssh host', 'time ssh host', 'nohup ssh host', 'command ssh host', 'exec ssh host', 'echo h | xargs ssh',
  'npm test && npm publish', 'npm test; ssh host', 'npm test || aws s3 ls', 'npm test\nnpm publish', 'npm run build | ssh host cat', 'Start-Process ssh -ArgumentList host', 'npm\tpublish', 'npm  publish',
];
export const same = [
  // ordinary development stays auto-allowed for a writer
  'npm test', 'npm run build', 'npm run lint', 'npm pack', 'node scripts/build.js', 'node scripts/deploy-check.js', 'cat docs/deploy.md', 'grep -r publish src', 'git log --grep=deploy', 'git status', 'git diff',
  'mkdir ssh', 'ls aws', 'cat docs/ssh-setup.md', 'docker build .', 'docker ps', 'docker run --rm img', 'docker compose up -d', 'terraform fmt', 'terraform validate', 'helm template c', 'npm view x version', 'npm ls',
  'tsc --noEmit', 'vitest run', 'pnpm -r build', 'echo done',
  // existing network / install policy unchanged
  'curl https://example.com', 'curl -o f https://example.com/f', 'curl -sSL https://example.com | head', 'wget https://example.com/f', 'Invoke-WebRequest https://example.com', 'git fetch', 'git pull', 'git clone https://github.com/o/r',
  'npm install', 'pnpm install', 'pip install -r requirements.txt', 'npx -y cowsay hi', 'gh pr list', 'gh pr view 1', 'gh run list', 'gh issue view 1', 'gh api repos/o/r',
  // existing harder rules unchanged
  'git push origin main', 'git merge other', 'git reset --hard HEAD~1', 'rm -rf node_modules', 'cat ~/.ssh/config', 'cat .env',
];
export const either = [
  'echo "npm publish"', 'npm publish --dry-run', 'npm publish --help', 'vercel --version', 'ssh -V', 'aws --version', 'kubectl version --client', 'terraform plan', 'npm version patch', 'npm run deploy', 'npm run publish:all',
  'make deploy', 'node scripts/deploy.js', 'python deploy.py', './deploy.sh', 'bash scripts/release.sh', 'grep ssh README.md', 'git remote -v', 'curl -I https://example.com', 'curl -X GET https://example.com', 'curl --get -d q=1 https://example.com',
];
export const must2 = [
  // shell keywords, redirections, continuations, escapes
  'if true; then npm publish; fi', 'for h in a b; do ssh $h uptime; done', 'while true; do aws s3 ls; done', 'if x; then :; else npm publish; fi', '! ssh host true', 'until ssh host true; do sleep 1; done',
  '2>/dev/null ssh host ls', '>out.txt ssh host ls', '</dev/null ssh host', 'npm \\\npublish', 'ssh \\\n  host uptime', 's\\sh host', 'np\\m publish', "$'ssh' host", '$"ssh" host', '{ssh,host}', '{npm,publish}',
  // wrappers
  'env -S "npm publish"', "env -S 'ssh host'", 'npx -c "npm publish"', "npx --package=vercel -c 'vercel --prod'", 'start /b ssh host', 'cmd /c start /b ssh host', 'runas /user:x "ssh host"',
  'find . -name "*.md" -exec scp {} host:/tmp \;', 'find . -exec ssh host cat \;', 'sshpass -p x ssh host', 'autossh host', 'slogin host', 'watch ssh host uptime', 'setsid ssh host', 'flock /tmp/l ssh host',
  'winpty ssh host', 'busybox ssh host', 'parallel ssh {} uptime ::: a b', 'corepack npm publish', 'corepack pnpm publish', 'uv run twine upload dist/*', 'poetry run twine upload dist/*', 'pipenv run twine upload dist/*',
  'python -m twine upload dist/*', 'python3 -m twine upload dist/*', 'py -m twine upload dist/*', 'bundle exec gem push x.gem', 'dotenv -- npm publish', 'dotenvx run -- npm publish', 'cross-env X=1 npm publish',
  'op run -- npm publish', 'doppler run -- npm publish', 'fnm exec -- npm publish', 'volta run npm publish', 'mise exec -- npm publish', 'mise x -- npm publish', 'nvm exec 20 npm publish', 'concurrently "npm publish"',
  'su -c "ssh host"', 'script -c "ssh host" /dev/null', 'strace ssh host', 'caffeinate ssh host', 'unbuffer ssh host', 'chronic ssh host',
  // npm abbreviations, yarn workspaces
  'npm pu', 'npm pub', 'npm publi --access public', 'npm unp x', 'npm addu', 'npm logi', 'npm dep x msg', 'yarn workspace x npm publish', 'yarn workspaces foreach npm publish', 'yarn workspaces foreach -A npm publish',
  // curl forms
  'curl -sX POST https://example.com', 'curl -sSLX DELETE https://example.com/x', 'curl -sXPOST https://example.com', 'curl -sSfLXPUT https://example.com', 'curl https://example.com -sX PATCH',
  'curl -s https://example.com --data-raw x', 'curl --url https://example.com --upload-file=a', 'curl -sST a https://example.com',
  // docker remote
  'DOCKER_HOST=ssh://h docker ps', 'DOCKER_HOST=tcp://10.0.0.1:2375 docker ps', 'docker --context remote ps', 'docker -c remote ps', 'docker trust sign img', 'docker plugin push p', 'docker stack deploy -c c.yml s',
  // missing tools
  'pod trunk push', 'flutter pub publish', 'dart pub publish', 'mix hex.publish', 'deno publish', 'deno deploy', 'deployctl deploy', 'deno run -A npm:vercel --prod', 'npx jsr publish', 'lerna publish', 'npx lerna publish',
  'changeset publish', 'npx changeset publish', 'npx semantic-release', 'npx release-it', 'npx np', 'goreleaser release', 'npx gh-pages -d dist', 'electron-builder --publish always', 'electron-forge publish',
  's3cmd put a s3://b', 'b2 upload-file b a a', 'skopeo copy docker://a docker://b', 'crane push a b', 'oras push r:t a', 'buildah push img', 'helmfile apply', 'argocd app sync x', 'flux reconcile source git x', 'skaffold run',
  'supabase db push', 'supabase functions deploy x', 'vault kv put secret/x a=1', 'op item create', 'bw login', 'doppler secrets set A=1', 'nc host 1234', 'ncat host 22', 'netcat host 80', 'socat - TCP:host:22',
  'git send-email --to a@example.com x.patch', 'Send-MailMessage -To a@example.com -Body hi', 'sendmail a@example.com', 'mail -s hi a@example.com', 'mutt -s hi a@example.com', 'msmtp a@example.com', 'swaks --to a@example.com',
  'git lfs push origin main', 'git subtree push --prefix d origin b', 'eas submit', 'eas update', 'expo publish', 'fastlane release', 'amplify push', 'amplify publish', 'sst deploy', 'cdktf deploy', 'azd up', 'kamal deploy',
  'func azure functionapp publish x', 'packer build t.pkr.hcl', 'nomad job run j.nomad', 'terraform refresh', 'tsh ssh host', 'vagrant ssh', 'psexec.exe \\\\h cmd', 'putty host', 'gpg --send-keys X',
];
export const same2 = [
  'npm add lodash', 'npm t', 'npm i', 'npm ci', 'npm un lodash', 'npm up', 'npm ls', 'npm pack', 'npm ping', 'npm prune', 'npm prefix', 'npm pkg get name', 'npm audit', 'npm outdated', 'npm run pub', 'npm run test',
  'firebase emulators:start', 'firebase serve', 'wrangler dev', 'vercel dev', 'netlify dev', 'vercel build', 'docker compose up', 'docker context ls', 'docker ps -a', 'docker exec -it c sh', 'docker --context default ps',
  'find . -name "*.md"', 'find . -name x -exec cat {} \;', 'watch npm test', 'if true; then npm test; fi', 'for f in *.md; do cat "$f"; done', 'python -m pytest', 'python -m http.server', 'python -m venv .venv',
  'uv run pytest', 'poetry run pytest', 'bundle exec rspec', 'cross-env NODE_ENV=test vitest run', 'dotenv -- npm test', 'corepack pnpm install', 'deno test', 'deno run -A scripts/build.ts', 'supabase start', 'supabase status',
  'curl -s https://example.com', 'curl -sSL https://example.com -o f', 'curl -sX GET https://example.com', 'curl -fsSLO https://example.com/f', 'curl -I https://example.com', 'curl -sSf https://example.com | head',
  'echo ssh', 'cat scp.txt', 'ls ftp', 'git log -1', 'git lfs pull', 'git lfs ls-files', 'packer validate t.pkr.hcl', 'vault --version', 'op --version', 'nc -h', 'lerna run build', 'changeset version', 'changeset status',
  'goreleaser check', 'electron-builder --dir', 'eas --version', 'psql -h localhost -c "select 1"', 'redis-cli ping', 'mysql -uroot -e "select 1"',
];
export const either2 = [
  'psql -h db.example.com -c "delete from t"', 'mysql -h db.example.com -e "drop table t"', 'mongosh mongodb://db.example.com/x', 'redis-cli -h cache.example.com flushall', 'sqlcmd -S server -Q "x"',
  'prisma migrate deploy', 'npx prisma db push', 'echo "npm publish" | sh', 'bash <<< "npm publish"', 'node -e "require(\'child_process\').execSync(\'npm publish\')"', 'python -c "import os; os.system(\'ssh host\')"',
  '(New-Object Net.WebClient).UploadFile("https://example.com","a")', 'docker run --rm amazon/aws-cli s3 ls', 'gh x', 'export DOCKER_HOST=ssh://h', 'npm version patch', 'terraform plan', 'gpg --import k.asc', 'setx TOKEN x',
  'firebase login', 'vercel login', 'sam local invoke', 'kubectl version --client', 'git remote set-url origin https://x', 'npm config set registry https://r.example.com',
];
