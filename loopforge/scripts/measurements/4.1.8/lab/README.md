# 4.1.8 实验记录：接手后，能否做对下一步？

## 复核说明

- [同一段历史，不同的未来](delayed-use/README.md)把项目交付与分轮解耦，提供独立评分、双历史回放和项目 MCP 入口。当前只完成离线校准。
- 从包根目录运行 `node scripts/measurements/4.1.8/probe.ts`。默认同时列出历史数据和当前构建的测量值。`--baseline` 只用于核对 `000f25e` 的原始字节数。
- `replay-pilot.ts` 使用 Git 中的 `c99f0dd` 运行时、同版测试存储及第二阶段实验入口，在临时目录中核对原始输入哈希和已有回答。需要本地 Git 历史、系统 tar 和项目开发依赖。当前构建的交接实验仍使用 `handoff.ts`。历史回答不能用来评价新提示词。
- `audit.ts` 和 `handoff.ts` 默认只输出结果，`--write` 写入 `candidate-audit.json` 和 `candidate-calibration.json`，保留第一阶段原始记录。
- 报价实验今后额外记录 status 的视图、explain 查询轮号及返回文本的 UTF-8 字节数。使用 `summarize-freight.ts <observations.json>` 复核同条件完整轨迹。省略路径会检查第五阶段历史样本。旧样本未记录查询明细，首次编辑前的 17 次调用全部标为 `unmeasured`。响应字节不能换算为模型实际输入费用。

> **后续更新**：[第五阶段：三十轮报价、中断隔离与接手成本](PHASE5.md) · [第四阶段：十轮任务、受控中断与逐轮文件核验](PHASE4.md) · [第三阶段：真实 Claude Code、DeepSeek 与调用成本](PHASE3.md) · [第二阶段：同轮修订、DeepSeek 独立会话与 Adapter 对照](PHASE2.md) · [第一阶段实施和复测](PHASE1.md)。以下第 1–4 节记录的是修复前的行为和旧变体，不代表当前实现。

2026-12-12 · 基线 `000f25ef`（4.1.7），Windows / Node 24.16.0。补充[已有研究](../RESEARCH.md)，不修改运行时、协议、发布包或既有研究文件。

**决策：先修正接口歧义，保留两种 Dream 回执。** 现有机制可以把轮内修订带过真实进程中断。接手时，保存不足与盲从旧结论都能造成错误，单看记忆长度或 Dream 次数分辨不了。下述结果分为实测机制、静态字节和脚本校准，独立模型试验数为 **0**。不以这批数据决定上线哪版措辞。

## 1. 把中断点移到下一次提交之前

[磁盘实验](crash.ts)通过真实 CLI 的 stdio JSON-RPC，在一次性目录创建文件 Vault，启用状态文件、使用默认租约，关闭证据提供者与命令。R1 提交旧判断，R2 以 L1 持有。收到 Dream 回执后、调用下一次 `next` 之前，强制结束写入进程；无 Dream 组在收到 R2 时结束。另启进程，`resume(invocationLost:true)`。没有改写租约、复制会话或补录记忆。

| R2 的动作 | 恢复后可见 | 恢复位置 | 已提交文档 |
| --- | --- | --- | --- |
| 不写 | 旧判断 | R2 / attempt 1 / L2 | 仅 R1 |
| 同 ID 修订，effect | 新判断，无旧正文 | 同上 | 仅 R1 |
| 同 ID 修订，full | 新判断，无旧正文 | 同上 | 仅 R1 |

[原始记录](crash.json)。各跑一次，仅覆盖**已收到回执后**的进程中断，不涵盖写入中断、断电或任意故障。`effect` 缩小回执，未削弱此处的恢复能力。

