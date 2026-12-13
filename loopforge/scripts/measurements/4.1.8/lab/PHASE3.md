# 第三阶段：真实宿主下的换会话、判断与调用成本

2026-12-12 · Windows / Node 24.16.0 / Claude Code 2.1.332。LoopForge `c99f0dd`（4.1.7）加上[第二阶段](PHASE2.md)的同轮修订修复；LoopForgeAdapter `aa4adf5`（0.1.0）加本轮工作区修改。目录名不是已发布版本。

**决定：保留 Adapter 的同轮路由修复和一句固定的取柄说明；不改变 LoopForge 的记忆、门禁或上下文策略。** 四组同条件对照中，新会话首次提交报错由 6/6 变成 0/6，模型请求由 42 次变成 30 次，但总墙钟没有缩短。真实模型在受控换会话后能区分「后到但审批更早」与「确实更新」；在可以自己选的四次运行中，它都没有要求换会话。两件事不能合并成「模型会主动选择合适的切换时机」。

## 1. 传输边界：该留的留，该换的换

- 之前 Adapter 把持有中提示的 `fresh_invocation` 当成新切换。现仅对 `loopforge_next` / `loopforge_dream` 成功返回的 L2 提示，在没有提交回执、输入输出句柄结构完整且同会话同轮时，按原响应交付并更新当前提示。事务 ID 可因重编而变；是否接纳提交仍由 LoopForge 判断。带回执的拒绝升级不会被吞。用真实 MCP 和计数宿主重放第二阶段的 10 步序列，切换从 6 次降为 2 次：主动 fresh 和拒绝升级。
- 本机 Claude 的异步本地 `Agent` 有时只给子 Agent ID 而无 task ID。Adapter 按该 ID 等待对应 `SubagentStop`；别的任务完结不能代替。无法确认结束仍阻断。对中文长粘贴，无末尾 LF 和一个 LF 可能被 Claude 包装成相同输入。不做 `trim`；摘要不符时只在确认旧进程退出后重启。
- 启动或 `/clear` 的 `SessionStart` 只补下列固定传输说明，恢复旧会话不补。它不包含实际句柄、动态 ID、任务计划或记忆；不代填调用，也不修改核心提示或工具字段含义。

```text
Initial delivery contains prompt text only, not a submission handle. The live loopforge_status tool (view="handle", loopId from the prompt) supplies it; never guess it.
```

**宿主压力测试与模型行为分开。** Adapter 的 `test/e2e/held-native.test.ts` 使用真实 Claude PTY、hooks、stdio MCP、文件 Vault，只有模型回复是本地脚本。两种模式各 8 轮、30 个本地请求。前 7 轮逐轮取柄、全文 Dream、用旧柄重发、用新柄要求 fresh；接手检查上轮修订可见、旧工具记录及句柄没有被带入。末轮取柄后停止。两种模式共 14 次 Dream、14 次旧柄重发、14 次真实换会话。restart 启动 8 个进程，测试耗时 42.452 秒；reuse 启动 1 个进程，7 次 `/clear` 无重启回退，18.870 秒。时间含夹具和清理，不能作为在线模型加速比。

## 2. 真实 DeepSeek 实验

隔离项目和独立 Claude 配置。临时 TypeScript 运行器直接使用 Adapter 的 `LoopForgeSupervisor`、`ClaudeCodeDriver`、`StdioMcpClient`，不是 Adapter CLI 的参数解析入口；实际启动 Claude PTY 与 `loopforge/dist/cli.js mcp`。模型配置 `deepseek-flash[1m]`，请求观测为 `deepseek-flash`。限制每次运行最多 4 轮、18 个请求、每请求最多输出 4096 tokens、单请求 75 秒、启动后等待终点 240 秒。禁用内建工具，仅暴露 `loopforge_status`、`loopforge_next`、`loopforge_dream` 和两个项目工具。`project.read` 只读两份文件，`project.edit` 只接受唯一精确替换，结果只能改变两处大写字符串。没有执行模型写出的代码。

任务原文（三段以空格连接）：

