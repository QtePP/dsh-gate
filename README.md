# @local/dsh-gate — 交付门禁

[![test](https://github.com/QtePP/dsh-gate/actions/workflows/test.yml/badge.svg)](https://github.com/QtePP/dsh-gate/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

> 「做完了」不再是模型的一句话：先声明怎么证明，由框架自己去跑，自述和过期证据都不算数。

这是 DSH Desktop profile 的一个 host 插件，和 `@local/redline-guard`、`@local/dsh-brain`、`@local/gate-audit` 同一套本地插件约定（只依赖 Node 内置模块 + 相对文件，不 import `@deepseek-ai/*`）。

## 为什么做

AgentMaison 的 harness 用「独立 verifier + 证据 manifest + 过期即拒」解决同一个问题：模型说「测试通过 / 已修复 / 构建成功」时，你没法区分「真跑了且成功」「跑了但失败」「根本没跑」。本插件把这条纪律压到日常会话里：

- **开单时钉死证法**（`expect`），不给事后换弱证明的空间；
- **证据由插件执行**（命令 exit code、文件 sha256），模型传来的数字不算；
- **证据带工作区指纹**（git HEAD + porcelain，或非 git 目录的有界 path/size/mtime 遍历），工作区一动旧证据即失效；
- **自述只记 `weak`**，永远不满足门禁；
- **关闭必须复核**，`gate_close` 自己重跑一遍判定，失败就拒绝；
- **全程台账**（`.dsh-gate/ledger.jsonl`），事后可审计。

## 工具

| 工具 | 作用 |
|---|---|
| `gate_open` | 开门禁，冻结义务列表（`command` / `file` / `attest`） |
| `gate_prove` | 执行声明的证明，写台账（exit code、哈希、指纹、耗时、会话 id） |
| `gate_verify` | 复核，返回 PASS/FAIL 与 blocker；`close: true` 时通过即关门，不通过则返回 blocker 且保持 open |
| `gate_retire` | 退休一扇永不该关的门禁（证法写错 / 需求取消 / 被新门禁取代）：记必填原因 + 可选 `supersededBy`，**不是 PASS**，只是退出开放集 |
| `gate_status` | 列出门禁与每条义务状态；`evidence: true` 附最近台账记录（审计用） |

Prompt 提醒：只在**该会话工作区有未关闭门禁**时通过 `agent.ctx.systemPrompt.context()` 注入（运行时上下文，不重建前缀缓存）；没有门禁返回空串，不占 token。

## 判据（blocker）

`MISSING_EVIDENCE` · `COMMAND_FAILED` · `STALE_EVIDENCE` · `FILE_MISSING` · `FILE_CHANGED` · `WEAK_ONLY` · `EVIDENCE_BEFORE_OPEN`

## 安装

```bash
# 已装在 desktop profile（link 到本目录）：
dsh plugin list | grep dsh-gate
```

从零安装：Plugins → Add plugin 选本目录，或 `plugin_manager install_bundle` 指向绝对路径。启用/停用：

```bash
# 通过 plugin_manager set_plugin: include:dsh-gate
```

## 开发

```bash
cd /Users/apple/dsh-gate
npm test          # 22 个纯逻辑用例，不需要 DSH 安装
```

文件：

- `index.js` — host 半：6 个工具、子进程执行、agent 作用域提示注入
- `lib/core.js` — 纯逻辑：门禁状态、证据、指纹、判定、台账（可单测）
- `test/core.test.mjs` — 22 用例
- `docs/DETAIL.md` — 插件详情页文本（中文）
- `docs/ACCEPTANCE.md` — 真机（本机）验收记录

## 边界

- 挡「不小心」，不挡「有意」：能改 `.dsh-gate/ledger.jsonl` 的人能伪造证据。
- 非 git 目录的指纹是有界遍历（3000 文件，跳过 `.git`/`node_modules`/`.build` 等），不是全量哈希。
- 每条证据只管一次证明；重跑会追加新记录，判定取最新非 weak 记录。
- `attest` 默认允许记录但永不通过；`config.allowAttest: false` 可直接拒绝。
- 命令不走 shell（argv 数组）；要管道请显式 `["sh","-c",...]`。
- 指纹在**证明完成之后**采集：会写工作区的构建命令不会自我失效（这是 E2E 抓出来的真实 bug，已修）。

## 仓库与同步

- 独立公开仓库：<https://github.com/QtePP/dsh-gate>
- 源码主仓：`~/大肥鱼/dsh-gate`（随大肥鱼仓版本化；profile 也 link 到这里）
- 发布：`git subtree push --prefix=dsh-gate dshg main`（remote `dshg` 指向上面的仓库）——单源，不维护第二份拷贝
- 安装：`plugin_manager install_bundle` 指向本目录（已装则跳过）；卸载：`remove_bundle @local/dsh-gate`
- 数据：`<workspace>/.dsh-gate/`（gitignored，本机证据，不跨机器）

MIT.
