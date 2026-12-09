# E 线：Codex 项目发现、请求用量和 Ultrafast 核验

关联子 Issue [#38](https://github.com/0verme/aiusage/issues/38)、总控 [#31](https://github.com/0verme/aiusage/issues/31)。基线 `origin/main 54d6b34`、`upstream/main 35ff1a7`。对照 [0ed2e73](https://github.com/imetn/aiusage/commit/0ed2e73)、[bde33de](https://github.com/imetn/aiusage/commit/bde33de)、[fe42d53](https://github.com/imetn/aiusage/commit/fe42d53)，承接 [PR #36](https://github.com/0verme/aiusage/pull/36) 和 [C 线第 6 节](pricing-upstream-c-review.md#6-依赖与兼容性)。未合并上游提交。

## 发现和解析依据

- 项目发现与用量扫描复用 `collectCodexSessionFiles` 和 zstd 流，支持 `CODEX_HOME` / `CODEX_CONFIG_DIR`、活动和归档目录及 `.jsonl` / `.jsonl.zst`。项目发现优先可用的 `session_meta.payload.cwd`，缺失时回退到前缀内其它可读的 `payload.cwd`，跳过坏行；按 session ID（无则文件名）优先活动目录。命中元数据即关流，未命中最多读取解压后的 1 MiB 前缀（不含底层有限预读），不会为发现解完整个大文件。纯项目发现为 best effort；用量扫描仍会在损坏或不支持的压缩档上失败，防止发送不完整快照。
- [T3 CodexAdapter](https://github.com/pingdotgg/t3code/blob/bb3d32f7cd7f8e1251c07dc931a5baec6de9bd9c/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts) 调用 Codex app-server `thread/settings/update`。[Codex 协议](https://github.com/openai/codex/blob/d1174f1a92c325c1cba25e5b56af8a975224dbed/codex-rs/protocol/src/protocol.rs#L2551-L2671) 的 `event_msg/thread_settings_applied.thread_settings.service_tier` 是线程设置快照；设定从该事件往后生效，缺少值表示不再继承此前设置。更具体的请求字段优先，不从当前 `config.toml` 反推，也不用最后的档位覆盖历史。设置表示当时选择的档位，不是厂商回执。
- 协议中顶层 `token_usage_record.payload.usage` 是单次响应增量；`turn_token_usage` / `thread_token_usage` 是另一套累计量（[写入实现](https://github.com/openai/codex/blob/d1174f1a92c325c1cba25e5b56af8a975224dbed/codex-rs/core/src/state/session.rs#L262-L302)），不能当单次用量，也不替代旧 `token_count` 的累计基线。[Codex 请求完成路径](https://github.com/openai/codex/blob/d1174f1a92c325c1cba25e5b56af8a975224dbed/codex-rs/core/src/session/turn.rs#L3970-L4006) 先持久化新记录再更新旧统计。按逻辑 `thread_id` + `response_id` 去重（重试时 `session_id` 可变），排除其它线程复制进来的请求。无响应 ID 的兼容路径只能按线程、turn、时间戳和完整 token 向量去重，不假装能识别时间被改写的重复。
- 旧 `last_token_usage` 与已观察的新记录全部 token 分桶匹配时不再计；最新 ledger 请求完整解释累计增量时，即使 `last` 滞后也不重计。只有 `total_token_usage` 时，先对旧累计量求差，再扣除可匹配的相邻 ledger 增量，保留旧事件独有的用量。重复旧快照不消费待匹配证据。支持的是生产者顺序和同一逻辑会话的重复副本；反序手工拼接的日志、丢失身份或互相冲突的部分副本无法普遍精确消歧。

## 计价和上线边界

2026-12-09 UTC 重核 [Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra)、[Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol) 和 [API 发布记录](https://developers.openai.com/api/docs/changelog#nov-17)：只采纳两个有证据的 SKU，历史下限为 **2026-11-17 发布日**（日期粒度，不补造发布时刻），同上下文档 Standard 的 **3×**，从 **2027-03-01 00:00 PST = 08:00 UTC** 起 **6×**。先择短/长上下文档，再将倍率应用到输入、缓存读写和输出。原有标准价及 C 线其它历史节点不变。共享目录保留来源、核验日期和带时区的费率切换时刻。

请求时间缺失/没有时区、档位无法识别或 SKU 无已核验的对应档位时，不把它当当前价或免费；仍保留 token、`rawModel`、计价 key 和 `costEvidence`。仅缺少档位记录时保留 Fork 的 Standard 参考估算（`assumed_standard`）。输出维持 `outputTokensIncludesReasoning: false` 及原含推理的 `sourceOutputTokens`，输出和推理只各计一次。所有金额为 `catalog_estimate`，**不是订阅实付或 Token 扣费**。

同版本 CLI 报告使用逐请求结算后汇总的估算值。仅有设备日期时，只有所有可能的设备时区都处在切换的同一侧才估算；`2027-02-28` / `2027-03-01` 的按日回退标为不可用。现有 Worker ingest 会先检查按日价能否计算，因此**即使 CLI 持有正确的同版本金额，这两天的 Worker 日聚合也可能不可用**。本线不改变该权威契约；如需服务端显示这两天的费用，应另行审核可接受的逐请求证据，不能猜价。没有执行生产重算、同步、发布或部署。

## 本机只读对账（匿名汇总）

在 `Asia/Shanghai` 时区用同一份本机 Codex 私有副本对比两棵 worktree：**2026-12-04 至 12-10**（12-10 截至约 00:13）。507 个会话文件中 56 个为 zstd；项目发现数量是全会话目录、不是 7 日活跃项目数。本机已有压缩会话存于 `sessions`，另取一份真实历史压缩文件原样放进**临时** `archived_sessions` 验证归档路径（2026-11-09 至 11-10）。通过 `scanCodexDates`、`calculateBreakdownCost` 和 `discoverProjects` 分别核对；无 `sync`、无 API 请求，不提交日志、路径或设备身份。

| 指标 | 近 7 日：改前 → 改后（差值） | 历史压缩样本：改前 → 改后 |
| --- | ---: | ---: |
| 计数请求 | 11,551 → 11,564（+13） | 2 → 2 |
| 非缓存输入 | 32,282,194 → 32,722,804（+440,610） | 20,745 → 20,745 |
| 缓存读 | 1,758,905,344 → 1,762,673,792（+3,768,448） | 25,600 → 25,600 |
| 缓存写 | 0 → 0 | 0 → 0 |
| 非推理输出 | 3,786,176 → 3,828,408（+42,232） | 34 → 34 |
| 推理输出 | 1,483,904 → 1,483,904（0） | 29 → 29 |
| 原始总输出（已含推理） | 5,270,080 → 5,312,312（+42,232） | 63 → 63 |
| 总 Token（无重复分桶） | 1,796,457,618 → 1,800,708,908（+4,251,290） | 46,408 → 46,408 |
| 参考费用 USD | 537.5076 → 612.7295（+75.2219） | 0.0023 → 0.0023 |
| 缺价 breakdown | 0 → 0 | 0 → 0 |
| Codex 项目发现 | 0 → 52（+52） | 0 → 1 |

用独立只读遍历对近 7 日原始 `usage` 按 `(thread_id, response_id)` 计出 **11,564 条、总输入 1,795,396,596、缓存读 1,762,673,792、输出 5,312,312、推理 1,483,904**，与新扫描器逐项完全一致。全目录中 31,728 条真实请求记录与随后的旧快照可配对：31,670 末次用量逐桶相同，其余 58 对是累计量未变化的旧快照。基线项目发现为零并非无项目：451 个未压缩会话的首条元数据都超过旧 4 KiB 上限。对新 token 数保留旧按日平均上下文计价则为 **540.5293 USD**（+3.0217）；其余 **72.2002 USD** 差额来自恢复单请求上下文阶梯/舍入口径，不是 Ultrafast，也不是新增收费。

本机有真实 Codex 请求 ledger 和设置快照，没有确认由 T3 客户端产生的样本，也没有找到 Ultrafast。测试用例据上述生产者协议及 OpenAI 价表验证 T3 同形数据、会话重试、新旧混合、同 turn 切档、未知费用、Pacific 毫秒边界和 reasoning 去重；边界测试另在 `America/Los_Angeles` 跑通。Pi、其它 scanner 及 Worker ingest 未修改，均跑原有回归测试。
