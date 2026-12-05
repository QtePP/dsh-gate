# 验收记录 · @local/dsh-gate 1.0.0

时间：2026-12-04 22:0x–22:2x（Asia/Shanghai）
环境：DSH Desktop profile `desktop`，`DSH_HOME=/Users/apple/.dsh`，插件源码 `/Users/apple/dsh-gate`（link 安装）
验证者：本次会话（lead），全部在真实 profile 上执行，非 mock。

## 1. 安装与激活

| 步骤 | 结果 |
|---|---|
| `install_bundle` 首装 | **failed**：`ERR_MODULE_NOT_FOUND: @deepseek-ai/schemastery`（本地插件约定不解析 dsh 自带包） |
| 改写为无依赖实现（Node 内置 + 相对文件） | 通过 |
| `set_bundle @local/dsh-gate enabled=true` | `application: applied` |
| 首轮工具注册 | 6 个里只活 4 个：`gate_prove` / `gate_ledger` 的 `type: ['integer','null']` 被 schema 校验拒绝（异常被 catch，静默降级） |
| 改为普通类型后 reload（`set_plugin include:dsh-gate` false→true） | **6/6 工具全部可见**：`gate_open` `gate_prove` `gate_verify` `gate_close` `gate_status` `gate_ledger` |

## 2. 单测

```
node --test test/core.test.mjs
ℹ tests 22  ℹ pass 22  ℹ fail 0
```

覆盖：id 校验、expect 归一化、缺失证据、自述 weak、命令通过/非零退出、指纹过期、证据早于开单、文件缺失/变更、attest 恒 weak、台账坏尾行、排序与 limit、prompt 文本、close 拒绝/接受、status 计数、最新证据选择、未知义务告警、非 git 目录指纹变化、渲染。

## 3. 端到端（真实工具调用，工作区 `/tmp/gate-e2e`）

### 3.1 混合证据门禁 `g-e2e-a`（预期 FAIL）

开单 4 条义务：`ok-exit`(command)、`bad-exit`(command, `sh -c 'exit 3'` 但 expectExit 0)、`artifact`(file)、`self-claim`(attest)。

逐条 `gate_prove` 输出：

```
ok-exit: proven (mode command, exit 0, 56ms)
bad-exit: not proven (mode command, exit 3, 5ms)
artifact: proven (mode file, exit -1, 0ms)
Recorded a self-report for self-claim; it does not satisfy the gate.
```

`gate_verify`：

```
Gate g-e2e-a — FAIL (4 obligations)
- ok-exit: met @ 2026-12-04T14:16:56.358Z
- bad-exit: unmet
- artifact: met @ 2026-12-04T14:16:56.432Z
- self-claim: weak
Blockers:
- COMMAND_FAILED [bad-exit] exit 3, expected 0
- WEAK_ONLY [self-claim] only a self-report exists …; self-reports never satisfy a gate
```

`gate_close`：**被拒绝** `Error: gate g-e2e-a cannot close: COMMAND_FAILED [bad-exit], WEAK_ONLY [self-claim]`

改坏 `artifact.txt` 后再次 `gate_verify`：

```
- STALE_EVIDENCE [ok-exit] workspace changed after the proof (fs:b7fdbe… → fs:20719a…)
- FILE_CHANGED [artifact] artifact.txt no longer matches the proven hash
```

### 3.2 可通过门禁 `g-e2e-b`（预期 PASS）

`build` 义务的命令会写一个文件进工作区，用于验证「指纹在证明之后采集」的修复。

```
build: proven (mode command, exit 0, 55ms)
artifact: proven (mode file, exit -1, 0ms)
Gate g-e2e-b — PASS (2 obligations)
Gate g-e2e-b closed PASS at 2026-12-04T14:17:25.295Z.
```

（修复前：`gate_prove` 在跑命令**之前**取指纹，任何写工作区的构建都会把自己判成 `STALE_EVIDENCE`；E2E 首轮复现，已改为命令结束后采集。）

