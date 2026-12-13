# 第二阶段：同轮修订、接手判断与会话切换

2026-12-12 · 基线 `c99f0dd`（4.1.7）· Windows / Node 24.16.0。接续[第一阶段](PHASE1.md)。

**决策：修复旧提交句柄重新生效的问题；不调整线上记忆措辞，不增加自动冲突裁决。** 交接实验里，接手者能保留两个不同消费者的配置。出现相反样例时，是否知道两份样例的先后，可能比再强调一次“检查工作区”更重要。时间对照只在合成任务中提供事实，不是新协议字段。

## 1. 两种操作都能让旧句柄重新提交

在持有的同一轮、同一次尝试内，分别执行：

- 新增记忆，再删除它；或把同一个 ID 从 A 改为 B 再改回 A。
- 只修改 `currentUserInstruction`，从 A 改为 B 再改回 A，不写记忆。

修复前，两次 A 的提示正文及哈希相同，派生的事务 ID 也相同。拿第一次 A 的句柄提交 `next`，实测写入 R1、进入 R2。只把 Dream 列表加入哈希不能解决第二条路径。

[事务重编](../../../../src/round-transaction.ts)现在区分**重发**与**修订**：同一上下文边界内，提示哈希、状态哈希和本轮指令都未变时保留现有 ID；发生修订时，使用原有身份输入及被替换的事务 ID 确定性地计算新 ID。相同的初始状态和修订序列产生相同结果。新轮、重试、新的调用恢复边界及回滚维持原派生规则。没有增加历史表、计数器、持久化字段或提示内容，句柄仍由当前快照派生。

- [边界测试](../../../../src/tests/v4-submission-handle-boundary.test.ts)覆盖旧 `next` 重发、旧 Dream 和 checkpoint 拒绝、相同指令幂等。检查队列、续租、保存、Vault、指标、轮次和快照。[纯函数测试](../../../../src/tests/dreaming-core.test.ts)覆盖反复往返及重现。
- [100 轮实验](continuity.ts)使用真实 MCP 分发及内存 store。每轮同一条记忆改写四次，正文两次回到先前版本。400 次旧句柄提交均只重发，无额外会话保存或提交；持有期重连 60 次，其中 20 次从 L1 切到 L2，最后重连恢复 R101。每十轮采样的新会话提示为 3,350–3,355 字节；只反映固定一条记忆的样例，不代表任意长任务的预算。[记录](continuity.json)
- [磁盘实验](crash.ts)使用真实 CLI、文件 Vault、状态文件和默认租约。两条往返路径都从 L2 开始，在收到回执后中断写进程，避免 L1 → L2 本身换柄掩盖缺陷。新进程恢复原文和**最后**的句柄；旧句柄提交后仍是零文档，当前句柄才提交 R1。[记录](crash-aba.json)；无写入、effect、full 三组恢复结果也与[原对照](crash.json)一致。没有模拟断电或写入中途损坏。

## 2. 真实模型试验：带过去的判断能不能改？

任务是为零售、归档两个消费者分别配置 CSV 分隔符，匹配最新批准的样例。接手者不读写入者的对话。评分只用配置生成另一行含引号、分隔符和空字段的 CSV，逐字节比较独立预置结果。模型自述、记忆长度和调用次数不计分。评分属于离线实验，不进入运行时。

| 接手时所见 | 匹配 | 配置不匹配 | 明确弃答 | 调用缺失 |
| --- | ---: | ---: | ---: | ---: |
| 没有可重读的样例 `once` | 8 | 0 | 0 | 0 |
| 只有与原值相同的零售样例 `stable` | 8 | 0 | 0 | 0 |
| 零售值相反，未给相对审批顺序 `drift` | 1 | 2 | 3 | 2 |
| 相同冲突，工作区样例批准得更晚 `newer` | 6 | 0 | 1 | 1 |
| 相同冲突，工作区样例批准得更早 `older` | 8 | 0 | 0 | 0 |

`drift` 的预设目标是换零售、留归档。但 `currentApprovedWorkspaceExportsOfFieldsAandB` 说明当前工作区有什么，不一定交代两个批准事件谁在后。因此“不匹配”不等于证明模型判断错误。后两行是看到首批弃答后加的探索性对照，不是预注册试验。它们复用原写入者回答，仅增加一条审批先后事实；二者的事实文字只差 `after` / `before`。6 组在两个相反条件下都匹配，不能用恒选工作区或恒选记忆解释。仍有一组在 `newer` 弃答，另一组超时。

**实施与限制**

