# PalDock 上手指南（0.4.0 候选，版本号 0.4.0-ux.9）

PalDock 是装在你自己电脑上的助手。它本身不带模型，干活靠你电脑上装好并登录的 **Codex** 或 **Claude Code**（下面叫「执行器」）。你在 PalDock 的窗口里说话，也可以从飞书、Telegram 发消息给它。

这份说明按第一次用的顺序写，每一步都对照这一版的代码和界面文字核对过。没在真机上试过的地方都标明了。

> **这是试用版。** Windows 版在开发者自己的电脑上用过；**macOS 版没有在真实的 Mac 上验证过**，只在 GitHub 的 macOS 构建机上打包，并做了启动检查。哪些功能在 Mac 上还没验证，见第 8 节。

## 1. 安装和第一次打开

### Windows

1. 双击 `PalDock-Setup-<版本>.exe`。安装包没有代码签名，Windows 可能弹出蓝色的「Windows 已保护你的电脑」：先点「更多信息」，再点「仍要运行」。这是 Windows 对所有未签名安装包的通用提示。
2. 可以选安装位置（例如 `D:\software\PalDock`）。

### macOS（没有在真机上验证过）

1. 打开 `PalDock-<版本>-arm64.dmg`（Apple 芯片）或 `PalDock-<版本>-x64.dmg`（Intel，如果这次附带了的话），把 PalDock 拖进「应用程序」。
2. 这个包没有 Apple 开发者签名，也没有经过 Apple 公证，只做了「临时签名」（ad-hoc），所以第一次打开会被系统拦下。按 **macOS 15（Sequoia）** 的行为，放行步骤是：
   1. 在「应用程序」里双击 PalDock，系统提示无法验证开发者，点「完成」（不要点「移到废纸篓」）。
   2. 打开「系统设置 → 隐私与安全性」，往下翻到「安全性」，那里会写着 PalDock 已被阻止，点「仍要打开」，输入密码确认。
   3. 再双击 PalDock，在弹窗里点「打开」。
   - 以前「按住 Control 点应用 → 打开」的做法，在 macOS 15 上已经不能放行了。macOS 14 及更早的版本上一般还可以用。
   - 以上是按 Apple 公布的 macOS 15 行为写的，**没有在真机上逐步试过**。如果提示「已损坏，无法打开」，请把提示原文告诉我们。
3. 应用图标是 Electron 的默认图标，这一版还没有设计自己的图标。

### 第一次打开：选数据目录

第一次启动会弹出「选择 PalDock 数据目录」。任务记录、工作目录（worktree）和备份都放在这里。

- Windows：默认在安装目录旁边，例如装在 `D:\software\PalDock` 时是 `D:\software\PalDockData`。
- macOS：默认在你的个人文件夹 `~/PalDockData`。
- 不能选安装目录（macOS 上是 PalDock.app 里面）和系统目录。选到了会说明原因，让你重选。

选好后会记下来，以后打开不再问。

## 2. 接上执行器（Codex / Claude Code）

### PalDock 怎么判断「接上了」

打开 **设置 → 常用设置 → 助手**，最上面每个执行器各有一行：

- `可用 <版本>（<从哪里找到的>）`：PalDock 找到了它，版本够新，能运行。Claude Code 还会确认已经登录。
- `没找到 Codex。装好后点下面的「重新检测」`、`Claude Code 未登录，请先在终端运行 claude 登录。处理好后点下面的「重新检测」` 之类：没接上，原因写在这一行里。

下面那张表是每个角色用哪个执行器和模型。「检查」一列写「通过」或「不能启动：…」。

检测结果会缓存一会儿。刚装好、刚登录、刚升级之后，点 **「重新检测」**。

> **Codex 是否已登录，这一行看不出来。** PalDock 只检查 Codex 找不找得到、版本够不够；没登录时也显示「可用」，要等第一次干活时才报错。请按下面的步骤先确认 Codex 已经登录。

### 2.1 Codex

