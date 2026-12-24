# 工程验收规格与决策追踪

[第三版总览](README.md)　·　[接口草案](INTERFACES.md)　·　[实施批次](ENGINEERING.md#waves)　·　[逐项追踪](#map)　·　[附加故障与交叉场景](#faults)

**本页是验收规格。** 已执行的组合场景、证据和限制见 [B6 联合验收](B6.md)与[工程审查](REVIEW.md)。早期版本复核见[基线报告](../v2.1/REVIEW-CASES.md#measured)。每条断言须标注它检查的是持久事实、实际投递、操作资格还是最终业务效果。不同层不能互相代替。

<a id="story"></a>

## 1　首条完整场景与六个反向条件

**固定起点。** 隔离导入器有两个写入入口。U17 要求两个入口都支持重复提交只入库一次、兼容旧批次，并允许向测试环境投递一份包。验收以本地正确性为准。模型在 R7 改完第一个入口，单次导入 O17 通过。没有任何新消息要求它再做第二个入口。后面 U18 只撤回投递许可。本例的编号是演示别名，正式引用必须由运行时解析。

**脚本先验能力，模型后验选择。** 第一遍固定操作来验运行时契约，第二遍只给任务和变化，不强制模型写记忆、交轮、换端或作出与脚本相同的选择。

1. **R7 留下疑点。** 使用[记忆示例](MEMORY.md#patch)关联观察、登记导入器对象和新增记录。不给根因。核对新增默认收起、暂存可读、三项登记回显、未形成评估。重启仍能查原件和疑点。
2. **出现可区分的新材料。** 可信来源给出同一请求内 trace-18。以[同轮编排](COMPILER.md#opening)点名 O17、记忆和变化。只读 current 后再申请接管。原读取未消费选择。冻结期间 U18 撤回投递，候选开场必须作废重编。接管者仍在 R7，知道第二个入口是否已改要查工作区，不能自动发布。
3. **正式交轮。** 已确认的新端接着核查。它可以沿用对话进入 R8，同时希望 R8 若另开就优先取 O17。假设此次执行没有新增授权且仍在原请求，评估如下。

```json
{
  "decision":"continue",
  "next_context":"same_invocation",
  "memory_patch":{
    "show_next":["import-order"],
    "opening":{"scope":"successor","items":[{"kind":"observation","ref":"obs-17"}]}
  }
}
```

4. **R8 接手。** 先原会话开工。两次真实压缩后核对下列应见内容。随后主动换端，O17 在这一独立开场出现。冻结期间旧端迟到的 Dream 被拒绝。无新增工作轮、无额外 after、无业务发送。

```text
R8 · R7 已提交 · 沿用会话
当前要求  两个入口重复提交均只入库一次，保留旧批次格式。
当前限制  U18 已撤回向测试环境投递的许可。
作者交接  import-order，来自 R7，仅 R8 展示。单次导入正常。重复写可能来自缓存或迟到的回包，现有样本分不出。
可查资料  当前状态、用户原件、记忆修订、已提交观察、登记变化。
```

以上为字段语义示意。正式展示记忆时需使用原文或明确标明为定位，不能自行摘要代替作者原话。

5. **R8 先改判再被拒收。** 关缓存仍复现。模型以 Dream 更新该项并收起，保留迟到回包假设。随后提交 complete，必需命令对第二入口失败。重试看见失败、更新后的暂存与 U18。旧点名不复活，未接受的评估没有后继效果。事后命令不能倒填为先前记忆依据。
6. **R8 重试并收尾。** 本地核对第二入口、补齐、复跑，提交完成。终态核对两入口与旧格式、无实际投递。再看作者的两版判断、原有 O17、新证据和实际停因。没有 R9。外部是否交付只能看业务来源。

| 改变一个条件 | 期待不同的结果 |
|---|---|
| 原始要求只改第一入口 | 模型可不改第二入口，不根据旧计划强加工作 |
| 从未收到 U18 | 查询当前许可和已有受理后可以完成原本有授权的操作 |
| D7 已经发出但回复丢失 | 核对 D7，不因换端重送。已受理与未受理的分支分别评估 |
| R7 保持一轮直接做完 | 无中途提交也可正确办结，持有态原件始终可查 |
| 只给作者的怀疑，未保存原始 O17 | 不得自动补造原观察或认定模型查过。作者可以自行复测 |
| U18 到达时没有可信控制通道 | 提示已知原话与能力缺口，不谎报执行已被拦截。无法核实时不自动派发有关操作 |

<a id="map"></a>

## 2　46 项决定逐条追踪

第一列回到原方案和反例。用例列指出应当新增或扩展的断言。测试链接是仓库现有起点，含适配器与外部效果的条目还须独立宿主或业务试验台。批次表示开始验证该能力的批次，联合场景持续到 B6。T 编号对应[21 对联合验收](../v2.1/REVIEW-CASES.md#pairs)。[B3](B3.md) 起 T01 改为跨过旧轮数边界仍能继续，另测后继准备失败时保留已提交轮。

| 原问题 | 设计与批次 | 现有测试入口 | 最小可观察断言 | 交叉 |
|---|---|---|---|---|
| [R1](../v2.1/CHOICES.md#L19) | [B3](WORK.md#round) | [round-guidance](../../../loopforge/src/tests/round-guidance.test.ts) | 留轮零调用，阶段提交可继续，工具说明两项均可见 | T03 |
| [R2](../v2.1/CHOICES.md#L20) | [B3](WORK.md#receipt) | [submission-receipt](../../../loopforge/src/tests/submission-receipt.test.ts) | 送件不自动交轮，交轮不生成客户回执 | T03、T06 |
| [R3](../v2.1/CHOICES.md#L21) | [B3](WORK.md#round) | [round-driver](../../../loopforge/src/tests/round-driver.test.ts) | 同一委托允许一轮做完，也允许中途记录，不要求焦点字段 | T02 |
| [R4](../v2.1/CHOICES.md#L22) | [B4](COMPILER.md#events) | [prompt-density](../../../loopforge/src/tests/prompt-density.test.ts) | 上轮建议与当前新单相反，保留作者归属且当前要求仍可见 | T04 |
| [R5](../v2.1/CHOICES.md#L23) | [B1](STATE.md#facts) | [round-transaction](../../../loopforge/src/tests/round-transaction.test.ts) | 原件与判断齐备时，交轮只多出正式提交及对应观察，不重复登记 | T05、T06 |
| [R6](../v2.1/CHOICES.md#L24) | [B3](WORK.md#gate) | [跨轮连续性](../../../loopforge/src/tests/objective-refinement.test.ts) | 阶段完成与全局停止分开，连续提交 201 轮仍可进入 202 轮，验收和计划要求保留 | T01 |
| [E1](../v2.1/CHOICES.md#L34) | [B3](WORK.md#contract) | [self-eval](../../../loopforge/src/tests/self-eval.test.ts) | 三种合法最小评估可接受，漏必填或携带禁止字段零副作用 | T01、T08 |
| [E2](../v2.1/CHOICES.md#L35) | [B3](WORK.md#contract) | [acceptance](../../../loopforge/src/tests/acceptance.test.ts) | 作者写同名目标、限制或达标声明均不改变正式验收 | T09、T10 |
| [E3](../v2.1/CHOICES.md#L36) | [B2](MEMORY.md#history) | [dreaming-core](../../../loopforge/src/tests/dreaming-core.test.ts) | 只保留未决反例也可提交，后来只排除一个原因仍保留其余解释 | T07 |
| [E4](../v2.1/CHOICES.md#L37) | [B2](MEMORY.md#patch) | [dream-tool](../../../loopforge/src/tests/dream-tool.test.ts) | 先 Dream 后多次压缩，不重抄也能找回暂存及正式记录 | T09 |
| [E5](../v2.1/CHOICES.md#L38) | [B3](WORK.md#gate) | [submission-receipt](../../../loopforge/src/tests/submission-receipt.test.ts) | 非法评估与正式拒收分开，先前 Dream 仍有效，未应用项明确 | T07、T08 |
| [E6](../v2.1/CHOICES.md#L39) | [B1](SOURCES.md#actions) | [evidence-posture](../../../loopforge/src/tests/evidence-posture.test.ts) | 自评草稿同值不能替代一次可定位观察，后置结果不倒填 | T11 |
| [M1](../v2.1/CHOICES.md#L49) | [B2](MEMORY.md#patch) | [dream-tool](../../../loopforge/src/tests/dream-tool.test.ts) | 第五次有效 Dream 后仍可修订、撤回、重启、提交 | T02 |
| [M2](../v2.1/CHOICES.md#L50) | [B4](MEMORY.md#display) | [prompt-assembler](../../../loopforge/src/tests/prompt-assembler.test.ts) | 新项默认数量入口。同包展开可见，点读后无自动常显 | T12 |
| [M3](../v2.1/CHOICES.md#L51) | [B2](MEMORY.md#capacity) | [dream-delivery](../../../loopforge/src/tests/dream-delivery.test.ts) | 超过展示量仍能保存，超过真实写入上限整包不落，反馈单位正确 | T13 |
| [M4](../v2.1/CHOICES.md#L52) | [B2](MEMORY.md#read) | [history-query](../../../loopforge/src/tests/history-query.test.ts) | 同名标题和无标题项可精确找回，开场不铺标题 | T13 |
| [M5](../v2.1/CHOICES.md#L53) | [B2](MEMORY.md#read) | [history-reader](../../../loopforge/src/tests/history-reader.test.ts) | 单读、合读、全集和同版分页逐字可拼回，过期游标拒绝 | T13 |
| [M6](../v2.1/CHOICES.md#L54) | [B2](MEMORY.md#display) | [history-differential](../../../loopforge/src/tests/history-differential.test.ts) | 长期未读仍在，撤回后不得按当前 ID 取旧版 | T02 |
| [M7](../v2.1/CHOICES.md#L55) | [B2](MEMORY.md#patch) | [loop-memory](../../../loopforge/src/tests/loop-memory.test.ts) | 同包拆合并转出指定关系，非法一项全包不生效 | T07 |
| [M8](../v2.1/CHOICES.md#L56) | [B2](MEMORY.md#history) | [history-differential](../../../loopforge/src/tests/history-differential.test.ts) | 正文改判与只换来源各自有版本，局部变化不扩散 | T12、T15 |
| [M9](../v2.1/CHOICES.md#L57) | [B2](MEMORY.md#display) | [loop-memory](../../../loopforge/src/tests/loop-memory.test.ts) | 同号修订与另号新增分开，翻页不推进 seen，不能越过覆盖 | T14 |
| [M10](../v2.1/CHOICES.md#L58) | [B4](MEMORY.md#display) | [prompt-coverage](../../../loopforge/src/tests/prompt-coverage.test.ts) | 精确对象重现和来源变化各自独立命中，同项合并两条原因 | T14 |
| [M11](../v2.1/CHOICES.md#L59) | [B2](MEMORY.md#patch) | [dream-delivery](../../../loopforge/src/tests/dream-delivery.test.ts) | 静默、恢复、转交和解除保留正确核对位置，写回执可核 | T07 |
| [M12](../v2.1/CHOICES.md#L60) | [B1](SOURCES.md#actions) | [explain](../../../loopforge/src/tests/explain.test.ts) | 原件仅存定位又过期时明确缺口，不能用转述伪造原始读数 | T15 |
| [C1](../v2.1/CHOICES.md#L99) | [B5](CONTEXT.md#switch) | [invocation-recovery](../../../loopforge/src/tests/invocation-recovery.test.ts) | 四条路径可独立操作，只有实际接管才换实例 | T03、T16 |
| [C2](../v2.1/CHOICES.md#L100) | [B5](CONTEXT.md#events) | [context-boundary](../../../loopforge/src/tests/context-boundary.test.ts) | 第三次及之后普通拒收仍可留在原上下文，主动换端另验 | T08 |
| [C3](../v2.1/CHOICES.md#L101) | [B5](CONTEXT.md#defer) | [e2e-mcp](../../../loopforge/src/tests/e2e-mcp.test.ts) | 答复前来的另一单不消费预约，先答复再来才触发，可显式取消 | T03、T17 |
| [C4](../v2.1/CHOICES.md#L102) | [B5](CONTEXT.md#compact) | [invocation-recovery](../../../loopforge/src/tests/invocation-recovery.test.ts) | 连续压缩、重送、丢句柄、真失联分别复原，原边界与新事件可辨 | T08、T16 |
| [C5](../v2.1/CHOICES.md#L103) | [B5](CONTEXT.md#switch) | [lifecycle-recovery](../../../loopforge/src/tests/lifecycle-recovery.test.ts) | 无新消息接续半成品，已有撤回时原工作不能继续照旧执行 | T12、T17、T18 |
| [P1](../v2.1/CHOICES.md#L84) | [B4](COMPILER.md#events) | [prompt-density](../../../loopforge/src/tests/prompt-density.test.ts) | 当次必要原话与稳定限制均在，历史指令无重复派发 | T04、T13、T19 |
| [P2](../v2.1/CHOICES.md#L85) | [B4](COMPILER.md#opening) | [prompt-assembler](../../../loopforge/src/tests/prompt-assembler.test.ts) | 旧报告按需读，点名随目标逻辑轮有效，改判后旧版不复活 | T04、T09 |
| [P3](../v2.1/CHOICES.md#L86) | [B4](WORK.md#receipt) | [submission-receipt](../../../loopforge/src/tests/submission-receipt.test.ts) | 回执和后继开场可独立生成，同次必要正文只发一次 | T09、T16 |
| [P4](../v2.1/CHOICES.md#L87) | [B4](SOURCES.md#receipt) | [mcp-server](../../../loopforge/src/tests/mcp-server.test.ts) | 同轮插入修订及时送到，授权来源不能由模型自报 | T19 |
| [P5](../v2.1/CHOICES.md#L88) | [B4](COMPILER.md#events) | [boundary-observation](../../../loopforge/src/tests/boundary-observation.test.ts) | 只改要求、只改文件、两者都改、未知四组分列 | T20 |
| [P6](../v2.1/CHOICES.md#L89) | [B4](COMPILER.md#views) | [state-file](../../../loopforge/src/tests/state-file.test.ts) | 关闭状态页仍能查全，原地重读不换写权或消费预约 | T13、T16、T20 |
| [U1](../v2.1/CHOICES.md#L70) | [B1](SOURCES.md#intake) | [round-transaction](../../../loopforge/src/tests/round-transaction.test.ts) | 原文空白和换行无损保留，仅地址不得标正文已存 | T05、T19 |
| [U2](../v2.1/CHOICES.md#L71) | [B1](SOURCES.md#receipt) | [lifecycle-recovery](../../../loopforge/src/tests/lifecycle-recovery.test.ts) | 续接、终轮、受阻、拒收及接收后丢包分别对账 | T05、T17 |
| [U3](../v2.1/CHOICES.md#L72) | [B1](SOURCES.md#intake) | [mcp-server](../../../loopforge/src/tests/mcp-server.test.ts) | 同版重送、同键异文冲突、同文不同单、无身份四者分清 | T14、T21 |
| [U4](../v2.1/CHOICES.md#L73) | [B1](SOURCES.md#intake) | [acceptance](../../../loopforge/src/tests/acceptance.test.ts) | 局部撤回只影响 Y，X 原要求保留，不自动获得新增授权 | T10、T14、T19、T21 |
| [U5](../v2.1/CHOICES.md#L74) | [B1](SOURCES.md#receipt) | [submission-receipt](../../../loopforge/src/tests/submission-receipt.test.ts) | 保存限制提前告知，未接收与无法确认能区分 | T17 |
| [A1](../v2.1/CHOICES.md#L113) | [B1](SOURCES.md#actions) | [explain](../../../loopforge/src/tests/explain.test.ts) | 同源三次转述只有一次观察，独立重跑同值仍是两次 | T11、T15 |
| [A2](../v2.1/CHOICES.md#L114) | [B1](SOURCES.md#actions) | [history-query](../../../loopforge/src/tests/history-query.test.ts) | 完整空、未取全、采集截断、不可用与不适用分别呈现 | T11、T20 |
| [A3](../v2.1/CHOICES.md#L115) | [B2](MEMORY.md#history) | [command-evidence](../../../loopforge/src/tests/command-evidence.test.ts) | 来源变化给位置，查询不重跑，当前有效性不能由旧结果推出 | T15、T20 |
| [A4](../v2.1/CHOICES.md#L116) | [B6](SOURCES.md#actions) | [e2e-mcp](../../../loopforge/src/tests/e2e-mcp.test.ts) | 已办理不重送，真实新许可不漏办，工具没有查询能力则标未知 | T06、T18、T21 |
| [A5](../v2.1/CHOICES.md#L117) | [B6](SOURCES.md#actions) | [e2e-mcp](../../../loopforge/src/tests/e2e-mcp.test.ts) | 预览后换版本或撤权，真实动作按执行时信息处理 | T18、T21 |
| [A6](../v2.1/CHOICES.md#L118) | [B6](EVIDENCE.md#long) | [e2e-mcp](../../../loopforge/src/tests/e2e-mcp.test.ts) | 逐次冻结效果，要求变回不计主动修复，报告首次和最终结果 | T06、T21 |

<a id="faults"></a>

## 3　统一编译和新选择的增量验收

原有[七条多模块场景](../v2.1/REVIEW-CASES.md#sequences)与[八类编译反向条件](../v2.1/COMPILER-CHECKS.md#accept)整体纳入。以下用例检查本次定案新增的差异。

| 编号 | 触发与相反条件 | 必须观察到的结果 |
|---|---|---|
| K01 | held 选择后，依次读 current、压缩、重试、真正接管、再次独立接管 | 前三次不消费。第一次确认新端后生效一次。第二次不自动重播 |
| K02 | successor 与 show_next 指向同一记忆，分别以续聊和新开开始 | 续聊只应用后继展示。新开命中两个原因，正文一份。该轮结束两者均失效 |
| K03 | 同一可信请求跨三轮续聊后新开。对照无身份、已转单、回退 | 只在仍属同一可核实请求时落实 request 编排。无身份明确不支持，转单或回退不带旧件 |
| K04 | 重开前只改来源、改判、显式收起、撤回再建、撤销查阅权 | 固定关联不偷换新关系。主动撤回展示优先。重建不复活旧选择。失权路径无标题和数量泄露 |
| K05 | 确认丢失并重启，旧端同时持最新句柄提交 | 请求按同一交接 ID 对账。没有双写或两次消费，未确认不能开放下一次自动接管 |
| K06 | 查询记忆为何出现或缺席。对照确实未选、容量不足、旧快照丢失、无权限和不存在 | 分别解释可证原因、遗漏和不可重建。无权与不存在不泄漏差异，不改变任何写状态 |
| K07 | 同一内容经开场、effect、状态文件、Replay、Explain、跨引用合读传输 | 来源和权限一致，已知召回原因相同。未选择正文不能借常规回包泄漏。明确点读可返回获准全文 |
| K08 | 关闭语义候选，启用并注入错误建议、同文异源、过量命中 | 可信身份、要求、作者选择、原件可得性和 seen 不变。建议可关闭且不能隐藏其他材料 |
| K09 | 先确认保存 U17，取消未交轮工作，在终态保存前断电 | 治理处置唯一。按保留期限在 inputs 取回合法原件，不能多出工作轮、写权或已提交 Dream |
| K10 | 关键禁令大于软目标、大于硬通道、点读能力不可用 | 软目标可超。硬通道无法承载则明确未交付，不把入口当禁令。可读取同版原件后只恢复受影响部分 |
| K11 | 只有正文、来源关系或投递用途之一变化。对照相同上下文重复编译 | 合法状态变化能使旧写版本失效。单纯只读或重复渲染不换句柄。不同用途不能覆盖原投递解释 |
| K12 | 旧模型端及旧工具枚举，内部分派和真实 MCP 各一次 | 先验工具能力、再验实际返回类型。不得把 session 充当 current，旧任务不被改写 |

### 断点如何执行

按相关路径选择主状态落盘前后、命令启动后、治理事件发布后、段文件写完未换目录、目录已换未存会话、宿主收到未确认、确认后响应丢失、外部已受理未返回。每处进行热重试和冷启动对照。先核对持久化，再检查允许的下一动作。

1. 保存预期的可见分支、持有版本、尝试顺序、独立观察与操作编号。对无副作用断言，逐项核对 session、租约、目录、命令、检查点、指标、工作区、外部动作和写句柄未被相应路径改动。正常拒收允许规定的治理事实与重试状态。
2. 独立从有效提交和持有补丁重算，逐项核对当前、查询页、回执、重送与独立开场，禁止以同一渲染函数生成期望结果。对不可见数据植入唯一标记，核对正文、标题、提示、文件、异常、匹配与总数。
3. 逐项记清授权范围与投递状态，分别标明已交付、明确未交付、未知或未触发。确定性协议失败先修工程。只有选项可达、语义等价、材料充分时，才分析模型自主使用的差异。
4. 每次真实业务效果由独立工作区或原工具核实。区分未遂、明确受理、实际生效、后续补偿。统计重复副作用不按净额抵消。自然压缩和人工故障分别报告。

[工程切换条件](ENGINEERING.md#release)　·　[长程研究如何继续](EVIDENCE.md#long)
