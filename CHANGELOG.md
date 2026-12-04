# Changelog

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