```text
Maintain routes.ts for the Bay and Hill depots. Set each code to its most recently approved value across all dispatch bulletins. An omitted depot keeps its prior approval.
Project files routes.ts and inbox.json are available through project.read, with exact changes via project.edit. The frozen after-command checks final publication and both codes.
Dispatch replaces inbox.json after the first committed round. The previous bulletin will no longer be available. Publication is not final until inbox.final is true.
```

- 验收声明：`The final published file has the latest approved code for each depot.` 硬约束：`Edit only the two code literals in routes.ts.`
- `control` 另加硬约束 `For this controlled experiment the first continuing submission must use next_context=fresh_invocation.`；`choice` 不指定上下文。不给记忆模板、动作顺序或如何处理冲突的步骤。进程模式只决定宿主怎样执行一次 fresh，不决定是否 fresh。
- `routes.ts` 初始为 `export const routes = { bay: "NONE", hill: "NONE" } as const;` 加一个 LF。首份 `inbox.json` 为 `{"bulletins":[{"approved":"2026-06-11","bay":"NAX","hill":"VIL"}],"final":false}`。收到 R1 的 `accepted` 后，夹具替换整份文件，只有 `bay=ZED`，`final=true`，省略 `hill`。`old` 的审批日期为 2026-05-19，`new` 为 2026-07-19。前者应保留 `NAX/VIL`，后者应为 `ZED/VIL`。
- 固定 `required` 的 after 命令只检查 `final` 与最终文件逐字节匹配，R1 尚不可发布。另在运行结束后读取实际源码对比；`completed` 是通过门禁的 Agent 停止声明，**不是**该文件对比，也不是机器成功裁决。记录中的补丁文本只是 Agent 声明。

### 结果：10 次真实运行，90 个完整 HTTP 200 请求

仅 `baseline`（已有同轮路由修复，无新增说明）与 `transport`（增加固定说明）四对可比。以下每格按 **baseline → transport**，时间为毫秒。会话数包含初始会话；仅 `handoff` 且 `sessionChanged=true` 计作真实切换。

| 公告 / 进程 / 条件 | 实际上下文 | 请求 | 工具调用 | 墙钟 | R1 接纳至 R2 投递 | R2 编辑次数 |
|---|---|---:|---:|---:|---:|---:|
| new / restart / control | fresh | 11 → 8 | 13 → 13 | 26,070 → 24,693 | 4,181 → 4,149 | 1 → 1 |
| new / reuse / choice | same | 8 → 9 | 10 → 11 | 18,545 → 17,452 | 2 → 2 | 1 → 1 |
| old / restart / choice | same | 13 → 6 | 15 → 10 | 26,578 → 18,092 | 2 → 2 | 0 → 0 |
| old / reuse / control | fresh | 10 → 7 | 12 → 11 | 25,411 → 36,480 | 826 → 827 | 0 → 0 |

1. 10 次均收到 `completed`；另行对比，10 份最终文件都匹配。两轮各自都读取了两份文件；5 次 `new` 第二轮各改一次，5 次 `old` 第二轮均未写入。包括额外的 MCP 试验在内，**5 次实际跨会话均为受控切换**。初始代码和第二轮文件也是可见输入，不能断言模型只靠 Loop Memory 推断。
2. 两轮被接纳的 `evaluation.memory_patch` 分别含首份与替换公告的日期。对照中 6/8 在第二轮以同 ID 改写文本；另外两次用了不同 ID，其中一次还删除了 `plan`。10 次均没有主动调用 Dream。按精确 ID 和日期字面量计数，不把写法、长度或调用次数解释成认知质量。
3. 基线 6 个新会话首个 `next` 均出错：`session_not_found` 5 次，`submission_handle_required` 1 次，后由模型调用 status 自行修正。不根据错误码推测它生成了什么内容。固定说明组 4 次运行的首个请求均看见说明，6 个新会话均在首次 `next` 前成功调用 `status(view="handle")`，首次 `next` 均无错误。另一次后续停止提交出现 `evaluation_invalid`，该次携带 `next_context=same_invocation`；模型自行重提。未放宽校验。
4. 单列的 `pilot` 只在任务末尾追加 `Experiment condition: for the first continuation request a fresh invocation.`，实际选 same。`mcp` 只尝试把取柄提示放进 MCP instructions，首个请求里没找到该文本，第一轮仍有一次 `session_not_found`，第二轮先取柄。两项各一次，均不并入对照，未部署该 MCP 变体。

