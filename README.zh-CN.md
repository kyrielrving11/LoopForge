# LoopForge

**为编码 Agent 提供持久的轮次边界。**

LoopForge 是一个本地 TypeScript runtime 和 MCP server，用来管理跨越多次模型对话的编码工作。它为每个工作切片设定持久边界，记录已提交的内容及对应的机器观察，并根据已提交状态生成下一轮 prompt。

任务仍由编码 Agent 负责：理解目标、规划、编辑文件、运行工具，并决定继续还是恢复。LoopForge 管理工作过程中的类型化历史、观察记录、提交校验、上下文切换和经过验证的恢复。

[English](./README.md) · [安装与集成手册](./loopforge/README.md) · [核心与适配器架构审查](./ARCHITECTURE-REVIEW.zh-CN.md)

## 4.2.0 使用入口

| 使用方式 | 从哪里开始 |
| --- | --- |
| Claude Code，自动重开对话、处理接管和压缩恢复 | 先读[适配器中文说明书](https://github.com/kyrielrving11/LoopForgeAdapter/blob/main/docs/USER-GUIDE.zh-CN.md)。适配器会建立专用的 LoopForge 连接。 |
| 已能管理 MCP 的客户端 | 按[安装](#安装)连接核心，再读 [Forge 技能](loopforge/skills/forge/SKILL.md)。由客户端落实新对话边界。 |
| 将运行时嵌入自己的应用 | 查看 [TypeScript API](loopforge/README.md#typescript-api) 和[可信输入规则](loopforge/README.md#received-inputs-and-current-work-in-420)。 |

当前接口以[集成手册](loopforge/README.md)为准。验证范围见[证据与验收](loopforge/README.md#evidence-and-acceptance)。

## 基本思路

长期编码任务由多个工作切片组成，不是一段不间断的对话。对话历史可能包含未完成的修改、被拒绝的尝试、过时的声明，或后来已经放弃的改动。LoopForge 会把每个轮次的边界记录下来：

```text
根据已提交状态准备 prompt
              |
              v
Agent 完成一个连贯的工作切片
              |
              v
Agent 提交评估，或请求恢复
              |
              v
LoopForge 收集观察，并提交或拒绝本次尝试
              |
              v
根据新的已提交状态准备下一轮 prompt
```

一个 **round** 是一段有明确前后边界的工作切片，一个 **attempt** 是针对该轮提交的一次尝试。被拒绝的尝试可以修复，但不会成为轮次历史；无效提交不会产生生命周期副作用。检查点用于恢复，不代表工作进展。

## LoopForge 的不同之处

### 已提交历史是事实来源

Vault 中的类型化轮次文档和治理事件是事实来源。prompt、receipt、state file、replay、audit、explain 和 metrics 都是从这段历史派生的视图，不会另建一套进度账本。

因此，重启后可以从 LoopForge 已提交的内容继续准备下一轮，而不必依赖上一段对话中的非正式摘要。

用 `loopforge_status(view="history")` 查轮次报告，独立 MCP 客户端同时传入 `loopId`。加上 `select="timeline"` 查包含回滚的时间线（Replay）。独立 MCP 还提供 `audit` 和 `explain` 诊断视图。Replay 和 `view="explain"` 支持按 `transactionId`、`checkpointId`、`memoryId`、`commandId` 或 `filePath` 精确查询。所有条件必须同时匹配当前分支上的同一条已提交记录。Replay 先筛选再分页，回滚指令单独列出。路径查询保留 Git 观察中覆盖范围未知的情况。旧格式记录仍会单独报告。

提供 `filter` 时至少指定一个已知字段，值必须是非空白字符串。匹配保留原始空格。`checkpointId` 也可以反查保存恢复备份的已提交指令。Replay 详情用 `backupCheckpointId` 标明备份，用 `targetCheckpointId` 标明实际恢复目标。查询不会赋予备份恢复权限。命中较多时，可先分页读取 Replay，再用 `round` 获取单轮 Explain。Replay 默认返回紧凑索引，用 `detail=true` 获取完整留存报告。

两者都返回 `items`，独立 MCP 还会返回 `snapshotRef`。受控会话要固定后续原件查询的版本，请从 `view="current", select="focus"` 获取 `snapshotRef`。有 `nextCursor` 时保留原查询参数，用它作为 `cursor` 续读。遇到超长记录，按顺序拼接 `fragment.json` 至 `final=true` 后解析。若收到 `cursor_expired`，丢弃已收集的片段并重新查询。

### Agent 声明与机器观察分开

Agent 决定是否继续、完成或受阻，可选填摘要和协作者报告。Git 和配置的命令提供机器观察。`EvidencePosture` 单独保存命令状态、退出码、是否必需、入口变化、工作区差异和轮次间漂移。

只有在提交 `complete` 且必需的后置命令有未通过结果时，轮门才要求同轮重试。已暂存的 Dream 保留，本次评估及补丁不提交。应采集的结果缺失属于采集异常。`completed` 记录作者的完成声明，验收覆盖范围由实际观察说明。

验证命令应能安全地重复执行。正常采集在每个适用阶段执行一次命令，中断恢复后同一次尝试可能再次运行。命令可使用 `LOOPFORGE_VERIFICATION_KEY` 按尝试、阶段和命令配置隔离临时文件。

普通 `loopforge doctor` 不运行验证命令。显式执行 `loopforge doctor --repeat-command NAME` 会在当前工作区顺序运行指定的已启用命令两次。首次执行没有退出码时会跳过第二次。两次输出相同且 Git 未观察到变化，仍无法排除外部副作用。

如果缺少完成工作所需的信息，且宿主提供答复通道，Agent 可用 `loopforge_operator_assist` 提问。问题和实际答复都会写入 Vault。等待期间当前轮暂停，断线后仍可[恢复并答复](https://github.com/kyrielrving11/LoopForgeAdapter/blob/main/docs/USER-GUIDE.zh-CN.md#恢复待答问题)。答复仅供原轮次、原尝试使用，不授予权限，不作为机器证据，也不会自动写入 Loop Memory。

### 上下文边界由 Agent 明确声明

每个继续中的轮次都会声明下一次模型对话使用 `same_invocation` 还是 `fresh_invocation`。LoopForge 根据这个边界生成相应密度的 prompt：延续对话使用 L1，新对话使用 L2，同一上下文内的修复重试使用 L0。上下文边界是已提交的事实，不会根据 token 数量、prompt 长度、压缩事件、provider 摘要或缓存状态推断。

新会话沿用 loop 身份和工作区。普通拒收只增加尝试次数。模型提交 `continue` 并选择 `next_context="fresh_invocation"` 后，下一轮才会主动更换会话。原对话确实丢失时由宿主使用 `loopforge_resume` 并声明 `invocationLost`。每次确认压缩后，适配器发起一次私有只读请求。核心核对分支、工作版本和执行者，从与 `view="current"` 共用的索引生成恢复提示。通常仅提示当前轮次和可选查询入口。遇到撤回、重试、待复核记忆等情况时才附加相应提醒。模型可以直接继续工作，也可以按需调阅原件。

### 恢复由 Agent 发起，并经过验证

只有 Agent 可以请求恢复，并由 Agent 选择检查点。LoopForge 会记录 rollback directive，还原工作区和 Git 状态，并在发出 redo prompt 前验证完整的恢复边界。恢复失败时，操作会保持待处理状态，可以继续恢复。恢复不会伪造评估、算作进展，也不会复制废弃分支上的声明。

### Loop Memory 属于当前 loop

新增记忆可自动分配 ID，修订同一判断时沿用原 ID。`view="history", select="timeline", detail=true` 和普通 Explain 按 ID 列出记忆操作。用 `view="memory", memoryIds=["plan"], section="revisions"` 查历次正文。需要确认旧结论是否仍然成立时，应检查当前工作区。

Loop Memory 是 Agent 在当前分支上唯一持久的认知通道。没有记忆变更时可省略 `memory_patch`。在 `memory_patch` 中填写 `{"upsert":[{"text":"…"}]}` 即可新增，每条未命名记忆会独立编号。修改时使用回执或目录中的 `id`。同一补丁内需要引用时可以主动命名。新记忆默认收起，提示词只展示非零计数和读取入口。用 `loopforge_status(view="memory")` 查目录。独立客户端还需传入 `loopId`。首屏空间足够时，`readCurrentExample` 会给出第一条的读取参数。读取一条或多条当前正文时传入 `memoryIds` 数组，省略 `section`、筛选条件和目录游标。用 `section="all"` 列出全部当前正文。用 `display: [{id: "plan", expanded: true}]` 常显，`false` 收起，继续任务的评估可用 `show_next` 只交给下一轮。记忆受轮次和恢复边界约束，不会被当作指令或机器证据。

用 `search` 检索目录时，每条结果附一段命中原文。在 `memoryIds` 中传入一个 ID，配合 `versionRef` 读取该版本的详情。默认目录仍隐藏正文。

每条记忆可单独引用原件、观察或更早的记忆版本。引用出错时按 `sources` 下标修正，普通文件路径写在记忆正文里。用 `section="revisions"` 和 `memoryIds` 中的单个 ID 查历史，`section="changes"` 和 `sourceRef` 按接收顺序查同一请求内的新增消息及原件修订。详见[版本、变化与分页](loopforge/README.md#memory-controls-in-420)。

两次评估之间，`loopforge_dream` 可以改写当前持有轮次的 Loop Memory，不会新增轮次、运行命令或改变工作区。LoopForge 不读取、导入、导出或写入 `CLAUDE.md`、`AGENTS.md` 或 provider memory。

需要日后复核时可在同一补丁中加入 `revisit: [{id: "sample", op: "mark"}]`，用 `view="memory", section="revisit"` 查看。修改正文后，`earlierText` 表示标记仍指向旧版，`inheritedSources` 列出沿用自旧正文的引用。重新选择依据和重新标记是两个独立动作。`clear` 撤下标记。交接前可用 `view="current", select="draft"` 只读查看实际生效的修改与待复核项。可选的 `output_summary` 总结工作、失败尝试和未决问题。下一轮新会话收到短摘要或链接，可用 `view="current", select="handoff"` 查阅直接上轮报告。

Dream 生效后优先返回变更回执，受控会话由宿主管理句柄。需要完整提示词时显式请求 `delivery: "full"`。若无法确认其他行动信息保持一致，LoopForge 会返回完整提示词并解释原因。独立客户端只丢失句柄时使用 `loopforge_status(view="handle")`。丢失整个对话时使用 `loopforge_resume` 并声明 `invocationLost: true`。

### Handle 用来保护当前持有轮次

在受控会话中，宿主自动定位当前 Loop，写入绑定到调用获准时的工作版本，答复绑定到待答问题。保存检查点只需调用 `loopforge_checkpoint({})`。过期请求不能写入。

| 操作 | 受控会话 | 独立 MCP |
| --- | --- | --- |
| 定位工作 | `loopforge_status({})` | `loopforge_status(loopId, view="current")` |
| 找到会话或查看帮助 | 宿主选定会话，帮助用 `view="help"` | `view="all"` 和 `view="help"` 都无需 ID |
| 提交、Dream、保存检查点、发起求助 | 只填业务参数 | 原样传回最新 `submissionHandle` |
| 答复待处理的问题 | 只传 `operation="respond"` 和 `response` | 另附 `submissionHandle` 和 `requestId` |
| 暂停或停止 | 由宿主负责 | 使用当前 `sessionId` |

## 原始任务与恢复保护

首轮展示原始任务，后续工作提示保留硬约束、当前变化和任务声明入口。未被选中、也没有本轮更新的历史整条请求按数量提示，原文仍可按引用读取。明确分段的长期约束和未分类片段继续保留。普通开场省略上轮机器证据。拒收时给出原因和修复提示，完整记录可按需读取。

如果 `view="current", select="focus"` 中的补充请求带有 `supplementOf`，可用 `view="inputs", select="read", refs=[supplementOf]` 读取对应原件。执行前查看 `positions`，确认原件有没有被修改或撤回。

作者报告不能改写原始任务、验收标准、命令绑定和硬约束。阶段性判断可写入 Loop Memory。模型可以留在原轮继续工作，也可随时 Dream 或提交阶段成果。运行时不再设置轮数上限。

4.2.0 策略文件中的 `version` 必须为字符串 `"18"`。配置类型错误、命令名称重复或有效验收标准超过上限（默认 12 条）时，启动会失败并给出诊断。4.2.0 使用 Loop Store 格式 3，格式 1 和 2 的任务请继续使用对应旧版本。旧格式目录会报告 `legacy_store`，不会迁移或覆盖，请为新任务使用新的 loopId。

[独立开场与投递解释](loopforge/README.md#independent-openings-and-delivery)支持按顺序选取记忆、原文片段、初始任务摘录和已有观察。用 `view="current"` 原地补读，在独立 MCP 中用 `view="explain", section="delivery", deliveryRef` 核对具体展示依据。预览和补读均不消耗开场选择。

同一会话续轮或同轮重试时，宿主能核实上一次投递且上下文连续，LoopForge 才可能将未变的可选背景缩为带地址的 `unchanged` 提示。使用 `view="inputs", select="read"`，传入 `refs` 和 `partId` 即可查原文。硬约束、拒收原因和明确要求展示的内容仍会保留。压缩会使旧投递回执失效。压缩后保留按需查询入口，下一次工作提示按常规规则重新编译。详见[续轮投递规则](loopforge/README.md#verified-continuations)。

使用 `loopforge_status(loopId, view="current", select="focus")` 快速定位明确选定的请求和本轮更新。轻量结果可能省略仍生效的旧要求。`view="current"` 默认只给定位索引。加 `select="task"` 查任务声明与变更，加 `select="restore"` 按需读取完整工作快照。用 `view="inputs", select="initial"` 单独读取初始委托与验收。`view="inputs", select="directory"` 只列来源、适用范围与编译时的展示方式。用返回的 `initialRef` 和原文 UTF-16 范围按需读取初始任务片段。

`loopforge_status(view="help")` 列出可用主题。按需指定 `topic="memory"`、`"opening"`、`"inputs"`、`"history"` 或 `"compare"` 查看对应的参数与示例。帮助不需要会话，也不读取工作内容。

可信宿主可通过 `SessionManager.create(start, first)` 一起保存总目标和首份独立委托。`receiveInput(handle, input, "initialize")` 用于初始化空轮，已收到的同一原件可安全重试。之后可以在同一轮继续追加或修订要求。

`view="history", select="compare"` 返回观察事实 `fields` 和提供方声明的 `dimensions`。后者可用语言、读者群等领域自己的名称。缺一侧或来源不一致的标签显示为未知，双方都没提供的标签省略。比较不执行命令，也不会据此给出验收结论。

普通 MCP 指令按原样保存为转述。可信应用可调用 `SessionManager.receiveInput` 登记精确来源和局部撤回，也可通过 `focusRequestIds` 在自身来源范围内指定一组工作重点。展示顺序不改变其他委托的效力。详见[原件接收与回查](loopforge/README.md#received-inputs-and-current-work-in-420)。

可信来源可用 `parts[].shareKey` 声明可共用展示的模板，用 `parts[].scope` 区分持续要求、请求限定和参考资料。只有该来源显式提供的 `inactiveRequestIds` 能将先前标为请求限定的片段转为仅供复核。未标注的要求和分段间的原话继续保留。用 `view="inputs", select="read", refs=[localRef]` 查整份原文时，先看 `unresolved` 和 `positions`，其中可能有已撤回或仅供参考的段落。加 `partId` 可只读指定片段及其状态。模型可在 `opening.items` 选入指定片段，展开后原有范围仍然有效。

检查点区分 Git 分支、暂存内容和工作区内容。Agent 请求恢复时，LoopForge 先保存当前状态的本地副本，再提交恢复指令。可从 Explain 找到指令事务 ID，导出到仓库外的独立空目录。

```bash
loopforge recovery export --loop LOOP_ID --transaction TRANSACTION_ID --output ../recovered
```

导出目录中的 `index/` 和 `worktree/` 分别保存暂存区和工作区文件。符号链接以目标文本保存。副本可能包含敏感的未提交文件，请妥善保管。恢复中断后若检测到无法解释的新改动，Loop 会停在 stalled 状态。检查差异并妥善保存新内容后再调用 resume。

## 一次典型的工作循环

1. 适配器已提供当前工作提示时，直接接手。自行管理 MCP 生命周期时，先用 `loopforge_status(view="all")` 查找并恢复已有任务，只有新目标才新建 loop。
2. 按返回的 prompt 工作，在工作区完成一个连贯的改动。
3. 检查实际工作区和已配置命令的观察结果。
4. 提交评估，或明确请求恢复。评估必须包含 `decision`，需要更新记忆时再加 `memory_patch`。继续时选择 `continue` 并填写 `next_context`，整体完成选 `complete`，受阻选 `blocked` 并说明 `blocker`。只有继续时可以指定 `memory_patch.show_next`。
5. 查看 `submission_receipt`。必需的后置命令未通过时，留在同一轮修复。先前保存的 Dream 仍在，本次被拒绝的评估和记忆补丁没有进入历史。若未收到回包，先核对 `view="session"` 和 `view="history"`。`last_submission` 可能仍指向更早的提交。对外操作还需核对目标系统的回执。

以实时 MCP schema 为准。独立客户端可从回包元数据读取 `guidanceId`，受控会话由宿主管理。每次明确传入 `currentUserInstruction` 都会作为一条独立转述处理，仅恢复原工作时请省略。

## 安装

使用 Node.js 18 或更高版本。从存放工具的目录打开 PowerShell，将示例项目路径替换为实际存在的工作区。以下命令直接使用刚构建的核心。

```powershell
git clone https://github.com/kyrielrving11/LoopForge.git
Set-Location LoopForge/loopforge
npm ci
npm run build
$Core = (Resolve-Path ./dist/cli.js).Path
node $Core --version
Set-Location 'C:\work\my-project'
$Project = (Get-Location).Path
node $Core init --client claude --workspace $Project
node $Core doctor --json
```

**直接连接 Claude MCP** 时，在目标项目中执行一次注册。

```powershell
claude mcp add loopforge -- node "$Core" mcp --workspace "$Project"
```

使用 Codex 时，把初始化参数换成 `--client codex`，注册命令换成 `codex mcp add`。使用适配器时跳过手动注册，在启动和恢复时都传入 `--loopforge-cli "$Core"`。

`init` 保留已有策略和技能。看到 `Stale:` 时先备份自行修改的技能文件，再按需使用 `--force` 更新。旧策略需要按[当前模板](loopforge/loop_policy.json)核对，不能仅改版本号。详细路径、CLI 和存储说明见[集成手册](loopforge/README.md)。

## LoopForge 不负责什么

- 它不理解编码任务，也不代替 Agent 规划。
- 它不把声明、摘要或 Loop Memory 当作机器证据。
- 它不从对话内容或宿主记忆推断进度。
- 它不选择恢复目标，也不会自行还原工作区。
- 它不保证标记为 `completed` 的 loop 一定产生了正确结果。

## 许可证

MIT
