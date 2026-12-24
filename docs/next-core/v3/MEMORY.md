# M　Loop Memory 的写入、发现、修订与交接

[总览](README.md)　·　[十二项取舍依据](../v2.1/CHOICES.md#m)　·　[提醒长期示例](../v2.1/MEMORY-LINKS.md#example)

<a id="patch"></a>

## 1　一个补丁入口，一套折叠规则

模型只保存自己认为值得延续的认识。一次 Dream 至少可以做到“我有点怀疑之前的解释，但尚不知道原因”。不要求根因、置信度、计划、任务 ID 或证明。旧版[工具](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L354)保留 `loopforge_dream`、`memory_patch`、`delivery=full / effect`。评估复用同一套补丁。

```ts
type Entry = { id: string, text: string, title?: string | null, sources?: string[] }
type WatchOp =
  | { op: "bind", id: string, memoryId: string,
      on: "object" | "revision" | "addition", ref: string }
  | { op: "seen", id: string, through: string }
  | { op: "transfer", id: string, to: string }
  | { op: "mute" | "resume" | "unbind", id: string }
type MemoryPatch = {
  upsert?: Entry[]
  remove?: string[]
  shelve?: string[]
  expand?: string[]
  watch?: WatchOp[]
}
type DreamPatch = MemoryPatch & {
  opening?: Opening<"held" | "request"> | null
  show_next?: never
}
type ContinuingPatch = MemoryPatch & {
  opening?: Opening<"successor" | "request"> | null
  show_next?: string[]
}
type TerminalPatch = MemoryPatch & { opening?: never, show_next?: never }
type RecoveryPatch = { upsert?: Entry[] }
```

`opening` 是[独立开场选择](COMPILER.md#opening)，只承载有时限的引用。与常显、仅下一轮、来源登记同属展示控制。恢复补丁运行时只接受 upsert 或空对象，引用仅可指向恢复后合法可见的来源。TypeScript 的结构类型不能替代运行时逐字段校验。

**在轮内保存一个还未解决的问题。** 下例是 Dream 的补丁部分。短号表示运行时已经提供且有权使用的引用。

```json
{
  "upsert": [{
    "id": "import-order",
    "title": "重复导入的时序",
    "text": "单次导入正常。重复写可能来自缓存或迟到的回包，现有样本分不出。",
    "sources": ["obs-17"]
  }],
  "watch": [
    {"op":"bind","id":"on-import","memoryId":"import-order","on":"object","ref":"obj-import"},
    {"op":"bind","id":"trace-added","memoryId":"import-order","on":"addition","ref":"trace-set-through-17"},
    {"op":"bind","id":"cfg-changed","memoryId":"import-order","on":"revision","ref":"config-v1"}
  ]
}
```

### 应用与重放顺序

1. 核对实例、句柄和可见快照。保持[原有稳定 ID 格式](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L37)。逐数组拒绝重复 ID。remove 不与同 ID 写入或展示操作共存，expand 与 shelve 互斥。新增允许同包指定展示。不存在且未新建的目标不能操作。
2. 对候选视图先处理正文、标题、来源和长期显示偏好。新条目默认收起，修改继承原偏好。省略 title 或 sources 沿用，null 清标题，空数组清出处。正文变化与来源变化分别计。撤回后重建同名项产生新的使用期。
3. watch 按数组顺序作用于候选关系，可转给同包新项。先完成显式转交，再让已撤回条目剩余关系失效。验证每个最终目标。任一引用越权、类型冲突或位置非法，整包不生效。
4. 解析最后的 show_next 和 opening，绑定到最终有效版本。临时展示中再次显式收起即使长期偏好未变也属有效操作。先比较全部有效字段再判断是否无变化。
5. 有变化的 Dream 持久化持有态，重新绑定，分开报告实际保存、关系、展示偏好和本次未显示项。无变化不落盘、不续租、不换句柄。交轮空补丁不阻止评估。失败要区分整包拒绝、存储未确认、已存但未展示。
6. [可见分支折叠](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L571)按恢复指令、轮内 Dream 序号、已接受评估处理。先判定有效分支。当前持有操作只叠一次。索引、正文、当前计数和回查来自同一解释。每次恢复均可与从零重放结果核对。

<a id="history"></a>

## 2　为什么同一条记忆需要多个位置

在派生条目上保留使用期、textRef、titleRef、sourcesRef、visibilityRef、登记关系及各自修改位置。每条出处注明最初关联与最近一次明确选择。正文版本用于还原原话，查询当时完整认识还需定位具体补丁位置。只给正文引用且期间改过来源时，列合法关系版本，不猜用户指哪次。

| 发生的事 | 当前与历史应当如何显示 |
|---|---|
| R7 写 M，引用 O1。R8 改为相反判断，没改来源 | R8 正文、沿用 R7 的 O1，O1 仅为原关联。不能推断 O1 支持新判断 |
| R9 保持文字，改引用 O2 | 正文仍标 R8，来源改于 R9。查 R8 不能看到 O2 被提前使用 |
| 作者明确在改判时再次选中 O1 | 显式重新选择与省略继承分开。若同一正文版本、同一关联已明确选过且其余相同，重复写无变化 |
| R10 只改标题或静默 | 不制造正文改写或来源改版。版本选择与来源登记各自独立 |
| R11 同意继续查，但只排除了一个原因 | 允许只改一句或拆分条目。没有依据的部分保留未知。系统不级联改写依赖项 |
| R20 转交提醒后撤回 M，R40 再建同名 M | 新条目不继承旧引用、常显和提醒。可见历史中按使用期分别回看 |

**回查作者当时的判断**只列实际原话、明确引用、继承位置、后续实跑和更正。引用另一条记忆时标记其作者属性。展开关系时对同一来源去重，遇环返回相应引用，不无限展开。命令采集晚于该次写入时只列事后验证。未记录的理由保持缺失，不要求模型输出内部推理。

<a id="display"></a>

## 3　保存、呈现、提醒、核对分别控制

| 模型选择 | 作用与失效 |
|---|---|
| 新建或 shelve | 默认开场只显示获准的收起数与读取入口。点读不改偏好。已进入旧对话的文字无法远程抹去 |
| expand | 持续展示当前有效正文。按首次展开顺序排列，收起再展开排到末尾。容量不足不丢偏好 |
| show_next | 仅 continue 可以点名最终收起项。同包可先 shelve。指向**直接逻辑后继轮**，原会话与新会话都生效。目标轮内重试、重连、压缩可重建。显式改展示、撤回或改写后旧交接失效。不会顺延到第三轮 |
| opening | 服务一次有范围的独立开场。可以不交轮。与 show_next 同时命中时合并原因，身份相同的正文只给一份 |
| remove | 退出当前视图和未转交的关系。获准且仍可见的旧版可按版本查询，按当前 ID 查询不得偷取旧版 |
| 点读、浏览、提醒已送达 | 不改变核对位置，不续期、不转常显、不自动撤回，不代表模型接受旧判断 |

### 三类精确登记

| on | ref 必须能证明 | 提醒与核对 |
|---|---|---|
| object | 来源命名空间、作用域和稳定对象 | 经可信输入或已有工具再次遇到时给记忆 ID、可选标题和入口。对象未改也可命中。不支持 seen |
| revision | 指定来源版本和可复核的变化关系 | 同对象更版或撤回给变动位置。无序版本只报可证明差异，不能猜最新 |
| addition | 可完整枚举的集合、范围和位置 | 补充材料另起编号也能查。未取齐或能力消失时不能说没有新增 |

同一来源可同时是作者出处与提醒依据，取消其中一个关系不修改另一个。登记并未赋予核心扫描聊天、文件或轮询远端的权力。只能在实际收到标识时匹配。写后才发现的变化标为写后。无登记时仍可主动查阅。

- bind 回显已登记对象、目标、能力和边界。同 ID 同定义无变化，不能重置进度。同 ID 不同定义拒绝。seen 只认作者指定的可证实位置，禁止倒退或越过查询所覆盖的范围。
- mute 保留未核变化，resume 基于原位置恢复比较，不重播旧遇见。transfer 只转交指定关联，保留静默和核对位置。unbind 解除登记。当前显示、文字、作者出处和其他登记均不受影响。
- 当次命中多种原因只出现一个记忆入口。当时无相关对象而有待核来源变化时只给数量和入口，按需查看全部。已静默不主动打扰，仍可主动查。权限过滤先于命中计数。

<a id="read"></a>

## 4　通过原有 Status 扩展读取

拟议 `loopforge_status(loopId, view="memory")` 默认给有权目录，支持以下互斥的查找方式和相应分段。

| 选择 | 返回 |
|---|---|
| 无筛选，或 literal / idPrefix | 可见全集先按原词或前缀精确筛选后分页。可选标题允许重名，未命名不从正文截取标题 |
| memoryId，可加 versionRef | 当前项或当时指定版本。显示持有或已提交、是否仍适用、出处和偏好 |
| memoryIds | 多项按请求顺序合读，逐项给可见性结果。另可明确逐页读取全集 |
| section=revisions | 对照各版正文、来源变更、继承、撤回与当时依据 |
| section=links | 以 memoryId、objectRef 或 sourceRef 之一反查显式关系及其能力 |
| section=changes | 按登记或有起点的来源取新增、改版、撤回、覆盖与可核对位置 |
| section=matches | 按本次投递中提供的位置查原来命中的完整集合。同版翻页，失效需重取 |

<a id="capacity"></a>

## 5　容量和回包

撤掉旧的每轮四次 Dream 和按条数、次数、全文展示量混用的上限。写入测真实请求 UTF-8 字节及事务能否被原子保存、重启、重放、修订和结束。读取测完整响应含游标的大小。展示测实际渲染和宿主硬边界。提醒与标题也占输出空间。单位分别报告，缺少可靠 token 统计就不填。旧数字只留给旧版复现。

- 超过真实写入边界，说明层次、实际值、上限与可调整部分。整包拒绝，不自动拆成多笔。协议上限在能力协商中公布。不得把收起当释放磁盘空间。硬存储不足须明确无法保存。
- 超过展示容量，仍保全有效更正。按作者顺序选能完整放入的前缀，其他项显示遗漏与入口。预算核算包含提醒、定位和缺口说明。只有合法读取已可用才开启默认收起。
- `delivery=effect` 只缩短本次答复。回显本次触及项、版本、实际登记与转交、偏好和未展示范围。无法证明其他应交付内容、入口、权限和修订不变时退回完整当前提示。不能只比较收起数或已渲染文本。
- 压测包括单项极长、很多短项、反复修订同项、密集转交、同包交换、长持有后最后一笔小更正以及崩溃恢复。先测出可声明的范围再定部署值。[已做的容量对照](../v2.1/MEMORY.md#capacity)不能给出通用生产数字。

[编译优先级](COMPILER.md#pipeline)　·　[验收矩阵](ACCEPTANCE.md#map)
