# 工程实施顺序、版本边界与切换

[总览](README.md)　·　[验收规格](ACCEPTANCE.md)　·　[上一轮文件级清单](../v2.1/CHANGES.md)

[B0 工程记录](B0.md)保留原版复现、修复对照、旧协议行为和本机归档位置。[B1 工程记录](B1.md)说明 4.2.0 的实际接口、版本和验证边界。下文保留立项时的分批要求。

**第三版是设计规格。** 下列批次是建议的交付顺序。接口见[调用对照](INTERFACES.md)。保持 TypeScript、Node.js 18 及以上、零运行时依赖。版本来自 [package.json](../../../loopforge/package.json)。主仓库与适配器分别提交、分别声明能力。开发和测试用隔离副本、全新 Vault 与临时工作区，禁用真实外部副作用。

<a id="first"></a>

## 1　首批可以直接安排的三项工作

### B0a　定位并修复现版目录发布故障

**范围只限现版存储和回归。** 既有[完整基线](../v2.1/REVIEW-CASES.md#publication)在 Windows 出现 metadata.json 替换 EPERM。尚未观察到历史撕裂，具体占用来源待定位。

1. 冻结 7079fd5、Node 与操作系统信息，原样跑[并发测试](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/tests/segment-concurrency.test.ts#L39)。保留连续 30 次追加、5 毫秒读取、逐次前缀和末次冷读。对照无并发读与较慢读取只用于归因。
2. 在临时构建测量[目录读取](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-store.ts#L1192)、每次读取打开次数及持续时间、[目录替换](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-store.ts#L1513)和[已有重试](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/durable-file.ts#L11)的实际失败点。分别确认发生于替换前、替换后还是响应丢失。不能预设“多等一下”就是修复。
3. 先减少重复文件占用，尽快释放读句柄。若原因另有所在，按证据修改。维持不可变段、原子发布、锁与唯一目录。禁止以删除旧目录再改名、降低测试原强度、放宽断言或重做整个工作轮掩盖故障。
4. 同批增加发布前失败、发布后丢回包、会话落后、热读与新进程冷读、孤段清理和多读者场景。验收至少覆盖原 16 次重复规模及交错对照。要求全部写者完成、每次成功读取都是一致前缀、终态连续唯一，允许原测试明示的并发不稳定读诊断。不能将有限次数的通过当作永久可靠性证明。

### B0b　冻结旧版行为和新版差异

保留[四路输入实测](../v2.1/REVIEW-CASES.md#measured)、[不同档位和历史截断](../v2.1/COMPILER-CHECKS.md#history)及[适配器原型](../ARCHIVE.md#local-loopforgeadapter-experiments-held-reopen-md)。用合成内容留存旧版输入与输出预期，覆盖未知 view、第三次强制另开、第五次 Dream、同文重现、拒收、暂停和终轮附新件。生产新代码不加载历史试验台。

### B1　独立新协议与首条贯通用例

先将[仓库当前约定](../../../AGENTS.md)中与新设计冲突的全文展示、旧字段、两项否决、会话原因和正式输入范围在下一代版本明确修订，并同步测试。现行约定继续适用于原版本。先改 [protocol.ts](../../../loopforge/src/protocol.ts)，再接解析、持有态、读写与生成物。不得在旧库悄悄放行新字段。

首条路径只要求一个隔离工作区、两个有明确来源的输入、一条疑点和一个已知观察。U17 两项要求，U18 只撤回一项。中途写一次 Dream，重启同一轮，直接从 MCP 读 current、inputs、memory 和 history。必须读回 U17 原始文本与换行、U18 的准确修改范围、M 的当时依据，且只有真实历史进入 history。无权引用、旧句柄、取消和主保存失败都要有反向测试。此时先保留可工作的完整必要投递，不以缩短提示为首个验收目标。

<a id="versions"></a>

## 2　一次显式协议切换

| 持久化或传输边界 | 4.1.8 | 下一代建议 |
|---|---|---|
| [目录与会话](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-store.ts#L122) | 2 | 会话需保存接管控制与新版持有版本，隔离至新格式。若仍共用版本常量，目录与会话同时升版 |
| [事务](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L92) | 16 | 升版。带 heldId、有序输入、评估判别联合、新补丁与必要的接管处置 |
| [规范状态](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/canonical-state.ts#L61) / [提示产物](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L1017) | 14 / 15 | 分别升版。状态含独立来源与展示选择。产物记录真实用途、规则版本、覆盖与解释所需信息 |
| [治理](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L1236) | 1 | 新版取消若增加封存引用，连同事件身份、编码、重放与终态读取升版 |
| [策略](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/policy.ts#L76) | 字符串 15 | 移除旧自评约束额度，按通道公布资源边界。配置无效报错，不与默认值静默合并 |
| 检查点、Git 观察、协助 | 依各自现有文档版本 | 未改语义的结构不盲目升版。若引用作用域变化，明确调整对应读写双方 |
| 工具、字段指南、CLI、包 | 当前 4.1.8 | 更新工具公布的输入输出、真实校验、GUIDANCE_ID、协议 JSON 和 dist。包按破坏性变更发布，实际版本号实施时确定 |

旧任务报告 legacy，保留由旧版读取，不迁移、不自动回滚文档、不回放命令。未知可选入参有受控诊断，旧版持久化数据不走这种宽松处理。版本识别先于执行。

<a id="waves"></a>

## 3　每批改动位置与退出条件

B0a 与 B0b 可独立进行。B1 在隔离版本先行，B0a 通过才扩大并发读取。B2 到 B5 都是正式核心。允许先做局部开发，未接通的能力不对外宣称可用。

| 批次 | 源码主入口与职责 | 完成条件 |
|---|---|---|
| B1　身份和原件 | [事务编码与校验](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L932)、[持有重编译](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L1806)、[会话停止](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/session.ts#L2019)、[已提交解释](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/committed-round.ts#L56)、[命令观察](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/protocol.ts#L1470) | 首条路径通过。语言相同的不同身份不丢，接收、提交、投递分别确认。版本与权限可查 |
| B2　统一读与记忆折叠 | [loop-memory](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-memory.ts#L571)、[历史筛选](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/history-query.ts#L43)、[提交前边界](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/submission-boundary.ts#L179)、[Dream](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2159)、[工具分派](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/tools.ts#L1611) | 长持有可更正，历史与当前一致。登记、转交、核对、来源版本与正文可分别更改。能逐页读完且全程无写副作用 |
| B3　R 与 E 切换 | [self-eval](../../../loopforge/src/self-eval.ts)、[轮门](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-gate.ts#L75)、[停止映射](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-coordinator.ts#L198)、[协调器](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L1210)、[终态事实](../../../loopforge/src/result-facts.ts)、[回执](../../../loopforge/src/submission-receipt.ts) | 库和 MCP 同义。非法组合零副作用，正式拒收保留暂存。三种决定、真实停因和无后继时点名失效均可重放 |
| B4　统一编译与展示 | [编译](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/loop-compiler.ts#L502)、[状态](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/canonical-state.ts#L497)、[装配](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/prompt-assembler.ts#L271)、[覆盖](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/prompt-coverage.ts#L70)、[效果回包](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/round-lifecycle.ts#L2335)、[传输](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/server.ts#L347) | 先用旧选择比较事实，再切换新默认。实际载荷、标题、正文、提示、查询、状态页的授权一致。收起与解释可用，独立开场可用脚本验证 |
| B5　真实宿主 | [边界](../../../loopforge/src/context-boundary.ts)、[同轮重编译](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-driver.ts#L350)、[恢复判断](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/mcp/recovery-decision.ts#L35)、[租约](../../../loopforge/src/lease.ts)、[适配器](https://github.com/kyrielrving11/LoopForgeAdapter/blob/d42ca8885db064f0555b2f54482fe9e342efa945/src/supervisor.ts#L294)、[真实压缩入口](https://github.com/kyrielrving11/LoopForgeAdapter/blob/d42ca8885db064f0555b2f54482fe9e342efa945/src/hosts/claude-runtime.ts#L339) | 先 L2，同轮 L0/L1 再接。证实新端收到正确版本、旧端无法执行、失联与压缩行为不同，再开放主动换端。预约需另验真实请求事件 |
| B6　整体验收 | [现有测试入口](../v2.1/CHANGES.md#action)、[验收矩阵](ACCEPTANCE.md#map)、[研究计划](EVIDENCE.md#long) | 每批失败路径、反向例、旧协议隔离和完整构建通过。核心独立运行后再对照候选，不用长期研究作为合入基础读写的前置条件 |

### 建议新增的内部职责

函数名供实现参考，优先扩展已有模块。不要平行建立第二个编译器或历史加载器。

| 函数 | 输入 → 输出 | 允许副作用 |
|---|---|---|
| resolveVisibleView | 已有历史窗口、会话、读取权限 → 当前快照或需对账 | 读现有来源 |
| planIntake | 可信入口、原件、当前接收项 → 候选接收结果与适用关系 | 无。落盘由会话协调器执行 |
| foldMemory | 有效指令序列、当前 Dream、候选评估 → 条目、关系与展示选择 | 无。增量缓存可丢弃 |
| resolveReferences | 同版窗口、查询与权限 → 可见材料、来源和覆盖 | 只读。不得借索引访问其他分支 |
| planContext / renderContext | 规范状态、事件、用途、能力 → 选择计划、产物或缺口 | 无。禁止改变接管和核对位置 |
| explainDelivery | 当次产物、当前权限、可核实传输记录 → 原因或未知 | 只读，不补造旧投递 |
| prepareTakeover / confirmTakeover | 宿主实例、操作身份、预期版本、实际确认 → 控制阶段变化 | 经队列与租约更新。只改控制与所需持有绑定，不写评估 |

<a id="retire"></a>

## 4　只清理 4.1.8 遗留规则

| 退出或替换 | 保留与同时核查 |
|---|---|
| 主自评的双字段决定和无效组合否决 | C 方案及唯一必需命令冲突检查。同步库调用、MCP、回执、指标、恢复和终态，保留 worker_results 内部局部报告 |
| 自评修改目标、增撤约束及 criterion claims | 用户验收、已有合法计划约束、标准与命令绑定保持。清理旧 policy、criterion-status、history-query 的旧声明筛选、[旧提交冲突检查](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/round-transaction.ts#L1256)和统计空位 |
| Dream 四次、固定展开总量、每轮全发 | 实际通道与存储边界。同步编译、解析、历史解码、生成说明、命令行与测试。默认收起需有可用读取入口 |
| 普通第 3 次拒收强制换端 | 主动选择、真实失联、恢复重做、修正提示与协助选项。不能把清理固定重开误作清除拒收原因 |
| 默认十轮大回包、无界详情和硬截历史正文 | 保留 [Replay](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/replay.ts#L194)、[Explain](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/explain.ts#L245)、Audit、session、handle 和新认知回查。按需可读完整合法留存内容 |
| 常规依赖状态文件、重复教程和旧委托全文重发 | 状态文件可选、独立开场、主动重读、必要原话与完整有效限制。保留额外重播的候选对照 |

[46 个问题的历史选择](../v2.1/CHOICES.md)与[候选维度](EVIDENCE.md#options)保留。删除遗留实现不删除原始实验、测试意义、旧格式阅读能力或已认可的新架构。

<a id="release"></a>

## 5　交付、回滚与验证记录

- 每批先有失败用例。扩展 [protocol](../../../loopforge/src/tests/protocol.test.ts)、[schema-sync](../../../loopforge/src/tests/schema-sync.test.ts)、[legacy-history](../../../loopforge/src/tests/legacy-history.test.ts) 和 [history-differential](../../../loopforge/src/tests/history-differential.test.ts)。新增独立参考折叠，不修改旧版参考含义。核实 [generate-schema](https://github.com/kyrielrving11/LoopForge/blob/7079fd53240c012c2d5eb801ecf072bcf6a5d6a1/loopforge/src/generate-schema.ts#L623) 实际支持新判别联合。生成器不能准确表达时先修生成器和对照，不手改输出绕过。
- 依[仓库规范](../../../AGENTS.md)从隔离的 loopforge/ 运行下列检查。每步核实返回码，任一步失败都不能记录为已通过。存在本地未提交内容时仅以 `--ignore-scripts` 清点，完整 prepack 在干净镜像执行。适配器另按[其构建与测试入口](../ARCHIVE.md#local-loopforgeadapter-experiments-held-reopen-md)复测。真实宿主试验单列。
- 一并核查 [生成协议](../../../loopforge-protocol.json)、工具公布与实际分派、[字段说明](../../../loopforge/src/submission-guidance.ts)、[恢复说明](../../../loopforge/skills/forge/references/recovery-and-views.md)、CLI、包 README 与中英文仓库说明。一份提交的决定、停因、来源在所有界面一致。

```powershell
npm run check
npm run build
npm test
npm pack --dry-run --json
npm run verify:artifacts
git diff --check
```

**撤回策略。** 各候选可单独关闭。宿主能力验证失败时收回相应能力声明，保留可独立使用的路径。新任务使用隔离 Vault，旧任务继续原版本。新版已写入时保留原目录与受影响操作身份，由匹配版本对账，不用旧程序直接打开新存储。若存在权限外泄、重复执行、已确认原件丢失、旧端可写、跨分支串读或必要禁令被静默略过，暂停受影响能力的发布，保留记录定位。禁止借故障恢复重新执行已产生效果的动作。

**本版仍需在实施中测定的量。** 存储争用根因、请求与响应硬上限、安全的累积持有体量、宿主跨重启可证明的交接范围。没有证据时保持未知。这些量不改变核心能力归属。