### 3.3 git 工作区指纹（第二个工作区 `/tmp/gate-git`）

`git init` + 一次提交后开 `g-git`（命令义务 `git rev-parse HEAD` + 文件义务 `a.txt`），台账里两条证据的指纹均为 `kind: git`：

```
git-ok git git:55814b73291825f0495f…     ← HEAD + porcelain 哈希
tracked-file git git:55814b73291825f0495f…
gate_verify → PASS
```

随后提交一次改动（HEAD 变化）再复核：

```
Gate g-git — FAIL (2 obligations)
- git-ok: unmet
- tracked-file: met @ …
Blockers:
- STALE_EVIDENCE [git-ok] workspace changed after the proof (git:55814b73… → git:27148d6e…)
gate_close → Error: gate g-git cannot close: STALE_EVIDENCE [git-ok]
```

语义正确：命令证据随 HEAD 失效，而 `a.txt` 没变，所以文件证据仍成立。

### 3.4 落盘与状态

```
.dsh-gate/gates/g-e2e-a.json   status=open
.dsh-gate/gates/g-e2e-b.json   status=closed, verdict=PASS
.dsh-gate/ledger.jsonl         6 条记录（含 weak 一条）
```

`gate_status`：

```
g-e2e-a "E2E gate A — mixed evidence" open: 3/4 proven; unproven: self-claim
g-e2e-b "E2E gate B — passing path" closed: 2/2 proven
```

`gate_ledger` 输出 6 行带 exit code / sha / WEAK 标记的摘要；原始 JSONL 含 `argv`、`fingerprint`、`sessionId`、`stdoutSha256` 等字段。

## 4. 与实际执行世界的衔接

本 profile 挂了 `@deepseek-ai/dsh-subprocess-local`，`gate_prove` 走的是 `ctx.subprocess.spawn`（不是 Node 兜底 `execFile`）；stdout/stderr 由 `collected` 读取并按 `maxOutputBytes` 截断。

## 5. 未验证 / 已知边界

- **Plugin Manager 里的本地化标题、描述、详情页、图标渲染未做视觉核验**（本会话无浏览器控制）：`locale/en.json`、`locale/zh.json`、`docs/DETAIL.md`、`icon.svg` 均已就位且 JSON 可解析、图标为合法 SVG，但「用户看到什么」未肉眼确认。
- **主会话的 `systemPrompt.context` 通道**未在本会话取证（本会话的 agent 在插件加载前就已创建，`agent/created` 不会为它重放）；子代理通道已实测（§6）。
- 非 git 目录指纹上限 3000 文件、跳过 `node_modules`/`.build` 等目录（`fs:` 分支已在 §3.1/3.2 验证，git 分支已在 §3.3 验证）。
- 能改台账的人能伪造证据：本插件挡「自述与过期」，不挡「有意篡改」。

## 6. Prompt 提醒实测（两个子代理，同一工作区）

**第一轮（只用 `systemPrompt.context` 通道）：没有。** 子代理 `gate-probe` 回报「上下文里没有这段文字」。与 `@local/dafish` 的实测结论一致：`systemPrompt.context` 对子代理不通。

**修复**：补 `agent.ctx.on('agent/pre-step')` + `agent.inject(contextMessage(text))` 持久通道（摘要变化才注入，不是每步都灌）。

**第二轮（双通道）：有，逐字如下。** 子代理 `gate-probe2`（cwd=`/tmp/gate-e2e`，`g-e2e-a` 未关）抄回：

```
Open delivery gates in this workspace (1). A gate closes only on machine evidence this harness produced; a self-report never counts.
- g-e2e-a "E2E gate A — mixed evidence": 3/4 obligations have evidence; still unproven: self-claim (attest). Run gate_verify, then gate_close.
```

并正确回答「1 个未关闭门禁、4 条义务、3 条有证据、未证明的是 attest 类型的 self-claim」。

