# 研究证据与候选机制目录

[架构首页](README.md)　·　[运行协议](RUNTIME.md)　·　[验证计划](VALIDATION.md)

本页把本地研究目录下的 **60 个一级专题**按设计问题归档，另列河港工程台的 29 个子专题。每行链接到原始专题，详细分组、轨迹和方法以对应目录为准。目录数、D 编号、会话数、独立任务数、工具调用数含义不同。复用同一现场的分支不能相加后计算项目总胜率。

**如何理解“保留”**　保留原实现、样本、反例和对应的备选策略，不默认启用。下列建议包括已实现能力、隔离工作台选项和未实装的设计。关于正式版仅以[源码对照](RUNTIME.md)为准。目录链接指向当前工作树，独立发布或换机时需要同时保留研究资料。

- 研究总入口有[阶段地图](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/RESEARCH_MAP.md)、[研究目录](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/README.md)、[复现说明](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/REPRODUCE.md)、[阶段回顾](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/MORNING.md)。
- 记忆专题有[记忆总览](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/LOOP_MEMORY.md)、[D19–104](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/MEMORY_19_104.md)、[D105–223](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/MEMORY_105_223.md)。这些记录的不同阶段可能修订了先前解释，原始方案与事后解释要分别读。

## 0. 早期运行与长程证据

| 记录 | 已证明或暴露的事 | 仍缺少什么 |
|---|---|---|
| [阶段一](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/PHASE1.md)、[阶段二](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/PHASE2.md)、[阶段三](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/PHASE3.md)、[阶段四](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/PHASE4.md) | 先定位实际提交，再解释同轮修改、进程交接与中间错误。终态正确可以掩盖过程中的偏离 | 继续保留过程记录和逐次交付时的验收结果 |
| [阶段五](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/PHASE5.md) | 一条真实宿主轨迹换进程后完成 30 轮，逐轮产物匹配。对应 4.1.7 加当时本地改动 | 缺少原生和不中断的同题对照，不能作为下一代架构的收益 |
| [延迟使用试验](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/delayed-use/pilot-01.md) | 8 对运行中有两次连续 14 批正确，此后撤销时漏掉从未入选的备选 | 单种子、相同现场。保留“长期无用却从未失效”的反例 |
| [服务器 H02](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/horizon/H02.md) | 有并行设计、独立工作区和盲评约定。实验中止，没有可采用的完整双方盲评结果 | 未验收部分不填成功或失败，也不与后来的本地工作台合并 |

## 1. Loop Memory 如何写、如何收、如何重新想起

| 专题 | 形成的认识 | 仍保留的选项与风险 |
|---|---|---|
| [轮内纠错](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/handover/README.md) | 固定次数可能卡在恰好要撤回旧判断的时候 | 自由写、专门撤回、轮末补丁。能删旧值未必能写下更正 |
| [写入与展示](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/focus/README.md) | 隔离构建连续 320 次更新同一收起项，能取末版并撤回。D05 一例首屏缩小，总读取却从 2,401 到 2,476 字节 | 解除累计次数、收起、展开、点读、全文对照。320 是压力样本 |
| [再次发现](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/recall/README.md) | 只见数量也可能主动找。想到查、点得到、还要不要再查是三步 | 无额外提示、数量、短标题、编号、字面检索、单次展开 |
| [整理后提醒](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/revision/README.md) | 旧项合并、加例外或改名后，仅按原编号静默会漏掉后续提醒 | 按项静默、按范围提醒、保留来源的合并，允许恢复 |
| [新增例外](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/change/README.md) | 原件没改，后来新增的附件依然能改变结论 | 由模型选定核对范围和上次位置，允许查增量与原文 |
| [交接时机](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/boundary/README.md) | 修订笔记、正式提交与切换对话可以单独选择 | 换窗前预演、恢复预览、目标重读、作者自选交接 |
| [自主分轮](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/continuous/README.md) | D21 从未胜出的备用报价后来影响实付 | 一次性观察原值、备用方案、适用条件、可再取回的位置 |
| [何时保存](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/maintenance/README.md) | 有作者在轮末前主动记录。早写的判断也会过时 | 随操作保存、单独 Dream、轮末写、完全不写。提示哪类资料易消失 |
| [察觉过期](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/awareness/README.md) | 有主题可提醒，无法凭它断言外部材料已变 | 可查来源、检查范围、未知区间、附录到达与无通知对照 |
| [原件与范围](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/integration/README.md) | 原件原位修订和清单新增材料需要两条查询路径 | 直接引用、目录核对位置、恢复后查两类变化 |
| [轮内修订](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/midround/README.md) | 代码已改和认知已改有时发生在不同动作，期间可能中断 | 多条关联补丁原子写、恢复时重查、保留分步修订对照 |
| [规则缺口](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/links/README.md) | 看起来完整的旧规则未必覆盖下一个例外 | 显式依赖、逆向查找、例外范围、可回到原文 |
| [局部疑点](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/pending/README.md) | 一部分用途受到质疑时，其他部分仍可能有效 | 局部暂停、待核入口、保留原判与反例。不得全局自动停用 |
| [重组记忆](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/reshape/README.md) | 整理后短结论可能失去区分条件 | 拆分、合并、原始材料收起、前身与新条目可追溯 |
| [延迟取用](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/carry/README.md) | 丢失关键号码后，原有适用范围仍能支持部分工作 | 按号取回、保留局部证据、允许部分未知 |
| [部分解决](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/partial/README.md) | 旧批可能仍需要原版，补到一条证据不会同时消除其他疑点 | 同编号版本读取、按适用批次查、逐项保留未决部分 |