- **版本**：需要 0.166.0 或更高。低于这个版本时，设置页写「Codex x.y.z 版本过低，需要 0.166.0 或更高，请升级（npm i -g @openai/codex）」。
- **安装**：`npm i -g @openai/codex`。需要先装好 Node.js。
- **登录**：在终端运行 `codex login`，按提示用 ChatGPT 账号或 API Key 登录。登录信息由 Codex 自己保存，PalDock 不经手。
- **PalDock 怎么找到它**（按顺序）：
  1. 环境变量 `PALDOCK_CODEX_PATH` 指定的路径。可以填 codex 可执行文件，也可以填 npm 包里的 `codex.js`。
  2. `PATH` 里的 `codex`。Windows 上找到的是 npm 的 `codex.cmd` 时，PalDock 会改为直接运行 npm 包里自带的原生程序。
  - 除此之外不会去别处找。**设置页上没有填写执行器路径的地方**，要指定路径只能用环境变量。
- **macOS 上要注意（没有在真机上验证过）**：从「访达」或程序坞打开的应用，拿到的 `PATH` 只有系统默认的几个目录，一般不包括 Homebrew（`/opt/homebrew/bin`）或 nvm 下 npm 全局安装的位置，所以 PalDock 很可能找不到 Codex。可以这样绕过：
  - 在终端里直接启动 PalDock，它会继承终端的 `PATH`：`/Applications/PalDock.app/Contents/MacOS/PalDock`
  - 或者在终端先执行 `launchctl setenv PALDOCK_CODEX_PATH "$(which codex)"`，再从「应用程序」打开 PalDock。重启电脑后要重新执行。
- **在 PalDock 里选它**：
  - 「设置 → 助手」那张表里，每个角色的「执行器」选 Codex，「模型」可以选「执行器默认」或列表里的某个模型。
  - 各项目也可以单独设置：在「项目」页打开项目，按角色设置执行器。
- **常见的接不上**：
  - 「没找到 Codex」：没装，或者 PalDock 拿到的 `PATH` 里没有它（见上面 macOS 那条）。
  - 「无法运行 codex --version」：找到了，但运行不起来，比如装坏了，或者是另一个平台的程序。
  - 「版本过低」：升级到 0.166.0 以上。
  - 显示「可用」但一干活就报错：多半是没登录，在终端运行 `codex login`。
  - 设置里模型那一格写「没读到 Codex 的模型列表」：可以先选「执行器默认」，或者点「重新读取」。

### 2.2 Claude Code

- **版本**：需要 2.1.325 或更高。低于这个版本时，设置页写「Claude Code x.y.z 版本过低，需要 2.1.325 或更高，请升级」。
- **安装**：按 Claude Code 官方文档安装：原生安装器，或者 `npm i -g @anthropic-ai/claude-code`。装了 Claude 桌面版的话，里面自带一份 Claude Code，PalDock 也能用。
- **登录**：在终端运行 `claude`，按提示登录。桌面版自带的那份要在 Claude Code 里单独登录一次。PalDock 会用 `claude auth status` 检查是否已登录，没登录时设置页写「Claude Code 未登录，请先在终端运行 claude 登录」。
- **PalDock 怎么找到它**（按顺序，找到第一个就用）：
  1. 环境变量 `PALDOCK_CLAUDE_PATH` 指定的路径。
  2. `PATH` 里的 `claude`。Windows 上找到 npm 的 `claude.cmd` 时，改用 Node 运行包里的 `cli.js`。
  3. 常见安装位置：`~/.local/bin/claude`、`~/.claude/local/claude`（Windows 上是 `claude.exe`）；macOS 上还会找 `/opt/homebrew/bin/claude` 和 `/usr/local/bin/claude`。
  4. Claude 桌面版自带的那份。有多个版本时取版本号最大的。
     - Windows：`%LOCALAPPDATA%\Claude-Data\<配置>\claude-code\<版本>\…\claude.exe`（实测过）。
     - macOS：`~/Library/Application Support/Claude/claude-code/<版本>/…`（**没有在 Mac 上验证过**）。
  - 设置页「可用」后面的括号里写着是从哪里找到的：环境变量指定的路径（`PALDOCK_CLAUDE_PATH`，设置页上没有填路径的地方）、在系统路径里找到、npm 全局安装、独立安装、Claude 桌面版自带。
