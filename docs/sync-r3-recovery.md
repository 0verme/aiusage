# R3：设备同步恢复与 legacy 保护

关联 [#50](https://github.com/0verme/aiusage/issues/50)、[总控 #31](https://github.com/0verme/aiusage/issues/31) 和 [V 验收](https://github.com/0verme/aiusage/issues/31#issuecomment-7574569633)。审查基线 `origin/main=b676dfc8ed7b32db92d3a9ad912cabb686ee9634`（含 G1/H1），`upstream/main=35ff1a78760005c7ab2272a01160c18558496cef`；不移植上游功能。**GO：独立人工审核、隔离演练。NO-GO：合并 main、部署、发布、设备任务迁移及生产历史处理。** 以下迁移/恢复命令只供批准后的设备操作者使用，本轮没有执行。

## 生产只读复验

2026-12-10 06:42–06:52 UTC，Cloudflare 部署状态显示 `aiusage` 100% 指向 `cd7dc2f2-1f66-4b7b-957e-288fdbaf4dba`（05:19:06.931 UTC，[CI 48478424294](https://github.com/0verme/aiusage/actions/runs/48478424294)）；D1 最新迁移 `0009`，无待补 schema。公开首页/health/Overview 可读；`/pricing`、`/embed/docs`、`/favicon.ico` 仍 500，`/pricing/` 仍 200，不在本 PR 修改。

| 设备 | 最近用量日 | 该日实际落库时间 UTC | 明细数 / Token / USD |
| --- | --- | --- | --- |
| Mac mini | 12-08 | 12-08 16:30:14.865 | 17 / 403,938,534 / 145.4586 |
| NAS | 11-15 | 11-15 16:10:32.418 | 1 / 3,934,056 / 0.0626 |
| Windows | **12-09（V 后新增）** | **12-10 06:13:25.062** | **1 / 149,807 / 0.0035** |

- 三台 D1 `app_version` 均为 `1.1.0`，版本串不区分构建。NAS 有较晚的历史行 `updated_at`（11-18 13:11:43.766），不是最新统计日，也不认定为最近上传。
- 现在 311 个设备日（3 个既有无明细零值日），按事件、五个 Token 桶、四位小数费用和费用状态对账：**0 不一致，0 孤立明细**。1,634 条明细全 `legacy`（含 34 条 Antigravity）；`antigravity_heads` / `antigravity_events` 为 **0 / 0**。唯一标记 `ingest_id` 的是 Windows 12-09；新增 legacy 非导入明细符合现行 v1 写入分支，但这不是抓到实际 HTTP 请求。
- V 的历史窗口（截止 12-08）：仍为 **1,633 条明细 / 227 个有明细日 / 43,550,684,576 Token / $6,310.1817**，该窗口最晚明细更新时间仍是 12-09 05:51:43.692 UTC（早于 F）。全量 D1 与公开 Overview 同口径 **43,550,834,383 Token / $6,310.1852**；新增只见 12-09 那一行。未见 V 后历史减少；没有迁移前逐行快照，不能证明迁移前后完全无降减。没有观察到同日补传增长。
- `overme.cn` Zone Edge Analytics 对 v1/v2 精确路径、02:33:19–06:47 UTC 无样本；Worker 帐号级在 06:12–06:15 UTC 有 2 次 invocation，无 HTTP 路径/响应体证据。**实际请求路径、v2 生产上传、409 / `IMPORT_COLLISION` 发生率及生产 legacy 同日停增：NOT VERIFIED**。没有把采样空集当作无冲突，也没有通过测试上传探测生产。

## 缺陷分类与最小修复

- **实际缺陷（隔离 D1 可重现）**：旧/新 CLI 送同主键、增长的 Token 或变了的费用，当前 Worker 返回 200，旧明细保留，汇总、活动甚至新的旁路键可提交。V1 的无证据 Antigravity 进入已有头的日期时也会被静默跳过。本 PR 对不能安全应用的扫描返回带日期的 `409 SCAN_CONFLICT`，不提交该日的明细、汇总、活动、头或事件。比较已存计数、费用与相关元数据；相同事实可无损重播（不认领现存行），新增日期/键仍能入库。有归属的 v2 scanner 行按 F 的既有范围替换，可更新 Token、费用；Antigravity 仍需 F 的证据。冲突断言用 0009 已有的 `ingest_source NOT NULL` 在同一 D1 batch 内回滚，不新增 migration。旧 CLI 也会接到非 2xx；R3 CLI 输出错误码，定时任务仅对已知历史冲突把失败的批次拆到逐日重试，继续上传无冲突日期；不跳过冲突日的完成游标，错误仍返回非零。保留原有补传上限，超窗后的冲突须人工跟踪。普通网络故障不触发逐日拆分；多日请求可能已提交部分日期，不能视作全批回滚。
- **合理拒绝**：`legacy` 可能是扫描、CSV、API 或历史人工行。相同设备/渠道/项目/模型、数值单调增加或 `snapshotComplete` 都不足以证明归属；不按这些条件 UPDATE 或 DELETE。独立导入的同键重放和 `IMPORT_COLLISION` 行为不变；Antigravity 仍保护源清单、事件身份、writer/revision、覆盖、顺序及重估基准。存量 `legacy` 的真实费用修正和 Token 增量须依可验证来源另处置，不能把 409 当作已恢复。
- **风险边界**：G1/扫描器变化可能产生不同物理键；显示名相同不证明重复，允许不同键不代表已消重。F 的非 Antigravity 扫描没有 AGY 同等的逐事件覆盖/有序凭证，旧 v2 或源文件缺失导致已归类非 AGY scanner 日被部分刷新仍是设计限制（不是 production 已观测减少）；本轮不扩大既有可替换范围。恢复首轮只允许经对账批准的新日期；不允许直接批量补历史。
- **历史恢复另案**：保留原设备、原 token 配置与 writer，不删除头、不重注册、不改来源。在隔离副本按设备×日期×工具×实际存储键列出原/候选五桶、活动摘要、供应商及估算费用、重估基准、导入账单引用与会话事件交集，单列未匹配/不同物理键/缺源。没有明确原归属或事件覆盖就保留。另开审查和授权并准备恢复点；本轮不认领、不重算、不提供历史写入命令。

## 验证与产物

- Node 22.23.5 / pnpm 10.6.5：冻结安装、全仓 `pnpm -r lint`（各包 `tsc --noEmit`）、`pnpm turbo build --force`、隔离 HOME `pnpm -r test` 通过，共 **817** 项（CLI 413、Worker 126+8、Shared 205、Dashboard 58、Memory Core 6、Pricing 1）。覆盖 G1 计价身份、H1 交互、Pi 和 Work Memory。Worker 基线 5 项失败（预期 `409` 实际 `200`），新版同 D1 8/8；CLI 基线遗漏冲突码、阻塞后续日期，新版 loopback 用例通过。覆盖重传、成本修正、单日事务回滚、旧快照迟到、清理源后拒绝、坏库+好源不上传、无头历史与有头历史、独立 CSV/API 碰撞。
- 隔离兼容矩阵使用实际 pre-F 上传函数、安装包里的 R3 CLI、真实 Worker ingest handler、回环 HTTP 和无持久化 D1 真实 migrations；pre-F 的 v2 404 由本地 router 复现其未注册路由。新日每个 200 均核对写入日及 100 输入 Token。

| 客户端 | pre-F (`54d6b34`, 0001–0008) | 当前 main + 0009 | R3 + 0009 |
| --- | --- | --- | --- |
| v1 pre-F | 新日 200；不准用于生产回滚（旧整日 DELETE） | 新日 200；同键差异可能静默保留 | 新日 200；同键同事实无损重传，差异 409 |
| R3 v2 | 404 / CLI 非零 / D1 无行；不降级 | 新日 200；仍有 Worker 静默缺陷 | 新日 200；差异明确拒绝、归属明确的 scanner 可更新；F 契约保留 |

产物（**未发布**）：工作区外固定目录 `aiusage_base/status/R3-artifact/39ec10a01dc80a9352b83d0d943bd44ad3c0070f/`，从干净的该提交构建，`doctor` 显示 `1.1.0 @ 39ec10a01dc8`。包含 `0verme-aiusage-cli-1.1.0.tgz`、锁定运行时 `ws-8.18.0.tgz` 和 `SHA256SUMS`：

```text
10d9479a2d4ff79985e07d30ba0a051f5249cb3e12b73fadc13429953a7b11d3  0verme-aiusage-cli-1.1.0.tgz
a08221f2851472c944ca0178d89a9888c7f43fbd9998afc8a7ec6fe417c4ca20  ws-8.18.0.tgz
```

以该批次 SHA 校验（重新构建含时间戳，须生成新的校验清单），再 `npm install --prefix "$PREFIX" --offline --ignore-scripts --no-audit --no-fund "$ART/0verme-aiusage-cli-1.1.0.tgz" "$ART/ws-8.18.0.tgz"`，不需全局安装或工作树。隔离 HOME 的安装、启动、`--version`、`report`、`doctor`、实际产物 `--scheduled closed` → 回环 D1 已过；CLI 子进程测试还覆盖每日 wrapper、T+1 日期、三时区跨午夜、锁竞争/进程退出及模拟上传。真实调度变更未验收。

## Mac mini：准备迁移，保持 00:30 CST

已加载 `com.aiusage.sync`，绝对 Node 24.22.3 可执行，但 plist 的入口是原 checkout 下不存在的 `packages/cli/dist/cli.js`，而非 API 错误；日志 `MODULE_NOT_FOUND`、最近退出 1，使用 `sync --yesterday`。在该用户 HOME 下 `~/.aiusage/config.json` 存在，现有设备/单目标凭据存在，无 R3 writer；不要重建配置。当前 R3 产物离线只读扫描本机 12-09 本地日有 Codex/Pi/Antigravity，**17 条 / 261,106,126 Token**，生产该设备无当日行。旧 `sync.log` 不轮转或删除。

审批后，在原登录用户会话执行。先将产物装到下列新 prefix、核验 `doctor` 和 Node，不把 launchd 指回 checkout：

```sh
REV=39ec10a01dc80a9352b83d0d943bd44ad3c0070f
ART="$HOME/vbcoding/aiusage_base/status/R3-artifact/$REV"
PREFIX="$HOME/.local/share/aiusage/releases/$REV"
NODE="$HOME/.local/share/fnm/node-versions/v24.22.3/installation/bin/node"
(cd "$ART" && shasum -a 256 -c SHA256SUMS) || exit 1
npm install --prefix "$PREFIX" --offline --ignore-scripts --no-audit --no-fund "$ART"/*.tgz || exit 1
ENTRY="$PREFIX/node_modules/@0verme/aiusage-cli/dist/cli.js"
"$NODE" "$ENTRY" --version && "$NODE" "$ENTRY" doctor
PLIST="$HOME/Library/LaunchAgents/com.aiusage.sync.plist"
BACKUP="$HOME/.aiusage/r3-backup-$(date +%Y%m%d%H%M%S)"
DOMAIN="gui/$(id -u)"
(umask 077; mkdir "$BACKUP" && cp -p "$PLIST" "$HOME/.aiusage/config.json" "$BACKUP/") || exit 1
launchctl bootout "$DOMAIN/com.aiusage.sync"
# 在继续前确认没有在途同步及其他人工入口；不要强杀或删除锁。
cp -p "$BACKUP/com.aiusage.sync.plist" "$BACKUP/new.plist"
PB=/usr/libexec/PlistBuddy
"$PB" -c "Set :ProgramArguments:1 $ENTRY" "$BACKUP/new.plist"
"$PB" -c 'Set :ProgramArguments:3 --scheduled' "$BACKUP/new.plist"
"$PB" -c 'Add :ProgramArguments:4 string closed' "$BACKUP/new.plist"
"$PB" -c 'Add :ProgramArguments:5 string --managed-log' "$BACKUP/new.plist"
plutil -lint "$BACKUP/new.plist" && cp -p "$BACKUP/new.plist" "$PLIST" && launchctl bootstrap "$DOMAIN" "$PLIST"
launchctl print "$DOMAIN/com.aiusage.sync"
```

核对原 Node、HOME、设备、目标、时间及新入口；等待获批的自然运行，不用 `kickstart` 做测试上传。若另获真实补传授权，先比对本地扫描与 D1，选择明确、未有历史行的单日才执行 `"$NODE" "$ENTRY" sync --date YYYY-MM-DD`（先停原任务并确认无在途执行），不能假定 12-09 在执行时仍未写入。回滚：`launchctl bootout "$DOMAIN/com.aiusage.sync"`，等在途结束，`cp -p "$BACKUP/com.aiusage.sync.plist" "$PLIST"`。**原入口已坏，先保持停止**；只有核验获批的旧产物可运行、兼容现有版本头后才 `launchctl bootstrap "$DOMAIN" "$PLIST"`。配置副本用于对照和灾备，不盲目回盖 writer/cursor。

## NAS Docker：可访问，近期无可计量用量

宿主 `fn` / `pi-agent-web` 都是 CST+0800；容器 UID 0、HOME `/root`、Node 22.23.3，实际 `/usr/local/bin/aiusage` 指向全局包的 `dist/cli.js`，1.1.0。工作区与 `/root/.aiusage` 持久挂载，可读，原设备/目标凭据存在。实际 `PI_CODING_AGENT_DIR=/vol5/1000/ai-workspace/pi-agent`，已挂载并可读，旧 bundle 支持该环境变量；默认 Pi HOME 和 OMP、Codex 默认会话/归档、Antigravity 默认根未见数据，未见 Codex 环境覆盖。未发现挂载或权限故障。只读 `aiusage scan --tool pi --from 2026-11-16 --to 2026-12-09 --json` 24 天全空；在 748 个文件中重核该段有 mtime 变更的 10 个：11-17 和 11-21 共 16 个带 usage 的 assistant 记录，Token 四桶为 0，12-08/09 更新是非计费元数据。结论限于已挂载已发现来源，不代表其它机器/未挂载日志无用量。近期 cron 报“没有可上传”，更早见 `fetch failed` 但不是这次空窗的证据；没有因 409 拒收的记录。

迁移须经审批：宿主 `umask 077; crontab -l > "$HOME/aiusage-cron-r3.backup"`，备份当前容器物化包入口、配置元数据，停**该 cron 行**等在途退出。把两份已校验 tarball 放到现有持久工作区的私有版本目录；用 `docker exec` 在容器中的同一持久目录下按上面的两包命令安装，不改镜像、卷或全局旧包。先在容器中以绝对 Node 和新 `dist/cli.js` 执行 `--version`、`doctor`、只读 `scan`。下例的 `NODE` 要用 `docker exec pi-agent-web sh -lc 'command -v node'` 的实际结果替换，保留现有 login shell 与环境。用 `crontab -e` **替换原行**（不要追加第二个任务）：

```cron
10 0 * * * /usr/bin/docker exec pi-agent-web sh -lc 'exec NODE /vol5/1000/ai-workspace/aiusage-releases/39ec10a01dc80a9352b83d0d943bd44ad3c0070f/node_modules/@0verme/aiusage-cli/dist/cli.js sync --scheduled closed --managed-log' >> /vol5/1000/ai-workspace/pi-web/data/aiusage-sync.log 2>&1 # aiusage-daily-sync
```

回滚先停此行/等进程结束，用备份对照还原**这一行**（若其余行无变化可 `crontab "$HOME/aiusage-cron-r3.backup"`）。旧 `aiusage sync --yesterday` 在 v1 保护下可能拒绝历史日；不要切到 pre-F Worker。保留挂载内设备身份和状态，不删除配置或历史。

## Windows：实机 NOT VERIFIED

生产写入证实统计日推进，不证明 Task Scheduler 配置或版本。以下 PowerShell **只读**，在原任务账户或获准查询账户执行；`Actions` 可能含私参，只在本机查看。当前交互 PATH/HOME 不等于任务账户，按 `Principal` 与 `Actions` 复测，不能猜测路径。

```powershell
$tasks = Get-ScheduledTask -TaskName 'AIUsage Daily Sync' -ErrorAction SilentlyContinue
$tasks | Select-Object TaskName,TaskPath,State,Principal,Actions,Triggers | Format-List
$tasks | Get-ScheduledTaskInfo | Select-Object LastRunTime,LastTaskResult,NextRunTime
$tasks | ForEach-Object { $_.Actions | Select-Object Execute,Arguments,WorkingDirectory }
Get-Command aiusage.cmd,node.exe -All -ErrorAction SilentlyContinue | Select-Object Name,Source
where.exe aiusage.cmd
# 读到实际脚本后：& 'C:\实际\aiusage.cmd' --version；不要执行任务或 sync。
Get-TimeZone
$codex = if ($env:CODEX_HOME) {$env:CODEX_HOME} elseif ($env:CODEX_CONFIG_DIR) {$env:CODEX_CONFIG_DIR} else {Join-Path $HOME '.codex'}
$pi = if ($env:PI_CODING_AGENT_DIR) {$env:PI_CODING_AGENT_DIR} else {Join-Path $HOME '.pi\agent'}
@("$codex\sessions","$codex\archived_sessions","$pi\sessions","$HOME\.claude\projects","$HOME\.gemini\antigravity","$HOME\.aiusage\config.json") | ForEach-Object { [pscustomobject]@{Path=$_;Exists=Test-Path -LiteralPath $_} }
```

批准后的任务迁移：先确认选中唯一任务和 `TaskPath`，`Export-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath | Out-File $backup -Encoding Unicode` 备份 XML（需保留任务登录类型/凭据）；用 `Get-FileHash -Algorithm SHA256` 对照两份 SHA 后将 tarball 安装到原任务账户可读的固定 prefix：`npm.cmd install --prefix $prefix --offline --ignore-scripts --no-audit --no-fund $cliTgz $wsTgz`。确认 Node 22+ 实际绝对路径 `$node`，`$entry = Join-Path $prefix 'node_modules\@0verme\aiusage-cli\dist\cli.js'`，`& $node $entry --version` 及 `& $node $entry doctor`。先 `Disable-ScheduledTask -InputObject $t`，等待在途退出。仅在已确认原任务单 Exec 且工作目录/环境等价时，以 `New-ScheduledTaskAction -Execute $node -Argument ('"{0}" sync --scheduled closed --managed-log' -f $entry)` 生成新 action（如原工作目录必要，附 `-WorkingDirectory`），`Set-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath -Action $action` 后复核 Principal/Triggers 未变，再 `Enable-ScheduledTask -InputObject $t`。需要 `--target` 的保留原参数。回滚先禁用并等在途，恢复原 `$t.Actions`（原入口必须可运行）；必要时以同一账户/登录方式从备份 XML 还原，不能用 XML 代替账号密码。不要并行启用两套任务。

## 发行、对账与回滚门禁

1. 建议独立审批 `@0verme/aiusage-cli@1.2.0`（涵盖 A–F/G1/H1 中的 CLI 变更及 R3；A 的 UI 不随 CLI 分发）。当前源码 1.1.0；公开 npm 对该包、`@aiusage/pricing` 及 `@aiusage/memory-core` 返回 404（不可见，不声称私有版本不存在）。CLI 内联 shared pricing 与 Memory Core，安装无需 pricing/private Memory 包；唯一运行依赖 `ws`。已纠正内联私有包的 runtime manifest，否则 registry 安装会去解析私有 workspace 包。无须 bump 无关包；`@aiusage/pricing` 当前 1.0.0，单独评审发布权限/首次发布策略。按冻结 lock 构建、`pnpm pack`、空 HOME 安装、核对 `doctor` / build SHA / registry tarball 校验；获准后才发行，设备安装须 pin 完整版本。当前 main 合并自动触发生产部署，需先分离/审批生产与 npm 门禁。
2. Worker 先：用只读对账基线记录每台设备最近 7 日与可回退窗口、全部历史分日总量、五桶、行数、四位小数费用、来源分布和证据表计数；冻结对账输出和日期范围。现可查询 Time Travel bookmark，**独立备份与恢复演练 NOT VERIFIED**；在隔离库演练恢复且确认增量保留/重放策略。生产有授权后先新 Worker + 保留 0009，暂停任务并让在途结束核对部署；v1 允许新日，保留到所有设备核实且连续至少 7 个自然调度日无未解释差异，再另行评估退役。不要把 v1 窗口等同于 legacy 可自动覆盖。
3. 设备：Mac 先试点，然后 NAS（需有自然用量才能验收）、Windows（实机盘点后）。每台在首个自然日和后续一次自然补传比较本机扫描与生产 D1 同日明细/各桶、费用来源、证据数量、已有历史窗口和 Overview，不只看 HTTP、退出码或 `last_seen_at`。记下实际 v1/v2、409/错误码和冲突日；记录未见同日增量就标 NOT VERIFIED，不能人工制造生产测试。旧日志缺失、同键不同来源、归属不明、历史数异常下降、汇总不一致均停止推进。
4. 回滚先停止对应任务且核对在途，优先回退设备入口、保留现有 Worker、0009、writer、进度及凭据。回退 Worker 也须另批；当前 main 的旧 F 行为有静默风险，pre-F 整日 DELETE 不可恢复开放写入。Time Travel 全库回滚会影响别的设备和同时期新增用量，须另行审批、暂停写入和确认增量恢复；不删头、不重注册、不直接恢复旧配置覆盖新 writer。

尚待验收：生产请求级路径/错误码、生产 v2 与同日增长、Windows 实机、设备迁移及自然调度、逐行迁移前比较与独立 D1 恢复演练、静态路径 500 和发布/部署人工门禁。本轮没有生产写入、历史重算、删除历史行、任务变更、测试上传、发布、部署或合并。