## 2. 从“能想起”到“有根据地改变判断”

| 专题 | 形成的认识 | 仍保留的选项与风险 |
|---|---|---|
| [作者自选引用](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/choice/README.md) | 作者选择的引用与研究者挑好的摘要需要分组比较 | 自选标题、短摘录、一条展开、全文、无提示。分开记录谁选的 |
| [查到变化之后](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/lineage/README.md) | 新变化只说明哪处值得回看，未覆盖所有直接和间接依赖 | 依赖反查、逐段定位、核对位置与原始依据分开 |
| [外档不可用](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/relay/README.md) | 只有入口时，外档失效会带走可核验内容 | 可重取原件、授权副本、作者转述、仅有位置、不可得 |
| [独立复核](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/origins/README.md) | 一条答对的路径在反事实工单上连续 9 个回包完全相同 | 显示同源关系，离线检查材料能否区分相反答案 |
| [旧测试惯性](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/inertia/README.md) | D167 两台机都通过旧样，仍有 100 个输入结果不同 | 留下可推翻旧结论的检验，保留旧样重跑与新样探索 |
| [先知道哪里错](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/blind/README.md) | 推翻一个解释后仍有多种可能 | 保留排除理由、未决分歧、下一项可区分的检验 |
| [提醒过期](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/signal/README.md) | 新结论已出现，提示仍可能指向旧疑问 | 按版本、对象或主题定位，允许静默、更新、恢复和浏览全部 |
| [提醒归谁管](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/agency/README.md) | 同一批配置换订单后，可能不需要再测，也可能应改测别处 | 作者指定下次查看条件、提醒范围、无提醒。不要硬编码统一触发 |
| [只留结算数](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/transfer/README.md) | 两份只有结算数的交接在原件失效后无法派车 | 保留能改变下次选择的差别、备选和来源 |
| [新会话先查什么](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/junction/README.md) | 同轮替换可能使旧指令在提交前消失 | 原件留存、开场入口、作者摘录和替换前提示 |
| [跨轮空白](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/span/README.md) | 最新一份自评不能还原所有中间原件 | 按轮定位、取多个版本、展示区间和缺口 |
| [空交接 h69](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/pairing/README.md) | 新经办知道该查什么，签发页却已被覆盖。旧对话仍能补出部分信息 | 分别操纵提交、留聊、换聊和材料可用性 |
| [接收修订](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/intake/README.md) | 旧要求已失效，但原文仍能用于解释早先的测量 | 保留修订前后的原件与生效范围，以及替换后果预览 |
| [归属与权限](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/scope/README.md) | 指出一份材料适用于哪张单会影响行动，仅说有一份自评未必让人翻阅 | 出处、适用对象、可复核性、执行权限分开 |
| [先看到什么](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/heads/README.md) | 一句读数和全文能改变先查哪里，先查旧处有时更慢 | 作者选摘、研究者选摘、只给入口、直接全文，观察排查次序 |
| [同值不同出处](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/edition/README.md) | 同版旧值标作自评时 0/8 直接沿用，模拟签发件为 8/8 | 保留来源标识与同版证明，不能只凭数字相同判断 |
| [原件适用性](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/reach/README.md) | 46 份首次交付全对，45 份交付前已读全部六轮原件 | 保留全文对照，不能据此认定精简取回同样可靠 |
| [同轮三次压缩](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/compression/README.md) | 手动压缩后闭卷有缺失。可查原件和一次性通知恢复条件不同 | 手动压缩、原会话续跑、切断聊天、真实自然压缩单列 |
| [看似高正确率](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/sources/README.md) | 119/120 首次答对，仍有两份查阅轨迹无法区分相反答案 | 保留反例重放、资料覆盖和完整原件，单看正确率会漏诊 |
| [前任转述](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/witness/README.md) | 两次手动压缩后 16 人答对。另截断聊天和摘要后 8 份可恢复，另 8 份缺依据，其中 7 人保留未知 | 按允许采信的来源重算。合理保留未知应单列 |
| [存下但未采用](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/reserve/README.md) | 撤掉原文副本后，一半交接仍答全，另一半共少 16 个值 | 分别验收取回、试算、能否据此执行和最终交付 |
| [原件中选错行](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/crossing/README.md) | 同号、异版、不同归属的记录共存时，阅读成功仍可能选错 | 按项列来源、按版定位、原件整页和局部对照 |
| [有历史仍误读](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/consult/README.md) | 四种入口可导向不同查阅路径 | 保持原件不变，区分入口、归属和读后判断 |