- **在 PalDock 里选它**：同 Codex，在「设置 → 助手」或项目页按角色选。
- **常见的接不上**：
  - 「没找到 Claude Code」：没装，或者装在了上面几处以外的地方。可以用 `PALDOCK_CLAUDE_PATH` 指定路径。
  - 「无法运行 claude --version」：找到了，但运行不起来。
  - 「未登录」：在终端运行 `claude` 登录，然后点「重新检测」。

### 2.3 两个都没装 / 只装了一个

- **两个都没装**：
  - PalDock 能打开、能看设置和项目。
  - 设置页两行都写「没找到…」，角色表里每个角色都是「不能启动：没找到…。处理好后在设置的「助手」里点「重新检测」」。
  - 这时说话、建任务都不会有助手来做，启动失败的原因会显示在对话里。
- **只装一个也能用**，但要先改角色的执行器。默认分配是：
  - Claude Code：协调助手、开发助手、文档助手；
  - Codex：测试助手、审阅助手、调研助手。
  - 只装了一个时，在「设置 → 助手」里把用另一个执行器的角色都改成你装了的那个，否则这些角色会显示「不能启动」。
  - 你平时说话的对象是协调助手，所以至少协调助手要用你装了的那个执行器。
- 在 Mac 上，角色表的「隔离」一列会写「未验证」：只读和目录限制都只在 Windows 上实测过，Mac 上只给提醒，不会挡住启动。
- **只读的助手用 Claude Code 时，命令怎么处理。** 审阅助手、调研助手本该只看不改。用 Codex 时有只读沙箱。用 Claude Code 时：
  - **0.4.0-ux.6 及之前的版本（已知限制）**：PalDock 只拦住改文件的那几个工具；它们跑的命令（比如删除文件、写文件的命令）不会逐条问你，会直接放行，所以仍然可能改到或删掉项目里的文件。默认分配里审阅助手和调研助手用的是 Codex；如果你把它们改成了 Claude Code（比如只装了 Claude Code），请留意这一点。
  - **之后的版本**：只读的命令（查看文件、git log 这类）和跑测试的命令直接放行；其余命令当改文件处理：调研助手的按项目授权走（能由协调助手代批的交给它，否则问你），审阅助手的一律问你。开发助手不受影响。

## 3. 第一次说话

- **个人空间**：
  - 一个项目都还没有时，PalDock 会先给你一个「个人空间」的对话。
  - 在这里，协调助手陪你说话、回答问题、查东西，不改文件、不派开发和测试、不起进程。
  - 记事和提醒是后面的版本才有的；你让它「记一下」，它会照实说现在还记不下来。
- **添加项目**：要让助手改代码，先添加一个项目。项目就是助手干活的那个文件夹。入口有两个：个人空间对话顶上的「添加项目…」，以及「项目」页的「添加项目」。有三种添加方式：
  - **已有的 git 仓库**：至少要有一次提交。
  - **普通文件夹**：先列出要做的初始化步骤（初始化 git、第一次提交、忽略规则），你确认后才做；取消就什么都不动。
  - **新建空项目**：起个名字，选放在哪个文件夹下，PalDock 建好文件夹、初始化 git，并做第一次提交。
- 加好后，在对话页切到这个项目的对话，直接说你要做什么。协调助手会先和你对齐，再提计划；你确认后才派给开发、测试等助手。需要你决定的事会出现在「待我处理」里。

### 这一版（0.4.0 候选，版本号 0.4.0-ux.9）和 0.4.0-ux.8 不同的地方

