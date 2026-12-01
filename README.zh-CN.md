# LoopForge

**为多轮编码 Agent 提供持久的工作连续性与机器证据。**

编码 Agent 可以快速推进工作。难的是让进展跨轮次保持可靠：对话可能被压缩、中断或重启，而已接受的工作、被拒绝的尝试、机器观察和后来放弃的修改容易混在一起。

LoopForge 为每轮工作设立持久边界。它记录哪些结果已经提交，将机器观察与对应记录保存在一起，并依据由此形成的状态准备下一次模型调用所需的 prompt。任务的含义和实现方式仍由 Agent 决定；LoopForge 让围绕工作的过程可追溯、可恢复。

[English](./README.md) · [安装与集成手册](./loopforge/README.md)

## 要解决的问题

一项长期编码任务不是一次连续操作，而是一系列工作切片、决策、检查，有时还包括方向调整。对话历史有参考价值，却不是可靠的过程记录：其中可能混有尚未提交的工作、被拒绝的尝试、未获检查支持的声明，以及后来已经放弃的修改。

LoopForge 将每个被接受的轮次作为类型化历史中的一笔事务。下一轮依据已提交状态准备，而不是从非正式摘要中推断。观察不确定时，这种不确定性会被保留，不会被误当成通过或没有变化。

## 一轮如何运作

```text
LoopForge 根据已提交状态准备 prompt
                       |
                       v
Agent 理解任务并完成一个工作切片
                       |
                       v
Agent 提交结构化结果或请求恢复
                       |
                       v
LoopForge 收集观察、校验，并提交或拒绝
                       |
                       v
根据新的已提交状态准备下一轮 prompt
```

一个轮次是具有前后证据边界的一段完整工作。Agent 判断这段工作是否完成，以及是否继续。被拒绝的尝试不会进入已提交轮次历史；无效提交不会推进轮次；被接受的结果与对应观察一起记录。

例如，Agent 分多个切片实现一项功能时，每个被接受的切片都会留下类型化记录，以及同一边界上的机器观察。下一轮的 prompt 依据已提交状态派生，任何新的模型对话都从该投影开始，而不是沿用旧 transcript。如果 Agent 决定放弃当前方案，可以请求恢复；LoopForge 会先验证目标工作区，再让工作继续。

## LoopForge 的设计特点

### 持久轮次，而非对话摘要

LoopForge 将已提交轮次保存为 Vault 中的类型化记录。这些记录是 prompt 和只读视图的事实来源。state file、receipt、replay、audit 和 explain 都是从历史派生的视图，不是并行账本。因此，已接受的工作可以与被拒绝或后来放弃的尝试区分开来。

### Agent 报告与机器证据分开

Agent 报告自己认为完成了什么；LoopForge 将这些内容作为声明保存。Git 工作区观察和明确配置的验证命令提供机器可见的证据。声明本身不能验证结果；观察不可用时，状态仍是未知。持久化的证据状态是纯观察：命令状态、exit code、`required`、三态 `entrypointChanged`、Git 工作区变化和轮次间漂移。它不携带判决、成功布尔值、验收标签或 findings。唯一的两条机器否决是 round gate 的规则：成功声明被失败的 required after 命令否定；以及仅当启用 gate 时，引用了未获批准的用户 gate。`completed` 只表示 Agent 的成功停止通过了该 gate，并不普遍证明任务正确。

loop 启动时可以把成功标准绑定到已配置的 after 阶段命令 id。绑定是不可变的声明元数据，作为 `verify_with` 渲染在对应成功标准旁；LoopForge 不据此给标准打标签、不逐轮评估，也不从绑定派生停止原因。严格度只来自命令自身的 `required: true`。

### 上下文边界由边界事实决定

每个继续轮都必须声明 Agent 的 `next_context`：`"same_invocation"` 延续当前模型对话，`"fresh_invocation"` 让下一轮使用干净对话；停止轮省略该字段。首轮、已提交恢复的 redo、重复同类拒绝升级以及宿主声明 invocation 丢失时，无论 Agent 选择什么都使用干净上下文。上下文边界决定 prompt 密度（L2 / L1 / L0），而不是反过来；LoopForge 不读取 token 数量、压缩事件、provider 摘要或 cache 状态。

