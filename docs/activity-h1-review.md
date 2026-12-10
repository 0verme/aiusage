# H1：Claude 交互统计口径与 H2 交接

关联 [#45](https://github.com/0verme/aiusage/issues/45) / [#31](https://github.com/0verme/aiusage/issues/31)。基线 `48ec738703782370e2f9e1489fc72a06c34fb68c`；上游 `main` 为 `35ff1a78760005c7ab2272a01160c18558496cef`。参考 [6c59982](https://github.com/imetn/aiusage/commit/6c59982) 的 Claude 来源字段、排队附件和注入包装；[1abc494](https://github.com/imetn/aiusage/commit/1abc494) 只涉及聚合/趋势 UI，不移植。无版本、配置、API 或 schema 变更。

## 现有指标与数据源

| 指标 | 基线定义 / 源码 |
| --- | --- |
| Claude 用户消息 | `activity.ts` 读配置/默认及 D 线加入的额外 profile、Cowork 的项目 JSONL。旧版认可非空 `user/user` 文本（去掉 `isMeta` 与工具回传），未识别部分注入、恢复、摘要、sidechain 种子。UUID 原来在整个 Claude 来源下去重，缺 UUID 时按会话、时间与归一化正文去重。 |
| Codex 用户消息和工具 | `activity.ts` 读取当前及归档的普通 JSONL：`event_msg/user_message` 和 `response_item/message role=user` 皆可计数，以会话、时间、归一化正文合并一致的双写；这个数并非经过真人人工审定。函数调用、Agent、生命周期是结构化事件，命令读取 `SKILL.md` 是代理信号。压缩归档目前是**用量**扫描能力，不在 H1 更改活动端收录范围。 |
| Pi 用户消息和工具 | Pi/OMP 会话 JSONL，用户文本、显式 `/skill:`、assistant 结构化 `toolCall`；`subagent` 单列，工具参数出现 `SKILL.md` 为代理信号。保留原有 provider、去重与 mtime 行为。 |
| 对话／会话 | CLI `activity` 的 `sessionsScanned` 是分来源扫描到的会话 ID（Codex/Pi 会话头还可能在日期过滤前纳入），不等于有人工输入的会话。Dashboard 概览卡片用 `SUM(daily_breakdown.session_count)`，无会话数时回退 `event_count`，不是全局唯一对话数，也不是人工回合数。对账另用「至少有一个被当前版本计入的用户回合的唯一会话」，不改线上定义。 |
| 输入字数、活跃时间 | 基线与 H1 都没有产品化输入字数字段或连续活跃时长。Dashboard 活跃天数是用量 `usage_date` 的去重天数；CLI 活动报告 `daysWithData` 按 exact/proxy 工具事件，不用消息间隔推算时长。 |
| Dashboard 交互模块 | CLI 主动同步按日本地 `ActivityItem` 聚合并应用现有隐私设置；Worker `overview.ts` 从 `daily_activity_breakdown` 读 `user_message`、工具 exact/proxy 等事件，Dashboard 保留交互模块及 embed 计数。字数和诊断计数仅此次离线对账，不进入 payload；本 PR 不触发重传或历史重算。 |
| Work Memory | `memory-sessions.ts` 独立提取上下文、工具等；Claude 仍只发现原默认/配置根（或显式指定根），不跟随 activity 扩大来源，也不使用 H1 的消息过滤。回归 fixture 验证 H1 丢弃的摘要/提醒仍按原规则进入 Work Memory。 |

## Claude 过滤和身份边界

- 真正的 `user/user` 回合、带文本或用户随附的图片/文档，可计入；`queued_command` 仅接受明确 `origin.kind=human`，以 `source_uuid` 关联实际发出的回合。SDK 是传输渠道，单凭 `promptSource=sdk` 不判断为机器；未知来源不作为排除证据。
- 结构化 `tool_result`、非空工具来源 ID 或实际 `toolUseResult`（不是 `null`、`false` 之类的空哨兵）优先标记机器回传，即使带文本或人类传输来源。过滤明示机器 provenance、系统来源与旧 `isMeta` 注入；配对的已知注入包装（提醒、任务通知、定时任务、局部命令输出等）不算人写的文本，混有人工内容时保留剩余人工文本。普通 XML、未闭合标记及普通 `Caveat:` 不是机器证据。
- `isSidechain` 需结合 agent ID 或子代理目录；`isCompactSummary` / `isVisibleInTranscriptOnly` 结合已知续谈模板，隐藏且同时标注 sidechain/summary 的旧记录在没有明确人类来源时按上下文处理。单独的 sidechain/compact/hidden 标记不排除普通人工文本。没有可验证证据的旧版本自动消息宁保留，不猜测来源。
- 按 `(本地使用日, 显式 sessionId, uuid/source_uuid)` 合并副本，普通回合优先于排队附件，无 sidechain 标记的主文件优先，平手按稳定发现顺序。无会话 ID 时 UUID 限本文件；无 UUID 时每条记录独立，哪怕同会话同时间同文字也不猜测。不同会话或日期不合并。复用 [D 线 #41](https://github.com/0verme/aiusage/pull/41) 的路径发现与 `realpath` 去重，读项目树内常规 JSONL（含旧 mtime 归档，不跟随内部符号链接）。D 线的用量去重、请求身份与独立重试分组未改。

## 近七日只读对账

2026-12-03～12-09（UTC+8，最近七个完整本地自然日）。通过临时探针对同一日期窗口调用活动与用量扫描入口；不调用 `sync`/ingest，不输出提示词、项目、路径、会话标识，不写源日志。用户输入字数仅离线统计实际接受的回合文本去空白后的 Unicode 码点；旧版会把计入的机器文本一并算进去，新版 Claude 去掉已识别包装，无文本附件计 0；没有剥离用户自己粘贴的文本。Codex/Pi 按既有采集口径，不代表人工标注真值。机器过滤数为经 fixture 标注的机器**记录**中被分类器拒绝的数量，不包含镜像去重；Codex/Pi 未做机器标注或新增过滤。

| 数据源 | 用户消息（前→后） | 有用户消息的对话 | 输入字数 | 过滤机器记录 | 用量 Token / 费用 / 事件（前后相同） |
| --- | ---: | ---: | ---: | ---: | --- |
| Claude 本机 | 0→0 | 0→0 | 0→0 | 无数据 | 无数据；**真实验证缺失** |
| Claude fixture | 10→8 | 4→2 | 338→42 | 3→9 | 1,367 / $0.005100 / 4 |
| Codex 本机 | 637→637 | 294→294 | 646,990→646,990 | 未审定；未改口径 | 1,874,332,848 / $645.962000 / 12,079 |
| Pi 本机 | 58→58 | 37→37 | 75,005→75,005 | 未审定；未改口径 | 269,605,965 / $149.648700 / 2,244 |

- Claude fixture 基于上游 `6c59982` 的 `queued_command`、摘要、定时任务及现有 D 线常见多文件结构：两根目录、三份文件，含旧 mtime 归档、sidechain、镜像、合法重复输入及独立会话 ID 冲突。旧版已过滤 3 个工具或 meta 回传；新版额外过滤 6 条（注入、摘要、隐藏恢复、定时任务、任务通知、sidechain），并恢复同时间的独立输入、独立会话、仅排队和无文本附件回合。原生 `sessionsScanned` 为 5→5；用量事件和会话分组仍各 4，1,100 输入 + 117 输出 + 150 缓存读。
- Token 总数按现有本地报告分项口径，费用按相同内置目录和各日计价规则估算，不是发票。Claude fixture、Codex、Pi 的前后逐日用量明细完全相同（含原费用证据）。Pi 的结构化工具事件 3,269→3,269，proxy 23→23，活动明细完全一致。Codex exact 为 12,568→12,568，proxy 为 0；默认并行下同排序键的输出顺序可变，排序去除顺序差异后 259 条聚合项、按日与总计逐项相同；固定串行处理顺序也得到相同结果。H2 应继续验证跨文件去重归属与并发/串行口径。
- 本机默认/配置/已知 profile/Cowork 均未发现 Claude 项目根或会话文件。V 线需在有数据的设备补齐真实 Claude 正反例，并核对 Dashboard 同步后的表现。

## H2：读取、重复解析与缓存边界

同一次上述探针运行，文件数为会话读取调用/打开尝试，解析耗时为累计 `JSON.parse` 仪表值（毫秒），阶段耗时另含发现、读取、解压和聚合。两个阶段依次走，不是生产并行 sync 的延迟。不是冷/热缓存对比；活动日志仍可能追加窗口外的数据。Claude fixture 两路使用不同目录入口，3 个物理文件均相同。

| 样本 / 阶段 | 打开次数前→后 | JSON 解析次数前→后 | 解析 ms 前→后 | 阶段 ms 前→后 |
| --- | ---: | ---: | ---: | ---: |
| Claude fixture 活动 | 3→3 | 24→24 | <1→<1 | 2→2 |
| Claude fixture 用量 | 3→3 | 24→24 | <1→<1 | 2→1 |
| Codex 活动 | 488→488 | 209,742→209,762 | 708→704 | 1,914→1,889 |
| Codex 用量 | 544→544 | 255,194→255,214 | 859→854 | 2,224→2,187 |
| Pi 活动 | 71→71 | 9,309→9,309 | 51→45 | 166→148 |
| Pi 用量 | 71→71 | 9,309→9,309 | 52→45 | 146→137 |

- `cli.ts` 同步并行调用用量、`buildActivityReport`、可选 Work Memory。同一匹配文件通常被打开两次、启用 Memory 时可再打开一次（不同范围、mtime 和 fallback 时钟，Memory 未计入上表）。Codex `activity.ts:processCodexFile` 与 `scanners/codex.ts:processCodexFile/readCodexSessionLines` 重叠 **488** 个文件；用量侧还可读活动端未收录的归档，项目发现另有前缀读。应先共用发现/行读取与解析，保留请求级计价、旧事件语义及活动端既有限制；新增覆盖需单列差异。Pi 两阶段重叠 **71** 个，分别流式和 `readFile`；Claude 的 `processClaudeFile` 和 `scanners/claude.ts:processJsonlFile` 只共用发现，计费身份与交互身份分别保留。
- Antigravity 没有此活动端；`discoverAntigravityDbDates` 和 `scanAntigravityDates` 都会调用 `readData`，同一路径的全历史报告阶段可重复读 DB/解码 protobuf 和读 legacy metadata。每次发现或用量扫每个 `.db` 一次逻辑读取，不等同 SQL 语句数；其 SQLite/解码时间未纳入 H1 的 JSONL 探针，H2 需单独量化（区分主库/WAL 与 SQLite 实现）。保持 F 线只读与 fail-closed。
- 缓存键/版本至少覆盖发现规则与来源（realpath、归档/压缩、配置根）、文件身份/size/mtime 及同尺寸替换、Antigravity 主库 + WAL 状态、解析器/事件格式（含 Codex T3 与可用解压能力）、日期窗口/本地时区、计价目录与 evidence 版本、影响输出的 provider/别名/隐私配置。优先缓存不依赖用户配置的中间数值；聚合缓存则必须失效或重新投影。H1 活动分类与身份/代表记录排序单独版本化，不和 Claude Token 版本绑定。
- 持久化只保留必要的聚合与不含正文的身份/归属元数据（不能把现有 Codex/Pi 的正文去重 key 原样缓存）。跨文件合并应在收集各文件贡献后发生，以处理复制、追加、删除、移动、归档、并发和失效；失败、部分解析和未知完整性不能冒充有效空结果。缓存需原子写，损坏/版本不符回退，并测冷/热输出等价。H1 不实现 `scan-cache.json.gz`，不改 mtime 预过滤，不启用 SQLite `immutable`。
