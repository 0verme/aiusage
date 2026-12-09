# 每日同步（Daily Sync）

本文说明如何把 **构建** 与 **每日采集** 拆成两个独立步骤。这不是风格偏好，而是
2026-10 连续 6 天数据缺口事故的直接修复项。

## 为什么必须拆开

事故链条：

1. 每日任务把「先重建、再采集」写在同一条命令里。
2. 重建每次都会失败：pnpm 在做包管理器自解析（`resolve package manager dependencies`）
   时写自身 lockfile 报 `ERR_PNPM_LOCKFILE_WRITE_FILE` / Windows `句柄无效。(os error 6)`。
3. 失败的重建**白白消耗执行器的时间预算**（该执行器对单条命令有 30s / 60s 硬上限）。
4. 紧接着的采集阶段被超时杀死，输出停在 `扫描 N 天 (...)`，既没有 `uploadedDays`，
   也没有退出码，看起来像「卡死」，实际是「被杀」。
5. 本地扫描数据在增长（Pi 会话 786 文件 / 1.03 GB），扫描本身也在变慢，
   两者相加越过了阈值，于是从 2026-10-09 起每天都失败。

结论：**采集路径里不允许出现 `pnpm install` / `pnpm build`。**
采集只应运行一个已经构建好、且能被证明来源的产物。

## 两个步骤

### 步骤 1：构建（人工 / CI，低频）

```bash
pnpm install --frozen-lockfile
pnpm --filter @0verme/aiusage-cli build
```

产物：

| 文件 | 用途 |
| --- | --- |
| `packages/cli/dist/cli.js` | 主 CLI |
| `packages/cli/dist/daily-sync.js` | 免构建的每日采集入口（只依赖 Node 内置模块） |
| `packages/cli/dist/build-info.json` | 构建来源（commit / commitDate / dirty / builtAt） |

也可以安装固定版本，让调度不必依赖仓库目录：

```bash
npm install -g @0verme/aiusage-cli@<version>
```

### 步骤 2：每日采集（调度器，高频）

```bash
node packages/cli/dist/daily-sync.js
```

默认调用 `sync --scheduled closed --yesterday`：从昨天开始，只处理**已结束**的本地日期，支持失败或漏跑后补传。附带的 `--yesterday` 让旧 bundle 仍维持 T+1，但只有新版 bundle 有锁和补传。常用变体：

```bash
node packages/cli/dist/daily-sync.js -- --today        # 明确只传今天，不更新定时补传进度
node packages/cli/dist/daily-sync.js -- --lookback 1   # 昨天 + 今天，不更新定时补传进度
node packages/cli/dist/daily-sync.js -- --managed-log  # T+1 补传，使用有界日志
node packages/cli/dist/daily-sync.js --bundle /path/to/dist/cli.js
```

该入口的行为约定：

- **绝不**执行 install / build，仅依赖 Node 内置模块，不需要 `node_modules`，不需要 pnpm。
- 启动时打印 `build-info.json` 里的构建来源，日志里能直接看到「本次跑的是哪个提交」。
- 产物落后于源码时**只告警**，仍然照常采集。宁可这次用了偏旧的定价目录，
  也不要因为构建问题彻底停掉数据采集。
- 找不到产物时以退出码 `2` 失败，并提示去独立步骤构建，而不是自作主张去构建。
- 子进程被信号中断（例如调度器强杀）时以退出码 `3` 失败，且明确提示「上传结果未知，
  请核对服务端」，避免把「被中断」误读成「已完成」。

## 调度器兼容与旧任务迁移

**只更新 CLI 不会更新已注册的任务**。升级前记录当前参数、账户、时区、触发间隔及日志路径；暂停旧任务、等在跑的同步退出，再部署两个同一提交的构建产物，最后按下表更新任务。避免旧 CLI 和新版 CLI 同时上传（旧版不认识新锁）。切换后用 `--version`、构建来源和任务实际命令核对路径，再在授权的测试目标上触发一次。不要为了迁移再创建一个并行任务。

