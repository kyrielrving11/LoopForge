# 第三版架构与工程质量审查

2026-12-24 · LoopForge 4.2.0 · [架构基准](README.md) · [46 项决策及交叉条件](ACCEPTANCE.md#map) · [B6 联合验收](B6.md) · [适配器](https://github.com/kyrielrving11/LoopForgeAdapter/blob/625c0a501bd66b74ec17a4acfc3147349eacd784/docs/ARCHITECTURE.md)

## 审查结论

基线为核心 `77c5e50` 和适配器 `8f2959c`。本批配套适配器为 `625c0a5`。维持工作轮、自评、持有事务、实际会话、业务回执各自独立。接管、预约和记忆只能引用可核实的当前请求。把不确定的提交结果直接当作完成，会使模型失去查清结果的机会。

本次以第三版为索引，对照 B0 至 B6 的实现范围，按输入、持有、提交、接管、读取和恢复路径检查。下面列出实际检查和可复验的例子。历史研究中的候选、外部系统能力和模型行为仍按各自的证据评估。

| 范围 | 核对结果及入口 |
|---|---|
| 工作轮 R1–R6 | 保留自由留轮、显式提交、独立选择下一上下文。核对[工作轮指引](../../../loopforge/src/round-guidance.ts)、[提交回执](../../../loopforge/src/submission-receipt.ts)、[宿主路由](https://github.com/kyrielrving11/LoopForgeAdapter/blob/625c0a501bd66b74ec17a4acfc3147349eacd784/src/supervisor.ts)。修复空回包导致会话提前退出。 |
| 自评与交接 E1–E6 | [结构校验](../../../loopforge/src/self-eval.ts)与[验收门](../../../loopforge/src/round-gate.ts)分开处理。报告、命令观察、实际交付分开保留。改进长报告和工作者报告的完整读取。 |
| 记忆 M1–M12 | [记忆折叠](../../../loopforge/src/memory-fold.ts)、[来源位置](../../../loopforge/src/memory-sources.ts)和[版本点读](../../../loopforge/src/memory-query.ts)保留暂存、作者修订、收起、精确提醒和核对位置。回退前的有效片段不能支持新请求预约。外部引用失效与授权变化仍依赖对应来源。 |
| 重开 C1–C5 | [私有宿主通道](../../../loopforge/src/mcp/server.ts)与[接管](https://github.com/kyrielrving11/LoopForgeAdapter/blob/625c0a501bd66b74ec17a4acfc3147349eacd784/src/mcp/handoff.ts)校验执行身份。预约从真实持有位置取得请求身份，重复投递不触发重开。压缩按版本读回当前工作。 |
| 再注入 P1–P6 | [编译](../../../loopforge/src/loop-compiler.ts)、[展示计划](../../../loopforge/src/context-delivery.ts)和[压缩恢复](https://github.com/kyrielrving11/LoopForgeAdapter/blob/625c0a501bd66b74ec17a4acfc3147349eacd784/src/mcp/restore.ts)共用核心来源。修复分项之外的正文丢失和连续到件时空回包覆盖新提示。 |
| 原始委托 U1–U5 | [来源解析](../../../loopforge/src/round-sources.ts)按身份、关系和原文位置处理。新测试覆盖未标号限制、定点撤回、冷恢复和调用方复用入参。 |
| 取证与行动 A1–A6 | [原始观察](../../../loopforge/src/evidence-provider.ts)、[查阅视图](../../../loopforge/src/source-views.ts)和[本地接收端](https://github.com/kyrielrving11/LoopForgeAdapter/blob/625c0a501bd66b74ec17a4acfc3147349eacd784/test/e2e/cross-module.test.ts)分层核查。同文新单、回包丢失、撤权、效果先后顺序由独立回执对照。 |
| 统一编译和查阅 | [历史分页](../../../loopforge/src/history-page.ts)与其他读取入口共享[字节上限和游标](../../../loopforge/src/read-page.ts)。[工具契约](../../../loopforge/src/mcp/tools.ts)、使用文档、测试和测量脚本同步更新。 |

## 可复现的差异

| 反例 | 修正后断言 |
|---|---|
| 只对原文的两个片段命名，限制位于两片段之间或首尾 | [分项回归](../../../loopforge/src/tests/b1-inputs.test.ts)保留未标号的非空白片段和原始 UTF-16 范围。撤回其中一项只影响目标，冷启动仍有其余限制。原件始终可按引用读取。 |
| 最后一个分项已撤回，或新来件的目标关系无法解析 | [请求范围](../../../loopforge/src/tests/b5-host.test.ts)由当前记忆使用的同一份可见来源推导。适配器只持有预约和真实答复顺序，不缓存一个长期有效的当前请求。旧句柄不能预约。 |
| 一个批次先收修订，最后收到重复原件 | [跨模块测试](https://github.com/kyrielrving11/LoopForgeAdapter/blob/625c0a501bd66b74ec17a4acfc3147349eacd784/test/e2e/cross-module.test.ts)要求最后一次返回本次的接收凭据和整批待交付的最新提示。单独重送仅确认存储。 |
| 提交返回空数组、普通对象、冲突的运行状态或多余的提示块 | [协议分类](https://github.com/kyrielrving11/LoopForgeAdapter/blob/625c0a501bd66b74ec17a4acfc3147349eacd784/test/loopforge-result.test.ts)只按明确停因或非运行状态结束本次调用。无法确认的提交向调用者报告 `outcome_unknown`，保持会话并先查状态，不自动重试。 |
| 回看 55 轮，随后改查询或新增提交 | [分页测试](../../../loopforge/src/tests/history-query.test.ts)覆盖所有位置。旧游标和改换查询的游标均失效。 |
| 报告含反斜线、非 BMP 字符和换行，超过旧字符上限 | 用 3,200 字节的结果上限对 Replay 详情和 Explain 分片逐段检查，每页核算 MCP 回包开销，重组后与原报告逐字相等。命令在采集时已经丢失的输出无法补回。 |

## 需要调用方同步修改的接口

- MCP 的 `loopforge_replay` 与 `loopforge_status(view="explain")` 统一读取 `items`，按 `kind` 识别记录。Replay 默认给出紧凑位置，需要报告和观察时设置 `detail=true`。显式起止轮次只选择范围，不限制一次查询可以跨过多少轮。
- 保持查询参数，按 `nextCursor` 续读。超长项先拼接 `fragment.json` 再解析。没有后续游标时仍需检查 `gaps`。记忆正文通过 `view="memory"` 和 `section="revisions"` 获取。
- 适配器可信入口用顶层 `incoming` 对账，只有 `in_place` 返回给已有执行端的 `work`。预约通过私有的 `request_scope` 查询。核心和适配器应成对更新，不提供旧格式转换。

## 验证与剩余风险

| 检查 | 本次结果 |
|---|---|
| 核心 | Node.js 24.16.0，隔离副本运行 283 个测试套件，1,294 项通过，零失败、零取消、零跳过。 |
| 适配器 | 常规、生命周期和组合测试 151 项通过，原生 Claude Code 2.1.353 测试另有 14 项通过。全部零失败、零取消、零跳过。Windows PTY 退出时仍出现 `AttachConsole failed` 诊断。 |
| 构建与质量 | 两仓库通过类型检查、构建与打包预检。核心重新生成 94 项协议定义并核对发布产物。两边启用未使用声明、参数及 switch 贯穿检查，核心同时启用全路径返回检查。 |

核心验证在独立副本中完成。执行 `npm run check`、`npm run build`、`node --test --test-concurrency=3 dist/tests/*.test.js`、`npm pack --dry-run --json` 和 `npm run verify:artifacts`。适配器在独立副本以本批 CLI 运行，原生组按 [B6 复验记录](B6.md)串行运行。

合成的 1,000 轮同条件查询中，完整翻完紧凑 Replay 使用 7 页、240,629 字节，完整 Explain 使用 67 页、3,138,224 字节。按 MCP 正文 UTF-8 统计，数值是全部页面的总和。使用 `npm run measure:history` 可复验。翻页仍需重新读取和投影历史，大规模任务的延迟有待单独测量。

本次以 Windows 及本地可控响应验证宿主。没有使用云服务器、在线模型或真实第三方投递。本次结果支持接口与时序判断。长程工作中的主动点读率、压缩后自主续做、发现反证与纠正行为仍需真实任务对照。Linux 和 macOS 的原生宿主路径尚未在本批复验。
