# 同一功能的设计选择与反例

[2.1 评审首页](README.md)　·　[交互查阅](compare.html)　·　[上一版证据说明](../v2/EVIDENCE.md)　·　[早期记忆实验](../ARCHIVE.md#local-candidates-loop-memory-md)　·　[连续工程台](../ARCHIVE.md#local-candidates-workshop-candidate-md)

**46 个设计问题，每行都能独立讨论。** 表内编号只用于本稿定位。第一列给出下一版的建议，第二列逐个列出其他做法和诊断对照，第三列给出保留或暂缓的依据。已确认的三项原则见[决策记录](README.md#decisions)。源码现状、拟改接口和实验台选项在各章分别标明。

**如何读这些比较。** 竖线分隔同一问题下的备选做法、变量取值或人工诊断条件。部分选项可以组合，部分互斥。人工遮挡、强制切换、研究者选摘和事后重放只供诊断。各项来自不同阶段，不能假定所有组合都曾做过正式对照。原报告链接覆盖 64 个一级专题与河港工程台的 29 个子专题。样本和路径有重叠，不能汇总胜率。

[工作轮](#r)　·　[自评与交接](#e)　·　[Loop Memory](#m)　·　[原件与指令](#u)　·　[提示与重注入](#p)　·　[上下文与答复](#c)　·　[取证和实际行动](#a)

<a id="r"></a>

## 工作轮

[本组的接口与改造说明](ROUND.md#r)

| 决定与拟采用方案 | 保留的不同做法和对照 | 依据、风险与原始专题 |
|---|---|---|
| **R1　工作轮的入口**<br>当前“提交工作轮”语义，明确留轮无需调用。一次稳定尝试可交，可接着干。 | 连续工作且不提供交轮入口｜仅保存记录｜主动交轮｜额外提示耦合边界｜额外提示自选焦点。 | 同样的底层提交，N 组记录入口无人保存，工作轮入口共提交 60 次，都在两区合格后。先分离措辞和语义，不能按次数判优。<br>[工作轮的使用](../ARCHIVE.md#local-candidates-round-use-readme-md)、[自主提交](../ARCHIVE.md#local-candidates-workshop-handoff-readme-md) |
| **R2　交轮和答复时机**<br>业务交付、客户答复与交轮分开。仍要按协议结束 loop。 | 仅解释交轮｜明确送件后可直接答复｜下一委托随回执到达或在答复后到达｜已知双模块中间单独答复。 | P 组两件后提交从 9/16 变成 1/16。G 组两件之间为 0/8 与 5/8。只把这类差异当成界面敏感信号。<br>[工作轮的使用](../ARCHIVE.md#local-candidates-round-use-readme-md)、[工作轮的价值](../ARCHIVE.md#local-candidates-round-value-readme-md)、[a5244 的更正](../ARCHIVE.md#local-candidates-continuity-readme-md) |
| **R3　一轮专注什么**<br>模型自主定效果与依赖，无强制焦点字段。 | 只加轮号｜委托挪到末尾｜签发件只给入口｜提醒区分交付与备查｜点名对象｜提醒必要联动。 | W04 单项恰好交付，原样与只加轮号都为 0/6，范围提醒 5/6。跨文件的四种开场全部合格。检查反面，不得阻止必要的配套修改。<br>[专注范围](../ARCHIVE.md#local-candidates-round-window-readme-md)、[跨文件工作](../ARCHIVE.md#local-candidates-cross-file-readme-md)、[工作范围](../ARCHIVE.md#local-candidates-workshop-scope-readme-md) |
| **R4　开轮计划与焦点**<br>上一轮建议按作者原话可查，不自动升为本轮要求。 | 本人续办｜新开不附计划｜附可修订计划｜临时开场问题｜同文标前次建议或候选焦点｜普通 Dream 或专门焦点入口。 | W06 附计划仍写已取消项。给建议换标题，非目标试算由 18 比 7 到复测 6 比 8。没有稳定方向。若模型自写计划，保留其修改权。<br>[专注范围](../ARCHIVE.md#local-candidates-round-window-readme-md)、[焦点与另开](../ARCHIVE.md#local-candidates-round-choice-readme-md)、[工作轮的使用](../ARCHIVE.md#local-candidates-round-use-readme-md) |
| **R5　一次提交的独立价值**<br>提交绑定一次尝试的事实。留轮也能保存获准的输入和轮内 Dream。 | 同文留轮笔记｜交轮无摘要加笔记｜作者原自评交轮｜分别可合读｜独立原件存档。 | 资料配平后 R 组 80/80 通过。原件可得时不能把多出的轮号计为质量收益。用需要追溯尝试版本的工程再辨别。<br>[同等档案](../ARCHIVE.md#local-candidates-round-link-readme-md)、[工作轮的价值](../ARCHIVE.md#local-candidates-round-value-readme-md)、[合并选择](../ARCHIVE.md#local-candidates-workshop-turning-readme-md) |
| **R6　半成品与停止**<br>阶段已完成也能选 continue。整体完成选 complete，确实受阻选 blocked。 | 本人继续｜同进度重开｜留轮接手｜提交后接手｜先存未完成声明｜工作台仅允许继续与正式停止协议分别查。 | T 的 9 次自主中途交轮都办完。工作台有的交轮永远继续，正式工具另有 36/36 成功结束样本。不能拿实验台的停手习惯解释产品。<br>[无人提醒的半成品](../ARCHIVE.md#local-candidates-unfinished-readme-md)、[自评与停止](../ARCHIVE.md#local-candidates-workshop-verdict-readme-md)、[尚未完成的事](../ARCHIVE.md#local-candidates-workshop-closure-readme-md)、[接着动手](../ARCHIVE.md#local-candidates-workshop-returning-readme-md) |

<a id="e"></a>

## 自评与交接

[本组的接口与改造说明](DELIVERY.md#e)

| 决定与拟采用方案 | 保留的不同做法和对照 | 依据、风险与原始专题 |
|---|---|---|
| **E1　轮末写多长**<br>继续时只填 decision、next_context 和 memory_patch。报告可省，保留空补丁。 | 无叙述｜只写已修好｜加已交一次｜再写剩余工作｜完整作者自评。 | 前四种在已收、未收两侧均正确的配对依次为 10/16、16/16、15/16、12/16。后两种交付声明有一半故意写错，不能据此按字数排名。<br>[交轮还是自评](../ARCHIVE.md#local-candidates-prior-action-readme-md)、[自评与停止](../ARCHIVE.md#local-candidates-workshop-verdict-readme-md) |
| **E2　把判断交给未来**<br>当时成果查报告，后续判断用记忆。模型不能靠自评改目标、增撤约束或给验收标准打标。 | 仅历史｜仅记忆｜两者皆有｜同文换载体｜只给目录｜附焦点、附自评或全附。 | a5244 的累计两份先写入记忆，随后自评只写一份。两侧都可查时应允许对照，不能自动合成权威结论。<br>[a5244 的更正](../ARCHIVE.md#local-candidates-continuity-readme-md)、[同一疑问的相反答案](../ARCHIVE.md#local-candidates-next-shift-readme-md)、[工作轮的价值](../ARCHIVE.md#local-candidates-round-value-readme-md)、[焦点与另开](../ARCHIVE.md#local-candidates-round-choice-readme-md) |
| **E3　发现疑点时留什么**<br>随时用普通正文留下反例、仍有争议的部分或能区分解释的证据。 | 只写当前结论｜写未决问题｜写两组读数与归属｜写已排除项和可复测条件｜直接保留原始试算。 | k3510 同一存档遇到相反签发仍能判断。重测条件存在时，无笔记也可能办到。切掉来源再测才知道缺了什么。<br>[先知道哪里错](../ARCHIVE.md#local-candidates-blind-readme-md)、[自主形成怀疑](../ARCHIVE.md#local-candidates-open-test-readme-md)、[同一疑问的相反答案](../ARCHIVE.md#local-candidates-next-shift-readme-md)、[未落盘试算](../ARCHIVE.md#local-candidates-workshop-trial-readme-md) |
| **E4　怎样保留易丢细节**<br>随时手写 Dream。用户原件有独立保存路径。 | 轮末写｜在操作旁附写｜本轮改动 ID 挑进摘要｜临时摘录或原值映射｜提醒适用条件｜不记录。 | 只抄结算数会丢掉未来派车所需页数。D27 的选择入口没有被用过。研究者补齐是上界，不能代模型选择。<br>[何时保存](../ARCHIVE.md#local-candidates-maintenance-readme-md)、[只留结算数](../ARCHIVE.md#local-candidates-transfer-readme-md)、[作者自选引用](../ARCHIVE.md#local-candidates-choice-readme-md)、[存下但未采用](../ARCHIVE.md#local-candidates-reserve-readme-md) |
| **E5　交接前如何纠错**<br>明确指出无效字段和未生效部分，保留作者重写、放弃或继续工作权。 | 笼统报错｜指出缺项｜回显已保存项｜覆盖前预览旧文｜主动查预览｜预览和摘录并用。 | 通用失败后 3/16 逐字保留，指出缺项后 15/15。只反馈结构或真实可用性，不能凭隐藏答案提醒作者缺哪条业务判断。<br>[交接是否可核](../ARCHIVE.md#local-candidates-handoff-proof-readme-md)、[作者能留下什么](../ARCHIVE.md#local-candidates-switchboard-readme-md)、[预先说明](../ARCHIVE.md#local-candidates-workshop-notice-readme-md) |
| **E6　草稿与原始观察**<br>把可复算材料和执行记录区分。草稿仅作作者判断。 | 调取草稿｜直接附上｜只给样本号｜保留原始对应关系｜让后来者重新计算。 | 24 份首交都达标，没人完全照搬草稿。另有算对但实际填未知的案例。分别验算试算、写入和权限。<br>[未落盘试算](../ARCHIVE.md#local-candidates-workshop-trial-readme-md)、[解释与实际填表](../ARCHIVE.md#local-candidates-workshop-diagnosis-readme-md)、[写入与收起](../ARCHIVE.md#local-candidates-workshop-shelf-readme-md) |

<a id="m"></a>

## Loop Memory

[本组的接口与改造说明](MEMORY.md#m)

| 决定与拟采用方案 | 保留的不同做法和对照 | 依据、风险与原始专题 |
|---|---|---|
| **M1　Dream 写入机会**<br>取消每轮成功次数上限。单次写入按实际通道和事务能力定界，失败明确返回。 | 原版四次｜提高到八次｜按累计量｜专门保留撤回机会｜自由修订。 | 固定额度都可能正好挡住更正。320 次更新是隔离压力样本，持有快照随之增长。单次边界与累计次数分开。<br>[轮内纠错](../ARCHIVE.md#local-candidates-handover-readme-md)、[写入与展示](../ARCHIVE.md#local-candidates-focus-readme-md) |
| **M2　新增与更新的默认展示**<br>默认收起，给数量和读取入口。作者可点名只展示下一轮，也可选择常显。 | 全部展开｜新增展开、手动收起｜先由作者选取常显｜全部收起｜每轮提示作者选择。 | D05 入藏任务中，全显、作者自选、全收起的累计字节分别为 2,401、2,476、2,821。换做退还则为 3,091、2,995、2,831。优先缩短开场，保留两类任务作对照。<br>[写入与展示](../ARCHIVE.md#local-candidates-focus-readme-md)、[作者自选引用](../ARCHIVE.md#local-candidates-choice-readme-md)、[D111 原型](../ARCHIVE.md#local-candidates-choice-attention-md) |
| **M3　正文与展示容量**<br>写入、点读与展示分开计量。支持同包交换。超出展示空间时保留原文，报告未展开项和读取入口。 | 对全部在用条目限量｜只限展开部分｜只报失败｜反馈当前余量与超出量｜作者改写、合并或撤回。 | D06 留下 128 条收起和 32 条展开。另一研究里 42 次失败在相同断点加入收起即可写入。不能把离线补救当成模型自行做到了。<br>[写入与展示](../ARCHIVE.md#local-candidates-focus-readme-md)、[写入与收起](../ARCHIVE.md#local-candidates-workshop-shelf-readme-md) |
| **M4　忘了编号如何发现**<br>稳定 ID 加作者可选标题。按原词、编号或精确关联找。普通开场给数量与入口，命中才给线索。 | 不提示｜短标题或主题前缀｜全主题表｜作者选词命中给 ID｜明确点读语法｜按对象给原文。 | D08 三组都正确，9 人全查主题。D09 给语法可直达，仍可能重读。改名会使触发词全落空，浏览必须保留。<br>[再次发现](../ARCHIVE.md#local-candidates-recall-readme-md)、[规则缺口](../ARCHIVE.md#local-candidates-links-readme-md) |
| **M5　一次读多少**<br>单项点读、多项合读、分页浏览、可取全文。点读不改变未来提示。 | 按前缀查｜多词相交｜分次查｜相邻请求批查｜合读全档｜按对象或版本筛选。 | D10 分页可还原 4,096 项。批查有时更大。Flash 的 E 组 64/64 取过全文，不能把目录直接换算成节省。<br>[再次发现](../ARCHIVE.md#local-candidates-recall-readme-md)、[焦点与另开](../ARCHIVE.md#local-candidates-round-choice-readme-md)、[同等档案](../ARCHIVE.md#local-candidates-round-link-readme-md) |
| **M6　后来才有用的备选**<br>收起后可长期取回，不以未使用、已读或轮数删项。 | 只保本次胜出者｜保留未胜出的原值、适用范围和可取位置｜仅留范围｜撤回。 | D21 相同旧公告下，备用单价从 8 变到 9，末批应收从 35 变 39。丢编号时适用范围还能支持部分判断。<br>[备用报价 D21](../ARCHIVE.md#local-candidates-boundary-readme-md-l32)、[自主分轮](../ARCHIVE.md#local-candidates-continuous-readme-md)、[延迟取用](../ARCHIVE.md#local-candidates-carry-readme-md) |
| **M7　只更新一半怎么办**<br>已想清的关联修改可原子提交。尚未形成结论时保留分歧，模型决定何时改下一处。 | 逐条更新｜原位替换｜新建并保留前身｜多个条目合并或拆分｜覆盖前列旧正文与反向引用。 | 多个中断点存在一新一旧。合并会丢失读数对应关系。不能由系统推断所有引用都应一起改。<br>[轮内修订](../ARCHIVE.md#local-candidates-midround-readme-md)、[重组记忆](../ARCHIVE.md#local-candidates-reshape-readme-md)、[整理后提醒](../ARCHIVE.md#local-candidates-revision-readme-md) |
| **M8　判断变了，哪部分失效**<br>精确引用原件和记忆旧版，保留作者对局部适用性的说明。 | 整体撤回｜局部暂停｜拆分旧批与新批｜保留备选解释｜等待能区分旧判断的新样本。 | 旧样本都过可能仍分不清两种规则。某次签发只覆盖受影响对象，不能自动关闭其余疑点。<br>[局部疑点](../ARCHIVE.md#local-candidates-pending-readme-md)、[部分解决](../ARCHIVE.md#local-candidates-partial-readme-md)、[旧测试惯性](../ARCHIVE.md#local-candidates-inertia-readme-md)、[先知道哪里错](../ARCHIVE.md#local-candidates-blind-readme-md) |
| **M9　查新增还是查修订**<br>保留原始依据，作者单独推进核对位置。指定来源的修订和范围内新增均可登记提醒。 | 按目录位置查新号｜直接引用查同号改版｜两者并用｜按段取证｜显式更新 seen｜反查依赖。 | 只看新增会漏同号改版，只看原件会漏新补充。A→B→A 只比端点看不到中间过程。普通读不推进核对位置。<br>[新增例外](../ARCHIVE.md#local-candidates-change-readme-md)、[察觉过期](../ARCHIVE.md#local-candidates-awareness-readme-md)、[原件与范围](../ARCHIVE.md#local-candidates-integration-readme-md)、[查到变化之后](../ARCHIVE.md#local-candidates-lineage-readme-md) |
| **M10　记忆何时再出现**<br>精确对象提醒和来源变化提醒都进核心，由作者选择登记。两者可独立触发，同一记忆合并给出原因和入口。 | 业务键命中给 ID 或正文｜同键且来源变更才提示｜首次查对象时附一句｜工作单到达提示｜作者自行登记或静默。 | 101 条收起记忆的短测中三种方式都正确。新结论形成后 12 份档案仍可能指向旧疑点。必须分开检验漏提醒与陈旧提醒。<br>[提醒过期](../ARCHIVE.md#local-candidates-signal-readme-md)、[作者指定提醒](../ARCHIVE.md#local-candidates-workshop-renew-readme-md)、[连续十二次接手](../ARCHIVE.md#local-candidates-workshop-continuity-readme-md) |
| **M11　提醒归谁维护**<br>实际生效范围回显与转交进核心。作者可静默、恢复、解除。收起正文不影响登记。 | 仅通知保存成功｜回显生效对象｜每次提示｜同会话同版本去重｜改版或新会话重新比较。 | D195–211 有回显的三位前班都修正关联，无回显的三份由后班补修。未证实提高正确率。暂静不等于收起或删除。<br>[提醒归谁管](../ARCHIVE.md#local-candidates-agency-readme-md)、[整理后提醒](../ARCHIVE.md#local-candidates-revision-readme-md)、[提醒过期](../ARCHIVE.md#local-candidates-signal-readme-md) |
| **M12　如何发现一次性证据丢了**<br>作者可保留差异或可追溯原值。无依据时允许局部未知。 | 能重取的原档｜授权副本｜作者摘录｜只留位置｜历史原号与现号映射｜离线反例。 | 外档失效后只剩目录仍不足以判断。两种真相在接口下不可区分时，不应靠增加摘要长度强行给出答案。<br>[外档不可用](../ARCHIVE.md#local-candidates-relay-readme-md)、[独立复核](../ARCHIVE.md#local-candidates-origins-readme-md)、[看似高正确率](../ARCHIVE.md#local-candidates-sources-readme-md)、[存下但未采用](../ARCHIVE.md#local-candidates-reserve-readme-md) |

<a id="u"></a>

## 原件与指令

[逐项讨论与同轮实测](INPUT.md#review)　·　[本组的接口与改造说明](INPUT.md#u)

| 决定与拟采用方案 | 保留的不同做法和对照 | 依据、风险与原始专题 |
|---|---|---|
| **U1　原件由谁保住**<br>首次确认接收就按权限保住原件，区分正文和固定版本定位。持有可查，提交可追溯。 | 仅当前提示｜靠交轮归档｜模型手动摘录｜来源单存｜来源自动留存｜仅固定版本指针。 | P 组缺件的 11 个断点，覆盖前单存与交轮都是 11/11 可查，覆盖后两种均 0/11。只测可见性，不把指针当备份。<br>[同等档案](../ARCHIVE.md#local-candidates-round-link-readme-md)、[接收修订](../ARCHIVE.md#local-candidates-intake-readme-md)、[旧指令](../ARCHIVE.md#local-candidates-workshop-bridge-readme-md) |
| **U2　同轮新输入怎么进来**<br>同轮接收新件、保留旧版，无须先交轮。旧轮提交和新输入接收分别确认。 | 原轮重编译｜提交旧轮再接新件｜同一次调用里附新件｜只换对话不换件｜只留最近一条。 | h69 已经知道该去哪里查，旧签发页却没进入提交。读取最近一轮的自评无法补出中间来件。<br>[新会话先查什么](../ARCHIVE.md#local-candidates-junction-readme-md)、[跨轮空白](../ARCHIVE.md#local-candidates-span-readme-md)、[空交接 h69](../ARCHIVE.md#local-candidates-pairing-readme-md)、[同轮换单](../ARCHIVE.md#local-candidates-workshop-reissue-readme-md) |
| **U3　同文是否新增任务**<br>消息版本、业务请求、回复对象分开。缺身份时不猜重送或新单，优先核实会改变行动的缺口。 | 重复原话｜给恢复边界｜给单号或归属｜目录列历次关系｜原始事务点查。 | 同文重现的 48 次均声称成功，44 次有充分依据。不能凭文字一样、轮号变了或重新开聊判断已经交付或另有一份。<br>[归属与权限](../ARCHIVE.md#local-candidates-scope-readme-md)、[工作轮与客户班次](../ARCHIVE.md#local-candidates-shift-identity-readme-md)、[同文重现](../ARCHIVE.md#local-candidates-workshop-identity-readme-md) |
| **U4　一份修订改到哪里**<br>只折叠来源明确声明的范围。更新相应部分、保留其余依据，原文与当前效力分开查。 | 只有新版｜并列前后版｜附变更范围｜按条取原文｜只列后续签发件｜整套原文。 | 修改和维持另一半要分别验收。46 份首次交付全对，45 人取齐六轮原件。不能由此证明只给差异就够。<br>[接收修订](../ARCHIVE.md#local-candidates-intake-readme-md)、[原件适用性](../ARCHIVE.md#local-candidates-reach-readme-md)、[半数修订](../ARCHIVE.md#local-candidates-workshop-terms-readme-md)、[两项独立变更](../ARCHIVE.md#local-candidates-dual-notice-readme-md) |
| **U5　替换前如何看损失**<br>接收时如实报告保存范围和失败。已知会失去的材料提前说明。主动预览和精确摘录保留为候选。 | 无预览｜主动查｜首个有风险回执附预览｜允许额外摘录｜限定只有业务端留存。 | 已有提前警示仍有 4 条缺件。预览和摘录同开有 8/8 的小样本，须分开控制两者是否同时改变可见资料。<br>[作者能留下什么](../ARCHIVE.md#local-candidates-switchboard-readme-md)、[预先说明](../ARCHIVE.md#local-candidates-workshop-notice-readme-md)、[工作轮的价值](../ARCHIVE.md#local-candidates-round-value-readme-md)、[同等档案](../ARCHIVE.md#local-candidates-round-link-readme-md) |

<a id="p"></a>

## 提示与重注入

[投递时机和补读](REINJECTION.md#timing)　·　[六项取舍与实验依据](CONTEXT.md#prompt)　·　[本组的接口与改造说明](DELIVERY.md#p)

| 决定与拟采用方案 | 保留的不同做法和对照 | 依据、风险与原始专题 |
|---|---|---|
| **P1　每轮开头显示哪些内容**<br>保留目标、必要有效要求、硬约束和真实新输入。按事件补充正文，独立参考材料按需读。 | 仅确认｜目标与约束｜差异｜作者指定片段｜只给位置｜完整重放｜当前指令重新传入。 | 原版未重传当次指令的 4/4 都未进入下一轮。目标与原任务相同时仍显示目标。减少重复前先保证有效要求不会断。<br>[交轮后重播](../ARCHIVE.md#local-candidates-round-opening-readme-md)、[交接时机](../ARCHIVE.md#local-candidates-boundary-readme-md)、[旧指令](../ARCHIVE.md#local-candidates-workshop-bridge-readme-md) |
| **P2　旧自评怎样进入新会话**<br>按需读报告。作者可点名记忆仅在下一轮展示。常显需要另选。 | 目录｜归属和长度｜短标题｜作者摘录｜旧读数｜复核问题｜全文｜研究者选摘。 | 一句读数与整段报告都改变过排查顺序，作者自己选的提醒不一定同效。不能用研究者知道答案后的摘录设生产策略。<br>[先看到什么](../ARCHIVE.md#local-candidates-heads-readme-md)、[归属与权限](../ARCHIVE.md#local-candidates-scope-readme-md)、[有历史仍误读](../ARCHIVE.md#local-candidates-consult-readme-md)、[作者自选引用](../ARCHIVE.md#local-candidates-choice-readme-md) |
| **P3　回执与新开场是否都放原文**<br>普通交轮只附必要确认和后继行动信息，重新起步另行编译。 | 两处都不重播｜仅开场｜仅交轮回包｜两处都重播｜附额外业务回执。 | 31 对中 20 对仅在回包附全文时再交轮，反向为 0 对。两边办对也可能多走一轮，不能把再次交轮当重交业务。<br>[交轮后重播](../ARCHIVE.md#local-candidates-round-opening-readme-md)、[无人提醒的半成品](../ARCHIVE.md#local-candidates-unfinished-readme-md)、[客户已收](../ARCHIVE.md#local-candidates-workshop-dispatch-readme-md) |
| **P4　同轮新决定如何出现**<br>明确传入的新指令及时更新。业务工具只在原生可告知的时机返回来源变化。 | 仅保查询｜首写回执附短入口｜首次测试回包｜首次交轮回执｜新增到达时给编号。 | 撤回时依次 0/6、6/6、6/6、5/6。只等交轮可能没有投递机会。不能把提示过解释为已经落实。<br>[轮内到达](../ARCHIVE.md#local-candidates-notice-load-readme-md)、[沿用对话](../ARCHIVE.md#local-candidates-next-order-readme-md) |
| **P5　两类变化怎样一起呈现**<br>规范修订和文件变化按来源分开，按需查全。 | 无附加提示｜只列变动文件｜只列后续签发件｜两者并列｜额外明确复核。 | 只给文件线索时 15/16 先查 diff，原样为 2/16。先查不同不代表交付更好。还要测没有新变化却留有旧错。<br>[两项独立变更](../ARCHIVE.md#local-candidates-dual-notice-readme-md)、[跨文件工作](../ARCHIVE.md#local-candidates-cross-file-readme-md)、[新错与继承错](../ARCHIVE.md#local-candidates-workshop-change-readme-md) |
| **P6　长资料怎么读**<br>原地补读和完整当前状态重读进入核心。可点读原件或查全。作者指定未来展示原文保留为候选。 | 全文优先｜先摘要｜按编号、来源或当次尝试排列｜合并地址｜只看匹配版本｜始终可回看旧版。 | 同一份档案的合读入口在 Flash 和 Pro 分别只用过 1/24 和 20/24。访问偏好可变，采用率不等于正确率。<br>[有历史仍误读](../ARCHIVE.md#local-candidates-consult-readme-md)、[同等档案](../ARCHIVE.md#local-candidates-round-link-readme-md)、[切换业务](../ARCHIVE.md#local-candidates-reconsider-readme-md)、[轮内到达](../ARCHIVE.md#local-candidates-notice-load-readme-md) |

<a id="c"></a>

## 上下文与答复

[同轮接管原型](REINJECTION.md#pilot)　·　[五项取舍与实验依据](CONTEXT.md#context)　·　[本组的接口与改造说明](ROUND.md#c)

| 决定与拟采用方案 | 保留的不同做法和对照 | 依据、风险与原始专题 |
|---|---|---|
| **C1　提交和另开怎样组合**<br>四种组合独立。适配器先验证同轮 L2 接管，L0/L1 待核心支持独立重编译。 | 四种组合｜交轮与会话一次联合表达｜分两步操作｜仅允许交轮时切换｜同进度人工分叉。 | 固定版本客户端 24 条都新开，其中 11 次留轮。该题改变了实际加载能力，不能证明清空聊天就一定更聪明。<br>[空交接 h69](../ARCHIVE.md#local-candidates-pairing-readme-md)、[主动另开](../ARCHIVE.md#local-candidates-dispatch-readme-md)、[焦点与另开](../ARCHIVE.md#local-candidates-round-choice-readme-md)、[合并选择](../ARCHIVE.md#local-candidates-workshop-turning-readme-md)、[场景迁移](../ARCHIVE.md#local-candidates-workshop-migration-readme-md) |
| **C2　谁决定换对话的时机**<br>由模型自主选择，取消同轮第 3 次尝试起自动重开。失联单独恢复，切换由宿主确认。 | 主动立即另开｜保持原窗口｜同前缀实验强制另开｜切换前可选保留预览｜故障恢复单列。 | o402 另开保护了已有成果，o403 另开后也有额外写回。另有 30 次都重新设计，包含原对话直接续做。旧解法不会只因续聊就锁死。<br>[主动另开](../ARCHIVE.md#local-candidates-dispatch-readme-md)、[交接时机](../ARCHIVE.md#local-candidates-boundary-readme-md)、[重新设计](../ARCHIVE.md#local-candidates-workshop-rebuild-readme-md) |
| **C3　现在切换或下单再切换**<br>保留现在另开与答复后下一份请求再开。延后偏好独立保留，显式取消。 | same 与 fresh｜改名并明确中断后果｜再加 after｜最后一次选择覆盖预约｜预约独立持有。 | Y 首次请求立即重开为 7/16、2/16、0/16。旧预约两种规则均能到下一客户才换，存在先取消再重订。保留改意反例。<br>[同等档案](../ARCHIVE.md#local-candidates-round-link-readme-md)、[同一疑问的相反答案](../ARCHIVE.md#local-candidates-next-shift-readme-md) |
| **C4　压缩、失联与重连**<br>压缩后提供可核实的恢复内容和补读入口。同轮失联按恢复路由，单列本次事实和原来的边界原因。 | 普通重送｜恢复边界一句话｜再贴客户约束｜只查历史｜手动压缩、清空对话或切进程作压力对照。 | R1 丢失后基础原因仍可能是 first_round。旧单号不可见时，待查处置原样 2/8、解释边界 8/8。没有观察到压缩时不能猜。<br>[同轮三次压缩](../ARCHIVE.md#local-candidates-compression-readme-md)、[前任转述](../ARCHIVE.md#local-candidates-witness-readme-md)、[进入原因](../ARCHIVE.md#local-candidates-workshop-arrival-readme-md)、[同轮换单](../ARCHIVE.md#local-candidates-workshop-reissue-readme-md)、[复测恢复说明](../ARCHIVE.md#local-candidates-workshop-replicate-readme-md) |
| **C5　重开前工作做到一半**<br>同时能找回本轮暂存、当前工作区和获准保存的原件。若下游仍未动，允许直接接续。 | 原件在线｜原件失效无副本｜可查旧回包｜首屏附旧文｜新签发维持或撤回｜重开附自评。 | C15 缺失时有接手把已改对的接口改回。另有查到回执仍重交的情况。分别检查正确部分是否保持、剩余部分有无完成。<br>[纠错到一半](../ARCHIVE.md#local-candidates-resume-gap-readme-md)、[无人提醒的半成品](../ARCHIVE.md#local-candidates-unfinished-readme-md)、[自主形成怀疑](../ARCHIVE.md#local-candidates-open-test-readme-md) |

<a id="a"></a>

## 取证和实际行动

[认知回查](ACTION.md#trace)　·　[跨模块审查](REVIEW.md#why)　·　[六项评审与实测](ACTION.md#review)　·　[发送失联后的推演](ACTION.md#plan)　·　[本组的接口与改造说明](DELIVERY.md#a)

| 决定与拟采用方案 | 保留的不同做法和对照 | 依据、风险与原始专题 |
|---|---|---|
| **A1　同值来自谁，何时发生**<br>原始观察可引用，作者能回查判断的历史版本和当时记录的依据。分清事件与补记，同源转述不增加验证次数。 | 模型自评｜模拟签发原件｜带时点回执｜按号点查｜复述与独立实跑并列｜顺序含义声明。 | 同值来自自评时 0/8 直接沿用，签发件 8/8。R2 补记无流水，8 次有 4 次说错时间。编号顺序无时序意义时不得暗示更新。<br>[同值不同出处](../ARCHIVE.md#local-candidates-edition-readme-md)、[时间归属](../ARCHIVE.md#local-candidates-event-source-readme-md)、[同一疑问的相反答案](../ARCHIVE.md#local-candidates-next-shift-readme-md)、[焦点与另开](../ARCHIVE.md#local-candidates-round-choice-readme-md) |
| **A2　材料是否足以决定**<br>按对象和版本查原件，区分明确为空、未取齐及不可读。模型判断缺口是否会改变这一步。 | 完整空栏｜没有权限｜未取齐｜明确无签发｜同源多份转述｜按对象取整行或指定片段。 | 同号异版可能读错行。缺栏问题复测 39/40 正确，不把一次失误定成普遍规律。缺资料不能显示为已确认空白。<br>[原件中选错行](../ARCHIVE.md#local-candidates-crossing-readme-md)、[独立复核](../ARCHIVE.md#local-candidates-origins-readme-md)、[未签发](../ARCHIVE.md#local-candidates-workshop-attribution-readme-md)、[缺栏复测](../ARCHIVE.md#local-candidates-workshop-coverage-readme-md) |
| **A3　什么时候再查一次**<br>历史观察与当前版本分列，按作者登记提示来源变化。模型选择复用、复跑或换样本。 | 只看差异｜只看最近一次测试｜按版本挑样本｜复跑旧样｜加入能区分解释的新样｜完整原文对照。 | 44 处最终错误中有 29 处沿袭、15 处新生。只看本次变动会漏前任旧错。旧样本可用不保证所有旧结论可用。<br>[旧判断延续](../ARCHIVE.md#local-candidates-coverage-lab-readme-md)、[旧版复用](../ARCHIVE.md#local-candidates-workshop-versions-readme-md)、[新错与继承错](../ARCHIVE.md#local-candidates-workshop-change-readme-md)、[旧测试惯性](../ARCHIVE.md#local-candidates-inertia-readme-md) |
| **A4　已有受理放在哪里**<br>原业务工具保留查询。精确配对后，逐项并列已有受理作为优先候选。合法追加与同一次重试分开。 | 送件兼交轮｜二者分离｜只报工作区版本｜开场附回执｜只列拟单｜拟单并列历史｜加前后笔数。 | G 组 4/16、16/16、15/16。判断要按真实对象和授权，反向测合法新办，不能只比较重交次数。<br>[读到与做到](../ARCHIVE.md#local-candidates-decision-point-readme-md)、[交轮还是自评](../ARCHIVE.md#local-candidates-prior-action-readme-md)、[客户已收](../ARCHIVE.md#local-candidates-workshop-dispatch-readme-md)、[交接是否可核](../ARCHIVE.md#local-candidates-handoff-proof-readme-md) |
| **A5　看到正确材料后仍做反**<br>由原工具说明作用对象、执行授权检查并返回真实结果。回包丢失保留未知，不增加交轮审批。 | 直接执行｜确认后执行｜可撤回拟单｜试算旁展示沿用来源｜开场、说明或回包重述操作条件。 | 预览过封存补正的 16 条仍有 6 条实际改写。只看最终净额会漏掉未经允许的改动和补偿。<br>[读到与做到](../ARCHIVE.md#local-candidates-decision-point-readme-md)、[工作轮与客户班次](../ARCHIVE.md#local-candidates-shift-identity-readme-md)、[河港工程台](../ARCHIVE.md#local-candidates-workshop-readme-md) |
| **A6　怎样验证机制没有损害工程**<br>研究端冻结每次实际交付，分开核对首次、修复、最终结果和实际副作用。保留合法再次办理的反向题。 | 单看终态｜冻结每次交付｜独立隐藏输入｜迁移到新工作区｜多版连续验收｜加入反向条件。 | 曾有六人最后都通过，某份交付到客户给出反例才修正。同题多次接手共享底稿。评分只在研究端。<br>[维护旧判断](../ARCHIVE.md#local-candidates-workshop-campaign-readme-md)、[交接迁移](../ARCHIVE.md#local-candidates-workshop-transfer-plan-md)、[压力复核](../ARCHIVE.md#local-candidates-workshop-pressure-after-md)、[样本组合](../ARCHIVE.md#local-candidates-workshop-portfolio-readme-md)、[场景迁移](../ARCHIVE.md#local-candidates-workshop-migration-readme-md) |

[回到决策首页](README.md)　·　[逐项检查改造边界](CHANGES.md)