## 7. 结论

- 门禁语义、证据执行、指纹时点、陈旧拒绝、自述降级、台账落盘、6 个工具注册、子代理可见提醒：**已在本机真实验证**。
- 唯一未取证的两项：Plugin Manager 的视觉呈现（无浏览器控制）、主会话 context 通道（会话早于插件加载）。均已如实记录，未宣称通过。


## 8. v1.1.0 — 收成「收尾的一张收据」（2026-12-05）

按用户意见砍掉过程感，只约束「声称做完了」这一句：

| 改动 | 前 | 后 |
|---|---|---|
| 工具数 | 6 | **4**：`gate_close` 合并进 `gate_verify(close:true)`；`gate_ledger` 合并进 `gate_status(evidence:true)` |
| 提醒文案 | 「Run gate_verify, then gate_close」 | 纯事实：「3/4 proven; unproven: self-claim (attest)」——走哪步由模型自己决定 |
| 单测 | 22 | **23**（新增「提示不发布流程指令」断言），23/23 通过 |
| 版本 | 1.0.0 | 1.1.0 |

### v1.1.0 的实测证据（2026-12-05）

- 工具面：重载后实际 schema 只剩 4 个（`gate_open` / `gate_prove` / `gate_verify` / `gate_status`）；`gate_verify(close:true)` 在仓库门禁 `g-trim-4tools` 上一次通过并关门（不再需要 `gate_close`）。
- 提醒文案：主会话与子代理都收到**纯事实**版本，逐字：
  `Open gates in this workspace (1). Evidence is recorded by the harness; self-reports never count.`
  `- g-child "…": 0/1 proven; unproven: self (attest)`
- 过程中抓到并修掉两个真 bug：
  1. **重载泄漏**：`agent.ctx` 上的提醒注册从未被释放，插件 reload 后旧模块的闭包仍在，提醒一直是旧文案（还在教 `gate_close`）。修法：存 disposer、`agent/disposed` 与插件 `ctx.effect` 清理、reload 后对 `agents.list()` 重新武装。
  2. **补丁漏声明**：`reminders`/`sections` 两个 Map 的声明在一次手工补丁里漏掉，`attachReminder` 第一行就 `ReferenceError`，被 `agent/created` 的 `catch` 静默吞掉——表现是「子代理收不到提醒」。用临时 `debug.log` 定位（reload 后删掉诊断代码）。
- 单测 23/23（新增「提示不发布流程指令」断言）。

## 9. v1.2.0 — 退休路径（2026-12-05）

- 触发：工作区 `g20261204142102-7869` 用 `attest` 义务开单——命令义务已证，attest 按判据恒 weak，门禁开了 15 小时卡在 1/2；同判据另一扇 `g20261204162027-gjcf` 用 command 义务早已 closed。
- 新增 `gate_retire`：**退休 ≠ PASS**；`reason` 必填，可选 `supersededBy`；台账追加 `action:"retire"` 生命周期记录（不参与证据判定、不触发未知义务告警）；只允许 `open` 门禁退休。
- `gate_open` 现在直接拒绝 `attest` 义务（自述永远无法满足门禁）；`gate_verify` 对 retired 返回 `verdict:"RETIRED"`；`gate_prove` 对非 open 统一报 `is <status>`。
- 实测：`g20261204142102-7869` 退休成功（`supersededBy: g20261204162027-gjcf`），`gate_status` 显示 `retired: 1/2`，大肥鱼工作区**已无 open 门禁**。
- 收尾门禁 `g-v120-close`（插件目录）：`unit` / `health` / `surface` / `CHANGELOG.md` 四条义务全 PASS 后 `close:true` 关门。
- 单测 23 → 25；新增 `test/assert-surface.mjs`（断言工具名恰为 open/prove/verify/retire/status），替代内联 `node -e`，规避深层 JSON 转义导致的 tool input 解析失败。