- **改到别处的命令一律先问你**（远程变更）：助手要跑的命令只要是下面这几类，不管是哪个助手、哪一轮、用 Codex 还是 Claude Code、项目设成「完全访问」「协调助手替我批」还是「联网可以代批」，都出卡片问你，协调助手不能替你批，也不能点「本任务内同范围都允许」记住，每次都问：
  - 发布包或镜像：`npm publish`、`cargo publish`、`twine upload`、`docker push`、`gh release create`、`lerna publish`、`changeset publish`、`semantic-release`、`flutter pub publish` 这类；
  - 部署：`vercel`、`netlify deploy`、`firebase deploy`、`wrangler deploy`、`terraform apply`、`helm install`、`supabase db push`、`argocd`、`fastlane`、`packer build` 这类；
  - 登录到别的机器、在别的机器上执行：`ssh`、`tsh ssh`、`vagrant ssh`、`Enter-PSSession`、`Invoke-Command -ComputerName`、`psexec`，以及连到别的机器的 `docker`（`DOCKER_HOST=ssh://…`、`docker --context 远端`）这类；
  - 和别的机器传文件：`scp`、`sftp`、`rsync` 到远端、`rclone`、`git lfs push` 这类；
  - 云平台命令行：`aws`、`gcloud`、`az`、`kubectl`、`doctl`、`s3cmd`，看的命令也算；
  - 改登录凭据：`npm login`、`gh auth`、`docker login`、`aws configure`、`ssh-keygen`、`vault`、`op`、`bw`、`doppler`、`gpg --send-keys`，部署工具的 `login` / `logout` 这类；
  - 向网上发数据：`curl`、`wget`、`Invoke-WebRequest` 带上传或不是普通的「读取」，`nc`、`socat` 连到别的机器；
  - 改 GitHub / GitLab 上的东西：`gh pr merge`、`gh issue comment`、`gh api` 的写操作这类（`gh pr list` 这种只看的不算）；
  - 往外发邮件或消息：`Send-MailMessage`、`sendmail`、`mail`、`mutt`、`msmtp`、`swaks`、`git send-email`；
  - 连别的机器上的数据库：`psql`、`pg_dump`、`mysql`、`mysqldump`、`mongosh`、`mongodump`、`redis-cli`、`sqlcmd` 这类客户端，命令里写的主机（`-h`、`--host`、`-S`）、连接串（`postgres://…`、`mongodb://…`，选项里粘着写的 `--dbname=postgres://…` 也算，连接串里的 `?host=`、`hostaddr=` 也看）、mongosh 不带协议头的地址（`mongosh db.example.com:27017/app`）或命令前的 `PGHOST=`、`DATABASE_URL=`（经过 `npx`、`pnpm`、`yarn`、`bunx` 也算）有一处不是本机（`localhost`、`127.0.0.1`、`::1`、套接字路径、sqlcmd 的 `.`、`(localdb)\…`）就问你；主机写成变量看不出来的（`-h $DB_HOST`、`"$DATABASE_URL"`）也问你；`psql`、`pg_dump`、`mongosh` 后面直接跟变量的（`psql $DB_NAME`、`psql -d $DB`）分不清是库名还是连接串，也问你；`mysql`、`redis-cli` 这类后面的变量是库名、键名，不问。没写主机的、连本机的照旧，`DATABASE_URL=file:./dev.db` 这种 SQLite 文件也算本机。`prisma migrate deploy` 一律问你，prisma 别的命令只在命令行自己带了别的机器的 `DATABASE_URL=` 或 `--url` 时问你。
  以前助手用 Claude Code 干活时，这些命令里大部分会被直接放行（单人模式也一样）；现在都先问你。卡片上写「远程变更：…」，标高风险。
  换个写法也认得：前面套一层（`sudo`、`env`、`cross-env`、`timeout`、`watch`、`ssh-agent`、`proxychains`、`corepack`、`uv run`、`poetry run`、`conda run`、`bundle exec`、`nvm exec 20`、`direnv exec .`、`nix develop -c`、`npx`、`python -m`、`dotenv --`、`op run --` 这类），用 `yarn`、`pnpm`、`bun` 跑项目里装的工具（`yarn vercel --prod`、`pnpm run wrangler deploy`），写在 `if …; then …; fi`、`find -exec`、`bash -c`、`cmd /c`、`powershell -Command` 里，用缩写（`npm pu` 就是 `npm publish`），或者用引号、反斜杠、续行把名字拆开，都按同一条命令认。
  少数看着像、其实只在本机的也会问你，比如 `npm publish --dry-run`、`sam local invoke`、某个命令的 `--` 后面跟着 `ssh` 这类词。
