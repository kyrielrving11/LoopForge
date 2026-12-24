# 工程改造清单与验收顺序

[首页](README.md)　·　[同功能对照表](CHOICES.md)　·　[原验收设计](../v2/VALIDATION.md)

**这是代码评审前的计划。** 当前包仍为 [4.1.8](../../../loopforge/package.json)，源码基线 `7079fd5`。下列编号用于本次讨论和拆分实现。没有创建正式版功能开关或承诺工期。

## 联合审查对实施顺序的补充

统一编译已进入核心。先对照[编译流程](COMPILER.md#compile)和[旧实现边界](COMPILER.md#read)，按[八个反向场景](COMPILER-CHECKS.md#accept)验收。下一代确认过的能力和候选全部保留。新旧版采用隔离协议和数据，4.1.8 的固定投递、重复裁剪及旧字段按原计划替换。

[联合审查建议](REVIEW.md#order)适用于下列各批。先排查[Windows 并发发布](REVIEW-CASES.md#publication)，并区分能力声明、实际返回的视图与所需材料是否齐备。A、B 和只读复核可并行推进。B 应包含暂停/终止时的新输入处置。把 F1、F2 的依据读取及[认知历史回查](REVIEW.md#why)提前到精简提示之前。C、D、E 交叉验证来源更正、重试、新旧实例交接及当前有效限制。产品默认切换先过[两两验收](REVIEW-CASES.md#pairs)和[连续场景](REVIEW-CASES.md#sequences)中对应的适用条件。

## 1　第一项合入评审的范围

先独立做两条互不干扰的准备。**A 核查工作轮的实际呈现和可达性。B 打通原始文本的可靠保存。** A 通过当前工具契约、静态样例和历史错例定位歧义。B 先处理同轮替换，完全不依赖模型改写自评、主动交轮或重启宿主。两项均可在本地隔离环境完成。

### A　让模型看得见、选得对

| 修改点 | 实施与复核 |
|---|---|
| [round-guidance](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-guidance.ts#L22) → [服务器](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/server.ts#L108) 与 [L2 页尾](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/prompt-assembler.ts#L798) | 先建立服务器完整说明、只见 L2、L1、重试四种文字快照。明确留轮无需调用和提交后果。把后果说明与偏好建议拆开。保留现行文案作对照 |
| [submission-guidance](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/submission-guidance.ts#L86) → [next 输入](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L216) | 保留评估、恢复、持有指令更新的区别。明确真正停止所需提交。给当前轮继续、正式提交并续聊各写一个可执行示例，覆盖原有约束 |
| [真实分派](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L1465) → [SessionManager.advance](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/session.ts#L2916) | 在夹具里跑同一持有状态下的两种合法后果，分别断言轮次、尝试、事务、边界、句柄。缺参数保持可纠正错误，不能把缺评估当留轮 |
| [round-guidance 测试](../../../loopforge/src/tests/round-guidance.test.ts)、[MCP 测试](../../../loopforge/src/tests/mcp-server.test.ts)、[提交说明测试](../../../loopforge/src/tests/submission-guidance.test.ts) | 静态测试只能保证内容一致和操作真实可达。能否理解留给[成对的行为验收](ROUND.md#r)。不把字符串出现等同于模型理解 |

**A 只核对旧版界面。** 保持 4.1.8 的决定字段与停止规则作为基线。新版在 [D 阶段按 C 方案](#decision) 一并切换。若旧稿在真实客户端已正确投递且能选对，不为增加轮数强推新措辞。比较两种说明只改说明，不能偷偷增添别的证据。

### B　保护 U17，允许 U18 进入同一轮

[五项评审与实测](INPUT.md#review)。优先验证原文是否真正到达接收入口。核对适配器[启动与恢复](https://github.com/kyrielrving11/LoopForgeAdapter/blob/d42ca8885db064f0555b2f54482fe9e342efa945/src/cli.ts#L196)及[提示确认](https://github.com/kyrielrving11/LoopForgeAdapter/blob/d42ca8885db064f0555b2f54482fe9e342efa945/src/hosts/claude-hook-input.ts#L65)的差别，不将用户提示摘要值视为原文。消息版本和业务归属分列。补测用户指代、同版冲突、回退后不可恢复旧授权、附件单独失败。B6 提供原件查询，配合 [完整当前状态只读重取](REINJECTION.md#current) 验证一致性。

| 顺序 | 文件与入口 | 要实现的改动 | 本步验收 |
|---|---|---|---|
| B0 | [原版探针](../ARCHIVE.md#local-candidates-round-opening-product-json)、[原版矩阵](../ARCHIVE.md#local-candidates-round-value-stock-json)、[同轮指令测试](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/tests/invocation-recovery.test.ts#L712) | 固定旧版顺序和真实读回内容，准备两份仅原始时序不同的 U17 | 未提前提交时原版能稳定复现缺失。同一调用提交旧轮并传 U18 另列 |
| B1 | [protocol](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L760)、[PromptArtifact](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L1019)、[事务快照](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L188) | 先定义已接收材料、作用范围、本地引用、当前输入引用与确认结果。分开原文和展示值。评估保存范围及来源可信度 | 缺身份、缺正文、含缩进、同文不同身份、真实重复与身份冲突都有一组正反样本 |
| B2 | [工具分派](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L1465)、[写入队列](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/session.ts#L3040)、[输入规范化](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L310) | 保留合法文本原样，再派生用于显示的字符串。对可靠身份和保留权限做结构检查，重复版本幂等。工具输入不能自证操作者身份 | 只有持有权合法、版本有效、保留条件满足才构造候选。旧句柄和非法输入无写副作用 |
| B3 | [重编译入口](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L1806)、[RoundDriver](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-driver.ts#L350)、[rebindHeldPrompt](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L504) | 修改仅按字符串相同短路的路径。输入链绑定有效版本。所有持有重编译从同一快照重现，保持轮与尝试 | U17→U18→同文 U19 有三个不同来源，旧句柄不会复活。普通重取没有新输入时保持身份 |
| B4 | [保存与发布](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L1307)、[提交恢复](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L1478)、[重试](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2841)、[前进](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L3524) | 先保存后确认，区分旧轮提交和后继输入已经接收。覆盖指令更新、Dream、协助、resume、取消暂停、失败回退到内联提示 | 主状态保存失败时不泄露新句柄。新轮准备失败时不重提 R7。重试的输入归属可核实 |
| B5 | [提交与恢复](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L1198)、[解码](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L932)、[提交视图](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/committed-round.ts#L56) | 随原事务存接收项。恢复指令逐项限定能保留的输入。特别检查 `commitRecovery` 的快照展开复制，不能顺手继承废弃内容 | 崩溃前后只一次提交。回退后旧分支同名编号不可发现。已知仍适用的限制缺原文时显示缺口 |
| B6 | [历史入口](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/history.ts#L338)、[只读工具](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L1611)、[Replay](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/replay.ts#L282)、[Explain](../../../loopforge/src/explain.ts) | 增加 `inputs` 当前及历史版本读取，给定引用精确返回正文或明确缺失。提交历史只从当前可见分支解释 | 无自评叙述、无 Dream，也能在同轮替换后、重启后和提交后取回获准原文。点读不修改会话或租约 |

**第一期到这里可以独立验收。** 先实现来源明确的文本及必要拒绝语义，指针只标示来源，不能隐式联网读取。多方修订关系不完整时先并列，授权不能安全判断时保留未知。完整[请求与回执示例](INPUT.md)给出了预期结果。

## 2　后续改造按可单独撤回的范围拆开

<a id="memory"></a>

### C　先能读，再改变默认展示

| 范围 | 触及文件 | 分支与失败验收 |
|---|---|---|
| C1 可查当前记忆 | [工具输入](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L430)、[输出](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L907)、[分派](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L1611)、[重放](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L571) | 持有与已提交视图区分，点读无副作用。分页更版失效，当前 ID 查不到不自动回落，按旧版查询有来源 |
| C2 去掉累计上限 | [限制源](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L37)、[planDream](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2165)、[编译](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-compiler.ts#L623)、[快照解析](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L939)、[文档检查](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/committed-round.ts#L670)、[说明生成](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/submission-guidance.ts#L142) | 第五次写入、同 ID 反复更正、无变化、磁盘重启与回退均能复现。旧版仍按原格式解码，新版按 C7 的真实边界验收 |
| C3 收起与展开 | [补丁](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L85)、[校验和应用](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L294)、[写入前验证](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/submission-boundary.ts#L179)、[效果](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L758)、[回执](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/submission-receipt.ts#L297) | 同包交换按最终状态生成展示清单。只有展示变化也换句柄。恢复补丁仍只允许 upsert，写失败不丢原文 |
| C4 更改默认呈现 | [格式化](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L720)、[装配](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/prompt-assembler.ts#L525)、[状态文件](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/canonical-state.ts#L341)、[紧凑回执](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2335) | 只有作者选中的正文自动显示。状态文件只给汇总。收起正文不从旧提示、精简回执或仅供显示的错误路径泄漏 |
| C5 同步说明 | [工具字段](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/submission-guidance.ts#L106)、[运行规则](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-guidance.ts#L128)、[包 README](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/README.md#L149)、[随包恢复说明](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/skills/forge/references/recovery-and-views.md#L97) | 去掉恢复“全部记忆正文”的承诺。字段含义继续由单一来源生成。说明应区分当次 full 回包与常显正文 |
| C6 仅下一轮展示 | [评估补丁](DELIVERY.md#e)、[分支折叠](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L571)、[上下文边界](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/context-boundary.ts#L89)、[提示](../../../loopforge/src/prompt-assembler.ts)、[回执](../../../loopforge/src/submission-receipt.ts) | 继续提交时按 ID 显式触发。与 D 同时发布。沿用、另开、拒收、重送、进程重启、改版、收起、到上限和回退重做见[生命周期](MEMORY.md#next) |
| C7 [按资源定边界](MEMORY.md#capacity) | [旧限制](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L37)、[软预算](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/prompt-assembler.ts#L619)、[策略](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/policy.ts#L93) | 与 C2–C4 一起实现。按请求字节、事务可恢复性、回包和展示分别校验。整包、长单项、大量短项、转交、分页、Unicode 和超限反馈各有测试。写入和呈现结果分开 |
| C8 [作者标题与引用](MEMORY-LINKS.md#m4) | [协议](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L75)、[结构校验](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L129)、[历史过滤](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/history-query.ts#L43) | 与 C1 一起实现。标题可选、可重名、可清除，不能改正文时间。显式引用与原词命中分列。依赖 B 提供可信来源 |
| C9 [对象与来源登记](MEMORY-LINKS.md#protocol) | [重算](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L571)、[编译](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-compiler.ts#L634)、[输入边界](INPUT.md) | 对象、来源修订、集合新增可各自触发。显式核对位置不会越过后到的新版本。无登记不推送，未接入来源不猜测。索引可从可见分支重建 |
| C10 [回显与转交](MEMORY-LINKS.md#m11) | [Dream](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2165)、[回执](../../../loopforge/src/submission-receipt.ts)、[Status](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L398) | 和 C9 一起发布。写后可检查实际登记、可见性和静默状态。仅转交也换句柄，重连和回退后重算一致。覆盖[验收反例](MEMORY-LINKS.md#tests) |

对照[最小写入与读取示例](MEMORY.md)补测试。保留[原有参考重放模型](../../../loopforge/src/tests/reference/v416-memory.ts)的版本含义，新增对应新形状的独立重算对照，不能为了让测试通过删掉旧限制用例。基线和新协议用不同输入格式与独立 Vault。

<a id="decision"></a>

### D　切换到 C 方案，精简自评与开场

**两个工程影响的处理。** 新版不再提供局部 `partial / failed` 两档统计。明确报告这项分类不可用。保留作者报告、独立命令观察和历史查询，不能把某次命令失败自动归为整轮失败。新协议的运行决定只有 `continue / complete / blocked`，消除了非终局结论与停止布尔值互相矛盾的组合。轮门只保留必需后置命令未通过时否决 `complete`。删除 `claims` 后，旧版同次成功与尚余声明冲突的检查也退出。这原本是参数检查，不能和轮门否决混为一谈。

| 改造位置 | 预期行为和回归条件 |
|---|---|
| D1 [契约](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L113)、[工具](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L271)、[字段说明](../../../loopforge/src/submission-guidance.ts)、[自评校验](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/self-eval.ts#L364)、[MCP 校验](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/submission-boundary.ts#L179) | 先改协议，生成并核对 schema。三种决定逐一验必填、禁止与可选字段。缺少决定不得从旧字段代猜。旧可选字段按未知项诊断并丢弃，不能生效。保留协作报告内部的局部结果和独立恢复指令 |
| D2 [声明判读](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-outcome.ts)、[唯一轮门](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-gate.ts#L75)、[停止映射](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-coordinator.ts#L198)、[事务](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L1241)、[会话](../../../loopforge/src/mcp/round-lifecycle.ts) | 移除旧组合否决与已无输入的成功声明冲突校验，含直接库调用。必需命令失败、超时、不可用、错误、中断均不能接受完成声明。可选失败不否决。继续、阻塞各有独立测试。测试未配命令、已到上限、重试与恢复，分开记录作者决定和实际停止原因 |
| D3 [目标和约束](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-compiler.ts#L143)、[规范状态](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/canonical-state.ts#L119)、[验收行](../../../loopforge/src/criterion-status.ts)、[策略](../../../loopforge/src/policy.ts) | 移除模型修订目标和增撤约束的写入口、折叠、数量上限及回显。目标 ID 不受模型判断影响。保留用户硬约束、合法计划、验收项目和命令关系，不再显示旧声明或空占位。测试已完成的项目后来发生回归、只有人工可验的标准，以及模型记忆与硬约束冲突 |
| D4 [提交解码](../../../loopforge/src/committed-round.ts)、[历史筛选](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/history-query.ts#L8)、[Replay](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/replay.ts#L259)、[Explain](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/explain.ts#L269)、[回执](../../../loopforge/src/submission-receipt.ts)、[审计](../../../loopforge/src/audit.ts)、[指标](../../../loopforge/src/policy-metrics.ts) | 清理旧的声明字段、回显、索引与指标。移除依赖作者声明的 `criterionId` 过滤语义，不把标准所绑定命令的执行冒充作者声明。保留命令、事务等精确检索。长报告截断后能按同一可见版本完整续读。回放与运行时的决定、观察、停止原因一致 |
| D5 版本与升级 | 协议及受影响的持久化结构显式升版，更新仓库关于“两项否决”、验收行、目标修订、记忆展示的约定及对应断言。4.1.8 与新实现用隔离 Vault。旧任务按项目既有策略报告 legacy，保留原记录由对应旧版读取。遇旧提交不能静默转换或重放外部行动 |

**切换时须同时满足。** 无命令时 `completed` 仍仅代表模型声明完成并获受理。任何视图均不得据此显示“机器已验收”。提供标准绑定不能导致同一条命令多跑一次。历史页不推算局部成败。提交被拒、提交后崩溃和后继编译失败都不遗失已有 Dream，也不重复生成下一轮展示。

按[新的字段表](DELIVERY.md#e)统一提交示例、回执与工具说明。让 [当前状态](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/canonical-state.ts#L589)分别带当前目标、获准显示的活动输入和记忆引用。用 [prompt-assembler](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/prompt-assembler.ts#L283)按 L2、L1、L0 分别装配，不让回执重新派发旧委托。[覆盖检查](../../../loopforge/src/prompt-coverage.ts)仍只检查规范项。记忆目录与输入指针是否可解析另作测试，不新增轮门。

验收用相同的可见材料在三种密度下对照，加入状态文件被禁用、重试、恢复重做、已答复协助、旧目标与当前目标相同、当前要求只改一半的案例。再检查 `delivery=effect` 的重编译比较是否覆盖新增的非记忆事实。材料有变化时退回完整合法提示。[示例和反面条件](DELIVERY.md#p)

### E　同轮主动接管与延后切换分开交付

[适配器原型和取消固定重开的完整改造点](REINJECTION.md#pilot)。C2 确认移除第 3 次起强制另开的分支。所有普通拒收重试都保留原会话和拒收事实，可独立请求同轮接管。压缩恢复必须覆盖适配器实际的 compact 路径。

[本次评审建议的验收顺序](CONTEXT.md#tests)把[原地补读](CONTEXT.md#read)放在减少正文之前。普通重送持有提示可能仍为 L0 或 L1。补读不得改变对话、轮次、尝试、句柄或核对位置。首轮失联仍为 `first_round` 时另报本次恢复事实。

先验证现有 `next_context` 指明的边界真的由宿主落实。再单独接入[同轮主动接管](ROUND.md#c)。受影响的是 [原因枚举](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L946)、[边界合法性](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/context-boundary.ts#L156)、[恢复路由](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/recovery-decision.ts#L35)、[会话](../../../loopforge/src/mcp/session.ts)、[事务绑定](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L504) 和独立适配层。需要核对所有写入口，含检查点、协助响应、暂停、取消和停止，不能只限制 `next`。同一切换重试、旧端晚到、冻结后崩溃、确认丢失分别模拟。

延后偏好只在能够核实请求身份和答复时机的适配层实现。没有这项能力不阻挡前面四批。试验台的 `move / restart / after` 不直接塞入生产工具。客户回执、授权和候选操作对照均归原业务工具，不增加核心外部接入。

<a id="action"></a>

### F　取证明细、业务受理和实际交付分开验收

[六项评审](ACTION.md#review)已确认原始观察可引用、认知历史可回查。操作旁受理保留为候选。F1 和 F2 只扩展已有读路径，建议随 B、C 一起做。F3 由原工具或独立试验台承担。F4 属于研究，不能成为产品轮门。

| 改造点 | 首批验收条件 |
|---|---|
| F1 [原始观察](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L1470)、[Explain](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/explain.ts#L192)、[Replay](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/replay.ts#L304) | 给明细补回已保存的采集起止点。按事务与观察位置回查，保留回退分支可见性限制。两次作者引用同一实跑只能定位到一次观察，新实跑即使同值仍能区分。采集时间不冒充业务发生时间 |
| F2 [历史查询](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/history-query.ts#L43)、[证据投影](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/evidence-posture.ts#L26)、[命令结果](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L1526) | 覆盖摘要容量之外的命令、输出在采集时截断、同号改版、无权限、完整空结果、工作区不可知。查历史不重跑、不改旧投影、不移动核对位置。区分可补读与未保存。无入口变动不能推断全部依赖相同 |
| F2 补充 [判断回查](ACTION.md#trace) | 基于记忆版本、明确引用、可见事务与观察重建。区分当时已有和提交后才取得的观察，正文不变但引用更新也能回看。缺失与受限材料不补造。转交提醒和撤回再建不能串联为同一认知。只读查询不新增事实和写权限 |
| F3 [动作与受理对照](ACTION.md#a4)、[实际后果](ACTION.md#a5) | 原生工具可明确作用对象和实际受理时，再对照单独查询与拟单并列。含同文追加、发送后失联、授权撤回、预览后状态改变、已生效又补偿。断线重开不自动重放写操作。无业务源能力时不伪造可查状态，不新增核心外部连接器 |
| F4 [交付复核](ACTION.md#a6) | 同一场景按当时的委托与实际结果冻结，分别记录首次、后续修复、失误延续、需求变回和最终验收。保留未遂和生效的差异，检查重交与漏交。独立工程与共享底稿的重复分支分开报告 |

## 3　回归清单与启用条件

| 项目 | 主要测试入口 | 通过标准 |
|---|---|---|
| 协议、工具和旧格式 | [protocol](../../../loopforge/src/tests/protocol.test.ts)、[schema-sync](../../../loopforge/src/tests/schema-sync.test.ts)、[legacy-history](../../../loopforge/src/tests/legacy-history.test.ts) | 生成 schema 与输入、输出、运行时校验、历史解码共识。无法识别版本明确报告，旧记录不自动迁移 |
| 主状态与只读视图 | [事务](../../../loopforge/src/tests/round-transaction.test.ts)、[历史差分](../../../loopforge/src/tests/history-differential.test.ts)、[历史查询](../../../loopforge/src/tests/history-query.test.ts)、[读取次数](../../../loopforge/src/tests/history-read-count.test.ts) | 编译与读取没有新增历史写入，历史解释一致。无授权版本、撤回、分页和未知均分清 |
| Dream 与记忆 | [dream-tool](../../../loopforge/src/tests/dream-tool.test.ts)、[dreaming-core](../../../loopforge/src/tests/dreaming-core.test.ts)、[dream-delivery](../../../loopforge/src/tests/dream-delivery.test.ts)、[loop-memory](../../../loopforge/src/tests/loop-memory.test.ts) | 无变化、非法补丁、过期句柄、单次超限零副作用。拒收保留有效 Dream，回退清除当前暂存 |
| 自评和提示 | [self-eval](../../../loopforge/src/tests/self-eval.test.ts)、[round-gate](../../../loopforge/src/tests/round-gate.test.ts)、[密度](../../../loopforge/src/tests/prompt-density.test.ts)、[覆盖](../../../loopforge/src/tests/prompt-coverage.test.ts)、[状态文件](../../../loopforge/src/tests/state-file.test.ts) | 旧版基线有两项否决。C 方案只保留必需后置命令与完成声明冲突一项。保护内容完整。正文收起后仍可定位，作者报告不能升级为机器证据 |
| 取证与行动 | [明细](../../../loopforge/src/tests/explain.test.ts)、[证据投影](../../../loopforge/src/tests/evidence-posture.test.ts)、[命令](../../../loopforge/src/tests/command-evidence.test.ts)、[历史查询](../../../loopforge/src/tests/history-query.test.ts)、[提交回执](../../../loopforge/src/tests/submission-receipt.test.ts) | 区分内部提交、当时的观测和业务源真实受理。原始材料范围与缺失可核，模型报告不冒充受理。外部效果仅在具备能力的独立试验台核实 |
| 接管与恢复 | [并发](../../../loopforge/src/tests/mcp-concurrency.test.ts)、[租约](../../../loopforge/src/tests/session-lease.test.ts)、[失联](../../../loopforge/src/tests/invocation-recovery.test.ts)、[旧句柄](../../../loopforge/src/tests/v4-submission-handle-boundary.test.ts)、[协助](../../../loopforge/src/tests/operator-assistance.test.ts) | 只有一个写入者。不会把已有提交再执行一遍，也不会把求助答复带到新一轮充当指令 |

以上链接是要扩展的现有测试，新增行为尚未验证。按[仓库规则](../../../AGENTS.md)先评审现行全文展示约定的显式变更，再改协议定义、新格式版本、实现与测试。使用独立副本执行类型检查、构建、测试、打包与生成物核对。保持 TypeScript、零运行时依赖。旧程序退回对应旧 Vault，不丢弃新数据来伪装兼容。

## 4　什么情况下才再做模型实验

1. 优先复用已有原始轨迹和输入夹具，能确定性检查的能力不交给模型猜。轮次理解只在投递可核、动作可达后才做[相反意图诊断](ROUND.md#r)。
2. 真实长程按[第二版原则](../v2/VALIDATION.md)保留原生、4.1.8、下一代最小实现、最小实现加一项辅助。最小实现使用默认收起和数量入口，包含作者可选的标题、两类提醒和状态回显与转交。全文与作者自选是单独对照。不能悄悄改变权限、文件或题目。
3. 只在具体失败出现时选择最小干预。无可用原件先修保存，没想到查先看有无登记、可核对象和真实投递，已查仍错再试业务动作旁并列。反向题必须容许不交轮、不展开、无需改判、合法再次交付。
4. 辅助若不能在独立底稿重现收益，保留原型和证据，不进入默认组合。模型升级先测自主路径再决定开哪一项。记录新增能力、退化与未覆盖条件，禁止只报交轮次数或总成功率。

[返回 2.1 决策首页](README.md)
