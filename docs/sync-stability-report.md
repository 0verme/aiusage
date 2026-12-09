# B 线交付报告：同步互斥、跨日补传及后台任务

总控 [#31](https://github.com/0verme/aiusage/issues/31)，子任务 [#32](https://github.com/0verme/aiusage/issues/32)。审计基线：`origin/main` `1900eeff0d51`、`upstream/main` `35ff1a787600`。参考 `e729560` 的跨进程互斥、`1116178` 的后台优先级与日志、`35ff1a7` 的跨日窗口；不移植上游扫描缓存、解析、Worker 或发布改动。

## 1. 同步入口及锁覆盖

| 入口 | 实际写入 | 锁覆盖 |
| --- | --- | --- |
| `sync`（手工、定时、任意日期或 `--target`） | `/api/v1/ingest/daily`，可选 `/api/v1/memory/ingest`；本地 Memory、配置 | 读配置、日期锚定、定价准备、扫描、上传、配置原子回写；托管日志也在锁内 |
| `import` CSV / Anthropic Admin API | `/api/v1/ingest/daily`（保留部分导入语义）；不回写配置 | 读配置、读取 CSV 或拉取 Admin API、整批上传；与 `sync` 共锁 |
| `daily-sync.js` / `pnpm sync:daily`，及任何调用它的外部任务 | wrapper 不上传，派生 CLI `sync` / 显式传入命令 | 只由实际写入的子 CLI 取锁，wrapper 不再取锁；退出码向上传递 |
| launchd / cron / Windows XML / NAS 外部任务 | `sync` 或 `daily-sync.js` | 同一实现，不按日期、模式、目标拆锁 |
| `enroll` / `init` / `config set` / `project alias` 修改 | `enroll` 另调用设备注册接口；这些命令均可修改 `config.json` | 同一锁覆盖读改写，防止同步结束时把新配置覆盖掉 |
| `memory scan` | 只写本地 Memory | 同一锁防止与 `sync` 的可选 Memory 写入冲突；超时后只允许读阶段自然收尾 |
| `trae sync`、`scan`、`report`、`activity`、`pricing`、`health`、`doctor`、项目列表 | Trae 更新来源缓存；其余不上传快照、不写同步配置（定价缓存独立） | 不加入上传锁，不声称互斥范围覆盖第三方扫描源的写入 |

本地同配置（解析真实路径）的锁使用独立 PID/随机标记：先原子发布自己的标记，再检查对端；后来的进程会看见先占用者。初始同时竞争可能双双返回 busy，但不能都进入，下一次触发可重试。心跳不参与驱逐；仅确认同宿主 PID 不存在时才回收。标记不复用，多个回收者不会误删后继者。PID 重用或未知所有者会保守阻塞，具体排查见[迁移指南](./daily-sync.md)。此方案不适用于共享 HOME 的多主机、多容器 PID 命名空间或网络文件系统。

**客户端互斥不能替代 Worker 快照时序和完整性保护。** 跨设备/不同 HOME/旧版客户端、请求超时或客户端退出后 Worker 仍在执行、保留期内非空但不完整的扫描，仍可能导致历史覆盖。保留现有空 token 跳过机制，不改 Worker ingest 或生产 D1；破坏性替换、历史保护交由 F 线。

## 2. 跨日漏数根因与结果

- 基线源码与隔离 HOME 实测（`TZ=America/Los_Angeles`）：`--today` 只扫 12-09，`--yesterday` 只扫 12-08，直接 `--lookback 1` 扫 12-08 + 12-09；旧 `daily-sync -- --lookback 1` 实际转发 `sync --lookback 1 --yesterday`，只扫 12-08。旧 launchd/cron 的 `--today` 在午夜后也不会再检查上一天尾部。
- 新代码锚定单次本地日历日，显式手工参数原义不变；`--scheduled live` 至少扫昨天和今天，`closed` 至少复扫昨天且不传今天。跨午夜的 live 运行不会确认开始当天为已结束；下一次会重扫并上传尾部。DST 用日历天而非 24 小时步进，本地时区/设备不匹配时重置进度。
- 定时任务按目标确认已结束日期，首次从昨天起，之后失败、强退、休眠漏跑可从未完成日期恢复，最多补 7 个已结束日；超限提示可复核的确切日期，不把历史批量补传到不需要它的目标。不保证首启前、超过窗口或源日志已经丢失的历史可恢复。

## 3. 平台兼容与验证范围

| 平台 | 仓库支持 | 已验证 / 尚待验证 |
| --- | --- | --- |
| macOS | launchd；保留 `realpathSync`；后台 Nice/IO/进程类型 | macOS arm64 子进程实测，plist 转义、参数及 `plutil -lint` 通过；真实 launchd 加载、低优先级效果、睡眠唤醒 **NOT VERIFIED** |
| Windows | Task Scheduler 参考 XML；不引入 CLI 管理服务 | 仅 XML、分离路径及带引号参数 fixture；真实 Windows PID 回收、NTFS 替换和轮转、任务导入/账户/唤醒 **NOT VERIFIED** |
| Linux | 管理标记的用户 crontab，外部行需人工更新 | 生成及解析 fixture 通过；CI 可覆盖 Ubuntu CLI 子进程，真实 cron daemon 安装、迁移及恢复 **NOT VERIFIED** |
| NAS / Docker | 不管理厂商/镜像里的调度，迁移原任务 | 持久卷与权限、时区、容器重启、实际调度 **NOT VERIFIED** |
| CLI 手工 | `sync` / `import`，可选择 `daily-sync` wrapper | 隔离 HOME + 本地 mock 上传；真实数据对账、与旧 Worker 的设备验收 **NOT VERIFIED** |

## 4. 升级与定时任务迁移

详见[每日同步：调度器兼容与旧任务迁移](./daily-sync.md#调度器兼容与旧任务迁移)。先停旧任务、等活跃进程退出，再用同一构建的 CLI / wrapper；macOS/cron 重跑 `schedule on`，Windows/NAS 更新原任务，不开第二套。原 T+1 保留 `closed`。新日志是 `sync-managed.log` + `.1`（各 2 MiB）；不重命名旧进程可能仍打开的 `sync.log`。回滚前同样先停任务并还原旧参数。

## 5. 并发与异常恢复证据

- `sync-integration.test.ts`：实际打包 CLI 子进程、临时 HOME、合成日志/CSV、127.0.0.1 mock ingest。并发初始争用不双入；手动 / 导入 / daily-sync / 配置写入竞争返回非零且不额外上传；正反向测试。手工日期与自动补传分别验证。
- 强杀持锁进程，保留锁文件，下一进程确认 PID 退出后恢复；人为老化活 PID 的心跳不会抢锁。`sync-stability.test.ts` 验证真实心跳推进、异常 `finally` 清理和重入拒绝。
- UTC、America/Los_Angeles、Asia/Shanghai 使用冻结时钟模拟跨午夜：先上传 100 token，下一轮补传迟到尾部至 150，T+1 不含今天；离线/跳过多个触发后，失败目标与成功目标补传范围不同。补传上限、时区/设备切换检查、DST 日历及旧参数 fixture 均有回归。
- 日志正好达到边界不滚动，超出时只保留一个归档；争锁失败不轮转，I/O 写失败不阻塞同步。无生产 Worker 上传、部署、D1 写入、历史清理或本机调度修改。

## 6. 验收与交接

本地 Node 22 / pnpm 10.6.5：`pnpm install --frozen-lockfile`、`pnpm -r lint`（各包 `tsc --noEmit`，即全仓 typecheck）、`pnpm turbo build --force`、隔离 HOME 的 `pnpm -r test` 均通过（694 项，其中 CLI 344 项）。保留现有发布工作流、包名、扫描解析与定价。**GO：人工代码审查；NO-GO：自动合并、发布、生产部署或认为实机已验收。**
