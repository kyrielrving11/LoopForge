# R 工作轮与 E 自评、跨轮交接

[总览](README.md)　·　[身份与事务](STATE.md#identity)　·　[以往设计对照](../v2.1/ROUND.md#r)

<a id="round"></a>

## 1　模型在什么时刻需要与运行时交互

**日常工作没有额外手续。** 模型自己划分问题、调整顺序、决定是否建立阶段性记录。检查点供还原文件，Dream 保存判断，交轮提交一次尝试，回复用户与业务送件走各自的工具。各动作都允许单独发生。交轮没有不可替代的认知魔力。它独有的价值是把一次决定、当时的工作版本、实际采集的观察和可追溯交接绑定在可恢复的提交上。

| 当前需要 | 动作 | 边界 |
|---|---|---|
| 还有连续的排错或联动修改 | 留在本轮即可 | 不要求先报焦点、做计划或声明“继续留轮” |
| 不确定现在的思路对不对 | 任意时刻 Dream，可同时引用反例 | 不要求结论，不触发后置命令 |
| 需要完整依据或想重新理清 | 原地点读、完整当前状态重读 | 不产生新的工作轮、对话或授权 |
| 想保留当前尝试，换干净对话 | 由宿主执行[同轮接管](CONTEXT.md#switch) | 保留尝试、持有补丁、已有输入和检查点 |
| 到达值得记录的位置 | 交轮并选择继续原会话或新开 | 受理后才可能出现下一工作轮 |
| 缺用户才能回答的信息 | 通过原协助协议提问并暂停 | 有答复时回原轮。不会把答复写成整个任务的新约束 |
| 整体完成或确实无法再做 | 提交完成或受阻 | 普通聊天回复不会自动完成内部停止协议 |

**建议给模型看到的最短说明。**

> 可以留在本轮继续工作，随时保存疑点。形成值得记录的一段结果时，可以提交后继续。选择下一段对话与是否已经答复用户分开处理。缺失原件、当前要求或暂存内容时可在本轮重读。整体结束请正式提交。

这段只说可选动作。实际字段语义继续由 [submission-guidance](../../../loopforge/src/submission-guidance.ts) 生成，动作说明放在 [round-guidance](../../../loopforge/src/round-guidance.ts)。适配器根据可用能力呈现选择，不在每轮重复整套教学。

<a id="contract"></a>

## 2　采用 C 方案，模型只填所需信息

下列为新协议形状。复用原 [WorkerResult](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L605) 与 NextContext 的含义，MemoryPatch 见[定义](MEMORY.md#patch)。示例只给 evaluation，工具外层仍需合法提交句柄。

```ts
type NextContext = "same_invocation" | "fresh_invocation"
type WorkerResult = {
  agentId: string
  subTask: string
  resultSummary: string
  outcome: "success" | "partial" | "failed"
}
type Evaluation = {
  output_summary?: string
  worker_results?: WorkerResult[]
} & (
  | { decision: "continue", next_context: NextContext,
      memory_patch: ContinuingPatch, blocker?: never }
  | { decision: "complete", memory_patch: TerminalPatch,
      next_context?: never, blocker?: never }
  | { decision: "blocked", blocker: string, memory_patch: TerminalPatch,
      next_context?: never }
)
```

**三个合法示例。** 普通继续可以没有新记忆。收尾可以只更新报告。受阻需具体说明，沿用去首尾空白后非空、至多 500 个 UTF-16 码元的约束。

```json
{"decision":"continue","next_context":"same_invocation","memory_patch":{}}
```

```json
{"decision":"complete","output_summary":"已验证旧格式和同一批次重复提交。未执行发布。","memory_patch":{}}
```

```json
{"decision":"blocked","blocker":"复现只出现在缺失的采集样本中，已有记录不足以确定两次请求的服务端顺序。","memory_patch":{}}
```

**字段取舍。**

- 推进或停止用一个 decision。作者报告可以写失败试验、排除的解释和未覆盖范围。协作者局部 outcome 仍是该协作者的报告。不得由主决定合成全轮的 partial 或 failed 统计。
- 保留 memory_patch 必填和空对象。早已用 Dream 写过的内容不需再抄。长期判断放在同一记忆，作者不必把自评、历史、状态文件、记忆各维护一份。
- 旧主评估的 outcome、should_continue、objective_refinement、discovered_constraints、retracted_constraints、claims 退出。保留不可变验收、硬约束、合法计划要求、真实修订和命令绑定。放弃基于作者口头达标的逐项筛选。不能从报告文本生成替代标签。
- 缺 decision 不从旧字段猜。新协议中已知但组合非法的字段拒绝，含停止时携带 next_context、使用 null 伪装省略、在不适用处安排后继。未知可选字段按仓库规则诊断并丢弃，回报路径及未生效范围。旧持久化文档走版本隔离。

<a id="gate"></a>

## 3　从提交到后继

沿用 [RoundDriver](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-driver.ts#L525) 先收决定再观察的时序。结构校验、存储错误、模型声明与必需命令冲突、用户停止分开处理。[B3](B3.md) 移除旧轮数上限。第三版一个轮门只保留 `required_command_failed`，仅当 decision 为 complete 且 after 中存在 required 命令的非 passed 结果时生效。

| 请求或事实 | 正式记录 | 下一状态及展示 |
|---|---|---|
| 非法句柄、失权、非法结构或组合 | 无评估提交、无新观察、无新租约 | 指明原因，只有仍有效的调用方可以修改重试。尝试号不变 |
| complete，必需后置命令失败、超时、错误、不可用或中止 | 拒收治理处置，评估及其补丁未提交 | 同轮下一尝试，提供冲突与新句柄。原 Dream 保留。后置观察仅按拒收语义使用 |
| complete，通过或没有必需后置命令 | 记录作者声明、实际观察与覆盖 | stopped / completed。无配置、可选失败、已通过分列，均不合成机器验收 |
| blocked，合法说明 | 受阻原因和实际观察进入提交 | stopped / blocked。即使有失败观察，也不变成新一轮失败重试 |
| continue | 正式提交，保留作者上下文选择和记忆操作。轮号只定位工作，不触发停止 | 后继按选择准备。准备失败可恢复，不回滚已提交轮。真实切换由宿主确认 |
| 人工取消、恢复指令、协助等待 | 按现有独立处置写相应记录 | 不生成作者的停止决定，不把治理记录计作评估 |
| 观察采集链破损，已启用且该执行的提供者没有结果 | 基础设施异常，未建立完整提交输入 | 对账并恢复采集状态。不能把缺失提供者当成未配置，也不追加第二个业务轮门 |

**门外保留事实。** 可选命令失败、入口变更、Git 未能观察、无作者报告、没点读某记忆、未决怀疑、没有业务查询能力、外部结果未知均不增加完成否决。标准的命令绑定保持元数据语义，不得触发重复执行。用户限制由实际执行入口执行，不能等轮末检查补救。

<a id="receipt"></a>

## 4　回执不再重复发布任务

回执由同一事务和结果派生。保持[当前回执](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L467)对处置、记录种类和真实停因的区分。旧的 agent_outcome 和目标改写回显改为作者 decision 与必要诊断。建议外层分块如下，每块只在实际涉及该操作时出现。

| 回执块 | 最少可辨信息 |
|---|---|
| roundSubmission | 逻辑轮、尝试、处置、是否有正式记录、可查询记录引用、作者决定、实际停因及拒收位置 |
| incoming | [独立接收结果](SOURCES.md#receipt)，与旧轮分别对账 |
| memoryEffect | 实际写入阶段、变动 ID、版本引用、来源继承、登记和展示偏好，不重复整份正文 |
| context | 请求的会话选择、真实执行状态、未执行原因和可恢复位置 |
| delivery | 本次行动信息或入口、对应版本、实际未展开范围、已知传递阶段 |
| diagnostics | 字段拒绝、未采用选项、超限单位与范围。禁止回显无权正文 |

合法句柄仍仅在具备写入资格的传输响应独立提供。终态和纯读结果不发新句柄。先回报 R7 的事实，再给真实存在的 R8 行动信息，同一投递内只展示一次必要原话。

**验收模型是否真有选择。** 用一组紧耦合修改和一组可独立交付的修改，分别在原件、工具权限和说明对等的条件下提供四条工作路径。先看模型是否收到操作说明、能否调用、调用效果是否符合承诺，再核对首次正确性、纠错、重交和漏交。只见一次终轮提交且不能判断原因时记录“未判定”。一轮做完与主动分轮均可通过。[原讨论](../v2.1/ROUND.md#r)保留了反向验证的样例。

[回到总览](README.md)　·　[继续看记忆和提醒](MEMORY.md)