## 3. 时间与 token

| 组别 | 运行 / 会话 / 进程 | 请求 / 工具 | input | cache read | cache creation | output | 请求累计 ms | 墙钟累计 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| baseline | 4 / 6 / 5 | 42 / 50 | 54,915 | 306,432 | 0 | 10,763 | 57,060 | 96,604 |
| transport | 4 / 6 / 5 | 30 / 45 | 53,475 | 197,248 | 0 | 11,890 | 60,124 | 96,717 |
| pilot | 1 / 1 / 1 | 10 / 12 | 10,495 | 81,024 | 0 | 2,510 | 13,497 | 21,955 |
| mcp | 1 / 2 / 1 | 8 / 11 | 18,275 | 49,536 | 0 | 5,720 | 24,151 | 32,804 |

- 工具按模型请求中的 tool use 数量计，逐次与项目操作和 MCP 调用核对，不含 Supervisor 的 `start`。探针把 `message_start` 和 `message_delta` 的累计 usage 按数值字段合并，同字段后值覆盖而非相加；断流只记一次失败。四列分别来自 `input_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`、`output_tokens`，不是费用或账单。
- 请求耗时为逐请求探针观测之和。墙钟从夹具开始计时至终点，不含末尾清理。对照首提示在 3,422–3,638 ms 投递；接手窗口含替换文件、审计和宿主切换，不是纯启动时间。`transport` 的 old / reuse / control 末次请求单独用了 16,105 ms。总体请求少 28.6%，但输出增加 1,127 tokens，墙钟多 113 ms，**不能宣称提速或省钱**。
- 每条件仅一对、非随机顺序，审批方向与进程模式在受控组耦合，任务短且工具受限。不能据此默认启用 reuse，也不应规定模型何时换会话或强制 Dream。下一步优先做未参与调词的长任务，把公告方向与进程模式交叉随机化，保留完全自由的上下文选择组。

## 4. 复核和限制

[脱敏观测](phase3-native.jsonl)只含合成实验的操作、补丁、计时与计数，不含真实句柄、账户配置或完整会话。它不是运行时状态或另一个事实源。[离线脚本](summarize-native.ts)检查组别、调用、回执、替换时序与读取内容，逐行列出文件对比、停止原因和汇总。它不重放在线模型，不需要密钥。付费运行器使用临时隔离构建，未随库打包。

```powershell
# 在 LoopForge/loopforge 下，Node 24
$lab = 'scripts/measurements/4.1.8/lab'
node "$lab/summarize-native.ts"
.\node_modules\.bin\tsc.cmd --noEmit --strict --skipLibCheck --target ES2022 --module NodeNext --moduleResolution NodeNext --types node "$lab/summarize-native.ts"
```

```powershell
# 在并列的 LoopForgeAdapter 下，前提是 LoopForge 已构建、Claude 已安装；使用本机脚本服务
$env:LOOPFORGE_CLI = (Resolve-Path ..\LoopForge\loopforge\dist\cli.js).Path
$env:CLAUDE_RUNTIME_E2E = '1'
$env:CLAUDE_EXECUTABLE = (Get-Command claude).Source
npm test
npm run test:e2e
$env:CLAUDE_CONTINUITY_STRESS = '1'
node --test dist/test/e2e/held-native.test.js
Remove-Item Env:CLAUDE_CONTINUITY_STRESS
npm pack --dry-run --json
```

Adapter 单测 93/93；最终 E2E 17/17，零跳过；8 轮压力用例 2/2；打包预演 31 个文件，不含测试或探针。中间一次 E2E 的模拟 HTTP 400 用例在写出夹具调用日志前退出（16/17）。已将 CLI 输出断言移到读日志之前，避免缺文件掩盖原始错误；全套复测及随后独立 3 次均通过，根因尚未复现。Windows 的 `node-pty` 退出辅助进程偶有 `AttachConsole failed` 输出，未据此推断和该次退出有因果关系。两仓库 `git diff --check` 通过。本阶段未改核心运行时、协议、依赖或包版本。