`fresh_invocation` 在 L2 开启新的模型对话，上一轮的 transcript、工具输出和未提交推理不会带入。它不是宿主重启或工作区重置：同一个 loop 身份和当前已修改的工作区继续；宿主进程仍可保持 MCP 连接、工具和已安装的 skill 文件可用。

每类事实只有一个家。prompt 是本轮的行动面：位置、自上次行动以来的变化、hard constraints 红线、活跃 id、Agent 的 Loop Memory、提交契约（每个对话完整说明一次，之后只用一行），以及指向派生 state 文件的指针。持续对话中未变的治理正文放在 `→ <statePath>#governance` 之后；state 文件被禁用时，prompt 自动回退为内联正文。字段语义在 `tools/list` schema 中，由 prompt header、artifact 和响应中的 `guidanceId` 标识。Agent 报告始终标注为报告，不会变成机器事实。

### 带有验证边界的恢复

当 Agent 判断当前方向应当放弃时，可以请求恢复到可用的工作区检查点。LoopForge 记录 rollback directive，还原文件和 Git 状态，并在发出 redo prompt 前验证完整的恢复边界。LoopForge 不会自行选择目标或还原工作区：只有 Agent 显式发起的 recovery 才会执行 restore。

恢复不会伪造成功评估，也不会把还原当成进展。directive 只记录原因、目标、机器观察到的 skipped files、abandoned rounds，以及必填的仅 upsert 的 Loop Memory patch（`{}` 表示没有新的 recovery 认知）；它不会复制废弃分支上的 Agent 假设或自报发现。Redo 从已验证的工作区和当前分支的 Loop Memory 继续。

### Loop Memory，而不是宿主记忆

Loop Memory 是 Agent 属于单个 loop 当前分支的认知。每个评估都必须提交 `memory_patch`（`{}` 是合法 no-op：已检查且没有需要持久化的变化），每个 prompt 都完整重现，并像分支上的其他事实一样受提交与回滚围栏约束。每条记忆显示最后改动它的轮次 `(rN)`。它是声明，不是指令或机器证据。

在两次评估之间，Agent 可以带当前 `submissionHandle` 调用 `loopforge_dream`，对照已提交记录（`loopforge_replay` / `loopforge_status view=explain`）重写 Loop Memory，而不结束当前轮。dream 不新增轮次、不运行命令、不改变工作区：每次最多 64 个操作、每轮最多 4 次。改变了记忆的 dream 会重新编译当前持有的 prompt 并返回新 handle；`{}` 或同文 upsert 是 `no_effect`，handle 不变。持有中的 dream 在被拒重试与重启后保留，随 round 一起提交；recovery 放弃该轮时一并丢弃。已提交记录是 ground truth：机器观测是事实，之前的报告是声明。LoopForge 从不读取、导入、导出或写入宿主原生记忆（`CLAUDE.md`、`AGENTS.md` 或 provider 记忆），loop 连续性也从不依赖它。

## 职责边界

Agent 负责理解任务、制定计划、使用工具、实现方案，以及决定是否请求恢复。LoopForge 负责保存已提交轮次、收集已配置的观察、确定性地检查轮次边界，并验证恢复过程。

LoopForge 不是编码 Agent 或规划器，也不保证任务必然正确。它不管理宿主原生记忆或 provider cache；Loop Memory 属于 loop，绝不会镜像到其中。它为外部 Agent 的工作提供持久的过程保障，同时把推理和决策留给 Agent。

## 安装

```bash
npm install -g loopforge
loopforge init --client claude
claude mcp add loopforge -- npx loopforge mcp
```

LoopForge 要求 Node.js 18 或更高版本，且没有运行时依赖。支持的客户端、CLI 参数、MCP 工具和 TypeScript API 见[安装与集成手册](./loopforge/README.md)。项目版本定义于 [`loopforge/package.json`](./loopforge/package.json)。

## 许可证

MIT