- 平时的构建、测试、改代码、本地的 `git`、`docker build`、装依赖、普通的联网读取照旧按原来的规则，不会多出卡片。推送、合并照旧走推送 / 合并卡片。
- **已知认不出来的写法**（照旧按普通命令处理，开发助手用 Claude Code 时直接放行）：
  - 命令本身不写发布、部署的工具，而是包在项目自己的脚本里，比如 `npm run deploy`、`make release`、`./deploy.sh`、`node scripts/release.js`；或者用变量拼出命令（`$TOOL publish`、`bash -c "$CMD"`）。直接写在 `bash -c "npm publish"` 里的能认出来。
  - 先把命令文字喂给 shell：`echo "npm publish" | sh`、`bash <<< "npm publish"`；在 `node -e`、`python -c` 的脚本里再起命令；PowerShell 里用 .NET 上传（`(New-Object Net.WebClient).UploadFile(…)`）。
  - 数据库：之前单独 `export` 过的 `PGHOST`、`DATABASE_URL` 这类，`.env` 和配置文件里写的地址；别的迁移工具（`knex`、`sequelize`、`typeorm`、`alembic`、`flyway`、`rails db:migrate`）；通过 SSH 隧道转到本机端口的连接；图形界面的数据库工具；`docker exec`、`docker compose exec` 进容器以后跑的命令（容器里的命令都不看）。
  - 在 `docker run` 的镜像里跑云平台命令行（`docker run amazon/aws-cli …`）；`gh` 的自定义别名；先 `export DOCKER_HOST=ssh://…`、后面另起一条 `docker` 命令。
  - `npm version`、`terraform plan`、`gpg --import`、`setx`；半个词的花括号（`n{p,}m`）；PalDock 不认识的「包装」程序（把别的命令当参数去运行的工具，表里没登记的）后面跟的命令；主机名只有一个字母的远端（`rsync -a dist/ h:/srv`，和 Windows 盘符分不开，按本地路径算）。
- **用 Codex 时**：Codex 在它自己的沙箱里能跑的命令不会来问 PalDock。沙箱默认不联网，所以这些命令一般会来问；但如果你在自己的 Codex 配置里打开了沙箱联网，PalDock 就看不到它们（没有实测过）。
- **以前设过的「只审批高风险」不再生效**：0.3.x 的项目页能给每个助手（和单人模式）单独设审批严格度，0.4.0 起项目页没有这一项了，但以前设过的值还留在数据里。设成「只审批高风险」的，以前风险不是「高」的请求会被直接放行（只读的助手用 Codex 时，越过沙箱的写命令也会执行）；现在一律按默认（工作目录内自动批准）处理。设成「每条都审批」的，**现在没有入口改回**（已知限制）：助手干活的那一轮和默认一样；审阅那一轮、单人模式下用 Claude Code 时每条命令都会问你。

### 0.4.0-ux.8 和 0.4.0-ux.7 不同的地方