另用[内存分发实验](audit.ts)交叉组合 L1/L2、普通重连/声明丢失、无写入/相同正文/effect/full，共 16 组。每组销毁服务再连接同一内存 store。只有 L1 且声明丢失时恢复为新句柄的 L2；已经是 L2 时重发原句柄。一次短修订的调用字节：effect 为 885，full 在 L1 为 1,970、L2 为 4,246。重复原正文请求 effect 仍花 707 字节，`applied=false, reason=no_effect, delivery=full`，没有提示、换柄或存储变化。[数据](baseline.json)

## 2. 接口与实现的差异，按优先级排列

1. **过期句柄与互斥参数的优先级。** 在持有 R2 时，以 R1 句柄分别提交空 `evaluation` 或空 `recovery` 都重发 R2；两者同时提交却返回 `recovery_invalid`，换成有内容的两个对象也一样。当前句柄同时提交两者则应报互斥。[处理器](../../../../src/mcp/tools.ts#L1445)在管理器比较句柄前先返回。五个试验均比较了 store 快照、会话保存计数和持有句柄，未观察到持久变化；未独立追踪队列、指标或所有内部调用。下个修复应保留传输层形状校验，把互斥检查放到精确句柄校验之后、排队续租之前，补齐这些零副作用断言。不是重复提交或数据损坏的证据。
2. **ID 所有权和写入语义。** [初始化说明](../../../../src/mcp/server.ts#L106)及 [skill](../../../../skills/forge/SKILL.md#L61)笼统限制 ID，[协议](../../../../src/protocol.ts#L73)则允许 Agent 为新记忆命名。应区分引用已有对象与创建记忆。另在 [Dream 说明](../../../../src/submission-guidance.ts#L166)明确只有有效改写才换柄；先看 applied，不要从 delivery 推断有无提示。
3. **提交路径与无用输入。** [next 说明](../../../../src/mcp/tools.ts#L208)宜明确句柄加 evaluation、recovery、仅当前指令三条路径。实测仅指令会换柄但不提交，下一轮不自动携带。额外 4 KiB 的顶层 `output` 令同一调用从 2,011 增至 6,119 字节；R1 文档中有 `evaluation.output_summary` 标记，没有额外正文标记，与[报告提取](../../../../src/mcp/round-lifecycle.ts#L2865)一致。优先澄清，不据此移除字段。
4. **历史不是现状。** R2 原文重写，`replay` 仍列出 ID，提示仍标 `(r1)`；R3 改写后，查询 `status(view="explain",round=2)` 可取回 R2 正文。[操作 ID](../../../../src/replay.ts#L291)不等于发生过有效变化，[当轮正文](../../../../src/explain.ts#L335)也不能验证今天的工作区。模拟 Operator 答复在 R2 丢失会话后仍能恢复，进入 R3 时原答复留在 Vault、不再进入提示；只有显式写入的判断继续出现。

## 3. 可以节约多少静态输入

[离线变体](variants.ts)对真实 `initialize` / `tools/list` 的副本做文字替换，不改服务，也不生成正式 guidanceId。B 明确记忆命名、修订适用范围与一次性信息；C 缩短初始化中和 schema 重复的两段，保留 schema 全文；D 合并。B 也改变字数，不能把它解释成严格等长实验。

| 变体 | 初始化说明 | 说明 + next 输入 | 说明 + 全部工具输入 |
| --- | ---: | ---: | ---: |
| A 原版 | 7,472 | 19,324 | 35,203 |
| B 认知措辞 | 7,342 | 18,856 | 34,566 |
| C 初始化去重 | 5,763 | 17,615 | 33,494 |
| D 合并 | 5,802 | 17,316 | 33,026 |

D 在全输入口径少 2,177 字节（6.2%），只加载 next 时少 2,008（10.4%）。这是说明原文与省略 outputSchema 的工具 JSON 的 UTF-8 字节，并非 token 或计费降幅。动态调用另算入参 JSON 和各响应文本块，不含 JSON-RPC 外壳。若宿主看不到 schema，C/D 可能丢失有用指导，需单独测。未计宿主缓存、skill、推理或工具重放。

## 4. 独立验收：同一旧判断，两种相反的错误

[交接实验](handoff.ts)设置零售、归档两个 CSV 消费端，各自允许逗号或分号，共四个等权任务。R1 均假定两端是逗号。R2 写入者看到 A、B 两个字段的批准样例。接手者只收到实际恢复或换轮后的提示、实验说明和指定工作区样例，不收到写入者对话。验收器只读取最终配置，用另一行含中文、两种分隔符、引号和末尾空字段的数据生成 CSV，逐字节比较两端独立编写的预期值。不会运行参与者提供的代码，不按记忆正文、ID 或调用次数给分。

| 脚本对照 | 一次性样例：可区分提示数 | 沿用交接判断 | 零售变更后仍照旧 | 按新样例仅更新零售 | 两端均可在本地重读 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 保留最初假设 | 1 | 1/4 | 1/4 | 2/4 | 4/4 |
| 把零售规则套到两端 | 2 | 2/4 | 0/4 | 2/4 | 4/4 |
| 分别保留两端判断 | 4 | 4/4 | 0/4 | 4/4 | 4/4 |

[28 条脚本交接](calibration.json)：轮内中断 4 组 × 4，轮末提交 3 组 × 4；轮内分别测 effect/full。反向对照复用同一交接提示，改变接手者能看到的模拟工作区。脚本读者只理解固定格式，不参与独立模型回答的评分。**这里的 4/4 只是正对照，不是模型成绩。** 四个互斥答案若产生逐字相同的输入，不看其他信息的确定性读者最多答对一个；反过来，旧判断全保存也不能替代读取已变化的样例。

## 5. 复跑和下一步

从 `loopforge/`、已构建 dist 运行。研究脚本使用 Node 24 直接运行 TS，包的 Node 要求不变。默认打印结果。`crash.ts` 请直接运行，不加 `--write`。磁盘实验需要支持硬链接。本机 Windows 沙箱拒绝 link，换到可创建硬链接的环境后通过。8 个相关测试文件共 128 项通过，未做全量发布验证。

```powershell
$lab = 'scripts/measurements/4.1.8/lab'
node node_modules/typescript/bin/tsc --noEmit --strict --target es2022 --module node16 --skipLibCheck --allowImportingTsExtensions "$lab/audit.ts" "$lab/handoff.ts" "$lab/crash.ts"
node "$lab/audit.ts"
node "$lab/handoff.ts"
node "$lab/crash.ts"
node --test --test-concurrency=1 dist/tests/dream-delivery.test.js dist/tests/dream-tool.test.js dist/tests/submission-guidance.test.js dist/tests/round-guidance.test.js dist/tests/invocation-recovery.test.js dist/tests/operator-assistance.test.js dist/tests/submission-handle.test.js dist/tests/v4-submission-handle-boundary.test.js
```

**独立会话试验入口**：`node "$lab/handoff.ts" trial A held 1 drift`。四个参数依次为 A/B/C/D、held/boundary、样例编号 0–3、once/drift/local。由主持人在本地执行，不要让参与者读仓库、命令行、实验报告或同一终端。仅把第一行 JSON 给独立写入者，原样回填其单行 JSON；仅把第二行给全新读者，再回填其单行 JSON。末行是结果。非 JSON、无效补丁、中断或超时另记，不要删样或替答；`unknown` 与错误配置分开统计。程序不联网、不启动模型。已用模拟输入走通四个变体和 matched/wrong/abstained/invalid 分支。

首轮建议先配对 A/B，再测 C/D。固定模型、预算与投放方式，随机化组别，保留相同写入回答做 once/drift 配对，另留未调词任务。若测试只想归因写入者，应固定读者说明为 A；默认入口两端同组，测的是整体交接。新版支持固定读者和一次写入配对两次读取，见[第一阶段记录](PHASE1.md)。此处明示了可选动作，不能据此判断自然使用 Dream 的频率；那需要另做不提示工具的长任务。是否合并以独立验收和误操作为先，不以节省字节单独决定。
