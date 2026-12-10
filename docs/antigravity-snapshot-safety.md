# F 线：Antigravity 扫描与安全入库

关联 [子任务 #40](https://github.com/0verme/aiusage/issues/40)、[总控 #31](https://github.com/0verme/aiusage/issues/31)。基线 `origin/main=54d6b34`，`upstream/main=35ff1a7`。承接 [B 线 #37](https://github.com/0verme/aiusage/pull/37) 的同配置进程锁，不把文件锁当作网络顺序或 D1 的互斥。参考上游 `9855443`、`018fc12`、`35ff1a7` 的字段、身份合并与时间优先级；不移植缓存、定价或按产品扫旧行的 SQL。

## 复现与扫描边界

- 基线 37 项 scanner 测试全绿，其中“坏库 + 好库仍返回好库”就是部分读取被认作成功的复现。`sqliteHasTable` 还把锁、权限和读取错误当作缺表。`sync` 的空日保护拦不住另一个工具有数据的非空日。
- 在隔离 D1 回放基线 Worker：先传一条 Antigravity，再上传只有另一产品的完整日；前一条从 1 变 0。旧唯一键只有设备、日期、provider、产品、渠道、模型、项目，没有来源。CLI 的 CSV/Admin API 也会产生 `channel=cli`；`project=unknown`、脱敏名或别名都不是所有权。
- SQLite 表发现、gen、step、trajectory 在正常只读事务中读取；旧 Node 的 `sqlite3 -readonly` 使用 hex BLOB 并复核事务内表名。不读 step body，不解码或传出上下文正文。未知 schema、坏库、单条 wire 损坏、锁、权限、WAL 打开失败或明显不合法的头/帧长度均中止整个扫描，不能用健康子集继续上传。
- 可选默认根不存在不是故障，但也不是“历史为零”的证据；显式配置根不可达、已枚举 DB 消失则失败。只识别支持的 conversation 表及有时间的 legacy metadata。仅不透明文件/没有来源 → 无声明；成功读完支持的源且无该日用量 → 可声明空覆盖。B 线仍不上传**全工具都没有 token 明细**的日；有其他产品的日可携带空的 Antigravity 声明。
- DB 解码与身份合并拆到 `antigravity-db.ts`，沿用 Fork 的 wire 检查、模型 ID 表、workspace URI、session 时间/mtime 兜底。先合并、后按日期过滤。response/provider ID 是强身份；缺 ID 用 session、载体、行号和重试槽。有本次调用时钟的匿名载体可用内容指纹识别改名镜像。messageId 不是计费 ID。token 较丰富的副本、具体模型和调用时钟分别选择，不让同索引借来的时间压过本次调用的完成时间。

## v2 的完整性契约

`POST /api/v2/ingest/daily` 复用原有鉴权和聚合；不是升级原 v1 URL 的可忽略布尔字段。对每个日的 Antigravity 声明，须同时满足：

1. site/device 来自已验证的设备 token；绑定 `usageDate`、固定产品 `antigravity`、本地 `cli/ide` 来源，项目为**隐私处理之后**的存储维度。范围从有证据的项目推导，不接受客户端任意 DELETE 列表。
2. `antigravitySnapshot={version:1,writer,revision,sources}`。本地在 B 锁内、扫描前原子预留持久化序号；可有跳号，不取接收时间/`generatedAt` 排序。`sources` 是读到的 DB 和 legacy metadata 源标识的 SHA-256 清单，不含原路径。新清单不能少掉该设备/日期上次声明的源（即使镜像暂时还能提供相同事件）。**此规则宁可过严**：删除不相关归档、搬家也可能阻止该日替换。
3. 每行带 `antigravityEvents`：每个计费身份的 SHA-256 和五个互斥 token 桶；legacy activity 身份表示零 token 的 session 事件。不发原始 ID、行 BLOB 或提示词。Worker 验证全日 ID 无重复、非负安全整数、事件数及逐桶合计等于该行。标记只表示“本次遍历结束”，不证明从未上传过的历史存在与否，也不是对失陷设备的远程证明。
4. D1 以 `(device_id,event_id)` 留见证。已有事件不可换日期、项目或减少任一 token 桶。同日被覆盖项目的**所有已见事件**必须在本版重现；数值更大的新事件不能掩盖丢失的旧事件。无事件的项目不进入替换范围。空声明可建版本头，但不会伪造旧行的删除凭据。跨日期/项目归属在本地可纠正，服务端不跨两个独立事务搬迁已有事件；冲突需另作只读核对。
5. `(device_id,usage_date)` 的头绑定 writer、revision 与日内容摘要。相同修订/相同内容幂等（响应丢失可重放）；同号异内容、更小修订、换 writer 一律 409。不相关配置复制/恢复后不可手工删除版本头来“解决”。旧版缺证据的写入不能加入已管理日的本地 Antigravity 行。
6. 事件、版本头的约束、按**来源 + 设备 + 日期 + 产品 + 本版见证项目**的删除、明细写入、整日汇总、显式 activity 在同一 `DB.batch` 中。任一步冲突整日回滚。top-model 仍按 Fork 的 JS 规则计算，用日写入标识条件回填写，晚到计算不抹掉新值。批量请求是**逐日**提交，不承诺跨日原子性。

`ingest_source` 由 Worker 分配而非照抄 payload。旧行一律 `legacy`，不自动回填。存在来源未知的本地形态历史行时不接管其项目；独立导入的同行主键若碰撞则返回冲突。带历史重估基准或上报金额的 Antigravity 行不会被替换。新常规扫描对其他产品仅延续已标记 scanner、此次有该产品的更新；不删除旧行或导入行来换取账面一致。导入仍需已有完整基准日和 productScope，改为新增/相同导入重放；同键不同用量或来源不明返回 `IMPORT_COLLISION`。旧唯一键不能表示两份同维度独立账单，**不把二者相加或覆盖**。V1 和存量未分类键可能因此停止增长；不得把兼容期当成全量历史已修复。

## 隔离验证

以 `54d6b34` 与本分支两套真实 CLI 上传函数、Worker 路由、回环 HTTP 和临时 D1 分别实测：

| CLI / Worker | 旧 Worker | 新 Worker + 0009 |
|---|---|---|
| 旧 CLI | v1 成功；复现混合日遗漏 Antigravity 后历史行变 0 | v1 可新增，缺证据不破坏性替换；同样的遗漏后历史行仍是 1 |
| 新 CLI | v2 返回路由不存在，目标日写入 0 行，无 v1 降级 | v2 带证据成功；目标日 1 行 |

- `antigravity.test.ts` / `antigravity-db.test.ts`：锁、解除锁后的未 checkpoint WAL、非法 WAL、权限、坏库、部分读取、缺表/空表、单条畸形、模型/时间优先级、同消息独立计费重试、无 ID/改名/富化镜像、外部 sqlite3 回退。大于 64 KiB 的合法载体不能按大小跳过。`sync-integration.test.ts`：实际 CLI 子进程；另一个工具非空，坏库仍导致 0 次新增上传，预留序号跳号且不泄漏原始 ID。
- `antigravity-d1.test.ts`：临时 Wrangler 配置，`remoteBindings:false, persist:false`，逐条执行真实 migration；不使用项目的 D1 配置。正常改写模型、相同请求重复/丢 ACK 重传、同号异内容、逆序、并发相同/不同序号、空与非完整空、缺旧事件但总量更大、缺源、其他项目/产品/设备/日期、独立 CSV/API（包括与本地同键）、重估基准、旧 CLI 均有反例。用临时触发器在 DELETE 后拒绝新行 INSERT，验证旧明细及 head 均未变，撤去故障条件后同版能恢复。重放不重复计费。
- Node 22.23.5 / pnpm 10.6.5：冻结安装、全仓 `pnpm -r lint`（所有包均 `tsc --noEmit`）、`pnpm turbo build --force`、隔离 HOME `pnpm -r test` 通过：729 项（CLI 354，Worker 122 + 8，shared 180，dashboard 58，memory-core 6，pricing 1）。

## 真实数据：仅本机只读，不对生产 D1 作推断

同一台 macOS 设备的默认根和 T3 根共 36 个 conversation DB，均用正常 SQLite 只读连接做本地临时 backup，保留 mtime，连同 metadata 在同一批副本上运行基线和新扫描器。系统 SQLite 首次未能备份的 6 个库用 Node 只读 backup 补齐；没有跳过这 6 个库。取本地日期，2026 年内全部有记录日，以及截至 12-09 的 7 个完整日期。价格用同一 Fork 目录和 Worker 计算函数作离线估算，不是供应商账单。

| 范围 | 事件 | fresh input | cache read | output | reasoning | 估算 USD |
|---|---:|---:|---:|---:|---:|---:|
| 全部·旧 | 1,792 | 23,756,801 | 315,379,650 | 1,424,084 | 766,815 | 122.6932 |
| 全部·新 | 1,830 | 24,420,473 | 324,766,847 | 1,461,380 | 769,274 | 126.3786 |
| 12-03～12-09·旧 | 451 | 4,422,239 | 81,693,821 | 500,483 | 234,296 | 41.4447 |
| 12-03～12-09·新 | 454 | 4,457,664 | 83,749,053 | 509,361 | 229,339 | 42.0660 |

cache write 均为 0。全窗口有用量日 11→14、模型数 6→10。旧版只用 gen 和 session 日期，未独立合并 step/retry；新口径分配到调用日（例如 12-05 从 88→72 次，12-06 从 0→24 次）。35 个超 64 KiB 的载体有合法 usage/retry 字段，不能从大小断言无用量；其中与 step 重叠的数据不重复累计。该对账覆盖离线扫描/分桶，不证明线上旧聚合等于任何本地快照，不发布会话、路径、原始 ID 或 DB 副本。

## 升级、回滚与 G 线门禁

1. **先独立 Review，再单独批准生产变更**。当前 push main 有自动部署，不能先合并再补迁移。先暂停上传并确认在途请求收尾；备份 D1、核对恢复点、在隔离副本演练。人工按 0001–0008 后再应用 `0009_antigravity_snapshot.sql`（两列、两张证据表、索引/触发器，不清库、不推断历史来源）。
2. 先新 Worker，同时保留 v1 保守入口，再升级 CLI。只在隔离库或获批设备检查 v2/冲突量、历史是否被保留。未管理项目可从新日期开始；已有历史冲突不自动接管或重算。保留旧客户端的时间没有硬截止。
3. 回滚先关闭写入。可回退 CLI 留新 Worker（v1 保守模式）；**不能仅回退 Worker 并让旧整日 DELETE 再开放**。若需回退数据库与 Worker，单独批准、恢复匹配的备份并对升级期间新增数据核对/重放；不提供在线 DROP 或批量旧行清理命令。
4. G 线复用“来源登记、旧事件覆盖、持久序号、事务内约束、主键碰撞拒绝、从保留行重新汇总”；先 dry-run 未归类行和碰撞。不要挪用 `snapshot_complete`、`channel` 或 `project=unknown` 作为 Claude 历史清理授权。本 PR 未做 Claude 路由清理、H 缓存或定价修改。

**GO：独立代码审查及隔离预演。NO-GO：自动合并、发布、部署或生产历史修复。** 未验证真实生产 D1 限额、极大单日事件清单的时延/成本、Windows/NAS 实机、生产备份恢复；事件证据会增加存储及写放大。需另评估旧数据人工接管、跨日修正与保留期策略。只读事务按库而非整个文件系统冻结；新生成、从未被观察到的事件只能在后续扫描发现。
