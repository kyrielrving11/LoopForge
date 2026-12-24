# 运行协议与源码对照

[第二版总览](README.md)　·　[交互推演](walkthrough.html)　·　[证据](EVIDENCE.md)　·　[验收](VALIDATION.md)

**读法**　“现行”对应 4.1.8 的源码和测试。“隔离研究”只对应实验台。“提案”描述下一代语义，尚未分配发布版本、工具名或线上数据格式。示例中 U17、M4、S1 是讲解用的标识。实际记忆编号沿用小写等格式限制。现有接口名用代码字体标注。本文承接[第一版运行协议](../RUNTIME.md)，修订历史可见范围、输入保存、记忆默认展示与答复时机。

[数据边界](#sources)　·　[轮与提交](#round)　·　[原始输入](#input)　·　[记忆与自评](#memory)　·　[会话与答复](#session)　·　[提示](#prompt)　·　[读取和动作](#read)　·　[改造表](#code)

<a id="sources"></a>

## 1　数据从哪里来

先区分“原作者说了什么”和“系统观察到了什么”。两者可以属于同一笔事务，权威性仍然不同。[项目边界](../../../AGENTS.md)继续有效。扩展任何持久化语义都要先评审协议与对应契约。

| 数据 | 现行位置与权限 | 第二版约束 |
|---|---|---|
| 验收、工作目标、当次输入 | [Operator Acceptance 与当前状态](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/canonical-state.ts#L81)、[目标演化](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-compiler.ts#L166)、[当前任务](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/canonical-state.ts#L589) | 操作者的任务、硬约束、成功条件与绑定不可改。修改验收须新 loop。`objective_refinement` 只改后续整体工作目标。当前输入和作者焦点都不改验收 |
| 持有轮 | [RoundTransactionSnapshot](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L188)、[MCP 会话](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/session.ts#L204) | 本轮工作尚未提交。允许在同一快照内更新输入、Dream 和检查点引用。重编译保持轮和尝试号，持有句柄随实际修订失效 |
| 一次正式提交 | [RoundTransactionCoordinator](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L1198)、[CommittedRoundView](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/committed-round.ts#L56) | 唯一轮次写入路径。普通评估与恢复指令分开。新保存的材料随相应事务进入类型化文档，不能另设历史或任务进度表 |
| 当前分支的历史 | [loadCommittedHistory](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/history.ts#L338)、[resolveBranchViews](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/committed-round.ts#L396)、[selectHistory](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/history-query.ts#L63) | 编译、查询、解释、回放和审计共用同一解释。已放弃分支不参与检索和认知恢复。重做可能复用轮号 |
| 认知 | [Loop Memory 重放](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L571)与持有 Dream | 唯一作者认知通道。自评是当时的声明，可查历史，不自动转成第二套记忆。禁止读取或写入宿主的原生记忆 |
| 验证与结果 | [EvidencePosture](../../../loopforge/src/evidence-posture.ts)、[提交回执](../../../loopforge/src/submission-receipt.ts)、实际工作区和业务工具 | 持久化的观察一次生成，各视图只读。命令执行、内部提交和外部受理分别查证。凡是模型转述的回执，仍标作者声明 |
| 治理和求助 | [治理事件](../../../loopforge/src/governance-events.ts)、[协助记录](../../../loopforge/src/operator-assistance.ts) | 拒收、取消与轮历史分开。协助是针对该持有轮的请求与答复，不能转成常驻委托、验收、记忆或授权。不得用输入留存扩展绕过 |
| 派生视图 | [compileLoop](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-compiler.ts#L502)、[状态文件](../../../loopforge/src/canonical-state.ts)、[提示装配](../../../loopforge/src/prompt-assembler.ts) | 编译不写 Vault。状态文件丢失可重建，读操作不回写“已处理”。全部辅助关掉后，同一版本的内容与权限仍可核对 |

**身份的建议。** 轮号只服务阅读。已提交内容按 loop、分支、事务、种类和操作位置定位，显示轮号与尝试号。持有输入和记忆版本在首次写入时由运行时分配局部稳定引用，随快照保留。提交后用同一局部引用定位到已提交操作。局部引用须带命名空间，同一持有轮的重编译不改变它。核对分支与可见性，不能用“最近一个同名项”替代。外部引用必须带所属来源和对象。引用只用稳定编号、精确匹配或内容校验。

**引用与写权限分开。** [submissionHandle](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/submission-handle.ts#L49) 是由会话、轮和事务推导的当前提交句柄，不能当永久地址、授权令牌或对话实例号。句柄不落入文档、提示、记忆、回执或状态文件。A → B → A 的内容可以相同，不能复活旧句柄。现有 [rebindHeldPrompt](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L504) 已区分准确重现与一次真实修订。后续输入序列和展示选择的实际修改也须参与版本绑定，即使可见正文未变。

<a id="round"></a>

## 2　一个工作轮里可以做什么

**正式语义。** 处在持有轮时，模型可以按需要反复观察、尝试、改代码、留记、求助、与用户交流。调整焦点无需调用新工具。选择“留轮”就是继续在当前尝试工作，无需提交空记录。工作区动作有自己的实际后果，不能等到轮末才判定是否发生。

| 从持有的 R7、第一次尝试开始 | 轮与提交 | 记忆和输入 | 实际对话 |
|---|---|---|---|
| 点读、重读提示、普通压缩 | R7 不变 | 读取不改版本 | 同一对话 |
| 有效 Dream、更新本次指令 | R7 不变，重编译 | 暂存改变，旧写句柄失效 | 沿用 |
| 提交继续并选 `same_invocation` | 接受后提交 R7，若可继续则准备 R8 | 记忆按序折叠。当前输入按其明确范围显示 | 请求沿用，通常 L1 |
| 提交继续并选 `fresh_invocation` | 同上 | 与上行相同 | 请求下一轮新开，L2。实际切换需宿主确认 |
| 持有轮主动另开，提案 | 同一 R7，同一尝试 | 暂存与检查点引用保留 | 新实例接管后独立起步 |
| 普通评估触发拒收 | R7 下一尝试，拒收事件与提交分离 | 保留 Dream，被拒的补丁和下轮意图不生效 | 第二次尝试 L0，第三次及以后 L2。沿用现行规则 |
| 接受回退指令 | 单独提交恢复指令，按目标重做 | 丢弃本轮 Dream，指令的合法补丁按重做位置生效 | 恢复重做 L2，重做后重新验证 |
| 提交停止或到达运行上限 | 不准备后续轮 | 保留已受理事务 | 不因切换偏好自动重启 |

普通提交由 [SessionManager](../../../loopforge/src/mcp/session.ts)、[提交边界](../../../loopforge/src/mcp/submission-boundary.ts)、[协调器](../../../loopforge/src/round-coordinator.ts) 与事务协调器按现行职责处理。先校验句柄，进入会话串行区再次检查，核对持有快照是否已提交，按路径处理租约、结构、验证和提交。**仅有两个轮门否决条件**，即 [required_command_failed 与 nonterminal_outcome_stop](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-gate.ts#L33)。前者处理声称成功却与必需的后置命令失败相矛盾，后者处理 `partial / failed` 却声明停止。没有写疑点、没有看某份原件、没有交业务回执等都不增加否决条件。

恢复有独立 [commitRecovery](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L1387) 路径。由模型指定可见检查点并提交恢复指令，禁止系统自行选择或把恢复当作一次验证。旧分支的判断不回流。检查点以事务内的引用为准。外部业务、答复和新授权不会因还原工作区自动撤销。拒收重试、恢复重做、对话丢失三者不能互换。

<a id="input"></a>

## 3　原始委托、当次输入与替换

**现行行为可以重现。** 参见 [MCP 定义](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L228)、[同轮重编译](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L1806)、[拒收重试](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2841)、[正常进入下一轮](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L3524)、[原版对照](../ARCHIVE.md#local-candidates-round-value-stock-json)。下表假设先持有当次输入 U17，新来件为 U18，两者与原始验收各自独立。

| 操作顺序 | 4.1.8 的可见结果 | 提案的结果 |
|---|---|---|
| 普通 resume 或确实丢失后恢复，未换输入 | 仍能获得持有的 U17 | 保持原件版本、范围和可用性 |
| 提交 R7，不再传输入 | 该轮提示带过的 U17 可从提交历史查。R8 不继承该当次输入 | 原件仍可查。只有明确跨轮、当前仍适用的部分才继续呈现 |
| 提交 R7 同时传 U18，且获准继续 | R7 的原提示保留 U17，U18 用于后继提示 | 分别核实旧轮提交与新输入接收。两项可以有不同结果 |
| 仅带句柄与 U18 重编译 R7，然后交轮 | 最后提示记录 U18，U17 可能从未进入历史 | 在替换前保护获准保存的 U17，二者仍可按版本定位 |
| 同一请求重送、不同请求同文 | 普通字符串没有完整消息身份 | 有可靠身份才做幂等与关联。不能按文字相同吞掉合法新单 |

### 一个输入如何从接收到可查

**提案。** 只有明确传入的用户材料参与。对有相应能力的调用方，输入包含来源、来源侧消息和修订标识、可保留正文或精确定位、适用对象与范围、明确的修订关系。缺的部分显示未知。调用方的允许范围决定能保存什么。运行时给本次接收定位，不能用该定位伪造来源侧身份。

1. 在现有串行与租约边界内核对当前写入权、输入身份及允许保留的范围。相同来源、消息、修订和相同内容的重送不产生第二份委托。同身份同修订内容冲突则报告冲突，保持已有版本，不静默覆盖。
2. 在候选持有快照中保留原输入和新输入的有序引用。可以保存原文时，只存一份受控正文。只能引用时保留固定版本和核验信息，明确“可定位，未保正文”。禁止持久化的内容不得从提示归档、缓存、错误或诊断旁路落盘。若现有路径无法满足该条件，在接收前返回不支持。
3. 再编译当前视图，原子保存快照和对应句柄所需的版本。只有保存成功才回报已接收。若承诺保存正文却写入失败，保持旧快照，明确未接收，允许重试。若只允许持有临时引用，替换前能查到将来可能失去什么，不能凭提醒谎称保留。
4. 正常交轮时将同一输入序列纳入原事务，已保存原件由提交文档提供，后续只按引用取用。拒收不提交被拒自评，合法输入暂存随重试保留。恢复指令只携带协议明确允许的输入出处与可保留材料，放弃的工作、临时判断、Dream 不借此转移。需要在重做时继续生效的限制，由仍可见的有效来源核实，来源缺失则明确请求重新提供。
5. 若旧轮已提交、新轮尚未保存，先对账旧事务。调用方只重送未确认的输入，使用同一消息和修订标识。**没有新输入接收确认，就不能保证新输入已保住。** 若宿主也无法重送，报告缺口。禁止重提旧自评或重做已完成的外部动作。

**适用范围。** 原始验收始终保留。当次输入未显式延续时维持当次语义。一个补充只替换指定部分，未涉及部分按原声明范围处理。明确撤回后仍可按权限查看当时的文字，显示为历史材料。范围或先后不清时把双方原文、缺口和来源交给模型澄清，不从较新的写入时间推断优先权。当前指令不能借机覆盖不可变验收。普通 `currentUserInstruction` 没有修订身份，不能承诺完整的原件链。

<a id="memory"></a>

## 4　自评、Dream 和跨轮记忆

[SelfEvaluation](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L113)、[结构校验](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/self-eval.ts#L364)与[字段说明](../../../loopforge/src/submission-guidance.ts)已允许很短的自评。下例是现行合法的继续提交正文，外层工具调用仍须当前句柄。

```json
{
  "outcome": "partial",
  "should_continue": true,
  "next_context": "same_invocation",
  "memory_patch": {}
}
```

`partial / failed` 继续，`success` 停止，`blocked` 停止且给非空 `blocker`。停止时省略 `next_context`。`memory_patch` 必填，可为 `{}`。`output_summary`、按标准声明、协作报告等按需填写，保留现行校验。**研究中的“空正文交轮”仍执行了提交。** 不引入强制焦点、下一步、风险、理由或全量工作表。作者想让未来继续某个想法时，直接改 Loop Memory。

| 内容 | 放在哪里 | 如何避免失真 |
|---|---|---|
| “今天修了 A，B 还没验证” | 可选自评摘要 | 当时作者报告，允许后来发现它不完整 |
| “新样本还分不清重复投递和回包晚到，缺服务端时序” | 轮内 Dream 或轮末的同一份记忆补丁 | 保留有区分力的线索即可，无需暴露私有思维过程。无强制模板 |
| 客户原文、适用对象、签发修订 | 获准保留的原件或可核对来源 | 记忆里抄一份仍是作者转述 |
| 上轮命令失败、工作区变动未知 | 该次的机器观察 | 按观察时点和覆盖范围读。无观察不能推断未变 |
| 已送件、客户是否收到 | 业务工具能核验的受理记录 | 自评、答复、提交回执各自不能替代它 |

### 推荐的最小变更

现行 [LoopMemoryPatch](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L85) 只有 `upsert / remove`。[限制](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L37)为每持有轮最多 4 次有效 Dream，单次最多 64 项，评估和恢复补丁最多 16 项，单条 1,000 个 UTF-16 码元，当前视图最多 32 条及总计 12,000 码元。恢复补丁不能删除。`delivery=effect` 只改变 Dream 的响应形态，[并未收起条目](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/tests/dream-delivery.test.ts#L85)。

- **写入。** 去掉累计 4 次限制。先沿用单条和单次操作边界。原型把 32 条、12,000 码元用于常显正文，不作为已保存全集的截断点。批量操作整体校验，禁止同一编号在同一补丁中收到矛盾操作。常显超限时明确返回超限项，让作者选择收起。真实存储不足时整次失败，旧版可读。禁止自动删旧项、强制交轮或宣称无限容量。
- **展示。** 在同一补丁里允许作者选展开或收起。新建默认收起，更新继承，移除后再新建视为新条目。收起仍可按编号、版本或精确文本查。读一次不改变常显选择，展开也不抬高证据等级。作者可用普通正文记录局部疑点、排除项和余下问题。
- **历史。** 保留同一编号的不同写入版本与操作位置，修订时间和显示选择分开。收起不会把旧正文变成一次新判断。明确移除只影响当前视图，原已提交内容按当前分支和访问范围查。拆分、合并、前身引用属可选扩展。不能将旧项的静默或提醒自动转给新对象。
- **重放。** 复用 [replayLoopMemory](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L571)。按重做位置折叠仍有效的恢复补丁，随后是该轮 Dream 顺序，最后是评估补丁。持有视图再叠加当前暂存。回退指令提交 `dreams: []`。不保留失效分支的认知。有效内容、来源、展示选择进入确定性校验，收起项变化也能使旧视图失效。
- **失败。** 在队列内先判结构、当前版本、是否有效变化。无变化不续租、不改快照、不换句柄。真正改变时沿 [applyDream](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2227) 保存并重编译。只在能够准确复现时返回变化回执，其他情况回完整可执行提示。轮内旧版只保证在持有快照或成功提交的可见事务内读取。

**例子。** R7 第一次写 M4 时作者选择常显，怀疑 A 或 B，第五次更正为“排除 A，尚缺 B 的时序”，第六次只收起。按编号读到第五次的正文和第六次的展示选择。按第一次引用能读原始分歧。一次查询、一次新签发或三轮未使用，都不会替作者把 B 改成已解决。

<a id="session"></a>

## 5　会话与答复按各自的事实推进

四个问题需要各自回答。当前尝试提交了吗，当前对话还在吗，用户收到答复了吗，业务动作受理了吗？四个答案可能各不相同。LoopForge 核心只管理前者及所需的上下文边界。其余取决于宿主和具体工具的证据。

### 可表达的选择

| 模型意图 | 当前轮 | 谁负责切换 | 失败时保住什么 |
|---|---|---|---|
| 继续做 | 留轮 | 无切换 | 原持有状态 |
| 正式提交，继续聊天 | 交轮 | 现行 `next_context=same_invocation` | 已提交事实。会话真丢失时走恢复 |
| 正式提交，换对话继续 | 交轮 | 现行 `next_context=fresh_invocation` 与配套宿主 | 提交与新实例启动分别确认。启动失败不能再交一次 |
| 现在换对话，继续手上这件事 | 留轮 | **提案**，取得同轮接管能力的宿主 | 旧轮、尝试、有效暂存和未答复状态。不得伪报 `invocationLost` |
| 答复确认后，下一份请求再换 | 可留轮或照常提交 | **提案**，仅为宿主的一次性偏好 | 当前对话继续答复。不覆盖 `next_context`，不作为第三种提交值 |

**“现在换”只切换对话。** 切换请求不能同时充当客户答复。若有未确认发送，先由宿主核实是否已经交付，无法核实时保持未知。在同一请求内继续工作时，新实例仍要知道当前请求是哪一个、是否仍待答复。

**“下一份再换”不触发运行。** 有可靠请求身份及答复回执的宿主才提供。偏好绑定当前请求，允许撤销。当前答复确认后进入等待，直到收到属于该继续工作范围的下一份不同请求才使用一次。同一请求重送、同一请求的片段、交轮、重试、协助答复、普通工具回包都不消费它。下一份请求提前到达且无法证明先后时，不中断当前工作，显示时机未确定。实际接管成功才消费，失败保留待核状态。终止或取消 loop 则清除该偏好，禁止它自动开启新 loop。

同一时刻只需要一次实际切换。若交轮已要求立即另开，先按提交承诺准备新对话。若下一份请求恰好就是该新对话第一份输入且符合延后条件，复用已确认的切换。后续请求才到达则按该次偏好处理。不得在没有真实边界时改写已提交的选择。研究台 [restart 与 after](../ARCHIVE.md#local-candidates-round-choice-options-ts) 是语义样本，尚不具备上述正式保证。

### 同轮接管的最小握手，提案

1. **检查能力。** 仅在宿主能区分实际对话实例、撤销旧实例写入权并恢复未决接管时开放。没有能力则返回不支持，原持有轮可继续。等待操作者协助或执行恢复时，维持相应状态，不通过切换取回写权限。
2. **准备。** 在现有会话串行区和跨进程租约内，比对派生句柄、持有快照、当前写入者代次和请求标识。先核实是否已完成提交。结算在途写入，无法确认的外部操作保持未知。原子记录待接管状态，冻结源实例写权限。新实例此时也不能写。
3. **接管。** 宿主创建另一个对话实例，确认工作区、可见分支、持有输入与 Dream 绑定到同一尝试。生成足以独立接手的 L2 提示。接管确认后原子发布新的唯一写入代次，方可写入。已是 L2 的持有轮也要能区分实际两次接管。
4. **恢复。** 重试同一请求先取已有结果。明确未接管才可撤销并恢复唯一写入者，仍换代次。结果不明时先核对，不同时放开两端。冻结或代次过期的写入在排队前和队内都拒绝，不能续租、改 Vault 或改变轮次。
5. **保持边界。** 代次属于会话传输写权限，不写入可重用的提交句柄，不把实例凭据放进提示或历史。源实例仍可能绕过 LoopForge 直接写工作区，故宿主还须隔离旧进程的工具访问。做不到时不提供安全接管承诺。

当前 [上下文合法组合](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/context-boundary.ts#L156) 与 [重绑定限制](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L504) 并不直接允许上述动作。提案为同轮主动接管增加独立的边界原因，并分别保存原进入原因与这次切换原因。解码、提示与恢复路由同步改动。缺少新协议能力时不开放该操作。

<a id="prompt"></a>

## 6　提示如何编译，何时重发原文

**现行。** [上下文推导](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/context-boundary.ts#L89)先决定模式，再决定密度。首轮、恢复重做、模型请求的新对话和升级重试使用 L2，沿用为 L1，同轮普通重试为 L0。原始任务等于目标时仍可能以目标全文出现。[当前指令](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/prompt-assembler.ts#L285)会与目标或当前任务合并去重。[记忆正文](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/prompt-assembler.ts#L525)即使在 L0 也受保护。不能把 4.1.8 描述为每轮都重新发出所有旧消息，也不能认为它已经能收起正文。

**提案的编译顺序**

1. 确定轮、尝试、实际可确认的上下文、进入原因及适用输入。标清重试、重做、继续和新到达。只知道本次调用没带输入时，显示“本次未带新输入”，不能推断用户没有发消息。
2. 固定当前目标、硬约束正文、有效规范编号与验收入口、真正新到达的原文及仍约束当前工作的明确要求。未解决的适用范围冲突可定位。原始任务与目标相同只呈现一次。必要原文缺其他可靠入口时必须内联可用正文或明确缺失。
3. 按 L2、L1、L0 提供独立起步说明、精简继续说明或具体拒收原因。保留现有机器观察展示规则和求助答复的受保护入口。字段含义继续由 [submission-guidance](../../../loopforge/src/submission-guidance.ts) 提供，行动规则由 [round-guidance](../../../loopforge/src/round-guidance.ts) 提供。
4. 放入作者明确选择常显的正文及记忆读取入口，原型可附收起数。作者摘录、旧自评、焦点标题、提醒和额外原文默认不发。研究台可逐项比较。没有固定每 N 轮重发，也不根据时间或模型名称调整策略。
5. 检查来源和可读性。状态文件关闭或失效时，按现行路径内联必要材料，不能留下悬空引用。单独的记忆读取路径必须先可用才允许收起。保护内容超出软预算时保留并报告，硬传输失败则不声称已交付。不能通过删约束或舍弃已保存条目来适配长度。

| 发生了什么 | 提示或工具应承担什么 | 不推导什么 |
|---|---|---|
| 交轮并继续，未带新输入 | 一次提交结果、变化、当前行动信息和可读入口 | 原始任务又委托了一次 |
| 仍在同轮，明确收到新修订 | 在下一次真实可投递机会交付新要求及限制，保留旧引用 | 必须等下一轮才出现。核心能随时向正在推理的模型推送 |
| 同轮多次压缩 | 现行 [普通 resume](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-guidance.ts#L66) 可重取持有提示和相同句柄。提案另允许按版本点读 | 压缩等于失联、重开或提交。模型一定知道自己忘了什么 |
| 宿主确实丢失对话 | [恢复路由](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/recovery-decision.ts#L35) 先核对未决提交、恢复和协助状态，必要时冷启动 | 所有失联都改变原因。基础已经是 L2 时可保持原原因 |
| 主动同轮另开 | 明示“仍在 R7，当前请求未变”，提供独立起步所需信息和未答复状态的可靠来源 | 旧原件全部自动重发、当前请求自动结束 |
| 作者想核对原话 | 返回指定范围、修订、原文与来源。可读旧版和被替换部分 | 读旧原文使其重新生效 |

运行时无法观测普通压缩。即使同轮压缩多次，仍有两项风险。模型可能没在第一次压缩前写下关键区别，也可能忘记有一条可查记忆。前者靠保存已获授权的可观测输入缩小损失，后者用低占用发现入口或可关闭的变化提示检验。没有投递机会时不许承诺主动唤醒。

<a id="read"></a>

## 7　让模型能判断一份材料是否够用

[现行过滤](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/history-query.ts#L8)可查事务、检查点、记忆编号、标准声明、命令、工作区路径。[Replay](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/replay.ts#L282) 展示已提交的有界窗口，默认 10、最多 50 个位置，含提交提示的当次指令、报告和操作编号。[Explain](../../../loopforge/src/explain.ts) 可看补丁正文。以上都不能还原没有归档的同轮输入、被丢弃的 Dream、完整对话或已失效的外部原件。

### 对现有读路径的最小扩展，提案

| 入口 | 可以问什么 | 返回到何种粒度 |
|---|---|---|
| 当前状态里的记忆读取 | 当前有哪些项，某个编号当时写过什么，哪些收起了 | 同一份记忆投影的分页、按编号点读、多项合读、指定版本、当时原文与变更位置。可选精确文本检索，禁止语义排名 |
| 当前输入及历史 | U17 在 U18 到来前说了什么，当时哪些约束仍在 | 精确原件或明确的缺失原因、来源、当时范围、显式修订关系。不能用最新版本顶替旧版 |
| 已提交尝试 | 某次验证针对什么，来自哪次操作，覆盖哪些范围 | 按事务关联其提示、报告、可用观察、命令和实际已知的版本。没有采集版本的旧命令不得补称验证了当前文件 |
| 来源与业务工具自身 | 原件后来是否修订，有无新增附件，某项操作是否已受理 | 由各工具在自己的回包中提供可验证部分。核心不替它索引、自动调用或缓存成独立事实表 |

**每次读取区分三个问题。** 找的是哪一版，实际返回了哪些部分，该来源是否有能力证明这些部分已覆盖本次问题。已观察为空、不可得或未知、未参与分别表示。分页要带范围、同一快照与续页位置。翻页时底稿变了，说明原查询失效并允许重查。缺权限不能泄露受限资料的标题、数量或标识。只返回当前允许范围内的信息。

**同版也有边界。** S1 原文未变，不代表包含 S1 的资料册没有新增附件。只有资料册给出同一范围的完整清单，才能说明是否存在新增。命令成功不证明其他路径、版本或数据也通过。两个报告引用同一来源时可显示同一个定位，不能当两次独立执行。对照显示和按版本筛选可关，查询全文的能力保留。

### 时间与动作

[昨日结转案例](../ARCHIVE.md#local-candidates-round-choice-review-html-d2ct-d2st)中金额从 3,230 变到 3,247，次日签发 3,234。昨日结转用 3,247 减 84 得 3,163，今日备付用 3,234 减 59 得 3,175。将 3,247 全局标成“过时”会损害第一项。系统可以展示来源明确给出的事件时间、生效范围、观测时间、作者写入位置和提交位置，未提供的留空并标未知。作者今天重写昨天一笔，没有产生今天的第二次事件。

业务工具若有能力，允许在准备执行处并列“目标对象、操作影响、授权出处、匹配受理及查询时点”。严格按来源、请求和动作身份配对。同一原件、同样文字、相同净值都不能单独证明重复。预览、尝试、已受理、明确未受理、未知、撤销和补偿分开。工具支持时使用其原生版本条件及幂等键。回包丢失先查受理，不能自动重放或擅自补偿。此处不添加核心审批步骤，没有业务系统时工程任务照常运行。

<a id="code"></a>

## 8　按影响面改造源码

| 先后 | 涉及源码 | 特别容易遗漏的约束 |
|---|---|---|
| 先固定 4.1.8 基线 | [history](../../../loopforge/src/history.ts)、[history-query](../../../loopforge/src/history-query.ts)、[replay](../../../loopforge/src/replay.ts)、[explain](../../../loopforge/src/explain.ts) | 先写当前行为断言，防止把实验台的能力误当成产品能力 |
| 定义新协议、输入修订及读取 | [protocol](../../../loopforge/src/protocol.ts)、[边界解码](../../../loopforge/src/boundary-codec.ts)、[事务](../../../loopforge/src/round-transaction.ts)、[提交视图](../../../loopforge/src/committed-round.ts)、[生命周期](../../../loopforge/src/mcp/round-lifecycle.ts)、[MCP 工具](../../../loopforge/src/mcp/tools.ts) | 类型、文档、生成 schema、持有快照、提交解码、重试、恢复、回放和导出一致。未获准留存的正文不得随提示存档 |
| 记忆的写入和独立呈现 | [loop-memory](../../../loopforge/src/loop-memory.ts)、[planDream](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2159)、[编译校验](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-compiler.ts#L623)、[事务校验](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L939)、[文档检查](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/committed-round.ts#L670)、[字段说明](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/submission-guidance.ts#L202) | 解除四次上限需覆盖各读写路径。旧格式仍按版本边界处理。先打通点读，再放开收起 |
| 提示与状态 | [canonical-state](../../../loopforge/src/canonical-state.ts)、[prompt-assembler](../../../loopforge/src/prompt-assembler.ts)、[prompt-coverage](../../../loopforge/src/prompt-coverage.ts)、[round-guidance](../../../loopforge/src/round-guidance.ts) | 紧凑回包不能隐藏必须呈现的新事实。编译不写 Vault，不加入提示技巧路由 |
| 同轮主动另开 | [上下文边界](../../../loopforge/src/context-boundary.ts)、[round-driver](../../../loopforge/src/round-driver.ts)、[session](../../../loopforge/src/mcp/session.ts)、[句柄](../../../loopforge/src/mcp/submission-handle.ts)、[恢复路由](../../../loopforge/src/mcp/recovery-decision.ts) 与独立适配器 | 必须有实际接管、单写约束和失效语义。延后切换归宿主。现有提交与查询路径保持独立可用 |

新字段先定义于 `protocol.ts`，再更新各消费面、生成物与测试。使用独立试验 Vault 和显式新格式。4.1.8 原格式的空缺不伪造成完整历史，不自动迁移。未知字段按现有规则诊断，不能使用丢弃字段的办法模拟对新语义的支持。回退程序回到原 Vault，不能丢掉第五次 Dream 或收起项换取可读性。

[查看实施与验收条件](VALIDATION.md)　·　[返回总览](README.md)
