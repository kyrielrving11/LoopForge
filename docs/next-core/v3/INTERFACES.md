# 接口草案与责任边界

[总览](README.md)　·　[协议切换](ENGINEERING.md#versions)　·　[类型与状态](STATE.md#identity)

本页将第三版设计落到现有工具。字段名和诊断名是工程提案，不能直接拿新版示例调用 4.1.8。实现时由 [protocol.ts](../../../loopforge/src/protocol.ts) 和统一说明源生成正式定义。本文的类型是语义样例，不引入第二份可执行协议。

<a id="surface"></a>

## 1　模型可操作的入口

| 入口 | 调用者提供 | 运行时与宿主提供 |
|---|---|---|
| [loopforge_start](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L140) | 任务和现有初始化参数 | 按真实入口固化验收来源。获准交付的原始文本单独保留，不以任务规范化结果倒推原话 |
| [loopforge_next](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L214) | 当前 submissionHandle，加 evaluation 或 recovery 两者之一，也可单独更新当前传入信息 | [提交判定](WORK.md#gate)、实际观察、接收与后继投递各自确认。不得从 output 重建作者报告 |
| [loopforge_dream](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L354) | 句柄、DreamPatch 和可选 delivery | 持有态、实际变动、真实登记、独立开场选择及本次展示范围。effect 只精简回包 |
| [loopforge_checkpoint](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L380) | 当前句柄和原检查点参数 | 在当前边界留工作区还原点。不能生成记忆版本、交轮或外部受理 |
| [loopforge_status](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L398) | loopId、具体问题及可选查询范围 | 新版 current、inputs、memory、history 共用可见窗口。explain 可展开投递依据。保留审计、管理、会话与句柄用途 |
| [loopforge_replay](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L480) | 轮次区间、精确条件或同版续读 | 按时间定位可见材料，过滤在分页前。读完一页不能称检索结果已展示完 |
| [loopforge_resume](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L520) | 持久 loopId 等恢复参数 | 恢复会话可能重新取得租约，不作为普通只读替代。失联须有真实依据，不能用作主动重开发令 |
| [loopforge_operator_assist](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L573) | 依原权限提问或答复并定位原请求 | 关联原轮、保存协作事实、暂停和恢复。不授予新增业务权限 |
| [pause / stop](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L445) | 对应控制请求 | 仅当前获准主体或独立可信控制可执行。取消不编造提交，已保存原件按[封存规则](STATE.md#facts)处理 |
| 宿主声明的会话操作 | 申请同轮重开、登记答复后另开、显式取消预约 | 验证真实实例与交接结果，缺能力不公布。核心工具的声明不保证外部对话已经切换 |

模型经普通 next 传入的 currentUserInstruction 仅证明该入口收到这段内容。被转述的文字可以明确标出来源，不能靠传入 origin、签发时间或授权文本变成可信用户操作。若宿主已用可信方式接收同一输入，模型侧只能指向该有效引用，不重复创建第二份收到的原件。可信来件先在独立入口封装再参与相同的会话串行处理。立即限制在可拦截处先行生效。

**跟随请求的控制信息。** 操作身份、发起实例证明、预期版本和可用通道由可信连接绑定。提交句柄不授予业务授权。接管和延后偏好通过适配器控制边界落实，不让普通模型参数宣布“新实例已经上线”或“用户已经收到”。能力变化时重新协商，不能只缓存一次工具名称。

<a id="read"></a>

## 2　同一组明确可用的读取操作

以下均为拟议参数简写。用 loopId 定位，省略外层传输。响应返回实际 view 和作用范围。查询首次返回目录或指定正文，不要求先浏览目录。

```text
status(view="current")
status(view="inputs", select="active")
status(view="inputs", select="changes", since="V7")
status(view="inputs", select="read", refs=["U17@1#X","U18@1"])
status(view="memory", literal="回包")
status(view="memory", memoryId="import-order", versionRef="M7v1")
status(view="memory", section="revisions", memoryId="import-order")
status(view="memory", section="changes", watchId="trace-added")
status(view="history", filter={commandId:"test-import"})
status(view="history", refs=["obs-17","report-r7"])
replay(filter={memoryId:"import-order"})
status(view="explain", round=7)
status(view="explain", section="delivery", deliveryRef="D8", itemRef="M7v1")
```

指定版本只读该版。filter 与 refs 互斥，memory 单项、多项与搜索互斥。游标由服务端绑定实际查询和版本，不凭调用方改参换页。多引用按原请求顺序给结果。当前首次找不到某个记忆 ID 不自动返回历史同名项。在有权知道范围的前提下明确持有内容不属于已提交 history。

<a id="response"></a>

## 3　应返回哪些可靠事实

下列是传输层最小投影。实际工具仍带各自的处置和错误细节。只在能够证实时回报“已返回”或“宿主已确认”，响应自身无法预知接收方将来是否收到。举例见[组合调用](SOURCES.md#receipt)。

```ts
type IntakeStatus =
  | { acceptance: "stored_text" | "stored_reference" | "duplicate", localRef: string }
  | { acceptance: "not_received" | "unconfirmed", localRef?: never }
type DeliveryStatus =
  | { stage: "compiled" | "returned" | "host_confirmed", deliveryRef: string }
  | { stage: "not_delivered" | "unknown", deliveryRef?: string }
type CombinedReceipt = {
  roundSubmission: {
    round: number, record: "committed" | "rollback_directive" | "none"
    decision?: Evaluation["decision"]
  }
  incoming: IntakeStatus & { messageId?: string, revision?: string }
  delivery: DeliveryStatus
}
type ReadPage<T> = {
  view: "current" | "inputs" | "memory" | "history" | "replay" | "explain"
  snapshotRef: string
  items: T[]
  coverage: "complete" | "partial" | "unavailable"
  gaps: { reason: string, visibleRef?: string }[]
  nextCursor?: string
}
```

**两个容易误判的返回值。** 收到 `stored_reference` 表示保存了来源支持的固定定位，原文可能后来无法取得。收到 `coverage=complete` 仅说明针对本次已授权请求的约定范围完整，不能把“完整地读到了现有采集片段”解释为“最初命令输出已全部采集”。采集截断须在原观察上独立说明。

| 建议的处置类别 | 是否可能已发生写入 | 可做什么 |
|---|---|---|
| stale_handle / owner_changed | 本次模型请求无写入 | 由真实持有者查当前状态，不能旧端重发 |
| invalid_payload / invalid_relation | 未执行本次非法补丁 | 给精确字段和原因。接收原件合法但效力未决时按未决保存，不能当作整个请求结构错误 |
| source_conflict | 不覆盖已有同键记录 | 由来源澄清版本和范围 |
| storage_unconfirmed | 不确定 | 先查主文档和已发布事务，不重复执行命令 |
| committed_without_successor | 旧轮已提交 | 区分终轮停止与后继准备故障。只有后继准备故障才恢复缺失部分 |
| delivery_incomplete | 可能已确认保存 | 提供遗漏和同版补读，必要内容未达就报告影响 |
| cursor_expired / view_unavailable | 纯读无变化 | 重新定位可见版本，旧端明确拒绝未支持视图 |
| unavailable | 纯读无变化 | 不能透露对象存在性时统一不可取得。避免在错误字段列出内部来源 |
| takeover_uncertain | 控制状态可能已变化 | 依据操作身份查实际代次与传递，不并发开放两端 |

名称只表达分支语义，实施时优先复用已有同义诊断，不能为每个名称新增一条业务规则。新行为要同时经过工具声明、真实 MCP 传输、库调用和磁盘重启验证。仅手工调用内部 handler 无法证明真实分发可达。

[实施顺序](ENGINEERING.md#waves)　·　[联合验收](ACCEPTANCE.md#faults)