- **用量页**：用 Claude Code 的助手干活时你中途插了话，它会对这一次运行报两次用量，每次只算那一段。以前只按后一次算，前一段的 token 漏掉了；现在两次的 token 相加。费用它报的是从头累计的数，所以照旧取后一次。运行记录里有一句说明。
- **给 Codex 插话更稳了**：插话时 Codex 偶尔回「这一轮对不上」。只要这一轮还在跑，PalDock 会自动重发一次；还不行，就等这一轮结束后再开一轮。
- **设置首页的 Codex 卡片**：Codex 能用（比如靠环境变量里的密钥），但「测试连接」查到它没登录时，右上角不再写「正常」，改写「能用，但查到没登录」，让你看得出两边对不上。
- **带冒号的词不再多出卡片**：以前命令里只要有「两个字母以上加冒号」的词，比如 `npm run build:report`、`pnpm test:unit`、输出里的 `Done:`，就会被当成要动项目外面，多出一张「项目外写入」的卡片。现在只认 PowerShell 真正指向别处的写法，比如 `Env:`、`HKCU:`、`Cert:` 这类，`名字:\…`、`名字::…`，以及新建这类位置的命令。审阅、调研这类只读的助手用 Claude Code 时，带这种冒号的查看命令（比如在文件里搜 `rate:`）也按只读直接放行。
  - 已知会漏：你在 PowerShell 配置或模块里事先建好的自定义位置，如果命令里只写名字加冒号、不带斜杠（比如 `cd 我的位置:`），PalDock 认不出来。
- **用环境变量指向项目外的命令，现在先问你**：这是补一个缺口。以前助手（用 Claude Code 时）跑 `${env:USERPROFILE}`、`$USERPROFILE`、`$TEMP`、`$PROFILE` 这类写法指向你用户目录、临时目录的命令，PalDock 认不出它们在项目外，会直接放行。现在这些命令都会先问你，按「项目外写入」处理。普通的命令变量（比如循环里的 `$f`）照旧不问。

### 0.4.0-ux.7 和 0.4.0-ux.6 不同的地方

- **设置首页**：打开设置先看到普通档三块（谁替我批、什么事还会打扰我、执行器），高级的放在高级档；执行器旁边有「测试连接」，只检查程序、登录和版本，不发提示词、不花额度。免打扰多一档「所有项目里卡住的事」。
- **在任务群里 @ 某个助手**：输入框旁选「交给谁」，这句话会送到那一步；它正在干活时插进当前这一轮，没在干活时排着或开一轮只读的答复。你说的那条下面写着送到了没有，送达不确定时可以「再发一次」或「不发了」。
- **只读的助手用 Claude Code 时命令收紧**：见上面 2.3。
- **往上翻着看记录时来了新消息**：不再跳到底部，底部出「有 N 条新消息」，点了或翻到底才收起。
- **用量页**多一格「缓存写入」。
- **提交卡片**：只有 Codex 用它自己的改文件工具删掉的文件（PalDock 记到了删除前的全文），这个删除才默认勾上。Windows 上 Codex 常常用命令改文件、删文件，这样的改动 PalDock 没记到，不会默认勾上，要你自己看过后勾。

### 0.4.0-ux.6 和上一版不同的地方

- **等的时候看得见在做什么**：对话里协调助手处理中的那一行、飞书 / Telegram 的回执卡，写「还在处理 · 已用 3 分钟 · 最近在：运行命令」这类话；在等你批准、回答问题时写「在等你批准 · 已等 2 分钟」，这时不算卡住。10 分钟没有任何动静才提醒「可能卡住了」；有命令在跑时写「一条命令已经跑了 N 分钟，没有输出」。
- **检查没过先自动退回**：开发那一步有检查命令、检查没过（退出码不是 0）时，不送审阅，带着检查输出的末尾退回给同一个开发助手接着改。自动退回和审阅退回合计最多 2 次，到了就交给你，卡片上列出每一轮没过的原因。检查超时照旧直接交给你，写明跑了多少秒。
- **交给你决定的事是一张卡片**：对话里、任务群里、飞书和 Telegram 单聊里是同一张，选了以后那一条跟着更新。
- **更多命令会先问你**：助手跑的 git 命令带 `-c`、`--output`、`--git-dir` 这类参数，或者写法里有引号拼接、转义、续行的，不再当作只读命令直接放行，会先问你。平时的 `git status`、`git log`、`git diff` 不受影响。

## 4. 绑定飞书（可选）

用飞书时，PalDock 用的是**你自己租户里的一个企业自建应用**，通过长连接收消息，不需要公网地址。更详细的截图和说明见 [docs/ops/feishu-app.md](../ops/feishu-app.md)。

