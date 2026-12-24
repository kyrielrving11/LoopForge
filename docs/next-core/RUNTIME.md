# 运行协议与源码落点

[架构首页](README.md)　·　[证据目录](CATALOG.md)　·　[原型验收](VALIDATION.md)

下文的“现行”指 [4.1.8](../../loopforge/package.json) 的 TypeScript 源码。“原型”指研究目录里的隔离实现。“提案”指未来需要评审的变更。示例中的新字段、读取能力、操作名都只表达设计，不能直接对现有 MCP 调用。行号对应本次基线，后续请按链接旁的符号定位。

## 1. 先守住运行时的一致性

| 来源或派生物 | 现行职责 | 新设计不可越过的边界 |
|---|---|---|
| [loadCommittedHistory](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/history.ts#L338) 与 [resolveBranchViews](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/committed-round.ts#L396) | 装载已提交窗口，解释当前分支 | 所有运行时投影共用一个解释。历史查询可跨分支取证，默认工作视图不得偷偷带回已放弃分支的认知 |
| [compileLoop](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-compiler.ts#L502) 与 [CanonicalLoopState](../../loopforge/src/canonical-state.ts) | 按已提交来源、当前输入和暂存内容生成本次视图 | 编译不写 Vault。缓存或状态文件丢失须可重建，不能自成进度或事实来源 |
| [RoundTransactionCoordinator](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L1198) | 唯一的轮次提交入口 | 新字段随原事务校验和提交。写入一条记忆、确认一次切换、展示一次提示都不产生一轮 |
| [治理事件](../../loopforge/src/governance-events.ts)、[协助记录](../../loopforge/src/operator-assistance.ts) | 拒收和取消有各自记录，取消是终止事件。协助请求和答复是协作事实 | 治理事件不推进轮次。协助内容在相应持有轮内使用，不自动变成跨轮委托、记忆、机器证据或权限 |
| [Loop Memory](../../loopforge/src/loop-memory.ts) | 按分支、顺序折叠模型提交的补丁 | 一个认知存储通道。自评正文仍是历史声明，不能另造任务表或自动摘入记忆。禁止读写宿主原生记忆来实现交接 |
| [EvidencePosture](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/evidence-posture.ts#L151) 与 [提交回执](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/submission-receipt.ts#L121) | 一次持久化的观察投影与内部事务结果 | 模型声明不晋升为证据。内部结果不证明外部款项、工单、代码发布等已被对方受理 |

具体边界亦见[项目约定](../../AGENTS.md#L51)。下一代如要改变持久化语义，需要先把变更写进协议、解码与测试，不能只改提示词。下表给出建议的变化范围。

**宿主和业务系统的分界**　会话切换由 Adapter 执行。原件、版本、有效授权和受理信息由相应业务工具在自己的查询和操作回包中提供。首版不让核心主动扫描外部材料、拉取宿主记忆、调用宿主任务接口或向外部 Vault 写入。需要持有的材料由授权调用方明确传入，未经验证的转述按声明处理。研究台负责比较各类提示的位置，核心不按任务类型推断模型该用哪套提示词。

| 级别 | 示例 | 关掉或恢复时的要求 |
|---|---|---|
| 只读展示 | 标题、提醒、摘录、并排回执 | 立即切回最小呈现，历史、工具能力、权限不变 |
| 读取能力 | 精确原件、记忆版本、变更对比、来源范围 | 开关可以隐藏推荐入口，必须仍能通过适配的读取路径取回已保存内容 |
| 数据语义 | 轮内多次写入、收起状态、输入修订、来源引用 | 新版本解码、事务、哈希和分支视图同时演进，不可用关闭开关来丢弃旧内容 |
| 宿主能力 | 主动另开、会话失联、可核实的工具结果 | 显式协商，缺能力时如实报告。已确认的交轮不重复提交 |

<a id="round"></a>

## 2. 工作轮、会话、尝试与业务对象

**现行。** [round-guidance](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-guidance.ts#L43) 说明交轮的含义。[derivePromptContextBoundary](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/context-boundary.ts#L89) 决定预期的上下文模式，继而决定 L0、L1、L2 密度。以下表格从持有的 R7 举例，假定还有后续轮次可运行。

| 输入 | 工作轮与暂存 | 会话请求和密度 |
|---|---|---|
| 正常继续工作、点读资料、有效 Dream | 仍是 R7。读不改暂存，有效 Dream 更新暂存和句柄 | 无须另开，Dream 可以只回传可复现的变化 |
| R7 接受提交，继续并选 `same_invocation` | R7 已提交，准备 R8 | 沿用，L1 |
| R7 接受提交，继续并选 `fresh_invocation` | R7 已提交，准备 R8 | 新开，L2，原因 `agent_requested` |
| R7 提交被拒 | 未提交，进入同轮下一次尝试。保留有效轮内 Dream，不采纳被拒的自评补丁 | 第 2 次尝试 L0，第 3 次及以后按现行规则升级 L2。见[优先顺序](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/context-boundary.ts#L74) |
| 宿主确认当前会话丢失 | 按仍持有的轮次恢复，先核实有无已完成提交 | 基础模式非新开才改为 `invocation_recovery`。已是 L2 时保留基础原因 |
| 接受恢复指令 | 走 [commitRecovery](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L1387)，提交恢复记录并丢弃本轮 Dream，按回退后的分支重做 | 恢复边界要求新开，L2。工作区恢复不撤销现实世界的操作 |
| 接受终止自评或已到运行上限 | 不准备下一工作轮 | 不以新会话隐式续跑 |

首次启动是 L2。计时、再次投递、检查点操作和实际压缩本身都不构成正式交轮。**编译出的新开请求和宿主真的打开了干净上下文需要分别证明。** 现行 [MCP 工具](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L520) 的 `invocationLost` 由宿主报告，不能拿它模拟模型意愿。相邻仓库 LoopForgeAdapter 的 `src/supervisor.ts`（本地 d42ca88）校验会话并负责调度。该仓库不属于这里的交付依赖。

**提案。** 把工作轮号、尝试号、LoopForge 会话、宿主对话实例、业务对象标识分开。多轮可共用一个宿主对话，同轮可先后使用多个实例。一个外部请求可跨多轮，一个工作轮也可处理多份请求。工作轮号无法唯一定位一次外部事件。

### 同轮主动另开的最小握手

1. 宿主先公布能否在不提交的情况下安全交接。模型只请求另开，可以顺便写 Dream，也可以什么都不写。没有能力则明确返回不支持，旧轮仍可继续，模型可另选交轮后重开。
2. 在 [submission-handle](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/submission-handle.ts#L127) 的现有校验和会话串行边界内核对当前句柄、分支与暂存版本。先查内存中的可见状态，进入串行区后再次比对。禁止同时接受旧对话和新对话的写入。等待进行中的操作结算或记录其结果未知。
3. 在持有会话中原子记录切换请求标识与所有者代次，暂停旧实例的写权限。保持 R7、当前尝试、工作区、未提交输入、已有 Dream 和未答复协助。由宿主创建不同的对话实例并确认接管。不能把一次重复返回的 L2 当作切换证明。
4. 接管成功才把写权限交给新实例。重新编译足以独立工作的说明，标明“模型主动另开，仍在 R7”。原有进入原因与本次切换事件分开可见。即使工作内容未变也要能使旧写入失效。
5. 同一请求重试返回同一结果。明确未接管可撤销交接并恢复唯一旧所有者。接管与否未知先核实，绝不同时恢复两端。已提交但会话未落盘时，先依已提交事务协调恢复，不能重放业务动作。

现有 [SubmissionHandle](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L244) 只有 `sessionId / roundId / transactionId`，是派生值。**不能依赖重新编译恰好使它变化。** 建议把所有者代次作为传输层写入前置条件，与句柄同验。不要向已提交历史、Prompt 正文或记忆写入可复用的句柄。需要改 [session](../../loopforge/src/mcp/session.ts)、[round-lifecycle](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2590)、[recovery-decision](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/recovery-decision.ts#L35) 和宿主，配合[并发测试](../../loopforge/src/tests/mcp-concurrency.test.ts)与[失联恢复测试](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/tests/invocation-recovery.test.ts#L132)。

<a id="inputs"></a>

## 3. 用户委托与重注入

### 今天实际会发生什么

- [原始验收](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/canonical-state.ts#L81) 固定任务、硬约束与成功标准。改变这组验收需要新 loop。`objective_refinement` 更新工作目标。模型只能撤回自己发现且仍生效的约束。
- [工具输入](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L228)中的 `currentUserInstruction` 是本次调用的输入。持有轮中单独更新会[重编译当前提示](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L1932)。[同轮重试](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2841)与[提交后正常进入下一轮](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L3524)有不同的承接规则。后者依赖当次传入的指令。不能假定每次外部补充都会永久留在后续开场里。
- [提示装配](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/prompt-assembler.ts#L283)区分原始任务、工作目标和当前任务。目标与原文不同时，新开或状态文件不可用时附原文，其他情况可给指针。目标和任务相同会合并。单独的当前指令在不与目标或任务重复时受保护。现行[记忆正文](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/prompt-assembler.ts#L525)在各密度都受保护。
- L2 展示完整提交说明和可用的上一轮观察，L1 展示简要提交要求与变化，L0 重试不重述上轮观察。状态文件是按状态绑定的派生参考，容纳治理依据、证据和协助等。其[记忆概览](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L736)只列数量、字符数和哈希。关闭状态文件必须有内联后备。超出软预算时[报告受保护内容溢出](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/prompt-assembler.ts#L650)，不悄悄截断。

### 提案　保留原件，单独生成开场

对未来有能力的宿主，新增可选的带身份输入。发件方给出稳定消息标识、修订标识、正文或不可变可访问原件、明确适用范围、明确替代或撤回的对象，及接收顺序。业务发生时间只有来自来源时才记录。缺任何字段都不由模型或相似度补造。旧宿主继续原有单次输入语义，并明示无完整修订历史。

| 输入情况 | 保留方式 | 开场怎样呈现 |
|---|---|---|
| 相同标识、修订与内容再次投递 | 幂等处理，不新增一份业务委托 | 必要时标明重送，不提示又来一单 |
| 同文、不同标识 | 保留两份输入。是不是新增授权取决于正文和来源 | 呈现来源和适用对象，不按文案去重 |
| 同一标识与修订却内容冲突 | 标出冲突，保留可核实的双方，拒绝静默覆盖 | 展示冲突及澄清入口，不能据此扩大权限 |
| 只更改其中一项 | 保存原件、明确替代关系及未变部分 | 展示受影响范围和仍适用的约束。不把整份旧指令都自动废除 |
| 作用范围不明、版本有缺口、来源不可用 | 不虚构先后或延续性。保留可见原文与缺口 | 允许模型查阅或求助。高影响歧义需澄清，不能暗示已获授权 |
| 无新输入 | 不创造用户消息 | 明示延续已有工作。允许直接查工作区、已提交观察和模型自己选留的内容 |

持有轮里的输入序列需在应答前写入受保护的暂存，交轮时随同一事务保存。被替换输入可查，不能事后从最后一条倒推。有业务效力的外部指令不会因工作区回退自动撤销。恢复时将其来源与当前分支并列核实，不把旧分支的模型判断自动带回来。字段缺失的旧记录保持“历史不完整”。这一项会改变现行的输入持久化边界，必须显式版本化。

**最小开场提案**按以下顺序生成。顺序也是审查清单。

1. 先按当前分支、持有轮和宿主事实确定位置、尝试与进入原因。列明当前目标、有效要求、硬约束、所有生效规范项的编号、验收定位和真正新增的原文。即使模型要求极简，也不能隐藏仍具约束力的内容。
2. 根据宿主能否独立执行，带上必要工具入口、提交协议、已知错误与不可得项。新开要足以独立起步。旧对话可走精简路径。不能仅凭留在同一轮便假设对话完整。
3. 在有效来源可读时，允许用明确原件指针代替额外重复段落。不能读取时回退到可核对的内联原文或显式报缺失。禁止把自评摘要当成唯一的用户委托。
4. 最后叠加可选内容。作者选择展开的记忆、收起目录、来源变化、上轮自评摘录各自独立。预算不足先去掉可选重复，记录省略范围和可取回入口。无固定每 N 轮重注入策略。
5. 在研究台分别记录提示编译、实际投递、读取请求、工具成功返回和后续动作所对应的来源版本。只有宿主能确认时才记作已投递。以上记录均不能证明模型理解或采信了内容。

### 同一份要求可以有几种呈现

假定原任务 U17 为“查明重复导入原因，只准在隔离库复现，保留线上原记录”。模型自选的当前工作是“核对第二次回包的顺序”。下表只示意与委托有关的片段，实际提示仍需包含上面的保护项。

| 触发条件 | 候选呈现 | 依赖什么证明 |
|---|---|---|
| 交轮、续聊、没有新消息 | R8 继续核对回包顺序。只准在隔离库复现，保留线上原记录。原委托 U17 可读 | 现有目标和约束仍适用，原件可读，工作焦点由模型写过 |
| 新对话、无作者焦点 | 查明重复导入原因。只准在隔离库复现，保留线上原记录。上轮观察与记忆可查 | 不推测模型此前打算做的下一步。新会话有明确起点 |
| 仍在 R7，收到明确补充 U18 | 新增要求 U18 原文“请再保留两组复现输入”。U17 的隔离限制继续适用 | 宿主带入新输入。无需先提交才能收到 |
| 旧原件已无法打开 | 能从已保存的可信副本恢复时显示原文和来源。否则列明缺失，保留可确认的限制 | 只有原件定位符时不能声称正文仍在 |
| 旧疑问引用的来源出现新版本 | 业务工具回包可附“S 的可查版本从 v1 变到 v2” | 来源能证明确切对象与版本变化。新资料本身不会给模型新增权限 |

## 4. 自评、轮内 Dream 与跨会话记忆

### 现行最小提交

[SelfEvaluation](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L113)、[契约检查](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/self-eval.ts#L364)、[字段说明](../../loopforge/src/submission-guidance.ts)是三个需要同步核查的位置。下面是**继续工作并请求下轮另开**的最小自评示例，不含工具调用外壳。

```json
{
  "outcome": "partial",
  "should_continue": true,
  "next_context": "fresh_invocation",
  "memory_patch": {}
}
```

`partial / failed` 必须继续，`success` 停止，`blocked` 停止且要给非空 `blocker`。停止时省略 `next_context`。`memory_patch` 必填，允许空补丁。`output_summary` 可省。所谓“空交接”只意味着作者没额外写认知正文。不能省掉整个提交契约。`claims`、`worker_results`、`output_summary` 和目标细化都是模型表达。成功与仍有 `remaining` 声明冲突属于载荷约束。

[Round Gate](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-gate.ts#L33) 保留必验命令结果与成功冲突、非终态却要求停止这两项检查。结构错误、治理拒收与真实业务失败分开处理。**不得按是否写疑点、查过几次、有没有交接摘要或是否选择新会话增加否决条件。**

### 什么应放在哪里

| 信息 | 持有者与读取位置 | 不应做的事 |
|---|---|---|
| 必须符合哪些验收与限制 | Operator 原件及编译出的规范视图 | 用模型写的摘要替换用户原文 |
| 本轮实际执行了什么，结果怎样 | 可核实的工作区差异、命令观察、外部原始回执或其授权引用 | 由自评转抄后当成证据 |
| 这一轮的结论与是否继续 | 一次合法自评，必要时附本轮说明 | 要求重复维护所有累计进展 |
| 暂时解释、例外、已排除路径、尚待区分的情况 | 作者选择写入同一份 Loop Memory，能在轮中及时保存 | 因下一轮没用到就自动清除 |
| 未来可能用得上的长材料 | 原始档案或业务工具保存，记忆按需保留可恢复的引用及为何值得查 | 只有一个会失效的链接，却宣称原件永久可得 |
| 终端输出里从未保存的线索 | 仅在原会话可见，必要时当下保存证据或由模型记下 | 在新会话宣称可以从 Replay 精确恢复原始对话 |

### 持有轮的现状与改动

[正式上限](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L37)为每个持有轮最多 4 次成功 Dream，每次最多 64 项操作，普通自评和恢复补丁最多 16 项，单条 1,000 个 UTF-16 码元，视图 32 条、合计 12,000 码元。恢复补丁另有操作限制。[planDream](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2159) 先查次数，未遇上限时无变化不写。[applyDream](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2227) 更新持有快照、重编译并换句柄。能精确复现才发变化，否则回完整结果。[持久化解码](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L939)也检查限制。只改工具描述或一个常数会遗漏恢复路径。

[隔离补丁一](ARCHIVE.md#local-candidates-focus-isolation-patch)、[隔离补丁二](ARCHIVE.md#local-candidates-focus-capacity-patch)与[隔离构建](ARCHIVE.md#local-candidates-workshop-shelf-build-ts)分别探索去掉累计次数、区分收起和展开、对展开部分应用容量、用 `loopforge_status` 的 memory 视图列出和点读。它们是设计参考。现行 [LoopMemoryPatch](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L85) 只有 `upsert / remove`。

**推荐的能力**是取消轮内累计四次的认知配额，同时保留明确的单次写入与资源错误语义。分离“保存了多少”和“此刻展示多少”。先在原型中沿用已有单条与单次安全边界，单独测试展示容量。存储不足需明确失败，原内容不变，既不自动删旧笔记，也不假装已写。连续 Dream 的暂存和重放开销需要实测，不能宣称无限存储。

| 操作语义 | 改变持久内容 | 改变默认展示 | 改变提醒 | 改变可信性或完成状态 |
|---|---|---|---|---|
| 按编号读一次或查旧版 | 否 | 否 | 否 | 否 |
| 收起 / 展开 | 只改显示选择 | 是 | 独立 | 否 |
| 暂停提醒 / 恢复提醒 | 只改提醒选择 | 否 | 是 | 否 |
| 作者新增、修改、拆分或合并 | 原子记录补丁，可显式保留前身引用 | 新增与更新策略明确区分 | 不自动把旧提醒转给新对象 | 仅记录作者的新判断 |
| 作者标为待核、部分排除或撤回判断 | 一段普通作者内容即可表达 | 由作者决定 | 由作者决定 | 不更改证据、验收或权限 |
| 显式移除 | 从当前视图移除，已提交历史仍按原访问权限可查 | 不再主动展示 | 当前提醒停止 | 不证明对应业务完成 |

建议保留 D06 中“新条目默认展开、同编号更新继承原展示状态”作为一条可复测策略。另留作者自选、只给目录和默认收起作为对照。笔记文本、选择的展示状态与提醒设置在同一个补丁序列中解释，原子校验，遇到非法操作整次失败。

### 不能只靠 R 号定位

同一轮可以三次修改同一编号。建议已提交版本的读取键包含 loop、分支或起点、事务、补丁序位与记忆编号，必要时附内容摘要用于比对。轮内先按持有事务的受保护修订与序位定位，提交时由已提交记录解析，不把最终事务哈希写回参与自身计算的补丁。跨分支访问必须明确指向旧来源，不得替换为当前同名条目。

[确定性折叠](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-compiler.ts#L634)沿当前分支应用已提交变更，再按顺序投影轮内 Dream，接受提交后才应用末尾自评补丁。恢复丢弃被放弃的暂存。新增操作需更新快照、校验、哈希、旧版读取边界及重放。参见[折叠和回退测试](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/tests/dreaming-core.test.ts#L162)、[重试和旧句柄](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/tests/dream-tool.test.ts#L406)、[增量和完整回包](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/tests/dream-delivery.test.ts#L85)。

## 5. 查阅、变化与动作的公共契约

### 现有查询能回答什么

[HistoryFilter](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/history-query.ts#L8) 支持 `transactionId / checkpointId / memoryId / criterionId / commandId / filePath` 精确筛选，先筛后分页。`memoryId` 可命中包含 Dream 的变更及移除。[Replay](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/replay.ts#L282) 读取已提交的有界摘要，默认 10、最多 50 个位置。[Explain](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/explain.ts#L245) 可进一步核对补丁。它们不等同于持有轮的即时记忆目录、原始模型对话或外部业务原件。

### 拟议的四类只读能力

| 读取 | 输入与返回的最小语义 | 缺失和限制 |
|---|---|---|
| 记忆目录与点读 | 指定当前状态或已提交起点，按编号和版本取原文，返回展示选择、修订来源与前身 | 区分本页没出现、此版已移除、无权、版本不可得。分页带范围和续页，不把局部当全部 |
| 原件与历史 | 给稳定来源、对象、修订、适用范围，取对应原件或来源提供的最小完整片段 | 返回出处和可证范围。历史定位不自动回落到最新版，访问失效不暗示原件为空 |
| 变化与覆盖 | 指定上一次可证明的观察和当前快照，返回可比对象、变更、未变与无法比较的部分 | 已读数按不同对象和版本计算。只在来源有完备清单且快照一致时报告“已齐” |
| 动作与受理 | 工具提供目标、实际写入影响、已知授权来源、匹配受理、查询时点和动作结果 | 不凭相似文本、同轮、退出码或总数猜测匹配。无业务支持时返回能力缺失 |

读取不改工作轮、记忆与提醒。若需要跨轮保留某次真实观察，由受信的工具接入层在既有执行路径记录，或由原系统提供可核验的版本回执。**纯查询视图不偷偷写日志充当新的事实来源。** 未接入的外部工具可以使用模型自述作线索，必须保留作者标识。不能为了提醒功能去采集全部对话、私有推理或无关凭据。

### 一个只保留必要信息的示意

```text
开场    R8，已换对话。既有委托继续，无新增委托。
        只能改隔离库。线上登记保持原样。原始委托 U17 可读。
查证    作者疑问 M4@R7.2 “还缺回包顺序”。上次观察 S@v1。
        来源报告当前 S@v2。尚无对 v2 的验证结果。
动作    本次拟写对象 P17，操作会改原登记。
        可查授权 U17 仅涵盖隔离库。隔离库提交 D3 已有回执 A9。
```

编号仅为示意。三段分别在相应位置提供，无需每次整段发送。若只有作者说“上次没收到”，就显示“作者当时记录未收到”。若来源不能证明当前版本，就不能显示“未变”。

### 时间、证据与操作结果

- 分开标示事情发生、来源签发、工具观察、模型记笔记和本轮提交。任何一项未知都保持未知。两份转述出自同一原件时不累计为独立证实。
- 工作区差异和命令结果沿用 [round-coordinator](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-coordinator.ts#L105) 写入的观察。已观察为空、无法观察与不适用有不同含义。`entrypointChanged=false` 与 `null` 也不能合并。通过测试只覆盖实际测过的条件。
- 业务工具按其能力区分提议、预览、放弃、尝试、确认成功、确认失败、结果不明、获授权的撤销或补偿。相同净值可以来自多次违规写入，回退工作区也不会撤销这些动作。没有外部接口时，核心层不推演这些状态。
- 只在外部工具支持时使用稳定动作标识做幂等核对。确认前来源若已变更，应重新取证或使用工具原生的版本前置条件。回包丢失先查询受理。无从确认时保持未知，避免自动重放不可逆操作。模型的执行选择仍受原有权限和用户指令约束。

## 6. 按源码分批落地

| 变更批 | 必经接口 | 关键回归 |
|---|---|---|
| 只读参考与测试夹具 | [history-query](../../loopforge/src/history-query.ts)、[replay](../../loopforge/src/replay.ts)、[explain](../../loopforge/src/explain.ts)、[tools](../../loopforge/src/mcp/tools.ts) | [精确过滤](../../loopforge/src/tests/history-query.test.ts)、[历史一致性](../../loopforge/src/tests/history-differential.test.ts)、分页和来源权限 |
| 持有输入、记忆和版本 | [protocol](../../loopforge/src/protocol.ts)、[loop-memory](../../loopforge/src/loop-memory.ts)、[session](../../loopforge/src/mcp/session.ts)、[round-transaction](../../loopforge/src/round-transaction.ts) | [旧句柄](../../loopforge/src/tests/v4-submission-handle-boundary.test.ts)、[事务](../../loopforge/src/tests/round-transaction.test.ts)、[记忆](../../loopforge/src/tests/loop-memory.test.ts)、崩溃及回退 |
| 开场与辅助视图 | [loop-compiler](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-compiler.ts#L768)、[prompt-assembler](../../loopforge/src/prompt-assembler.ts)、[prompt-coverage](../../loopforge/src/prompt-coverage.ts)、[submission-guidance](../../loopforge/src/submission-guidance.ts) | [提示密度](../../loopforge/src/tests/prompt-density.test.ts)、[覆盖](../../loopforge/src/tests/prompt-coverage.test.ts)、状态文件不可用和保护内容超预算 |
| 主动另开与接管 | [context-boundary](../../loopforge/src/context-boundary.ts)、[round-driver](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-driver.ts#L350)、[MCP 生命周期](../../loopforge/src/mcp/round-lifecycle.ts)、配套 Adapter | [边界](../../loopforge/src/tests/context-boundary.test.ts)、双写与超时、已提交后恢复、真实实例标识变化 |
| 外部来源与动作 | 当前 [evidence-provider](../../loopforge/src/evidence-provider.ts) 能表达的观察继续复用。新业务能力需独立适配和来源校验 | [证据投影](../../loopforge/src/tests/evidence-posture.test.ts)、重复受理、合法新增、回执不明、越界和补偿分别验收 |

建议第一次使用独立实验 Vault，与正式 4.1.8 数据分离。新语义显式声明格式版本和能力，入口阻止不理解新格式的程序写入。验证生成 schema、解码、提交、导出、恢复、读取以及渲染的一致性。切回旧程序时使用原有 Vault，不能截掉第五次 Dream 或删掉收起条目来伪造兼容。旧 loop 仍按 legacy 处理，不做自动迁移。默认激活与发布另行评审。

[返回架构首页](README.md)　·　[接着看实验如何否定这套设计](VALIDATION.md)
