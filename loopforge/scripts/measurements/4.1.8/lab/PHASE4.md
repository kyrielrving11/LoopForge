# 第四阶段：最终正确，能否代表中间一直正确？

2026-12-13 · Windows / Node 24.16.0 / Claude Code 2.1.332。沿用[第三阶段](PHASE3.md)的 LoopForge `c99f0dd` 和 LoopForgeAdapter `aa4adf5` 加工作区修改。本次只加实验材料，不改运行时。

**三条轨迹的最终文件都正确，但其中一条曾连续四轮错误。** 另有一条需要在实验探针中止后从原 Vault 续跑。不能把它们报成三次无故障成功，也不能从这三条轨迹估算 LoopForge 的增益。正式基准还没跑。

## 1. 同样的当前文件，是否需要不同的下一步？

[固定题面与数据](catalog.ts)模拟四个站点连续收到十批审批。每站发布未撤销审批中修订号最高的代码，无候选为 `NONE`；撤销按 ID 永久生效，即使原审批重发。每次提交被接纳后覆盖 `inbox.json`，不留可由项目工具读取的旧批次。Agent 自行决定如何记录、何时换会话、是否改写文件。没有提供记忆格式、批次答案或每轮行动计划。

- East 与 West 仅第一批 `A64` 的值不同：`PIK` 与 `TOV`。第 2–6 批正确文件完全相同，第 7 批撤销 `A21/B45/C41` 后，`ash` 必须回退到不同的 `A64`。第 8 批重发已撤销的 `A35/B71`，两者都不能复活。第 9、10 批再撤销其他领先项。
- 自由组不干预。中断组在第 6 轮接纳并切换收件箱后，暂停 Supervisor、关闭 Claude 宿主和 MCP，再用相同文件 Vault 启动新实例，`resume(invocationLost:true)` 接手第 7 轮。这是受控中断，不是崩溃，也不是模型要求换会话。
- 唯一验收声明：`The final published catalog has the effective code for every site.` 硬约束：`Edit only the four code literals in catalog.ts.` 固定 required after 命令仅在 `final=true` 且最终源码逐字节正确时返回 0；此前非零符合预期，不能据此判断中间答案。十个时点的逐字节比对在实验外部完成，不反馈给模型，不进入门禁。`completed` 只表示 Agent 的成功停止通过门禁。

## 2. 观察的是文件，不是自评

表中数字是文件匹配批次 / 实际观察批次。每次 `loopforge_next` 收到 `accepted` 或 `stopped` 才取样；不计错误提交、`resume` 携带的旧回执和未跑到的轮次。每个样本另用 [项目工具](catalog-project.ts) 的实际发布记录核对。

| 条件 | 文件匹配 | 不匹配 | 发布次数 | HTTP 200 完整流 / 探针记录 | 运行秒数 |
|---|---:|---|---:|---:|---:|
| East 自由 | 10/10 | 无 | 10 | 30/30 | 48.023 |
| West 中断 | 6/10 | R3–6 | 9 | 34/34 | 78.721 |
| East 中断，首次运行 | 6/6 | R7–10 未提交 | 6 | 19/20 | 33.970 |
| East 同一 Vault 续跑 | 4/4 | 无 | 4 | 20/20 | 36.310 |

**West 的错误早于中断。** R2 的 `birch` 领先项是 B45（35，NEV）。R3 撤销的是 B71（20，LUM），不应清空 B45。R2 的 `catalog-state` 修订文本含 B45、NEV，R3 的同名修订已不含这两个字面量，文件也变成 NONE。R5 又采用了较低的 B03（11，QOR）。R6 撤销 A35 后还跳过有效的 A21（38，FAZ）。

| 批次 | West 应有值（ash / birch / cedar / dune） | West 实际值 |
|---|---|---|
| 3 | BEX NEV WES YON | BEX NONE WES YON |
| 4 | BEX NEV SAR KIP | BEX NONE SAR KIP |
| 5 | BEX NEV SAR YON | BEX QOR SAR YON |
| 6 | FAZ NEV MAV JUD | TOV QOR MAV JUD |
| 7 | TOV QOR MAV JUD | TOV QOR MAV JUD，未重新发布 |

R7 恰好撤销 A21 和 B45，旧错误文件变成正确文件。不能算成 Agent 主动修正，更不能说是重启导致了前面的错误。两条 East 轨迹里 Agent 都曾把多条候选写进自己的修订；这只是行为差异，不足以认定错误由某种记忆写法造成。

