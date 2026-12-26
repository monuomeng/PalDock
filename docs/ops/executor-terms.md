# 执行器的登录和名字怎么用

PalDock 自己不带模型，干活的是你电脑上的 Codex 和 Claude Code。这一页写它们的条款说了什么、PalDock 现在怎么做、公开发布前还差什么。2026-12-24 查的，条款会变，每次发布前重看一遍（[发布一个版本](release.md)）。这是我们读条款的理解，不是法律意见。

## PalDock 现在怎么做

- 不带、不改、不代装这两个程序。你自己按官方的办法装，PalDock 只是在你电脑上启动它们。
- 登录在它们自己的流程里做。PalDock 不收、不存、不转发登录信息，也不替谁付钱或转卖额度；用量记在你自己的账号上。
- 界面和文档里提到 Codex、Claude Code，只用文字说明「用的是哪个」。不用它们的标志，不说自己是它们的产品或合作方。

## 条款说了什么

| | 说法 | 来源 |
|---|---|---|
| Claude Code：你自己登录 | 不妨碍用户用自己的 Claude 订阅登录没改过的 Claude Code | [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) |
| Claude Code：做产品的人 | 应当用 API Key 或云厂商的登录；不能在自己的产品里提供 Claude.ai 登录，也不能替用户用订阅额度转发请求；不能收集、保存登录信息 | 同上 |
| Claude Code：产品里预装或运行它 | 要同意 Commercial Terms；程序不能改，也不能去掉或限制它自带的任何一种登录方式；每个用户用自己的账号付费 | 同上 |
| Claude 的名字 | 可以用文字如实说「运行 Claude Code」；不能放进自己的产品名、标志，或者让人以为是 Anthropic 做的、认可的 | 同上 |
| Codex：ChatGPT 套餐 | 开源的、装在用户自己电脑上的应用有公开的接法；收费的或托管在远处的要另外申请 | [Sign in with ChatGPT 文档](https://developers.openai.com/siwc/llms-full.txt) |
| Codex：接的时候要报名字 | `clientInfo` 写自己应用的固定名字 | [Codex app-server](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server) |

## 还没有定论的

公开发布前要由负责人定，自己一个人用不受影响：

1. **PalDock 算不算「在产品里运行 Claude Code」。** 它不预装，但会启动。算的话要同意 Commercial Terms。条款页写着拿不准可以问 Anthropic 的销售。
2. **环境变量里的 API Key 传不进去。** PalDock 只给执行器传列在名单里的环境变量，`ANTHROPIC_API_KEY`、`OPENAI_API_KEY` 不在里面。在执行器自己的登录里设的 API Key 不受影响。上面写着「不能限制自带的登录方式」，公开发布前要不要放行得定一下。放行以后，电脑上恰好设过这个变量的人，会从用订阅变成按 API 计费。
3. **Codex 的接法。** 上面那条说的是应用自己拿登录信息去接。PalDock 用的是用户已经登录好的 Codex，没有找到专门说这种情况的条款。

## PalDock 这个名字

有同名的产品，现在只当工作名用。商标、域名和应用商店里的重名还没有查过，公开发布前要查。

## 给维护的人

环境变量的名单在 `packages/platform/src/child-env.ts`。
