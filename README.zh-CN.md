# LoopForge

**为编码 Agent 提供持久的轮次边界。**

LoopForge 是一个本地 TypeScript runtime 和 MCP server，用来承接跨越多次模型对话的编码工作。它为每段工作划定持久边界，记录已提交的内容，把机器观察和 Agent 的声明分开，并根据已提交状态编译下一次提示词。

编码 Agent 负责实际工作：理解目标、规划、修改文件、运行工具，并决定继续、完成还是恢复。LoopForge 负责围绕任务的过程：类型化历史、观察采集、提交校验、上下文切换和经过验证的恢复。

[English](./README.md) · [安装与集成手册](./loopforge/README.md)

## 从 4.2.0 开始

| 使用方式 | 从哪里开始 |
| --- | --- |
| Claude Code 搭配适配器 | 先读[适配器中文说明书](https://github.com/kyrielrving11/LoopForgeAdapter/blob/main/docs/USER-GUIDE.zh-CN.md)。适配器负责连接和切换对话。 |
| 自己管理 MCP 工具的客户端 | 按[安装与连接](#安装与连接)构建连接，再读 [Forge 技能](./loopforge/skills/forge/SKILL.md)。切换对话由客户端执行。 |
| 嵌入 runtime 的应用 | 看 [TypeScript API](./loopforge/README.md#typescript-api) 和[可信输入规则](./loopforge/README.md#received-inputs-and-current-work-in-420)。 |

4.2.0 的完整接口见[集成手册](./loopforge/README.md)。

## 一次循环如何运作

长期编码任务由一段段工作组成。Agent 根据当前提示词在仓库里工作，随后选择下一步。

```text
当前轮次
├─ 提交评估 → 采集观察
│  ├─ 接受 → 提交本轮，然后继续或结束
│  └─ 拒绝 → 在原会话、原轮次内修复
├─ 请求回滚 → 记录恢复指令 → 还原并核验 → 在新会话中重做
└─ 请求人工协助 → 等待答复 → 刷新本轮的同一次尝试
```

**轮次（round）** 是一段有明确边界的工作。**尝试（attempt）** 是针对同一轮的一次提交。被拒绝的尝试可以在原轮修复，不会进入轮次历史。**检查点（checkpoint）** 是恢复用的材料，不算工作进展。

## 核心要点

- 已提交历史是唯一事实来源。本地 Vault 中的类型化轮次文档和治理事件是事实来源，提示词、回执、状态文件、Replay 等视图都由它们派生，不会另设一套进度账本。
- Agent 声明与机器观察分开。Agent 决定继续、完成还是带着阻塞停止；Git 和配置的命令提供观察结果，保存为 `EvidencePosture`。提交 `complete` 时，如果必需的后置命令未通过，同一轮会重试；被拒绝的评估和补丁不生效。`loopforge doctor` 默认不运行命令，加 `--repeat-command NAME` 才会检查某条命令能否重复执行。
- 上下文边界由 Agent 声明。每个继续中的轮次都会声明 `same_invocation` 或 `fresh_invocation`，据此决定提示词密度（L1 或 L2，同上下文内的重试用 L0）。边界不会根据 token 数量、压缩事件或缓存状态推断。原对话丢失时，用 `loopforge_resume` 并传入 `invocationLost: true` 恢复。
- 恢复由 Agent 发起并经过验证。只有 Agent 可以请求恢复并选择检查点。LoopForge 记录回滚指令，还原工作区和 Git 状态，验证恢复完成后再发出重做提示词。恢复失败时保持待处理，可以继续恢复。
- Loop Memory 属于当前 loop。它是 Agent 在当前分支上唯一持久的认知通道，通过 `memory_patch` 更新，不会作为证据或完成校验的依据。`loopforge_dream` 可以在不新增轮次、不改动工作区的情况下改写当前轮次的 Loop Memory。LoopForge 不读取也不写入 `CLAUDE.md`、`AGENTS.md` 或 provider memory。
- 提交句柄保护当前轮次。受控宿主会把每次调用绑定到当前 loop、工作版本和待答问题。独立客户端需要传入最新的 `submissionHandle`，并在工具要求时附上 `loopId`、`requestId` 或 `sessionId`。过期请求无法写入。
- 有 `loopforge_operator_assist` 工具时，Agent 可以暂停并向操作者提问。收到 `assistance_pending` 后，先用 `loopforge_status(view="session")` 查看并处理待答问题，再继续写入。Vault 会记录问答，供本轮参考。答复不能授予权限或充当机器证据。

操作者在 loop 开始时设定的任务、验收标准及其命令绑定（`criterionBindings`）和硬约束，在整个 loop 中保持不变。工作假设写在 Loop Memory 里。

## 安装与连接

需要 Node.js 18 或更高版本。先从仓库构建一次核心，再在实际项目中初始化。下面的 PowerShell 命令直接使用构建出的入口文件。

```powershell
git clone https://github.com/kyrielrving11/LoopForge.git
Set-Location LoopForge/loopforge
npm ci
npm run build
$Core = (Resolve-Path ./dist/cli.js).Path
node $Core --version
Set-Location 'C:\work\my-project'
$Project = (Get-Location).Path
node $Core init --client claude --workspace $Project
node $Core doctor --json
```

直接连接 Claude MCP 时，在项目中注册一次：

```powershell
claude mcp add loopforge -- node "$Core" mcp --workspace "$Project"
```

使用 Codex 时把参数换成 `--client codex`，注册命令换成 `codex mcp add`。使用适配器时跳过手动注册，把 `--loopforge-cli "$Core"` 传给适配器。

`init` 会保留已有的策略和技能。提示 `Stale:` 时，先备份对技能做的本地修改，再决定是否使用 `--force`；`loop_policy.json` 无论如何都会保留，升级前请按[当前模板](./loopforge/loop_policy.json)核对旧策略。CLI 命令、文件位置和恢复步骤见[集成手册](./loopforge/README.md#install-and-connect)。

## 典型流程

1. 从宿主给出的提示词开始；直接使用 MCP 时，先调用 `loopforge_status(view="all")`，再恢复已有 loop 或新建一个。
2. 在工作区完成一个连贯的改动。
3. 检查工作区，以及配置命令产生的观察结果。
4. 调用 `loopforge_next`，在顶层传 `evaluation` 或 `recovery`。在 `evaluation` 内设置 `decision`，继续用 `continue` 加 `next_context`，完成用 `complete`，受阻用 `blocked` 加 `blocker`。只有记忆发生变化时才带 `memory_patch`。有新指令需要先核对时，先单独传 `currentUserInstruction`，再根据新提示决定如何交轮。
5. 收到回执时检查结果。托管模式下，成功切换新会话或结束任务时，旧会话不会收到工具回复。被拒绝的尝试留在同一轮。若结果仍不确定，先核对 `view="session"` 和 `view="history"`，再决定是否重复工作。

需要调用示例时，使用 `loopforge_status(view="help")`。可用 `topic` 指定 `memory`、`opening`、`inputs`、`history` 或 `compare`。
也可以只传 `{"topic":"opening"}` 查看新会话开场示例。托管模式下，`{"section":"revisit"}` 列出待复核标记，`{"select":"details"}` 只读查看当前工作详情。独立客户端在后两种查询中还要带上 `loopId`。
字段格式以实时 MCP schema 为准。独立客户端可以查看结果元数据里的 `guidanceId`。

## 版本说明

新 loop 使用策略版本 `"18"` 和 Loop Store 格式 3。策略值无效，或不同的验收标准超过默认上限 12 条时，loop 会在启动前失败。早期事务格式属于旧版，永远不会迁移；格式 1 和 2 的存储目录会报告 `legacy_store` 并保持原样。新任务请使用新的 loop ID。

## LoopForge 不负责什么

- 它不理解编码任务，也不代替 Agent 规划。
- 它不把声明、摘要或 Loop Memory 条目当作机器证据。
- 它不从对话文本或宿主记忆中推断进度。
- 它不选择恢复目标，也不会自行还原工作区。
- 它不保证标记为 `completed` 的 loop 一定得到了正确结果。

## 许可证

MIT