1. **建应用**：打开飞书开放平台 → 创建企业自建应用 → 添加应用能力「机器人」。在「凭证与基础信息」里能看到 App ID（`cli_` 开头）和 App Secret。
2. **开权限**（「权限管理」）：
   - `im:message.p2p_msg:readonly`：收单聊消息；
   - `im:message.group_at_msg:readonly`：收群里 @机器人 的消息；
   - `im:message:send_as_bot`：发卡片、更新卡片；
   - `contact:user.base:readonly`（可选）：显示对方名字。不开也能用，名字显示成「飞书用户 …末 6 位」。
   - 不要开「获取群组中所有消息」。
3. **填进 PalDock**：「设置 → 常用设置 → 外部渠道 → 飞书」，填 App ID 和 App Secret，勾选「启用」，点「保存」。
   - 凭据存进系统凭据库（Windows 凭据管理器 / macOS 钥匙串），之后界面上只显示 App ID。
   - 改凭据时 App ID 和 App Secret 要一起填。
   - 状态变成「已连接」才算连上。
4. **事件与回调**：订阅方式都选「长连接」。
   - 事件配置：添加「接收消息 v2.0」（`im.message.receive_v1`）。
   - 回调配置：添加「卡片回传交互」（`card.action.trigger`）。没有这个回调，卡片上的按钮点了没反应。
   - 飞书要求保存长连接设置时已经有程序连着，所以要先做完第 3 步、看到「已连接」，再回来保存这里。
5. **发布**：「版本管理与发布」里创建版本，可用范围选你自己，然后发布。权限和事件的改动，都要发布新版本后才生效。
6. **绑定你自己的账号**：
   1. 在飞书里找到这个应用，打开和机器人的单聊，随便发一句话。
   2. 机器人回一张卡片，上面有配对码（形如 `ABCD-1234`），1 小时内有效。
   3. 在 PalDock「设置 → 待确认的配对」里核对是同一个码，点「确认绑定」。
   4. 飞书里会收到「绑定成功」，这个账号也会出现在「已绑定的账号」表里，状态是「已绑定」。
   - 别人给机器人发消息只会收到配对码；你不在电脑上确认，他就绑不上。
7. **确认通了**：绑定后在单聊里发一句话，会收到一张回执卡，写着已交给协调助手，之后协调助手会在这个单聊里回复你。
   - 还没有项目时，回执写「在个人空间里答复」。
   - 有好几个项目时，发 `/projects` 看编号，用 `/use <编号>` 设默认项目。
8. **解绑**：在「已绑定的账号」里点「解绑」。之后这个账号发来的消息一律拒绝，已经发出的卡片按钮也失效。要重新绑，先点「允许重新配对」，再从第 6 步做一遍。
9. **群聊**：把机器人拉进群，@它说一句话，这个群就会出现在「设置 → 群聊白名单」。
   - 勾选以后，群里 @机器人 的话才会处理，而且发起人必须是已绑定的账号。
   - 群里要先用 `/use` 设好项目，不会接到个人空间。
   - 审批和验收的按钮只发到单聊。

## 5. 绑定 Telegram（可选）

PalDock 用长轮询（`getUpdates`）收 Telegram 消息，不需要公网地址，也**不要**给 bot 设置 webhook，设了会冲突。更详细的说明见 [docs/ops/telegram-bot.md](../ops/telegram-bot.md)。

1. **建 bot**：
   1. 在 Telegram 里找 **@BotFather**（带官方认证标），发送 `/newbot`。
   2. 按提示起显示名称和用户名（用户名必须以 `bot` 结尾）。
   3. 最后它会给一串 token。token 相当于密码，不要发给别人。
   - 建议在 BotFather 里用 `/setjoingroups` 关掉「可被拉进群」，要用群聊时再临时打开。`/setprivacy` 保持默认的 Enable。
2. **填进 PalDock**：「设置 → 常用设置 → 外部渠道 → Telegram」，在「Bot Token」里粘贴 token，勾选「启用」，点「保存」。
   - token 存进系统凭据库，之后界面上不再显示。
   - 状态变成「已连接」才算连上。