| 场景 | 本仓库支持 | 人工升级步骤 |
| --- | --- | --- |
| macOS `launchd` | CLI 管理 `com.aiusage.sync`；新 plist 使用 `ProcessType=Background`、`LowPriorityIO=true`、`Nice=10` | 先运行 `aiusage schedule status` 记录设置。使用**新版稳定路径**执行 `aiusage schedule on --every 5m`（按原间隔替换 `5m`，原为 T+1 则追加 `--yesterday`），会重新载入本任务。以 `launchctl print gui/$(id -u)/com.aiusage.sync` 检查实际参数。 |
| Linux `cron` | CLI 管理以 `# aiusage-sync` 结尾的用户 cron 行 | `crontab -l` 备份，按原模式/间隔重新运行上面的 `schedule on`，再检查旧行已替换。未标记的旧任务，用 `crontab -e` 改原有行，只替换命令参数、不改触发时间。 |
| Windows Task Scheduler | 仓库仅提供 [参考 XML](./aiusage-daily-sync-task.xml)，CLI 不管理 | 先导出现有任务备份，编辑旧任务的「操作」，或替换参考 XML 的用户、触发时间、所有路径后人工导入。同一目录/账户下只保留一个任务。保留 `StartWhenAvailable`、`IgnoreNew`；如果使用不同执行账户，要确认它能访问相同的用户用量目录和配置。 |
| NAS / Docker 内部定时 | 没有仓库管理的容器调度；由设备现有 cron/入口维护 | 更新原来容器内的命令，使用镜像内绝对路径；给执行用户持久化 `~/.aiusage`、确保扫描目录挂载可读、配置目录可写并固定正确的 `TZ`。对同一逻辑设备只启一个 uploader 容器，不跨 PID 命名空间共享锁。不另装一套调度器。 |
| CLI 手工同步 | `sync`、`import` 日期选项继续兼容 | 保留 `--today`、`--yesterday`、`--lookback 1` 等手工命令，不把它们当作失败补传任务。 |

外部任务若使用 CLI bundle，保留原触发间隔并使用以下命令之一：

```bash
/absolute/node /absolute/dist/cli.js sync --scheduled live --managed-log
/absolute/node /absolute/dist/cli.js sync --scheduled closed --yesterday --managed-log
```

- `live` 补传已结束日期并传今天（替换高频 `sync --today` / `--lookback 1`）。
- `closed` 只传已结束日期（替换 T+1 `sync --yesterday`；00:30 等每日任务不改为实时模式）。
- Windows 使用 `node.exe` 的绝对路径作为程序，带空格或中文的脚本路径用引号包起来，参数独立填写，例如 `"E:\AI 生成代码\aiusage\packages\cli\dist\daily-sync.js" -- --managed-log`；「起始于」填仓库根目录（不含引号）。
- 使用备用 bundle 或降级前，先停任务并还原原参数，避免旧 CLI 忽略 `--scheduled live` 后走默认时间范围。保留 `config.json` 的备份，勿手动复制其他设备的进度。

### 日期、失败补传与互斥

- `--lookback 1` 一直表示**昨天和今天**。旧 `daily-sync` 漏识别它，把 `--yesterday` 追加到后面导致只扫昨天；新版按原样透传。不传显式日期的 `daily-sync` 才会注入 T+1 补传模式。
- 一次同步在锁内读取本地日期与时区，日期清单此后固定。午夜前启动、午夜后完成的实时任务，不会把当天的部分数据标记为已结束；下一次会重扫昨天，覆盖上一轮扫描后才落盘的尾部。若检测到运行中时区变化，停止余下上传；时区或设备 ID 改变后重置进度为昨天。日期用日历日而非固定 24 小时计算。
- 每个已注册目标独立记录 `scheduledSync.through`（最后成功处理的已结束日期）。新设备/旧配置第一次只从昨天起，不推测旧缺口；在扫描前记录起点，失败、强杀或漏跑后从未完成日期重扫。每一批收到确认后才计入相应目标的结果，全部批次完成才推进进度。空日仍不上传，并可推进日历进度；每次至少复扫昨天。自动追溯最多 7 个已结束日，日志列出更早的缺口；先用 `scan`/`report` 核对原始日志仍完整，再考虑以 `--from` / `--to` 手工补传，不要盲目补历史。可选 Memory 仍只处理正常的今天/昨天时段，不扩展到七日补传窗口。
- 同一个本地 `config.json` 的 `sync`、`import`、`daily-sync` 派生的 CLI 及配置编辑互斥，冲突返回非零并输出 `AIUSAGE_SYNC_BUSY`、PID 和锁标记路径。等任务退出后重试即可。锁心跳仅供诊断；休眠、慢扫描或时间跳变不会因 mtime 旧而被抢锁。仅确认同宿主 PID 已退出才回收；若 PID 重用、主机名变了或遇到未知标记，先停用任务并确认**所有**对应 CLI 都已退出，再人工移走孤儿标记；绝不删除活锁。不支持跨主机、跨容器 PID 命名空间或网络共享文件系统上的互斥。
- 定时运行建议使用 `--managed-log`：`~/.aiusage/sync-managed.log` 和 `.1` 各最多 2 MiB。只在锁内滚动由 CLI 自己写的日志，不重命名旧的 `sync.log`，也不要把外部重定向指到 managed 文件。忙碌提示在进入日志写入前返回给调度器的 stderr；旧日志及外部任务定向的 stdout/stderr 仍由系统管理。