## 3. 从工作轮到下一次真实行动

| 专题 | 形成的认识 | 仍保留的选项与风险 |
|---|---|---|
| [河港工程台](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/README.md) | 真实 SQL 和多次来件可以让工作轮、会话、交付分别变化 | 下节逐项保留。合成工程结果不可代替服务器盲评 |
| [作者能留下什么](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/switchboard/README.md) | 预览、摘录、二者并用都出现过不同的交接表现 | 提交前后果预览、精确摘录、只查原件，计入选择错误 |
| [主动另开](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/dispatch/README.md) | 一组 6 人中 5 人自选另开，其中 1 人留轮。分叉后不同现场利弊不同 | 保留真实自选时刻和同进度续聊对照，不能规定何时另开 |
| [旧判断延续](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/coverage-lab/README.md) | 44 处错误中 29 处沿袭，15 处首次产生。读过最新签发也会写错 | 首错与延续分开，已读、已解决与仍应提醒分开 |
| [切换业务](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/reconsider/README.md) | 接手时点改变了搜寻旧约定的代价 | 沿用、另开、短引导、原文。记录累计读取与首次实质行动 |
| [专注范围](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/round-window/README.md) | W04 的单项恰好交付，原样和只加轮号都为 0/6，提醒区分范围为 5/6 | 一句自选焦点、范围提示、无提示，避免把必要联动改动排除 |
| [跨文件工作](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/cross-file/README.md) | 只升级一端也可能必须动四个文件 | 以需完成的效果组织一轮，独立验收关联改动和额外越界 |
| [两项独立变更](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/dual-notice/README.md) | 提示能改变先查差异还是先查原件，查得早未必修得对 | 逐项保留、撤回、比较与无关提示对照 |
| [沿用对话](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/next-order/README.md) | 旧解释持续可见，新业务仍可能要求改变它 | 按新来件查变化、无关变化、同会话与另开并列 |
| [轮内到达](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/notice-load/README.md) | 撤回组只留查询 0/6 通过，首次写入回执和首个测试回包均 6/6，交轮回执 5/6 | 比较到达与投递位置，记录是否真的出现过投递机会 |
| [纠错到一半](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/resume-gap/README.md) | 原件打不开时，接手可能把已改对的部分又改回去 | 原回包副本、版本替换、已改和未改分开核实 |
| [自主形成怀疑](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/open-test/README.md) | q1704 在排错未完时保留多个解释，能在同轮换窗后继续区分 | 作者自发的疑点、真正另开、无预设答案，保留未写对照 |
| [交接是否可核](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/handoff-proof/README.md) | 缺项后，通用反馈 3/16 逐字保留，直说缺哪项为 15/15 | 精确反馈、继续或放弃自选，不强迫重抄整表 |
| [同一疑问的相反答案](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/next-shift/README.md) | k3510 留下两个相冲突的读数，后续签发能让接手者作不同正确选择 | 保留分歧与改变判断所需的证据，不提前确定结果 |
| [交轮后重播](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/round-opening/README.md) | 业务完成后的 31 对匹配开场，20 对仅在交轮回包附全文时再次交轮，反向 0 对。实际 MCP 未重传的指令有 4/4 未进入下一轮提示 | 交轮确认、重开说明、新指令与原文重发分离。再次交轮不等同重复交付 |
| [无人提醒的半成品](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/unfinished/README.md) | T 组 9/48 自主中途交轮，9 次都做完。另 27 次断点接手都做对下游，留轮组 18 次重交，其中 12 次已见回执 | 重开后能续办和是否重复办分别验收。前史、自评和工具顺序混杂 |
| [交轮还是自评](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/prior-action/README.md) | 已收与未收两侧都正确，留轮 0/16，交轮空自评 10/16，只写已修好 16/16。另拆分交付与交轮后重交 6/32 变 0/32 | 工作轮、作者表述、交付和回执各自比较。不能推出固定自评模板 |
| [a5244 的更正](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/continuity/README.md) | 答复累计两份，自评只写一份。回看第 23 步，Loop Memory 已先写累计两份 | 不要把自评当成唯一交接。查笔记、旧答复、实际流水分别验证 |
| [时间归属](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/event-source/README.md) | R2 补记且缺流水的 8 次中，数量队列均对，4 次明确说错至少一处时间 | 记录事件发生与记下它的时间。只知道数量时允许时间未知 |
| [工作轮与客户班次](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/shift-identity/README.md) | 另设轮号查询后 48 次都查。同一班次 13/24 重办，新班次 24/24 按新委托正确办理 | 不能用隐藏轮号解决业务身份。保留同内容合法新增的对照 |
| [读到与做到](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/README.md) | 同轮内查齐后也会动封存记录。另有等待中的旧判断在来源更新后仍未被重审 | 分开测查阅前的变化线索和操作时的事实并列，见末节 |

