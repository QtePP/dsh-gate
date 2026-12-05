# Changelog

## 1.2.0 — 2026-12-05

**补上生命周期缺口：门禁能退休，写错证法不再变成永久噪音。**

- 新增 `gate_retire`（第 5 个工具）：退休 ≠ PASS。必填 `reason`，可选 `supersededBy`；从开放集移除、停止提醒；台账追加一条 `action:"retire"` 生命周期记录。只允许退休 open 门禁（closed 不能再退）。
- `gate_open` 现在**直接拒绝 `attest` 义务**：自述永远无法满足门禁（`WEAK_ONLY` 恒真），声明它等于开一扇永远关不上的门。要留声明写在 `gate_prove` 的 note。
- `gate_verify` 认识 `retired`：返回 `verdict:"RETIRED"` + 退休原因，不再要求补证据。
- `gate_prove` 对非 open 门禁统一报 `is <status>`，不再只挡 closed。
- 生命周期记录不参与证据判定、不触发「未知义务」告警。
- 单测 23 → 25（退休必填原因、退休后提醒清空、生命周期记录不入证据/不告警）。
- 起因：工作区 `g20261204142102-7869` 因一条 `attest` 义务开了 15 小时、1/2 卡住；同判据的另一扇用 `command` 义务早已 closed。


## 1.1.0 — 2026-12-05

**把插件收成「收尾的一张收据」**（用户意见：流程感太重会压住模型自己发挥）。

- 工具面 6 → **4**：`gate_close` 并入 `gate_verify(close:true)`；`gate_ledger` 并入 `gate_status(evidence:true, limit)`。
- 提醒文案改为**纯事实**，不再出现「Run gate_verify, then gate_close」这类流程指令。
- 修复：插件 reload 后 `agent.ctx` 的提醒注册泄漏，旧闭包残留导致提醒一直是旧文案。
- 修复：`reminders` / `sections` 两个 Map 的声明在一次手工补丁里漏掉，`agent/created` 抛 `ReferenceError` 被 `catch` 静默吞掉（表现为子代理收不到提醒）。
- 新增 attach-time 注入：单步执行的子代理也能收到提醒，不必等到下一个 pre-step。
- 单测 22 → 23（新增「提示不发布流程指令」断言）。

## 1.0.0 — 2026-12-04

首个版本：`gate_open` / `gate_prove` / `gate_verify` / `gate_close` / `gate_status` / `gate_ledger`。

- 义务在开单时冻结证法（command / file / attest）。
- 证据由插件执行：exit code、stdout/stderr sha256、文件 sha256、工作区指纹（git HEAD+porcelain 或非 git 有界遍历）、耗时、会话 id。
- 判据：`MISSING_EVIDENCE` `COMMAND_FAILED` `STALE_EVIDENCE` `FILE_MISSING` `FILE_CHANGED` `WEAK_ONLY` `EVIDENCE_BEFORE_OPEN`。
- 自述（attest）只记 weak，永不通过；关门必须复核 PASS。
- 台账 `<workspace>/.dsh-gate/ledger.jsonl`（gitignored）。
- 双通道提醒：`systemPrompt.context`（主会话）+ `agent/pre-step → agent.inject`（子代理）。
