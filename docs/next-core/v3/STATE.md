# 状态、身份与事务

[第三版总览](README.md)　·　[工作轮](WORK.md)　·　[来源](SOURCES.md)　·　[工程顺序](ENGINEERING.md)

<a id="facts"></a>

## 1　每项事实只有一个写入职责

在 [McpSession](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L199) 和 [RoundTransactionSnapshot](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L188) 上扩展。持有事务描述“正在做什么以及这次已经保存了什么”。成功发布后用同一事务的提交文档解释历史。读取期间两者可能同时可见，必须先对账。

| 材料 | 权威位置与写入者 | 可读投影与禁止事项 |
|---|---|---|
| 初始任务、硬约束、验收和命令绑定 | 操作者提供，首笔提交前由持有状态保护，之后按现有不可变 [OperatorAcceptance](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L369) 传递 | 不以模型简述更新目标身份，原始文本与规范化验收分别保留 |
| 新输入 | 受信接收边界核实后随当前持有事务原子保存。提交后同笔文档承接 | 本轮接收项按序保存，后续按引用取。提示副本、临时地址、模型转述不可作原件 |
| 轮内 Dream | 会话协调器只向当前持有快照追加有效补丁 | 重试保留，提交后随同一轮折叠一次。回退不带入被放弃的 Dream |
| 评估、当次观察与结果 | [事务协调器](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L1198) 唯一提交。评估、原始观察、投影、作者交接选择同笔落地 | 后继只用已接受的结果。评估失败不应用内含补丁，不能拿拒收改写提交历史 |
| 拒收和取消 | [治理事件](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L1236) 记录处置。拒收材料在持有的 RetryContext 有限存活 | 不推进工作轮，不形成一条假交付。取消前已收妥的允许留存原件须有明确归宿 |
| 人工求助 | [协助记录](../../../loopforge/src/operator-assistance.ts) 单独保存。原问题锚定当时尝试与事务 | 答复只供该轮使用，不纳入自动记忆、授权、验收或一般历史 |
| 实例所有权、待接管、延后偏好 | 核心会话保留写入代次与接管状态。适配器证实实际实例与答复事件，保存自己的执行状态 | 和交轮决定分开。不允许从一份提示、控制记录或旧句柄推断实际写权 |
| 编译和查询 | [规范状态](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/canonical-state.ts#L497)、计划、渲染、覆盖、读取索引、状态页均为派生物 | 已发布产物携带必要的选择与呈现依据。缓存丢失可重建，不另存任务进度 |
| 实际业务动作 | 原工具或业务方持有操作、权限和受理。核心只读获准交入的可查事实 | 不从命令成功、作者报告、会话结束或交轮确认推导用户收件 |

**特别补齐取消边界。** 已确认保存的 U17 不能因为人工取消尚未交轮就悄悄消失。沿用[人工停止时先发布治理事件再保存会话](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/session.ts#L2019)。建议取消事件只关联当时持有身份与原件集合的版本，保留原持有文档中尚未提交且获准留存的那部分输入，终态禁止写入。即使最后一次会话保存失败，也要能凭已持久化的持有版本与治理事件对账。查询拒绝版本不符的内容。已提交项优先，按 localRef 消重。取消事件仍然只表示取消，原件经 inputs 查，不算一次评估。若保留政策不允许跨取消保存，首次接收就声明该期限。没有升级此路径前，不宣称已支持跨取消保留。普通人工暂停仍保留持有快照。

<a id="identity"></a>

## 2　身份与版本

| 标识 | 生命周期 | 举例 |
|---|---|---|
| loopId、branchId | 持久任务和当前可见分支，恢复指令派生子分支 | 同名 R7 在恢复前后可能是两份不同工作 |
| heldId | 新建一次逻辑工作轮时签发，在本轮重试、重编译和接管中不变，随提交保留 | 暂存引用 `heldId + dream序号 + 项位置` 在正式发布后仍能按授权找到 |
| round、attempt | 轮内正常读写不变，正式拒收才推进一次尝试，受理且有后继才换逻辑轮 | 同轮重开与压缩都不会产生新数字 |
| transactionId | 当前准备提交的精确版本。有效重编译或换尝试重新绑定 | 同文重现、只改关联、只改展示、只改受信来源身份均须防止旧句柄复活 |
| submissionHandle | [从当前持有状态派生](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/submission-handle.ts#L49)，只给合法写路径 | 不进提示、持久文档、回执或游标。专用 handle 读取仍须验证调用方，不续租 |
| leaseEpoch、ownerEpoch | 前者是跨进程存储租约，后者是允许操作的宿主实例代次 | 同一服务换模型对话可以持有同一存储租约，旧实例仍须被隔离 |
| localRef、sourceKey、requestRef | 本地材料、来源签发版本、业务请求各有身份 | 两个同文请求不能以文本相同合并，两次网络重送也不能新建两个任务 |
| viewRef、deliveryRef | 一次可见快照与一份特定用途的投递凭据 | 同版可同时生成开场与主动读取。后者不覆盖开场的真实送达状态 |
| actionRef、observationRef | 由对应动作系统或实跑记录签发 | 一次执行可以有多个后续查询，独立重跑有不同身份 |

**约束。** 用稳定引用定位材料，用当前权限判定能否取回，用实际来源判断它能说明什么。各类引用只在其命名空间内解析。轮号、显示 ID、路径、标题、时间、相同正文都不足以独立证明同一性。当前权限收窄后，旧投递 ID 与旧游标也不能恢复已失去的读取权。

**防止循环依赖。** 先确定提交头、逻辑轮、当前尝试、来自原件和补丁的版本及有效输入，再构造状态和提示。当前 [交易身份推导](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L105) 依赖 promptHash。新设计将持有内容版本纳入重绑定判断，沿用 [A → B → A 防复活](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L551)。产物引用和写句柄在渲染之后生成。不能把尚未生成的本次 transactionId、deliveryRef 或句柄反嵌回参与计算的提示。只读编译不重新绑定。

<a id="write"></a>

## 3　写入的可见时刻和并发

1. **核对入口。** 模型写入先验证活跃实例与派生句柄，再进会话串行队列。队列内复查当前持有版本、暂停或终止状态、[租约](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/lease.ts#L51)、工作区互斥和提交头。用户独立控制路径仍由可信身份授权。旧实例不能冒充用户。拒绝旧请求不续租、不留输入、不写指标。
2. **只构造候选。** 先规范化合法字段、校验整包、解析已授权引用，再演算补丁与展示。无变化的 Dream 返回无变化，合法空评估仍继续。验证失败不执行命令。编译可以算出“已保存后仍不能完整展示”的结果。单纯提示空间不足不得拒绝可安全保存的更正。
3. **暂存修改。** 对 Dream、明确输入、接管准备采用[主状态先保存](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L1293)。成功才发新版本。渲染器本身损坏且无法构造合法快照时报告未接收。已合法保存但内容无法全部投递时，保留新事实、明确缺口，不再向旧状态发送操作。
4. **正式评估。** 同一合法版本校验后采集已配置的 after 观察、执行[单一轮门](WORK.md#gate)，按结果只发布一笔有效事实。拒收写相应治理处置并保留重试信息，正常提交用原事务发布。开始后继、投递给宿主都发生在正式提交之后。
5. **发布。** 沿用不可变段和[唯一目录发布点](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-store.ts#L1513)。有段文件不代表已发布。主文档保存、派生文件、响应交给传输、宿主确认彼此分开。不能从响应失败推出主文档一定没写。
6. **实际动作另行对账。** 命令和外部发送不参与文件原子替换。拒收、控制中断、重开、断电前已发出的动作仍可能生效。受影响的动作必须查原来源。无法查明就报告未知，不以“重试工作轮”代替确认。

<a id="read"></a>

## 4　同一快照怎样读

以 [loadCommittedHistory](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/history.ts#L338) 和 [CommittedRoundView](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/committed-round.ts#L56) 为唯一提交解释。一次请求共享历史窗口。推荐在现有目录和会话读路径上执行以下顺序。

- 先取可见分支头、治理结束点及当前读取范围。再取匹配的持有快照和代次。校验持有父头、轮和尝试。若已提交同一事务，按提交解释，不能再叠加暂存一次。若已有拒收或取消处置，先说明相应状态。
- 复验所依赖的目录与会话版本。发生竞争时在请求时限内对同一次查询重取。不一致持续存在就返回需对账，不写会话、不自动 resume。未取得的内容不能当空表。
- 派生视图附可见版本、原查询、顺序、来源范围和覆盖。分页时重新鉴权，游标失效就重新开始。无权材料在编号、排序、总数、匹配、摘要和解释前过滤。只有查询已允许知道的来源才可具体解释缺口。
- 游标不依赖打开文件、长期锁或进程内对象。旧快照如仍可从合法文档精确取得，可以同版继续。持有状态被替换且未保留旧版时明确过期。工作区和远端各用实际观察时点，禁止宣称同一全局时点。

<a id="faults"></a>

## 5　崩溃与恢复对照

| 切断点 | 恢复时先核对 | 允许的下一步 |
|---|---|---|
| 原件或 Dream 主保存前后不明 | 持有版本、已应用操作引用、来源键 | 确认未写才按新有效权限重送。已保存只补投递 |
| after 命令已启动，结果未写 | 事务阶段、原工具可查的执行号、命令可重复性 | 不自动重复潜在副作用。明确未知，能查就查，必要时由调用方决定恢复 |
| 拒收已记，重试提示未准备 | 治理事件的尝试身份、能恢复的暂存和重试事实 | 只重建对应下一尝试。无法还原的瞬时观察单列，不重复拒收 |
| 新段已写，目录未换 | 对应目录是否已指向该事务 | 未发布的段不参与历史。仅在锁、版本与内容都吻合时重试可重放的存储步骤 |
| 目录已换，旧 session 或后继开场失败 | [已提交对账路径](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L1478) 和当前头 | 不重交，重建后继或报告终态。并送的新件单独核实 |
| 已接收，状态页失效或宿主无确认 | 状态版本、材料留存范围、投递记录 | 同版重取或重新编译。业务发送不随提示重做 |
| 接管确认丢失、协助暂停时收到限制 | 当前实例、执行准入、原求助锚点、受信方暂存 | 走[宿主接管流程](CONTEXT.md#switch)。禁止两端同时写 |
| 回退指令已发布，还原未完成 | 子分支、目标检查点、跳过与校验结果 | 只继续该次恢复，不将旧分支当前判断或旧许可带入 |

**回退的四条规则。** 有效历史只沿当前可见分支解释。恢复指令仍只允许 upsert 或空补丁，丢弃被放弃轮的 Dream、交接与协助引用。需要保留的输入由有权来源明确重新锚定到恢复指令或恢复后重新提供，否则明确效力待核。外部效果与工作区分别核实。禁止通过旧页、旧索引、旧开场引用绕回废弃分支。由旧授权派生的操作在权限不明时暂停，独立工作可以继续。

[验收故障矩阵](ACCEPTANCE.md#faults)　·　[存储与协议版本处理](ENGINEERING.md#versions)