## 4. 河港工程台的 29 个配套专题

对应[研究台说明](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/README.md)、[阶段设计](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/CANDIDATE.md)和[验收规则](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/rules.md)。下表聚合有关同一决策的多组材料。`records` 是记录目录，未另计为一个专题。

| 共同问题 | 复盘入口 | 对架构的约束 |
|---|---|---|
| 怎么判断真实工程质量 | [维护旧判断](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/campaign/README.md)、[交接迁移](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/transfer/plan.md)、[压力复核](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/pressure/after.md)、[样本组合](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/portfolio/README.md) | 有人到反例出现才修复。保留交付当时的封样、中间行为、未见输入和能杀死哪些错误版本 |
| 做完和停止有什么差别 | [场景迁移](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/migration/README.md)、[自评与停止](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/verdict/README.md)、[尚未完成的事](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/closure/README.md)、[接着动手](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/returning/README.md) | 工单交付、作者声称成功、交轮与独立验收各有时点。某些工作台的提交始终代表继续，不能移用为正式停止协议 |
| 交接前要保住什么 | [自主提交](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/handoff/README.md)、[预先说明](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/notice/README.md)、[合并选择](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/turning/README.md)、[旧指令](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/bridge/README.md) | 预览经常有人主动查，额外提醒未必有效。照录 20 份隔离项目动作到正式规则，11 份碰到第五次 Dream 被拒，未让作者重选，不能报成 11 次任务失败 |
| 原稿、试算和整理稿 | [写入与收起](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/shelf/README.md)、[未落盘试算](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/trial/README.md)、[解释与实际填表](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/diagnosis/README.md) | 由研究者保留可点读原稿后，五处现场双值复原从 0/20 到 20/20。不能推断作者总会选对原稿，试算正确也可能实际填未知 |
| 原样沿用还是重做 | [旧版复用](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/versions/README.md)、[重新设计](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/rebuild/README.md)、[工作范围](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/scope/README.md) | 旧样本可用、旧判断仍有效、重新设计值得做分别验证。续聊时同样可能主动重做 |
| 多单连续与延迟生效 | [连续十二次接手](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/continuity/README.md)、[作者指定提醒](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/renew/README.md)、[半数修订](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/terms/README.md)、[新错与继承错](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/change/README.md) | 单看最后一单会漏掉中间的失效登记。复函只改一半时，保持另一半有时更难。只看差异会漏掉此前已错的部分 |
| 到底发生了什么 | [进入原因](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/arrival/README.md)、[同轮换单](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/reissue/README.md)、[复测恢复说明](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/replicate/README.md)、[同文重现](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/identity/README.md)、[客户已收](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/dispatch/README.md) | 原因可仍为首轮，同时本次确实丢过会话。未知单号下，明确恢复边界有帮助的样本值得保留，恢复不推导授权 |
| 资料完整与业务空值 | [未签发](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/attribution/README.md)、[缺栏复测](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/workshop/coverage/README.md) | 来源能证明未签发、没有权限读取、只取回部分记录有不同语义。复测没有稳定重现全部错误 |

## 5. 最后一批如何改变架构优先级

[decision-point 方法](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/METHOD.md)记录 392 条正式路径，443 次自主交轮，6 次模型主动另开，32 次由实验安排另开。单一模型，最长约 205 秒，无压缩。客户材料为模拟，工程 SQL 真实执行。这里的比较可选出有价值的失败现场，无法估计自然长程的收益。

