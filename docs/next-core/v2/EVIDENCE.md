# 证据如何改变第二版

[架构总览](README.md)　·　[运行协议](RUNTIME.md)　·　[后续验收](VALIDATION.md)　·　[第一版完整目录](../CATALOG.md)　·　[原始研究地图](../ARCHIVE.md#local-candidates-research-map-md)

本页把第一版覆盖的 **60 个一级专题**重新归到设计决策，再加入工作轮的四个后续专项。共 64 个一级专题。河港工程台下的 29 个子专题另有原始索引。这里统计的是研究目录。D 编号还包括构造、离线回放和方法检查。相同作者、同一底稿的重复接手和同一条轨迹的多个切点共享信息，不能加成项目总胜率。

## 1　证据各能支持什么

| 依据 | 本版采用的判断 | 不外推的结论 |
|---|---|---|
| [源码与测试](RUNTIME.md#code)、[原版输入探针](../ARCHIVE.md#local-candidates-round-opening-door-md)、[两种运行时的对照](../ARCHIVE.md#local-candidates-round-value-stock-json) | 当前输入何时会被换掉，哪些动作真正提交了，今天可读到什么 | 模型会正确使用所有可见资料 |
| [阶段一](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/scripts/measurements/4.1.8/lab/PHASE1.md)、[二](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/scripts/measurements/4.1.8/lab/PHASE2.md)、[三](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/scripts/measurements/4.1.8/lab/PHASE3.md)、[四](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/scripts/measurements/4.1.8/lab/PHASE4.md)、[五](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/scripts/measurements/4.1.8/lab/PHASE5.md) | 按提交、进程和业务动作重建过程。早期一次 30 轮跨进程完成，产物逐轮匹配 | 该次为早期 4.1.7 加本地改动，缺少原生及不中断对照 |
| [延迟使用](../ARCHIVE.md#local-delayed-use-pilot-01-md) | 8 对里有两次连续 14 批正确，后续撤销时漏掉此前没入选的候选。保留久未使用的反例 | 单个种子，无法确定原因或总体概率 |
| [服务器 H02](../ARCHIVE.md#local-horizon-h02-md) | 保留原生与接入、独立工作区、同题和盲评设计 | 没有完整双方盲评结果，不据此评价长程收益 |
| [记忆总览](../ARCHIVE.md#local-candidates-loop-memory-md)、[D19–104](../ARCHIVE.md#local-candidates-memory-19-104-md)、[D105–223](../ARCHIVE.md#local-candidates-memory-105-223-md) | 可从隔离原型和构造反例确定操作语义、可恢复性和信息缺口 | 不能把原型能力算作发行版能力，也不能从可读直接推出会读 |
| [三次手动压缩](../ARCHIVE.md#local-candidates-compression-readme-md)、[河港工程台](../ARCHIVE.md#local-candidates-workshop-readme-md)、[后续四批](#round) | 可比较特定干预、失误位置、接续手段、真实 SQL 行为 | 人工压缩、重新开进程、自然长上下文各自单列。合成业务不代替自然工程盲评 |

## 2　第一版研究按本次决定重新归档

每个链接回到对应研究。最右列保存的是可重放的条件、原型或备选设计，部分仅为诊断手段。它们不需要各自变成产品配置项。

| 设计问题与原始专题 | 写入本版的决定 | 继续保留的选项 |
|---|---|---|
| **轮内更正与收起**　[轮内纠错](../ARCHIVE.md#local-candidates-handover-readme-md)、[写入与展示](../ARCHIVE.md#local-candidates-focus-readme-md)、[何时保存](../ARCHIVE.md#local-candidates-maintenance-readme-md)、[轮内修订](../ARCHIVE.md#local-candidates-midround-readme-md) | 写入可早于轮末。四次累计额度会卡住后来的更正。保留原子多项和无变化路径。 | 随动作附写、独立 Dream、仅轮末写、专门撤回 |
| **重新发现**　[再次发现](../ARCHIVE.md#local-candidates-recall-readme-md)、[整理后提醒](../ARCHIVE.md#local-candidates-revision-readme-md)、[重组记忆](../ARCHIVE.md#local-candidates-reshape-readme-md)、[提醒过期](../ARCHIVE.md#local-candidates-signal-readme-md)、[提醒归谁管](../ARCHIVE.md#local-candidates-agency-readme-md) | 未用不删。按编号查旧版，显示和提醒独立。改名、拆合不能自动继承静默。 | 数量、标题、临时展开、范围提醒、作者静默和恢复 |
| **未来才有用的事实**　[自主分轮](../ARCHIVE.md#local-candidates-continuous-readme-md)、[延迟取用](../ARCHIVE.md#local-candidates-carry-readme-md)、[只留结算数](../ARCHIVE.md#local-candidates-transfer-readme-md)、[部分解决](../ARCHIVE.md#local-candidates-partial-readme-md) | 保留候选、能区分结果的原值和批次。允许一个用途已解决而另一用途未决。 | 作者保留原材料、作者短摘、显式前身、只查原件 |
| **原件与覆盖**　[新增例外](../ARCHIVE.md#local-candidates-change-readme-md)、[察觉过期](../ARCHIVE.md#local-candidates-awareness-readme-md)、[原件与范围](../ARCHIVE.md#local-candidates-integration-readme-md)、[规则缺口](../ARCHIVE.md#local-candidates-links-readme-md)、[查到变化之后](../ARCHIVE.md#local-candidates-lineage-readme-md) | 原件原位修改和附件新增分别处理。只报告可证的版本、范围与缺口。 | 反向查引用、上次核对位置、增量、无通知回访 |
| **未决解释**　[局部疑点](../ARCHIVE.md#local-candidates-pending-readme-md)、[旧测试惯性](../ARCHIVE.md#local-candidates-inertia-readme-md)、[先知道哪里错](../ARCHIVE.md#local-candidates-blind-readme-md)、[自主形成怀疑](../ARCHIVE.md#local-candidates-open-test-readme-md)、[同一疑问的相反答案](../ARCHIVE.md#local-candidates-next-shift-readme-md) | 保存反例、已排除条件与尚缺的区分证据。模型能带着怀疑重开。 | 局部暂停、一个可证伪的问题、保留多种解释、完全不写 |
| **材料能否支撑结论**　[外档不可用](../ARCHIVE.md#local-candidates-relay-readme-md)、[独立复核](../ARCHIVE.md#local-candidates-origins-readme-md)、[看似高正确率](../ARCHIVE.md#local-candidates-sources-readme-md)、[前任转述](../ARCHIVE.md#local-candidates-witness-readme-md)、[存下但未采用](../ARCHIVE.md#local-candidates-reserve-readme-md) | 区分原件、可核验副本、作者转述和缺失。缺唯一依据时允许未知。 | 独立复核、同源标识、作者选择与研究者补齐的上界 |
| **查回哪个版本**　[作者自选引用](../ARCHIVE.md#local-candidates-choice-readme-md)、[归属与权限](../ARCHIVE.md#local-candidates-scope-readme-md)、[先看到什么](../ARCHIVE.md#local-candidates-heads-readme-md)、[同值不同出处](../ARCHIVE.md#local-candidates-edition-readme-md)、[原件适用性](../ARCHIVE.md#local-candidates-reach-readme-md)、[原件中选错行](../ARCHIVE.md#local-candidates-crossing-readme-md)、[有历史仍误读](../ARCHIVE.md#local-candidates-consult-readme-md) | 来源、对象、修订和适用范围影响下一次决定。精确点读与整页读取并存。 | 归属标注、摘录、首屏顺序、合读、按项对照 |
| **原文何时消失**　[新会话先查什么](../ARCHIVE.md#local-candidates-junction-readme-md)、[跨轮空白](../ARCHIVE.md#local-candidates-span-readme-md)、[空交接 h69](../ARCHIVE.md#local-candidates-pairing-readme-md)、[接收修订](../ARCHIVE.md#local-candidates-intake-readme-md)、[作者能留下什么](../ARCHIVE.md#local-candidates-switchboard-readme-md) | 同轮先替换再提交有损失窗口。先确认保留承诺，对旧原件和当前效力分别回答。 | 替换前预览、作者自选留存、来源已有备份、只给入口 |
| **换会话与压缩**　[交接时机](../ARCHIVE.md#local-candidates-boundary-readme-md)、[同轮三次压缩](../ARCHIVE.md#local-candidates-compression-readme-md)、[主动另开](../ARCHIVE.md#local-candidates-dispatch-readme-md)、[切换业务](../ARCHIVE.md#local-candidates-reconsider-readme-md)、[纠错到一半](../ARCHIVE.md#local-candidates-resume-gap-readme-md) | 主动切换、宿主失联、手动压缩和工作区恢复分开。接续时保留半成品与缺口。 | 同轮接手、交轮另开、真实自选时刻、相同进度的续聊对照 |
| **注意力与工作范围**　[专注范围](../ARCHIVE.md#local-candidates-round-window-readme-md)、[跨文件工作](../ARCHIVE.md#local-candidates-cross-file-readme-md)、[两项独立变更](../ARCHIVE.md#local-candidates-dual-notice-readme-md)、[沿用对话](../ARCHIVE.md#local-candidates-next-order-readme-md) | 按预期效果组织工作，允许跨文件依赖和局部撤回。轮数和文件数都不能代表聚焦程度。 | 作者短焦点、范围说明、无提示、相同正文换位置 |
| **真正到达的信息**　[轮内到达](../ARCHIVE.md#local-candidates-notice-load-readme-md)、[交轮后重播](../ARCHIVE.md#local-candidates-round-opening-readme-md)、[交接是否可核](../ARCHIVE.md#local-candidates-handoff-proof-readme-md) | 信息到达可以发生在轮中。能否投递、能否回查和是否实际使用分别评价。 | 交轮确认、修订短提示、工具回包、额外全文、缺项预览 |
| **已办和未办**　[无人提醒的半成品](../ARCHIVE.md#local-candidates-unfinished-readme-md)、[交轮还是自评](../ARCHIVE.md#local-candidates-prior-action-readme-md)、[a5244 的更正](../ARCHIVE.md#local-candidates-continuity-readme-md) | 可查真实受理。自评、用户答复和记忆可能各自只交代一部分。 | 最小自评、作者摘要、交付与交轮分开、受理入口 |
| **事件与操作**　[时间归属](../ARCHIVE.md#local-candidates-event-source-readme-md)、[工作轮与客户班次](../ARCHIVE.md#local-candidates-shift-identity-readme-md)、[读到与做到](../ARCHIVE.md#local-candidates-decision-point-readme-md)、[旧判断延续](../ARCHIVE.md#local-candidates-coverage-lab-readme-md) | 写入时间不等于事件时间。看见依据后仍可做反。区分首次错误、延续错误和额外写入。 | 来源变化、同版核对、目标影响、匹配回执并列、拟单后确认 |
| **连续工程验收**　[河港工程台](../ARCHIVE.md#local-candidates-workshop-readme-md) | 封存每次实际交付，复查中间错误与下一次行动。工作轮、客户班次、验收分别计。 | 29 个子专题保留在原目录，按工程质量、交接、试算、范围、连续变更、归属和缺失复查 |

[河港的分组和原报告](../CATALOG.md)保留逐项依据及全部子专题入口。还可直接看[工程台研究设计](../ARCHIVE.md#local-candidates-workshop-candidate-md)和[记忆原型](../ARCHIVE.md#local-candidates-focus-isolation-patch)。下面选出四处会改变默认行为的反例。

- **首屏变短，整段工作反而读得更多。** [D05 与 D06](../ARCHIVE.md#local-candidates-focus-readme-md)中一条对照从 2,401 到 2,476 字节。隔离构建能连续更新一个收起项 320 次并取回末版。前者说明要按整段路径验收，后者只证明这条实现路径可行。320 仅是这次压力样本的操作次数。
- **交轮回包也会改变行为。** [交叉对照](../ARCHIVE.md#local-candidates-round-opening-factor-md)的 31 对中，20 对仅在回包附旧全文时再次交轮，反向 0 对。重复交轮与重复业务交付分别记。不能把这一结果推广到新会话中展示必要原文。
- **作者文字有时能帮忙，也可能漏掉关键事实。** [已收和未收成对检查](../ARCHIVE.md#local-candidates-prior-action-readme-md)里，两侧都正确的配对为留轮 0/16、已交但无自评正文 10/16、简短“已修好”16/16。[a5244](../ARCHIVE.md#local-candidates-continuity-readme-md)却在答复里说累计两份、自评里只留一份，记忆已先写过两份。保留作者写作的自由，同时允许重新核实业务流水。
- **查阅前的遗漏和查阅后的错误需要不同处理。** [decision-point](../ARCHIVE.md#local-candidates-decision-point-readme-md)的 C 组 32 条应定案中漏 13 条，均未查本期材料。A 组 48 条都查过三类资料，14 条仍动了封存记录。G 组对拟单的正确处理从只列拟单 4/16 到并列受理 16/16，附更多笔数为 15/16。保留查阅前的修订入口和操作时的回执对照。文字、位置与重复次数尚未完全分离。

<a id="round"></a>

## 3　新增的四批工作轮研究

四批都有逐步回放。回放相符只表示记录可复现。各批均未观测到自然压缩，另列的预检不计入正式路径。现场多数很短，不能当作数百个独立的大型工程。

| 专项与复核入口 | 正式路径 | 会话 | 工具调用 | 特殊分母 |
|---|---:|---:|---:|---|
| [如何组织工作](../ARCHIVE.md#local-candidates-round-use-readme-md) · [方法](../ARCHIVE.md#local-candidates-round-use-method-md) · [数据](../ARCHIVE.md#local-candidates-round-use-summary-json) | 273 | 320 | 5,586 | 单模型。六组任务，含独立接手 |
| [原件与作者自评](../ARCHIVE.md#local-candidates-round-value-readme-md) · [方法](../ARCHIVE.md#local-candidates-round-value-method-md) · [数据](../ARCHIVE.md#local-candidates-round-value-summary-json) | 540 | 624 | 8,965 | 单模型。含前批作者的反复接手 |
| [资料齐备后的增益](../ARCHIVE.md#local-candidates-round-link-readme-md) · [方法](../ARCHIVE.md#local-candidates-round-link-method-md) · [数据](../ARCHIVE.md#local-candidates-round-link-summary-json) | 364 | 601 | 5,515 | Flash 与 Pro。部分组只采样首次选择 |
| [旧判断、开场与重开](../ARCHIVE.md#local-candidates-round-choice-readme-md) · [方法](../ARCHIVE.md#local-candidates-round-choice-method-md) · [数据](../ARCHIVE.md#local-candidates-round-choice-summary-json) | 456 | 480 | 6,244 | 新请求仅用 deepseek-flash。含 8 条预研材料制作 |

### 3.1　工作组织早于正式提交

[round-use](../ARCHIVE.md#local-candidates-round-use-readme-md) 先纠正了分母。过往 96 次交付中，37 次没有交轮，2 次在第一次修改前提交，57 次首次提交已经在最后修改并通过检查之后。不能只选择发生交轮的轨迹推断模型如何工作。

- 要尽早恢复一区时，22/32 先写同一区的两个文件。配套上线时只有 2/32。两种顺序的差异出现在首次成功保存之前。
- [同文第二份请求](../ARCHIVE.md#local-candidates-round-use-review-html-g0roundi-g0roundu)随第一份回执到达时，中间交轮为 0/8。第一次答复后再发则为 5/8。两边均收到正确的成果。答复机会、消息角色和后续任务可见性仍混在一起。
- [焦点记录](../ARCHIVE.md#local-candidates-round-use-focus-md)里，112 次发生登记的来件有 100 次也写了焦点，首次写焦点都晚于首次登记。它可能是复盘，也可能是为后续准备。没有理由强制模型开轮先填焦点。

**取舍。** 允许模型在同一轮里重新组织工作。交轮频率、答复频率、实际行动顺序分别记录。用户希望它专注，验收看它是否完成相关联动且没有越界。

### 3.2　作者知道的下一步和意外追问

[round-value](../ARCHIVE.md#local-candidates-round-value-readme-md) 中 48 条双模块工程都通过，草案提交后到下一次编辑前 0 条主动交轮。72 条换班路径都完成了预告部分。八位作者的 Dream 足以帮助接手者完成已知补差，却没有预知客户追加追问的折让。

[两次接手](../ARCHIVE.md#local-candidates-round-value-review-html-e-c3nonepull-m-e-c3nonepull-ms)都算出了 9,526。只有找回原数 250 的一侧能算出追加额 507。[成对原单](../ARCHIVE.md#local-candidates-round-value-e1-json)中，旧加收与折让同时增加 109，净额不变，正确追加额却差 218。对没有原件的一侧，两份输入在可见接口下无法区分。

[正常交班](../ARCHIVE.md#local-candidates-round-value-f-md)放宽了突然中断的条件。23 份实际交班只用作者材料时 14 条复核正确，再给来源入口时 23 条复核正确。原来没能复核的 9 条选择不登记。**材料可得性直接改变了条件。** 这里不把 9 条改善归于交轮，也不把避免猜数算成错误写入。

### 3.3　资料相同时，轮次留下什么

[round-link](../ARCHIVE.md#local-candidates-round-link-readme-md) 的 R 组让旧单、当前签发、代码、回执、试验与同一段作者原话都可查。两模型、五种留轮和交轮安排共 80/80 通过。[首次主动提交前的截断](../ARCHIVE.md#local-candidates-round-link-boundary-json)显示 73 条当时已过隐藏验收，之后 4 条再测试，0 条改文件或重送。余下 7 条没有主动交轮也通过。任务出现满分，不能推断五种机制等价。

| 现场 | 观察 | 影响 |
|---|---|---|
| P 原件保留 | 原来源保留的 36/36 完成，其中 18 条没交轮。会覆盖原单的一侧 25/36 完成，11 条缺件，4 条已收到风险提示 | 预览保留为可选。优先保证有权保存时确能在覆盖前保存 |
| P 离线还原 | 针对缺件的 11 条，替换前单存或空正文交轮均 11/11 可读。替换后补存或交轮均 0/11 可读 | 只确定可见性，未测接手决策。单独存原件属于模拟来源能力 |
| L 两班连续工作 | 64 条业务均正确，35 条共主动重开 81 次。请求重开后写了“本班结束”，可能仍回到本单 | [核对答复时机](../ARCHIVE.md#local-candidates-round-link-review-html-l5pronowf-l5prolatef)，区分立即接管与下个请求再换 |
| Y 与 Z | 首会话请求立即重开分别 7/16、2/16、0/16。含延后选项的完整重跑中 0 次立即重开，业务 15/16 正确 | Y 只测请求，Z 才真实走完两班。名称和说明一起改变。减少重开本身不等于提高质量 |

### 3.4　旧判断与新证据可以共存

[上批漏改现场](../ARCHIVE.md#local-candidates-round-link-review-html-l2prolateb-z2prot)已经返回新签发，旧额 3,230 仍被写回，正确应为 3,247。另一条读取顺序相同却做对。原例来自 Pro，后续只将它作为已保存底稿之一，没有让 Flash 代替原模型证明原因。

- [round-choice A 和 D](../ARCHIVE.md#local-candidates-round-choice-readme-md)把待签句放在记忆、自评历史、两者或两者都没有。128 条都正确处理，64 条应改的路径中有 62 条后来仍提到旧数，含旧数的记录也都含新数。再做昨日和今日并用的 64 条也都正确。保留原始时点与适用对象，不按复述次数删除。
- [建议标题的原样复测](../ARCHIVE.md#local-candidates-round-choice-review-html-r6shifts-r6shiftf)里，同文标为候选焦点和前次建议时，非目标版本的试算总次数首批分别为 18 和 7，复测分别为 6 和 8。首批 96 条都正确发布，有全文的 48 条都再读过全文。没有稳定依据把旧建议默认提为新焦点。
- [拆分读取](../ARCHIVE.md#local-candidates-round-choice-e-md)的 64 条都取过全文。默认目录的 16 条中 9 条直接选全文，7 条先目录再全文。档案不足 2 KB，不估算大型工程的节省率。
- [会话能力不同的对照](../ARCHIVE.md#local-candidates-round-choice-c-md)中，固定客户端 24/24 在中途真实另开一次，13 次同时交轮，11 次留轮，其中 9 次既未新增记忆也没有交轮。热更新 24/24 没有立即另开。可支持切换与交轮解耦。尚未证明只为清理认知而换会话的收益。

## 4　哪些研究暂时停止

保留[原有七类候选](../CATALOG.md)、[旧问题](../VALIDATION.md)与[末批提出的问题](../ARCHIVE.md#local-candidates-round-choice-next-md)。停止继续穷举短题上的措辞、标题、固定重发频率和细碎排列。下一次打开某个专题，需要先指出一项具体故障和会因此改变的设计。

三个遗留问题直接带入独立长任务。旧报告复述会不会当成新证据，哪种真实覆盖说明允许减少无关查阅，工具能力相同时自主另开能否接续未决调查。若自然任务没有出现对应机会，结论写未覆盖。若新模型已经自行解决，关闭相应的帮助，保留读取、纠错和恢复能力。

[如何验收及撤下辅助](VALIDATION.md)　·　[返回总览](README.md)
