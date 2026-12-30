# LoopForge

[English](./README.md) · [设计思想](#设计思想) · [核心功能](#核心功能) · [复现实例](#复现实例) · [接入项目](#接入项目) · [集成手册](./loopforge/README.md)

**LoopForge 是面向长程编码任务的本地运行时。** 它让 Agent 跨多次对话推进同一个目标，根据新发现调整计划，并逐轮核对工作结果。你可以通过 MCP 或 TypeScript API 接入。

## 到了第 201 轮，Agent 还能看到第 1 轮的要求吗？

假设你让 Agent 改造一个 CSV 转换器，要求数据导出再导入后保持一致。接下来，它可能需要调整编码、重写解析逻辑、补齐测试。实现方案可以改，最初的验收要求仍然有效。

在仓库的 [201 轮测试](./loopforge/src/tests/objective-refinement.test.ts#L56-L113)中，脚本每 3 轮请求一次新对话。下面是第 201 轮提示词的节选。

```text
## LoopForge Round 201
…
- [`cr-dcdd2222`] Round trip
…
Task and acceptance: loopforge_status(view=current, select=task)
```

脚本逐轮检查，确认每轮提示词都显示了 `Round trip`，也都能查到原始任务。模型在这么多轮工作中能否一直遵守要求，还需要用真实任务验证。

## 设计思想

**任务进度和对话上下文分开管理。** 用户在任务开始时设定[目标、验收标准和硬约束](./loopforge/src/loop-compiler.ts#L139-L167)。Agent 自己规划、改代码、运行工具，把一段可以独立检查的工作作为**一轮**提交。一次对话可以推进多轮工作，轮数没有预设上限。切换对话时，LoopForge 根据本地保存的[任务历史](./loopforge/src/history.ts)和当前工作状态生成新的开场提示。

LoopForge 区分**用户的要求、Agent 的判断和工具观察到的结果**。在 CSV 任务里，“数据往返后保持一致”是验收要求，“可能是编码问题”是待验证的判断，“测试命令退出码为 1”是一次观察。Agent 可以修正自己的判断，最初的要求和已经记录的测试结果仍然可查。

## 目标不变，计划如何更新？

下面是另一个[八轮 MCP 模拟](./loopforge/src/tests/long-horizon-verify.test.ts#L170-L377)。任务是开发一个 TypeScript 字符串工具库，要求所有导出的函数都有测试。

| 工作进展 | 哪些信息保留下来 |
| --- | --- |
| 第 1 轮，Agent 选定 ESM 配置，写下开发计划。 | 计划和技术决策分别存入工作记忆，各自保留来源轮次。 |
| 第 2 轮，Agent 报告 `capitalize` 处理空输入时出错，改写计划并请求新对话。 | 第 3 轮同时看到第 1 轮的 ESM 决策、第 2 轮更新的计划，以及最初的测试要求。 |
| 第 6 轮，完成请求未通过必需的检查。Agent 重试时选择继续工作，并移除 ESM 配置笔记。 | 第 7 轮仍有计划和测试要求。上次被拒的记忆更新没有生效，已经移除的笔记也不再出现。 |
| 第 8 轮，脚本提交完成请求，检查通过，任务结束。 | 读者可以回看各轮的 Agent 报告、Git 变化和命令结果，核对每一步的依据。 |

## 核心功能

- **逐轮交接。** Agent 通过 [`loopforge_next`](./loopforge/README.md#round-results) 选择继续、请求完成或说明阻塞原因并停止。继续时，它用 `same_invocation` 或 `fresh_invocation` [选择是否换对话](./loopforge/src/context-boundary.ts)。LoopForge 将硬约束、交接信息和选定的记忆[编入下一轮提示词](./loopforge/src/prompt-assembler.ts)。
- **主动管理记忆。** Agent 可以在一轮工作进行中用 `loopforge_dream` 修订[工作记忆](./loopforge/src/loop-memory.ts)。每条笔记可以只在下一轮展示、持续展示或留待查询。修订记录和引用来源可追溯。
- **检查完成请求。** 默认只观察 Git 变化。配置[必需的后置命令](./loopforge/README.md#evidence-and-acceptance)后，命令未通过会阻止 `complete`，Agent 留在本轮重试。即使检查通过，代码是否满足需求仍需独立评估。
- **回看工作过程。** [Replay](./loopforge/src/replay.ts) 和 [Explain](./loopforge/src/explain.ts) 读取同一份已提交历史。可以按文件路径、命令 ID 或记忆 ID 找到相关轮次，对照 Agent 的报告与当时的观察结果。
- **人工协助与恢复。** 有[人工协助](./loopforge/src/operator-assistance.ts)渠道时，Agent 可以暂停提问，收到答复后继续本次尝试。需要重做时，由 Agent 选择[检查点](./loopforge/README.md#recovery-and-durable-history)，LoopForge 还原并核验工作区和 Git 状态。

## 复现实例

需要 Git、Node.js 18 或更高版本和 npm。下面的命令无需模型或 API 密钥。

```sh
git clone https://github.com/kyrielrving11/LoopForge.git
cd LoopForge/loopforge
npm ci
npm run build:dev
node --test dist/tests/objective-refinement.test.js
node --test dist/tests/long-horizon-verify.test.js
node dist/tests/measure-history-query.js
```

前两条测试命令分别运行目标与约束测试、八轮模拟。八轮模拟使用真实的 MCP 服务器和临时 Git 仓库。在输出的 `Context path` 中，`R2:L1 → R3:L2 → R4:L1` 表示第 3 轮开启新对话，第 4 轮继续使用这段对话。

最后一条命令测试[历史查询](./loopforge/src/tests/measure-history-query.ts)。在 10、100、1,000 轮合成历史中，按记忆 ID `origin` 查找第 1 轮的决定，三次 `replaySparse` 响应均为 736 字节。这里测量的是 4.2.0 返回的 MCP 文本大小，查询耗时和模型的 token 消耗需要另测。

### 一个开放问题

**新证据推翻旧判断后，改写原有记忆和追加一条更正，哪种方式更能避免 Agent 在几十轮后重犯同一个错误？**

假设 Agent 最初把 CSV 列错位归因于字符编码。后来，一个最小复现用例表明，解析器把引号内的逗号当成了分隔符。20 轮后，同一个用例再次失败，Agent 会先检查解析逻辑，还是又去改编码？

[Loop Memory](./loopforge/README.md#memory-controls-in-420) 允许 Agent 标记待复核的判断、引用来源并修订条目。通过[版本记录](./loopforge/src/tests/b2-memory.test.ts#L140-L269)可以追溯每次修改及其依据。一个可行的实验是固定模型、任务和上下文预算，让两组 Agent 分别用上述两种方式记录同一条更正，再比较它们首先检查了什么，以及仍按旧判断修改代码的比例。

## 接入项目

| 使用方式 | 从这里开始 |
| --- | --- |
| Claude Code 搭配适配器 | [适配器中文说明书](https://github.com/kyrielrving11/LoopForgeAdapter/blob/main/docs/USER-GUIDE.zh-CN.md)。适配器管理连接和对话切换。 |
| Claude Code、Codex 或其他 MCP 客户端直连 | 按[安装与连接](./loopforge/README.md#install-and-connect)初始化项目并注册 MCP，再读 [Forge 技能](./loopforge/skills/forge/SKILL.md)。客户端负责切换对话。 |
| 在应用中嵌入运行时 | 查看 [TypeScript API](./loopforge/README.md#typescript-api) 和[可信输入规则](./loopforge/README.md#received-inputs-and-current-work-in-420)。 |

<details>
<summary>在 Windows 上连接 Claude Code 或 Codex</summary>

在上面构建好的 `LoopForge/loopforge` 目录中打开 PowerShell。把示例路径改为实际项目目录。

```powershell
$Core = (Resolve-Path ./dist/cli.js).Path
Set-Location 'C:\work\my-project'
$Project = (Get-Location).Path
node $Core init --client claude --workspace $Project
node $Core doctor --json
claude mcp add loopforge -- node "$Core" mcp --workspace "$Project"
```

Codex 用户将 `--client claude` 换成 `--client codex`，将 `claude mcp add` 换成 `codex mcp add`。使用适配器时，跳过最后的手动注册，向适配器传入 `--loopforge-cli "$Core"`。

`init` 会保留已有策略和技能。遇到 `Stale:` 时，先备份本地技能改动，再考虑使用 `--force`。已有的 `loop_policy.json` 始终保留，升级时请对照[当前模板](./loopforge/loop_policy.json)。

</details>

[工具调用与会话恢复](./loopforge/README.md#mcp-workflow) · [工作记忆](./loopforge/README.md#memory-controls-in-420) · [策略与存储版本](./loopforge/README.md#policy-and-storage) · [MIT 许可证](./LICENSE)
