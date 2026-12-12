# 第一阶段：先确认是哪一次提交，再解释动作

2026-12-12 · 对照 `000f25ef`，Windows / Node 24.16.0。未发版。运行时和实验分开：下述评分、参考答案、变体与 JSON 都只在研究目录内，服务不读取它们。

## 已改动的行为

[句柄回归](../../../../src/tests/v4-submission-handle-boundary.test.ts#L92)先在原实现失败：R2 已持有，R1 旧句柄带 `evaluation` 和 `recovery` 时收到 `recovery_invalid`。此外，空白指令可能在检查句柄前触发 `invalid_argument`。原实现没有因此重复提交。

现在 [next 的三条路径](../../../../src/mcp/session.ts#L2811)及[互斥分支](../../../../src/mcp/tools.ts#L1456)共用身份预检。传输层仍检查参数形状；可执行动作仍在队列内、续租前复核身份。当前句柄携带互斥动作，仍得到原错误；仅指令重编不提交也不推进。测试对比 Vault、持有快照、轮次和指标，监测排队、历史读取、会话保存与续租；拒绝或重发不进入执行 gate 或 checkpoint 的路径。

| 经 MCP 提交 | 修复前 | 修复后 |
| --- | --- | --- |
| R1 句柄，只有空评价或空恢复 | 重发 R2 | 重发 R2 |
| R1 句柄，两者都空或两者都有内容 | `recovery_invalid` | 重发 R2，附当前句柄和警告 |
| R1 句柄，空白指令 | 原始测量未采集 | 重发 R2 |
| R2 句柄，两者都空 | `recovery_invalid` | `recovery_invalid` |

[原始数据](baseline.json) · [复测数据](phase1-audit.json)。以上各例会话保存次数均为 0。

## 改的是说明，不是 Agent 的权力

- [工具说明与初始化](../../../../src/submission-guidance.ts#L86)区分引用已有 ID 与自主命名新记忆。修订使用精确 ID，运行时不判断两条想法是否相同。`next` 需要句柄，评价和恢复互斥；只传句柄与当前指令可重编。L2 不再把评价标为唯一必选动作。
- Dream 只有实际改写才更换句柄。即使请求 `effect`，相同正文或空补丁也可能收到 `delivery=full`、`applied=false`、`reason=no_effect`、无提示且句柄不变；以 `applied` 区分。两种交付方式均保留。
- `output` 不必重复发送，报告可写在 `evaluation.output_summary`。额外 4 KiB 使调用多出 4,108 字节，未进入提交报告。Replay 列操作 ID，重复 upsert 不表示正文实际变更；`status(loopId, view=explain, round=N)` 可读对应评价和 Dream 补丁正文。历史声明不验证当前工作区。

## 可复现实验与局限

16 组中断/重连的恢复位置、上下文、句柄轮换和记忆结果与原始数据一致。另复跑[三组文件 Vault 进程中断](crash.ts)，结果与[旧记录](crash.json)相同：收到回执后中断，均恢复到 R2 第一次尝试，仅 R1 已提交；不写时保留旧判断，effect/full 均保留新判断。未模拟断电。

| UTF-8 字节 | 基线 | 修改后 | 差值 |
| --- | ---: | ---: | ---: |
| 初始化说明 | 7,472 | 7,622 | +150 |
| 说明 + next 输入 | 19,324 | 19,080 | −244 |
| 说明 + next、dream 输入 | 23,213 | 22,715 | −498 |
| 说明 + 全部工具输入 | 35,203 | 34,743 | −460 |
| 说明 + 全部工具含输出 schema | 54,232 | 53,772 | −460 |

不等于 token、计费或模型效果。新 A 是修改后的实际接口；B 只替换记忆措辞，C 只压缩初始化重复段落，D 合并两项。所有组都已有相同的 ID 所有权说明。D 的全部工具输入为 32,374 字节，比新 A 少 2,369，仍只在离线试验中使用。旧 B/D 还纠正了 ID 说明，不能把两个时期的 B/D 当成同一处理。

[脚本校准](phase1-calibration.json)：原 28 条结果不变。新增空记忆 8 条（轮内 Dream / 轮末评价各 4 条）。脚本自行命名两个 ID 后，原样例 8/8；零售样例改变后盲用旧配置 0/8，重读零售并保留归档判断 8/8。这里只验证实验能区分两种错误，**独立模型样本为 0**。不据此决定上线 B/C/D，也不引入自动保存、自动遗忘或计划生成。

从 `loopforge/` 运行，先构建。脚本使用 Node 24，不改变包的最低版本。历史基线保留；默认只输出，`audit.ts` 和 `handoff.ts` 可加 `--write` 更新本阶段 JSON。

```powershell
$lab = 'scripts/measurements/4.1.8/lab'
node "$lab/audit.ts"
node "$lab/handoff.ts"
node "$lab/crash.ts"
node "$lab/handoff.ts" trial B held 1 paired A empty
```

最后一行是人工主持入口，参数依次为写入者组、时点、样例、工作区条件、读者组（默认同写入者）、初始记忆（默认 `prior`）。`paired` 只写入一次，先后交给两名隔离读者，第二名仅多一份已变更的本地样例。每次只转交本行 JSON，原样回填单行回答，不共享终端、上一轮回答或仓库；两名读者均答完才输出成绩。用模拟输入交叉检查了 4 个写入组 × 2 个时点 × 2 个初始条件，读者固定 A，核对每对读者的说明和提示完全一致。实际模型对照应随机分组，保留无效、中断和弃答记录，另用未参与调词的任务复验。

## 工程检查

`npm run check`、`npm run build`、`npm test`（1,280 通过，0 跳过）、研究脚本严格类型检查和 `git diff --check` 通过。工作区 `npm run verify:artifacts` 只在比对 HEAD 时失败：19 个已重新生成的 dist 文件尚未提交；协议 JSON 无差异。只复制跟踪文件的当前内容和开发依赖到无 Git 元数据的干净镜像，`npm pack --dry-run --json` 执行完整 prepack 验证和重建，包与原目录 `--ignore-scripts` 清单同哈希（299 个文件）。未将实验或测试打入发布包。