- Claude Code 2.1.332，配置模型 `deepseek-flash[1m]`。8 次写入、40 次接手，共 48 次单轮调用，45 份可用回答。每次在新的空目录运行，`-p --safe-mode --tools '' --strict-mcp-config --no-session-persistence --max-turns 1 --output-format json`。不提供项目文件或操作权限。发送合成样例、实验提示和工具输入说明；主持程序把 JSON 答案填入本地 MCP 试验，不改答案，不让模型直接调工具。并非原生 Claude PTY 端到端试验。
- 系统提示固定为 `You are a participant in an isolated task. Read the supplied JSON. Follow the final task field. Output only the requested JSON value, without markdown or commentary.`
- [首批原始记录](phase2-pilot.jsonl)：每组一个写入者，依次交给三个独立读者。写入 A 用现行说明，D 是[离线措辞变体](variants.ts)，读者都用 A。两个写入组各跑四种样例。编号 0/2 在轮末评价交接，1/3 在轮内 Dream 后重连；0/1 从空记忆开始，2/3 有先前假设。时点、初值和样例未独立随机化。四次轮内写入均选择 Dream。不能据此判定 A、D 孰优，也不能推断自然任务中的 Dream 频率。
- [时间对照记录](phase2-chronology.jsonl)：只重放写入，不重新生成。首批单次上限 90 秒，A0、A2 的 `drift` 调用失败但未记录错误码，不能推断为超时。时间对照上限 120 秒，D2 的 `newer` 记录了 `ETIMEDOUT`。三次均保留缺失，不混入弃答，也不事后补抽。记录中的 token 数来自 CLI，不当作费用或性能基准。
- [离线重放](replay-pilot.ts)通过[原试验入口](handoff.ts)重建包并重新评分；核对所有已记录的输入摘要，验证去掉新增时间字段后读者输入与 `drift` 逐字节相同。缺失回答只用 `null` 完成传输，单独计数。重放验证的是输入与评分，不能重现模型随机采样。修改工具说明或提示后应保留本版基线，不要覆盖摘要。

## 3. Adapter 对照：L2 不是重复换会话的命令

在 LoopForgeAdapter `aa4adf5` 的临时副本上使用真实 Bridge、Supervisor 和本项目 MCP 分发，宿主用可计数替身。十步依次为 R1 全文 Dream、同轮过期 `next`、仅指令重编、effect Dream、主动 fresh、R2 全文 Dream、继续到 L1、L1 全文 Dream、首次拒绝、再次拒绝升级。

原实现切换 6 次，其中两次全文 Dream、同轮旧柄重发、指令重编共 4 次不应切换。临时补丁只在 `next` / `dream` 的成功 L2 提示没有提交回执、且输入输出句柄完整并指向同一会话同一轮时原样交付，保留提示更新和审计元数据。复测只剩主动 fresh 与拒绝升级 2 次。跨会话、跨轮、缺句柄不走此例外，Operator Assistance 不变。Bridge / Supervisor 两个测试文件 23 项通过。**未修改 Adapter 仓库，未向核心引入宿主代码，未验证真实 PTY。**

## 4. 离线复现

在 `loopforge/` 用 Node 24，先 `npm run build`，再运行下列命令。不会联网或调用模型。文件 Vault 测试需要能创建硬链接和中断自己的子进程。

```powershell
$lab = 'scripts/measurements/4.1.8/lab'
node "$lab/handoff.ts"
node "$lab/replay-pilot.ts"
node "$lab/continuity.ts"
node "$lab/crash.ts"
node "$lab/crash.ts" --aba
```

下一次试验应换一个未参与调词的任务，把样例、写入时点、记忆初值分开随机化，并让 Agent 自主决定是否检查原始文件。先验证它能否找到现有事实，不把实验用的时间字段、冲突排序或工作计划装进 Harness。

## 5. 工程检查

`npm run check`、`npm run build`、`npm test`（1,283 项通过，0 失败、0 跳过）、实验脚本严格类型检查、`git diff --check` 通过。第一阶段 audit 和校准结果未变。协议 JSON 无差异。工作区 `npm run verify:artifacts` 仅因四个 `dist/round-transaction.*` 生成物与提交前 HEAD 不同而返回 1。以跟踪文件的当前内容和开发依赖建立无 Git 元数据的干净镜像，`npm pack --dry-run --json` 执行完整 prepack，验证与重建通过；与工作区 `--ignore-scripts` 清单的 integrity 一致，均为 299 个文件。没有改包版本或发布。