| 组 | 实际观察 | 应保留的干预及反例 |
|---|---|---|
| A 依据与动作 | 48 条都读了三类材料，14 条误改封存。16 条预览过封存补正，6 条仍改 | 保留可选预览。[a8922](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/review.html#a8922) 第 6、17、27 步可见从保留判断到实际写入，中间没有交轮或压缩 |
| B 拟单与确认 | 只剩清点时 9/12 重做定案。三种界面各 24 条，分别对 18、17、21 条 | 记录提议、放弃、确认与真实写入。加一次确认并不保证变好 |
| C 旧疑问与新版本 | 32 条该定案的漏 13 条，均未查本期原件。仅入口、项目名、修订来源、旧信原文分别对 2、3、8、6 条，各 8 条。两版 SQL 验收全过 | [c9106](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/review.html#c9106) 同轮仍写等待。[c9110](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/review.html#c9110) 查修订后改对。续聊 6/16、新进程 13/16 的前史未配平，不能据此强制另开 |
| D 覆盖范围 | 64 条登记全对，16 条在四号已齐后仍空查 | [d9245](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/review.html#d9245) 随后 26 次查无此号。保留来源可证明的完整清单和已取范围，另测清单不全 |
| E 同数换版 | 48 条全部查齐并登记正确，版本未变的 12 条也都重查两张原件 | 保留版本复用、重新取证和无同版证明。不能鼓励按相同总数复用 |
| F 操作条件 | 原样 10/12，将同一条件放开场、工具说明、登记回包均为 12/12。差异只来自一个站点的两次 | 保留三种位置，另分“改变哪个对象”和“有没有授权”，需要同长度无关句对照 |
| G 候选旁的事实 | 48 条决定前全查到受理簿。只列拟单 4/16，旁列同项受理 16/16，再附前后笔数 15/16 | [g9503](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/review.html#g9503)、[g9507](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/review.html#g9507)、[g9508](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/review.html#g9508)分别检验重复、正确放弃和合法新办。材料位置、重复频率、文案压力尚未完全分离 |

[g9538](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/review.html#g9538) 的净值回到原数，仍发生了额外写入。应把违规动作和无授权的补救分开计。进一步阅读[动作对照](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/ACTION.md)、[回访](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/RETURN.md)、[查询](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/SEARCH.md)、[原始汇总](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/summary.json)及[后续问题](../../../../LoopForge-experiments/B0-7079fd5/measurements/4.1.8/lab/candidates/decision-point/NEXT.md)。

## 6. 候选保留清单

这些是可独立选择的**行为维度**，无需为每篇报告新增一个产品开关。基线仍可完整复现。未知收益保持候选身份，不以短题打平为由删除。

| 维度 | 完整保留的候选 | 何时应减少主动帮助 |
|---|---|---|
| 写入与交接 | 随时 Dream、操作时附写、撤回纠错、原子多项、轮末写、空补丁、短摘要、全文、作者摘录、研究者精选对照 | 模型会自主留住有区分力的材料时，先撤文案和预先提醒。研究者精选仅用于估计上界 |
| 发现与展示 | 全文、常驻展开、一次展开、收起、数量、短标题、编号、字面检索、按对象浏览、主动点读 | 能低打扰找回时移除冗余标题或全文。保留目录与读权限 |
| 组织与来源 | 版本、范围、引用、逆向依赖、拆合、前身、可核原件、副本、作者转述、同源关系、核对位置 | 模型能自主取证时减少主动并列。真实来源、权限、版本缺口始终可辨 |
| 怀疑与时机 | 作者标记未决、局部暂停、静默、恢复、替换提醒、反证问题、原件修订、范围新增、无通知主动回访 | 不相关打扰或陈旧提醒多时关闭推送。读取不消除疑点 |
| 工作轮与另开 | 留轮续聊、交轮续聊、交轮另开、留轮另开、后果预演、清空副本、故障恢复、恢复说明 | 能主动掌握交接时机时关掉建议。人为切断和故障仅属测试条件或恢复路径 |
| 开场与重注入 | 最小确认、工作范围、原文入口、作者选择、必要约束、差异、全文、随工具回包、轮内到达、重开独立说明 | 能正确持续工作时减少额外重发。规范约束、真实新消息和必要协议始终可见 |
| 取证与动作 | 同版证明、覆盖范围、变更比较、原始回执、影响预览、按项并列、前后笔数、拟单与确认分离、授权说明 | 强模型能自行关联时收起附加视图。仍提供真实结果、失败、未知和权限边界 |

长期保存的价值还包括将来的复验能力。新模型接入时，优先用这些反例检查它能独立处理到哪一步，再决定打开哪些帮助。[下一步的验收设计](VALIDATION.md)