## 如何确认调度跑的是哪份代码

`dist/` 不进版本管理，所以只靠版本号无法判断调度到底在跑哪次提交。
为此每次构建都会写入 `dist/build-info.json`，并由两处展示：

```bash
node packages/cli/dist/daily-sync.js        # 启动日志里的「构建来源」
aiusage doctor                              # 基本配置 分组里的「构建来源」
```

输出形如：

```
构建来源: 1.1.0 @ 062eaf7e37d1 built 2026-10-14T13:51:56.411Z
```

若构建时工作区有未提交改动，提交号后会带 `+dirty`；无法判断干净状态时标注
`(clean state unknown)`；两者都不代表产物不可用，只是提醒来源不是干净的提交。

排障顺序建议：

1. `aiusage doctor` 看「构建来源」是否为预期提交；若是 `unknown`，说明产物缺少
   `build-info.json`（例如直接跑源码，或产物来自旧版本），应重新构建或安装固定版本。
2. 看 `daily-sync.js` 是否打印「产物早于源码」告警；有告警说明该重建了，但不影响本次采集。
3. 只有确认产物来源正确后，再用 `scan` / `report` 核对数据口径。

## 三层可靠性约束

| 风险 | 保护机制 | 位置 |
| --- | --- | --- |
| 构建失败拖垮采集 | 构建与采集彻底分离，采集路径不含 pnpm | `dist/daily-sync.js` |
| 调度在跑旧代码而不自知 | `build-info.json` + doctor / 启动日志展示来源，过期只告警 | `build.mjs`、`version.ts`、`doctor.ts` |
| 空快照覆盖服务端历史 | token 明细为 0 的日期拒绝上传，并打印跳过原因 | `sync-plan.ts`、`cli.ts` |

关于第三条：服务端 `POST /api/v1/ingest/daily` 对每一天执行的是
`INSERT daily_usage ... ON CONFLICT DO UPDATE` 加上「先删 `daily_usage_breakdown`
再重插」，即整天替换。发送 0 条 breakdown 不会报错，只会把该日已有的 token 汇总清零、
明细删光。因此本地在构造上传计划时会跳过这种日期 —— 方向是明确的：
少传一天只会少一天数据，传空快照会破坏已有历史。

**客户端互斥锁不能替代 Worker 端的快照时序和完整性保护。** 非空但不完整的扫描仍不一定安全；不同 HOME/设备/旧版客户端、请求超时或进程退出后服务端仍在处理等情况，都不在本地锁的保证内。服务端快照顺序、完整性和历史保护见 #31 F 线。

## 相关环境变量

| 变量 | 作用 |
| --- | --- |
| `AIUSAGE_CLI_BUNDLE` | 覆盖 `daily-sync.js` 要运行的 CLI 产物路径 |
| `AIUSAGE_REPO_ROOT` | 覆盖仓库根探测（用于判断产物是否落后于源码） |
| `AIUSAGE_MEMORY_TIMEOUT_MS` | Memory 阶段墙钟上限，默认 `60000`；`off` 表示不限时 |
| `AIUSAGE_MTIME_PREFILTER` | 设为 `off` 可关闭 mtime 预过滤、强制全量扫描 |
