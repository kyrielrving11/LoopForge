# Loop Memory 细化设计

[首页](README.md)　·　[十二项机制对照](CHOICES.md#m)　·　[发现、核对和提醒](MEMORY-LINKS.md)　·　[容量边界](#capacity)　·　[原版协议](../v2/RUNTIME.md#memory)　·　[代码与测试清单](CHANGES.md)

<a id="m"></a>

## 1　新默认值与实验证据

**新增默认收起。** 没有展示选择和相关提醒时，开场只给数量和读取入口。作者可以常显、[仅向下一轮展示](#next)，或在精确对象重现、明确来源变化时收到短提示。更新同一项保持原展示偏好。取消每轮累计四次 Dream 的限制，按[实际资源](#capacity)重做单次边界。

这里有一处值得讲清楚的差别。[D04–D06 的原型](../ARCHIVE.md#local-candidates-focus-readme-md)是**新增默认展开**、可立即收起。D05 控制的是接手者实际看到多少。它对三种呈现方式各测了一位读者、两类任务，没有直接测作者长期面对不同新增默认值时会怎么写。新默认值来自本次设计选择。它有直接的首屏收益，仍需验证后续总读取和任务结果。

| D05 已知入藏 / 临时退还 | 开场记忆段字节 | 交付包与全部查询回包字节 | 额外查询数 |
|---|---:|---:|---:|
| 全显 | 1,965 / 1,933 | 2,401 / 3,091 | 0 / 1 |
| 作者自己选 | 1,022 / 1,021 | 2,476 / 2,995 | 2 / 5 |
| 全收起 | 290 / 290 | 2,821 / 2,831 | 7 / 8 |

六份均答对。全收起让已知任务的记忆段少 1,675 字节，总回包反而多 420 字节，临时退还总量少 260 字节。**优先减少未经选择的常驻内容**，不宣称所有任务都节省 token 或提升正确率。已进入旧对话的文本不会被收起操作擦除。临时点读也消耗当前上下文。

## 2　写入接口与单一来源

沿用 [LoopMemoryPatch](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L85)、`loopforge_dream` 和评估上的 `memory_patch`，不新建记忆服务、待办表或独立怀疑队列。以下为**拟议扩展**。已有条目形状只含 `id / text`，时间与展示属性由运行时折叠，不由作者伪造轮次。

```ts
interface LoopMemoryEntry {
  id: string
  text: string
  title?: string | null
  sources?: string[]
}

interface LoopMemoryPatch {
  upsert?: LoopMemoryEntry[]
  remove?: string[]
  shelve?: string[]
  expand?: string[]
  watch?: MemoryWatchOperation[]
}

// 仅用于 decision = "continue" 的评估。普通 Dream 和恢复指令不可预约。
interface ContinuingMemoryPatch extends LoopMemoryPatch {
  show_next?: string[]
}
```

| 动作 | 正文 | 常显选择 | 版本及副作用 |
|---|---|---|---|
| 新增 `upsert` | 存入作者原意，可附标题和依据引用 | 默认收起 | 形成第一次正文版本。作者可同包 `expand` |
| 修改已有项 | 指定 ID 更新 | 默认继承，可同包显式改变 | 正文、元数据、关联和展示均无变化时才属于无变化 |
| `shelve` | 不动 | 后续提示不发正文 | 只改展示位置，原文来源保留。反复收起不产生新操作 |
| 目录、点读、查旧版本 | 不动 | 不动 | 只读，不占 Dream 次数，不换句柄、不写已读标记、不推进核对位置 |
| `expand` | 不动 | 从后续提示开始常显最新版 | 不把内容提升为指令、证据或完成标准 |
| `remove` | 从当前视图撤回 | 不再显示 | 可见提交历史仍可查过往操作。再建同 ID 是新的使用期，不继承旧展示选择 |
| `show_next` | 引用 ID，不复制正文 | 只在直接后继轮优先展示 | **核心能力，默认不选**。目标轮结束自动失效，长期展示设置不变 |
| `watch` | 不改正文 | 常显不变 | 登记、核对、静默、恢复、转交和解除都是核心操作。只对显式指定的关系生效 |

`MemoryWatchOperation` 与标题、来源引用的细节见[关联操作](MEMORY-LINKS.md#protocol)。它们都是可省略的操作。同一条记忆可以只写 ID 和正文。

**位置如何表示。** 当前 [LoopMemoryViewEntry](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L95) 的 `round` 只能定位正文最后改变的轮。提案给同一个派生条目增加 `visibility`、`textRef` 和 `visibilityRef`。正文引用指到最后一次真正改写，展示引用只指到最后一次展示变更。[联合审查建议](REVIEW.md#why)再区分来源关系的变更位置和正文改写位置。只换出处时不能把旧正文误记为刚刚改写。保留来源轮，不能把今天收起或重述记成原事件刚发生。

- 已提交引用定位到 loop、可见分支、事务、操作类型、补丁顺序和 ID。恢复指令、Dream、评估分别定位。查询时再次核对当前可见性。
- 持有引用使用本次持有轮的稳定标识、Dream 序号与 ID。重试或重编译后仍可解析。正常提交时在同一事务保留该标识及顺序，让旧引用能解析为已提交位置。不得用随内容改变的提交句柄代替它。
- 补丁顺序沿用 [重放内核](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L571)。先处理仍生效的恢复指令，再按轮内 Dream、该轮评估的先后折叠。展示偏好进入同一视图及其校验值。当前条目、历史读取和收起数量都由这一套操作派生。

### 原子补丁的可测试规则

1. 先检查本次持有状态和写权限。只接受合法 ID。正文和展示的四个数组各自不允许重复，同 ID 不能同时 `expand + shelve`，`remove` 不能与同记忆 ID 的写入或展示操作重合，撤回前可在同包把已有提醒转给其他项。允许同 ID 的一次 `upsert` 配一次展示动作。对不存在且本次未新建的条目做展示或删除操作，整包拒绝。
2. 整个写入按实际请求和原子保存能力校验，取消按来源硬编码的操作次数差别。恢复指令仍只允许 `upsert` 或 `{}`，不允许新增提醒或转交。旧版记录沿用旧版校验。
3. 在候选状态中处理正文、标题和展示，再检查提醒的最终指向，允许同包新增目标和转交。整包交换看最终效果。展示空间不足不阻止保存有效的更正。
4. 有效变化才写持有快照并换句柄。校验失败、无变化的 Dream 不触发续租、保存、轮次、证据或工作区改变。**普通评估中的空补丁只代表记忆没改，合法评估仍提交。** 实际存储失败按现有保存失败路径恢复，不能把它当结构错误重试或宣称已写。
5. 只改标题、核对位置、提醒或展示也会改变派生视图。相同正文不能把这些操作误判为无变化。回执列出实际生效范围。成功暂存可重连，提交前不冒充正式历史。

**示例，下面是一次 Dream 的补丁部分。** 假定 `cache-check` 目前常显，新条目 `import-order` 需要在下一次工作中继续核实。

```json
{
  "upsert": [
    { "id": "import-order", "text": "S1 仍符合两种解释。缺第二次回包的服务端时序。" },
    { "id": "import-legacy", "text": "旧批次仍按 S1 验证，保持旧输出不变。" }
  ],
  "shelve": ["cache-check"],
  "expand": ["import-order"]
}
```

共四项操作。只有 `import-order` 需要常显。`import-legacy` 默认收起。若一处编号错误，四项都不生效。单独更新 `import-legacy` 后，它仍收起。若作者再次改为“只排除重复投递，延迟点仍未知”，只替换他点名的那一条。

<a id="capacity"></a>

### M3　根据要保护的资源重做边界

**设计选择。** 撤销把旧的 1,000 码元、64 / 16 次操作、32 条和 12,000 码元直接移作新协议默认值的建议。[现有常量](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L37)保留在旧版解释和回归里。有效 Dream 没有每轮次数额度。标识符仍用稳定、可精确匹配的格式。这里讨论的取舍不改变用户原件、授权和分支边界。

[容量复测](../ARCHIVE.md#local-candidates-workshop-shelf-readme-md-l5)中，134 次尝试里 42 次被展示长度挡住。把每个失败点单独重放，同包收起新条目便能保存全部 42 次。实验说明了哪两件事应分开。新上限的数值还需要实际通道和压力数据。

| 边界 | 按什么算 | 超出时的行为 |
|---|---|---|
| 一次写入 | 整个请求封装的 UTF-8 字节与已公布的通道硬上限比较。另查候选事务能否被本机原子保存、重启解码和回放。正文、标题、引用、提醒操作一并计入。Dream、交轮、恢复共用同一计算方法，各扣实际外层开销 | 不按条数拆开事务。结构或请求超限整包拒绝，回报层次、单位、上限、实际值、超出量和可重试路径。通道在到达内核前拒绝时，由适配层说明。磁盘保存失败单列，不能发出成功回执 |
| 一次读取 | 按返回通道能承载的整包计量，先为版本、覆盖范围、下一页游标及必要元数据留位 | 目录按完整项分页。显式点读超长正文按同一版本分段，标明已取范围和剩余量，切口保证可无损拼回。失效游标要重新查询。严禁默默截去例外条件 |
| 一次提示 | 用该轮 L0 / L1 / L2 的真实渲染预算，扣掉固定部分、受保护内容、目录入口和必要遗漏提示。按当前字符口径计算，并对实际传输另验硬上限 | 优先交付本轮点名项，再给常显项，均按作者指定顺序。同项只给一份完整正文。明确标出哪些正文没有放入及精确读取入口。存储、展示选择和本次实际交付分别回执 |
| 提醒与标题 | 用实际渲染后的长度计入同一提示或查询回包。普通标题无需占用开场。命中优先保留原因、编号和入口，标题可省 | 同一条的多种原因合并。多条装不下先给可见命中总数和精确结果页。只列部分不冒充全集，不让提醒挤掉当前委托 |

**单次上限如何定。** 先取得部署确知的请求和响应尺寸限制，再用真实存储路径测量长正文、大量短项、密集转交和频繁修订，找出在声明的内存与恢复时间目标内能稳定往返的范围。输入取各适用硬边界中更小的值。不同单位的约束分别校验。将生效值、计量方式和来源随能力说明公开。缺失宿主信息时只声明本地已验证的界限，不猜模型剩余 token。大量小操作若有独立的处理瓶颈，再单独限制该类开销。已有数据不支持给出一组通用生产数字。

**防止只剩最后一笔空间时无法更正。** 不把整个持有轮自开始以来的操作数当作本次开销。长期增长的重放成本与单包大小独立报告。边界测试必须覆盖已经写入大量 Dream 后，仍能用一笔小补丁修订、撤回或解除关联并正常结束本轮。若实际存储耗尽，明确说明未落盘。收起不释放历史存储，不能向作者建议收起来解决磁盘失败。

**一个可手算的例子。** 假设扣完以上保留项后还剩 900 个码元，作者指定的下一轮正文连同标识需 640，另一条常显需 410。两条都保存在记忆里。只自动交付前一条，后一条明确显示未展开及读取入口。再次编译时仍按实际可用空间重算，常显偏好不变。相同文字用不同编码会有不同长度，900 只是假设余量。

**与旧编译器的差别。** 现行[提示组装](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/prompt-assembler.ts#L525)把全部记忆列为必显。[保护段](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/prompt-assembler.ts#L646)本身可超出软预算。新设计把最小目录入口、点名未交付数量和提醒命中数纳入受保护的说明，作者点名与常显正文按完整条目排列，不能沿用可选段的行尾截断。同层按作者指定的顺序取能完整放入的前缀，常显按首次展开顺序，收起后重新展开排到末尾，不按长度或语义偷偷重排。硬通道连受保护内容都放不下时，给出明确投递失败和恢复入口，不能报告已交付或重提已提交的工作轮。

**评审已确认。** 分开记录展示偏好与实际交付。若某一轮空间不足，点名或常显正文可以只带定位，但必须告诉模型。仅下一轮的偏好不会因此偷偷顺延，也不能将“保存成功”标为“已展示”。严格拒绝仅留作对照。不得为了展示删除已有记忆。

<a id="next"></a>

### 作者点名，仅下一轮展示

**默认收起，点名一次就只带到下一工作轮。** 以 R7 准备交轮为例，`import-order` 已经用 Dream 记下并收起。只需在继续提交时给出原 ID。

```json
{
  "decision": "continue",
  "next_context": "same_invocation",
  "memory_patch": { "show_next": ["import-order"] }
}
```

| 时刻 | 模型看到什么 | 运行时如何处理 |
|---|---|---|
| R7 提交前 | 已有临时判断保存在本轮 Dream | 无须重抄正文。保持原有展示状态。也可以[同包新建并点名](DELIVERY.md#e) |
| R7 正式提交 | 回执说明本次决定和指定条目，不提前宣称已送达 | 使用 R7 最终正文引用，随原事务记录选择。提交失败不产生预约。到达上限时说明没有后继 |
| R8 沿用或新开 | 正文列为“R7 作者记录，仅本轮展示”，保留真实来源，点名项在本次正文或未交付清单内单列，不重复计入收起数 | 由直接前驱提交、当前分支和条目版本推导。按本轮余量优先展示，放不下明确列作未交付，地位仍是作者判断 |
| R8 重试、重连或同轮接手 | 同一逻辑工作轮仍能重建这份交接 | 重送同一提示可能再次返回正文。无读取计数，无新增事务，无重复预约。若 R7 已提交但 R8 尚未启动，恢复时重建 R8 |
| R8 更新、收起或撤回该项 | 作者新操作优先，旧内容不再被插回 | 正文修订、撤回再建或显式改变显示均使旧临时选择在本轮失效。在临时展示中主动 `shelve` 属于有效操作，即使长期偏好已是收起 |
| R9 开始 | 默认只保留目录入口，内容仍可查 | 不续期、不删除。R8 主动再指定或改成常显时才按新选择显示。回退后的重做不能因轮号相同而继承废弃分支的选择 |

“一次”按**一个逻辑后继轮**计算。不能通过编译次数推断模型读过，也不要求宿主保证只投递一个网络包。已经进入聊天的文字不会被抹去。首次交接选在正式提交时，工作中可先写 Dream，后续若要支持提前安排，单独评估。

**校验顺序。** 仅 `continue` 可以提供 `show_next`。先按本轮 Dream 和最终补丁得到候选视图，再解析唯一 ID。只允许指向最终收起的条目。长期常显项要改成只显示下一轮，可以同包 `shelve` 加 `show_next`。同 ID 重复、已移除、未知或与 `expand` 冲突时指出错误，整包不提交。合并常显与临时展示后按[实际提示空间](#capacity)生成交付清单。停止和恢复指令不能携带预约。

**为什么把能力列入核心。** 手动展开再收起要靠下一轮记得清理。[D105](../ARCHIVE.md#local-candidates-choice-window-md) 的选择在随后五轮仍有效。[D111](../ARCHIVE.md#local-candidates-choice-attention-md) 证实临时选择可只影响目标轮，普通正文 887 字节，点名后 1,156 字节。D111 是脚本原型，跨进程会丢请求，未验证模型自发使用或长期收益。因此本版将选择写进来源提交，不依赖宿主进程记住它。**自动替模型选条目、每轮催填、默认勾选和自动续期都不进入核心。**

**怎样判断频繁使用是否有问题。** 一连几轮主动交接不同的未完工作可以很合理。若模型反复点名同一旧版，先检查它是否知道可以省略、点读或改为常显。与普通按需读取对比后，看实际补漏、重复动作、错误沿用、无关正文及总读取量。只有同一类损害能稳定复现，才考虑弱化提示或把这项操作退回可选入口。使用频率本身不触发限制。

## 3　只看数量时，模型如何知道该去哪儿找

**开场示意。** 没有作者展开项或已登记的命中时，仅给收起数量与真实可调用的入口。示意里的 loopId 应替换为当前 loop。工具参数含义放在工具 schema 里。不开场全列标题或摘要。已登记的关联命中时只带定位线索。

```text
Loop Memory · 12 条已收起
loopforge_status(loopId, view="memory")
```

有作者常显或本轮临时项时按交付清单列出 ID、正文来源轮次和完整正文，另列未能自动展示的项。状态文件只给汇总与指针。让模型有权选择常显哪些内容。**收起默认值不能先于读取入口发布。**

| 拟扩展的 `loopforge_status` 参数，共用 `loopId` | 返回与用途 |
|---|---|
| `view="memory"` | 当前可见分支已提交内容叠加有效持有 Dream，返回目录。给出 ID、作者选填的标题、正文版本、来源位置及展示状态。明确持有或已提交，分页显示剩余范围 |
| 增加 `memoryId="import-order"` | 点读当前版本。已撤回时不回退到历史同名正文 |
| 增加 `memoryId` 与 `versionRef` | 在授权范围内读取那次实际写入，标历史来源和是否仍为当前。被回退的分支不能依编号找回 |
| 改用 `memoryIds` | 多项合读，按请求次序分别返回可用性。缺项不能用另一个条目替补 |
| 改用 `literal` 或 `idPrefix` | 按标题、ID 和正文原词或编号前缀在当前可见全集查找。结果按既定顺序返回，不做相关性打分。没命中仍可浏览 |
| `cursor` | 沿原快照及原查询续页。视图、顺序、权限或查询条件变化时明确游标过期，不能暗中跳到新版 |
| 显式选择正文页 | 在可见范围内逐页取全集，供作者整理和全文对照。已见一页不等于已读全部 |

单项、多项和查找选择互斥，`versionRef` 须和单项匹配。只读口不返回写句柄，不抢租约。已提交但会话尚未对账时，避免把同一笔已提交 Dream 和旧暂存叠加两次。无法得到一致视图时报告需恢复，不伪造空目录。

### 哪些线索会主动出现

[发现、核对和提醒的完整设计](MEMORY-LINKS.md)把三项能力列入核心。作者可登记精确对象重现、指定来源改版或范围内新增。写入回执可检查生效关系，后续可转交或解除。无登记时保持安静。独立保留同会话同版去重、主题概览、全文触发和自动推荐作为对照。

对象重现时，即使来源未变也能提示。来源改变时，即使还没重遇对象也能让作者看见变化。两条原因命中同一记忆只给一个入口。提醒不会自动展开正文、推进核对位置或更改结论。

## 4　故障与真正要改的代码

| 现场 | 预期行为 | 必经代码 |
|---|---|---|
| 持有轮第 5 次更正 | 可接受、重连取回、提交后能重放 | [planDream](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2165)、[编译](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-compiler.ts#L623)、[事务解析](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L939)、[提交检查](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/committed-round.ts#L670)。旧格式检查随版本保留 |
| 正文未变，只收起 | `shelved` 或 `expanded` 效果可见，正文位置不变。重复同样动作无变化 | [分类和应用](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L424)、[效果返回](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L758)、[提交回执结构](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L518)。空效果判断不能只看正文增删 |
| 当前只看目录 | schema、分派、输出校验和帮助均认识 memory，不能掉回 session | [工具输入](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L430)、[工具输出](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L907)、[分派](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L1611)。现有 [history-query](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/history-query.ts#L43) 查询已提交操作，与当前视图分开 |
| 精简回执与重编译 | `effect` 只影响本次回复，`full` 是完整的当前行动提示，仍不得泄露收起正文。非记忆区域或原件引用变化时回退 full | [dreamDeliveryFacts](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2335)、[交付说明](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/submission-guidance.ts#L188)、[状态文件说明](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/canonical-state.ts#L341) |
| 拒收、回退与同号重做 | 保留已成功暂存的 Dream 过拒收，排除被拒评估。回退时丢弃本轮 Dream。按可见分支从头重算应与快速路径相同 | [重试](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-driver.ts#L289)、[恢复](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L1454)、[分支重放](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L558) |

研究依据可从[实际补丁](../ARCHIVE.md#local-candidates-focus-isolation-patch)、[容量改动](../ARCHIVE.md#local-candidates-focus-capacity-patch)、[重新发现](../ARCHIVE.md#local-candidates-recall-readme-md)、[关联与提醒](../ARCHIVE.md#local-candidates-agency-readme-md)、[自主整理](../ARCHIVE.md#local-candidates-workshop-shelf-readme-md)追溯。历史补丁只供比对，不能原样套用新默认值。

[继续查看自评与提示设计](DELIVERY.md)　·　[改造顺序](CHANGES.md)