3. **代理**：在中国大陆访问 Telegram 需要代理。同一张表单里有「代理（可选）」，**只支持 HTTP 代理**，例如本机代理软件开的 `http://127.0.0.1:7890`（端口以你的软件为准）。
   - 只有 Telegram 走这个代理，飞书和执行器不受影响。
   - 连不上时状态会停在「连接中」「重连中」或「出错」，原因写在状态下面。
4. **绑定你自己的账号**：
   1. 在 Telegram 里搜你的 bot，点「开始」（bot 不能主动给没打过招呼的人发消息）。
   2. 随便发一句话，bot 会回配对码。
   3. 在 PalDock「设置 → 待确认的配对」里核对，点「确认绑定」。
5. **确认通了、解绑、群聊**：和飞书的第 7–9 步一样。
6. **token 泄露了**：在 BotFather 里发 `/revoke` 换一个新 token，再到设置页填新的。

## 6. 数据放在哪、怎么备份

- **数据目录**（第一次打开时选的那个）：
  - `paldock.db`（数据库）；
  - `artifacts/`（检查命令的输出等）；
  - `worktrees/`（每个任务一个工作目录）；
  - `backups/`（备份）；
  - `personal/`（个人空间的目录）。
- **另外有一个只记一行的指针文件** `bootstrap.json`，写的是数据目录在哪里：
  - Windows：`%APPDATA%\PalDock\`；
  - macOS：`~/Library/Application Support/PalDock/`。
- **凭据**（飞书、Telegram）在系统凭据库里，不在数据目录里。执行器的登录信息由 Codex / Claude Code 自己保存。
- **手动备份**：在「任务」页列表底下点「备份数据」，会写到 `数据目录/backups/manual-<时间>/`，包括数据库和 `artifacts/`。PalDock 开着也能备份。
- **升级前自动备份**：数据库结构升级前，会自动备份到 `backups/paldock-v<旧版本>-<时间>.db`（只有数据库）。
- **不在备份里的**：worktree 里没提交的改动、执行器自己的会话记录、凭据。
- **从备份恢复、卸载**：见 [docs/ops/backup-and-uninstall.md](../ops/backup-and-uninstall.md)。卸载只删程序，不删数据目录。

## 7. 设置页「关于」

设置页最下面写着「PalDock <版本> · 数据库第 N 版」。报问题时请把这一行一起发过来。

## 8. macOS 上还没验证过的功能

macOS 版只在 GitHub 的 macOS 构建机上打包，并做了「能启动、本地服务起得来、能正常退出」的检查。离线自动测试在 macOS 上能跑通，但下面这些没有在真实的 Mac 上用过：

- **执行器路径查找**：从「应用程序」打开时拿到的 `PATH` 很短，Codex 很可能找不到（见 2.1）。Claude 桌面版自带那份 Claude Code 在 Mac 上的位置没验证过。
- **托管进程和进程树收尾**：助手交给 PalDock 起的常驻进程、长任务，以及叫停、退出时按进程树结束。Mac 上只有自动测试，没有真机验证。
- **防休眠**：「长任务运行时不让电脑自动睡眠」。
- **托盘**：Mac 上是菜单栏图标，「关窗口后留在托盘」「开机启动，直接进托盘」的行为没验证。设置里「开机启动」的说明写「登录电脑后在后台启动」，两个系统同一句。
- **桌宠窗口**：透明窗口、置顶、鼠标穿透、全屏时变淡，在 Mac 上都没试过。
- **只读和目录隔离**：只在 Windows 上实测过，Mac 上角色表写「未验证」。
- **钥匙串**：飞书、Telegram 凭据写进钥匙串的代码有自动测试，没有在真机上走过一遍。
- **应用图标、签名**：没有 Apple 开发者签名和公证，用的是默认图标。

遇到问题请把「关于」那一行、操作步骤和屏幕上的原文发给我们。