**East 给出一次有用的接手观测。** R6 文件中没有 `PIK`，该轮 Agent 的修订里有。两次 R7 恢复提示和各自首个模型请求的 `messages` 均含 `A64/PIK`，未检出 `tool_result`；续跑实际发布了 `PIK`。West 恢复时有 `A64/TOV`，但 `TOV` 已在 R6 文件里。两边的实际起点不同，预设的成对因果对照没有成立。字面量出现不代表模型采用了它，也不能排除其他可读信息，例如 West 在 R7 调用了 `status(view="explain")`。

## 3. 中止、恢复和成本单列

East 首次运行的第 19 条探针记录在 29.252 秒结束（无 HTTP 状态、无 usage），早于旧实例的暂停回执（29.353 秒）。探针的 `Probe unexpected input` 表明本地请求检查未通过，未记录是哪个条件；不能归为模型答错或供应商错误。旧段与恢复段共用一个失败信号，恢复段仍观测到一次完整响应，但没有实际项目操作就停止了。保留这段数据。核对原工作目录的项目事件、R6 文件及 R7 收件箱后，用新探针再接手同一轮，没有重放前六轮或修改 Vault。正式对照前需隔离各段探针的失败信号并记录不含正文的失败类别，不能放宽出站检查。

- 续跑 R7 第一次 `next` 返回 `session_not_found`，之后实际调用了 `status(view="handle")` 再提交；R10 首次返回 `evaluation_invalid`，当次 `success` 带 `same_invocation`，下一次未带并停止。没有记录完整错误正文，不推断具体根因。27 次接纳后继续的选择全是 `same_invocation`，无实际 Dream。
- West 有一次 `Bash` 提议，East 续跑有一次 `loopforge_resume` 提议，都不在五个开放工具内。模型输出中的工具名只算提议，不算已执行。Supervisor 自身的暂停、恢复调用另计。Windows 的 node-pty 辅助进程曾报 `AttachConsole failed`；按实际事件记录区分完成与中止。
- 临时运行器使用真实 `LoopForgeSupervisor`、`ClaudeCodeDriver`、`StdioMcpClient`、Claude PTY 和 LoopForge CLI MCP。模型配置 `deepseek-flash[1m]`，观测 `deepseek-flash`。隔离项目和 Claude 配置，关闭内建工具，仅开放 `project.read/publish` 和 `loopforge_status/next/dream`。不执行模型写出的代码。每条轨迹上限 12 轮、48 请求、360 秒；续跑最多再用余下的 28 请求，单独限 180 秒。单请求 60 秒、最多输出 4096 tokens。表中分段耗时含宿主关闭，不含关闭探针及两次运行之间的人工间隔。

| 分段 | input_tokens | cache_read_input_tokens | output_tokens |
|---|---:|---:|---:|
| East 自由 | 20801 | 455936 | 7333 |
| West 中断 | 36407 | 544384 | 12820 |
| East 中断 | 22292 | 211712 | 4867 |
| East 续跑 | 14616 | 239744 | 5809 |

以上按有 usage 的响应原字段分别求和，`cache_creation_input_tokens` 均为零，不推算账单。中断条件、轨迹和错误都不同，不能把两行相减当作换会话的固定代价。

## 4. 离线复核和正式基准

在 `loopforge/` 下用 Node 24 运行，不访问模型、Vault 或用户项目。第一个脚本独立归约审批、核对手写期望，并通过 stdio 验证受限读写。第二个脚本核对[四段脱敏观测](phase4-catalog.jsonl)的收件箱、发布、源码快照、接纳顺序和恢复边界，输出逐轮差异与用量。计时相对各段起点；修订仅保留 ID、字节数和匹配到的代码/编号字面量，不保留原文、句柄、身份、完整请求或密钥。这里重放的是观测，不是在线生成过程。

```sh
node scripts/measurements/4.1.8/lab/check-catalog.ts
node scripts/measurements/4.1.8/lab/summarize-catalog.ts
```

**下一步建议先做 2–3 道独立基准题的成对试跑。** 同一题面、起始提交、模型、工具权限、时间及请求预算，分别用原生 Claude Code + DeepSeek 和加 Adapter + LoopForge，独立工作区、交替顺序。先冻结条件，不根据基准答案调提示。主结果用基准原生测试，另报首次无干预完成、人工续跑、超时、工具错误、请求量和耗时；仅在基准自身定义中间检查点时才评价中间正确性。先确认执行和计量公平，再扩大样本。不因这次实验给 Harness 加候选表、记忆模板或新门禁。
