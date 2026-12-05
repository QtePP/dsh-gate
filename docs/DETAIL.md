# 交付门禁（Delivery gates）

这个插件把「做完了」从一句话变成一条可核验的边界：**先声明怎么证明，再由框架自己去跑，自述和过期证据都不算数。**

## 它解决什么问题

模型很容易在收尾时说「测试通过」「已修复」「构建成功」。这些句子无法区分三件事：

1. 它真的跑了验证，且结果是成功；
2. 它跑了验证，但结果失败，只是描述得乐观；
3. 它根本没跑，只是把计划写成了完成态。

AgentMaison 的 harness 对这件事的答案是「独立 verifier + 证据 manifest + 过期即拒」。这个插件把同一套纪律搬进 dsh，但缩小到能在任何会话里随手用：**门禁 = 一组义务（obligation），每条义务在开单时就被钉死「用什么方式证明」**。

## 工作方式

```
gate_open(title, obligations[])
   每个 obligation 声明 expect:
     { mode: "command", argv: [...], expectExit: 0 }   ← 框架自己 spawn，取 exit code
     { mode: "file", path: "dist/app.hap" }            ← 框架自己算 sha256
     { mode: "attest" }                                ← 自述，永远记为 weak，不通过
gate_prove(gate, obligation)   ← 插件执行证明，把 exit code / 哈希 / 工作区指纹写进台账
gate_verify(gate)              ← 复核：证据在不在、对不对、还新不新鲜
gate_verify(gate, close:true)  ← 复核并通过才关门；不通过返回 blocker，门保持开
gate_retire(gate, reason)      ← 退休：证法写错/需求取消/被取代时不冒充 PASS，退出开放集
```

关闭之后 `gate_status(evidence:true)` 里能翻出完整记录：时间、命令、退出码、stdout 哈希、工作区指纹、会话 id。改台账不会改变任何结论——结论是重新算出来的。

## 判据（blocker）

| 判据 | 含义 |
|---|---|
| `MISSING_EVIDENCE` | 这条义务没有证据 |
| `COMMAND_FAILED` | 命令退出码与声明的 `expectExit` 不一致 |
| `STALE_EVIDENCE` | 证据是在工作区某个状态拍的，之后工作区变了（git HEAD 或 porcelain 变了） |
| `FILE_MISSING` / `FILE_CHANGED` | 声明的文件不存在，或哈希对不上 |
| `WEAK_ONLY` | 只有自述（`attest`），自述永远不足以关闭门禁 |
| `EVIDENCE_BEFORE_OPEN` | 证据时间早于门禁开启时间（回放旧输出） |

## 使用示例

```
1. gate_open  title: "登录页可用"
   obligations:
     - { id: "build", statement: "hvigor 构建通过", expect: { mode: "command", argv: ["hvigorw", "assembleHap"], expectExit: 0 } }
     - { id: "screenshot", statement: "登录页截图存在", expect: { mode: "file", path: "artifacts/login.png" } }
2. 干活
3. gate_prove gate: "...", obligation: "build"
4. gate_prove gate: "...", obligation: "screenshot"
5. gate_verify gate: "..."
6. gate_close  gate: "..."
```

## 两个实现细节（都是实测改出来的）

1. **指纹在证明完成之后采集**。第一版在跑命令前取指纹，结果任何会写工作区的命令（构建、快照）都会把自己判成「过期」。现在记录的是「证据拍下时工作区的状态」。
2. **提醒走双通道**。`agent.ctx.systemPrompt.context()` 对子代理不通（实测），所以同时挂 `agent/pre-step` + `agent.inject()`；只在摘要变化时注入，没有未关闭门禁时一个字都不发。

## 边界与限制

- **证据由插件执行**，不接受模型传入的 exit code/哈希；但工作区指纹只覆盖 git 工作树（或非 git 目录的路径+大小+mtime 有界遍历，上限 3000 文件），不是密码学意义上的防篡改。
- **它挡的是「不小心」，不挡「有意」**：能改 `.dsh-gate/ledger.jsonl` 的人也能伪造证据；这与 AgentMaison 自己承认的同一条边界一致。
- `attest` 义务默认允许记录但永不通过；可在配置里 `allowAttest: false` 直接拒绝。
- 门禁按工作区目录隔离（默认 `<workspace>/.dsh-gate/`），不跨目录复用。
- 命令不经过 shell（argv 数组），需要管道/重定向时请显式包一层 `sh -c`。
- 运行 `gate_prove` 的命令与当前会话共享执行世界（有 `ctx.subprocess` 时走它，否则用普通子进程）；沙箱与审批策略由宿主决定，本插件不绕过。
- Prompt 提醒只在**存在未关闭门禁**的会话里注入（`agent.ctx` 作用域），不会给无关会话加固定 token。

## 配置

```yaml
- id: dsh-gate
  name: '@local/dsh-gate'
  config:
    ledgerDir: .dsh-gate
    maxOutputBytes: 65536
    timeoutMs: 180000
    allowAttest: true
```
