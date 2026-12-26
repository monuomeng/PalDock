# 搭档坞 PalDock

本地优先的 AI 桌面助手与多会话协作平台。用户可以通过桌面界面或授权的外部聊天渠道发起任务，由协调助手分派给拥有独立会话的专业助手；执行器可接入本地 Codex、Claude Code 或其他兼容能力。

> 当前阶段（2026-12-24）：Windows 上能日常用，还没有正式版。正在收 0.5.0（个人事务与项目跟进）和 0.6.0（稳定与发布）。macOS 是实验性支持，没有在真机上用过。进度见 [项目演进总表](docs/roadmap.md)。

能做什么：

- **派活**：在对话里说要什么，协调助手拆成计划，你点头后派给开发、测试、审阅这些助手；提交、推送、改外面的东西，认得出来的先来问你。
- **记事**：待办、到点提醒、偏好、免打扰，整句说就记下，不花模型额度。
- **盯项目**：每个项目的阶段、健康和依据，每天一份简报，GitHub 上有新动静告诉你。
- **随手叫**：桌宠、托盘，或者从飞书、Telegram 发消息（Telegram 只实测过能连上，见[兼容表](docs/ops/compatibility.md#渠道)）。

## 开始用

目前没有公开的安装包，要自己从源码打包（见下面「开发」）。

- [上手指南](docs/guide/getting-started.md)：安装、接执行器、说第一句话
- [出问题了怎么办](docs/guide/troubleshooting.md)、[已知限制](docs/guide/known-limits.md)、[数据、备份与卸载](docs/ops/backup-and-uninstall.md)
- [能用在哪些版本上](docs/ops/compatibility.md)、[变更记录](CHANGELOG.md)

干活要靠你自己装好并登录的 Codex 或 Claude Code。PalDock 不带它们，也不碰登录信息；它们各有自己的条款，见 [执行器的登录和名字怎么用](docs/ops/executor-terms.md)。PalDock 和 OpenAI、Anthropic 没有关系。

## 开发

需要 Node 24 以上和 pnpm：`pnpm install`，然后 `pnpm build`、`pnpm test`。桌面冒烟：`node scripts/ux/e2e-smoke.mjs`（用模拟执行器，不花额度）。打 Windows 安装包的步骤见 [发布一个版本](docs/ops/release.md)。真实 Codex 的用例要自己打开，会花少量额度：`PALDOCK_LIVE_CODEX=1 pnpm exec vitest run tests/live`。

## 文档入口

- [文档目录](docs/README.md)：目录结构与每轮开发写哪些文档
- [项目演进总表](docs/roadmap.md)：一期 / 二期、各阶段与工作项状态
- 各阶段：[P0 技术验证](docs/phases/p0-technical-validation/README.md)、[P1 本地最小产品](docs/phases/p1-local-mvp/README.md)、[P2 外部渠道](docs/phases/p2-external-channels/README.md)、[P3 多助手协作](docs/phases/p3-multi-assistant/README.md)、[P4 桌面入口与打扰规则](docs/phases/p4-desktop-pet/README.md)、[管理端改版](docs/phases/admin-ux/README.md)、[P5 个人事务与项目跟进](docs/phases/p5-personal-assistant/README.md)、[P6 稳定与发布](docs/phases/p6-stability-release/README.md)
- 产品与设计：[产品范围与验收](docs/design/01-product.md)、[架构、模块与数据](docs/design/02-architecture.md)、[桌宠统筹与助手会话设计](docs/design/03-assistant-orchestration.md)、[安全、隐私与测试](docs/design/04-security-quality.md)、[Codex 与 Claude 协作开发规范](docs/design/05-ai-collaboration.md)、[外部项目调研与授权](docs/design/06-references.md)、[权限矩阵](docs/design/07-permission-matrix.md)
- 架构决策记录：[ADR 0001 初始架构](docs/adr/0001-initial-architecture.md)、[ADR 0002 进程拓扑、任务板编排与多平台边界](docs/adr/0002-process-topology-and-task-board.md)
- 操作指南：[配置飞书自建应用](docs/ops/feishu-app.md)、[建一个 Telegram bot](docs/ops/telegram-bot.md)、[发布一个版本](docs/ops/release.md)

## 现阶段约定

首发目标为 Windows 本地体验，架构同时支持 macOS 作为主机、iOS 作为远程客户端（见 ADR 0002）；采用 Electron + TypeScript + SQLite，具体版本通过 P0 技术验证确定。模型可能在云端运行，“本地优先”描述的是应用和用户数据的默认部署位置，不承诺完全离线。

项目目录由用户选择，安装文件优先允许用户选到 D 盘；不得将业务项目默认放到系统目录。仓库默认不收集遥测，后续如需增加须明确说明并征得用户同意。

产品名称与已有同名产品重合，目前仅作为工作名；公开发布前另行检索商标、域名与分发平台名称。以 [Apache-2.0](LICENSE) 开源（2026-11-25 决定，此前 2026-11-23 定为暂不开源）；只引入宽松许可（MIT、BSD、Apache-2.0 等）的依赖，不复制 GPL / AGPL 代码或来源不明的素材。
