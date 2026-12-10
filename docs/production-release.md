# 生产发布手册（0verme/aiusage）

适用目标：`aiusage` Worker、`aiusage-db` D1、`https://token.overme.cn`。自托管 Fork 的独立部署不在本门禁范围。先合并门禁不等于批准生产发布。[V 线验收](https://github.com/0verme/aiusage/issues/31#issuecomment-7574569633) 曾记录三次部署重叠及 `/pricing`、`/embed/docs` 返回 500；R1 不修静态资产或 ingest。此前每个 main push 的旧 CI 在 build 后自动迁移、部署，并独立尝试 npm 发布，迁移和发布之间没有事务或串行保护。

## 一次性切换（仓库/生产管理员，单独授权）

1. 约定切换窗口，暂停其他 main 合并和生产写入入口。检查 `CI` 的旧 main push（含排队、等待、运行中的任务），等待自然结束，**不取消已开始的 D1 migration**。合并 R1 后确认合并提交的 CI 只有 `build`，不是用历史运行重试来验证。历史 Actions run 可能用旧定义重跑：排空后移除旧仓库级 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`（如有旧 `NPM_TOKEN` 也清理），撤销不再使用的旧 Cloudflare 写 token。核实 `aiusage` 未被 Cloudflare Git 集成、其他仓库、定时任务、CLI 或控制台自动部署/迁移；禁用相应发布旁路。不要停用设备同步任务。
2. 为 `main` 启用 active GitHub ruleset，包含 **Block force pushes** 和 **Restrict deletions**，不要给日常发布者 bypass。脚本读取实际适用规则，缺少任一规则就停止。建议同时要求 PR review、保护工作流、发布脚本及 Wrangler 配置、CI 通过后才合并。
3. 在 Settings → Environments 创建 `production`，限制部署分支为 **main only**（不允许 tag），配置独立 **Required reviewers**、**Prevent self-review**，禁用管理员绕过保护。默认模式还会检查 run review history，只有实际存在的独立 `production` 审批才继续；仅写 `environment: production` 不会启用审批。只在这个环境中设置新名字 `PRODUCTION_CLOUDFLARE_API_TOKEN`、`PRODUCTION_CLOUDFLARE_ACCOUNT_ID`，Cloudflare token 限定生产账号及所需 Worker/D1 权限，不设仓库/组织级同名回退。审批前执行只读预检的凭据与 CI 写凭据分开管理。
4. 本 PR 检查时上游仓库为公开仓库，公开仓库可使用 GitHub environment required reviewers（[GitHub 说明](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment)），但 API 查询到 **0 个环境、main 尚无有效 ruleset**，没有配置或实测审批。合并本 PR 不会自动创建这些设置、移动 secrets 或授权部署。可先在无生产凭据的实验仓库验证 waiting/approve/reject 行为。

**审批能力确实不可用时**：若仍能限制 environment 分支并隔离 secrets，经负责人接受缺少 GitHub 双人强制审批的限制后，才在 `production` 环境设置 `PRODUCTION_APPROVAL_MODE=manual-custodian`。由独立审阅者在 Issue 留下对准确 SHA、当前 Worker 版本、迁移列表和恢复计划的批准；唯一凭据管理员复核后，仅在发布窗口为该环境注入短期凭据，并独自从 main 手动 dispatch。发布完成或确认失败且任务结束后移除/撤销该凭据；不要给多个操作者独立写凭据。脚本明确记录 fallback，仍验证 green SHA、串行、版本、迁移和 smoke，不把 issue 备注当 GitHub 强制审批。如果连 main-only 环境或凭据隔离也做不到，不启用生产工作流，保持 NO-GO，另行安排有外部串行锁和变更审批的人工变更。

## 常规部署（不是回滚）

1. 在专用 checkout 固定最新 `origin/main` 完整 SHA。确认 [CI](https://github.com/0verme/aiusage/actions/workflows/ci.yml) 对该 SHA 的 **main push** 最近一次运行成功；PR merge head 的 CI 或其他工作流不算。
2. 用独立只读权限在 `packages/worker` 核对 `pnpm exec wrangler deployments status --name aiusage --json`（一个版本、100% 流量），以及 `pnpm exec wrangler d1 execute aiusage-db --remote --json --command 'SELECT name FROM d1_migrations ORDER BY id'`。按 `migrations/` 文件顺序比对已应用前缀，检查自当前部署至目标的 SQL 及 schema 契约；不认识的版本、schema 手工改动、非连续 ledger、分流发布等情况停止。仅改动已应用 SQL 内容不会由 ledger 名字检查发现：已应用迁移必须视为不可改，由 PR 和发布审查验证。
3. 在隔离 D1 副本上证明：**旧 Worker 在迁移后仍读写正常、新 Worker 在迁移后的 schema 上正常**；记录新 Worker 对迁移前 schema 的预期并确认发布不会走该组合。非向后兼容 SQL 不走此流程，改为 expand/contract 或另行维护窗口。审查 v1/v2 上传兼容性，但不向生产发测试写请求。
4. 按 D1 计划确认实际 [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) 保留期；用 `pnpm exec wrangler d1 time-travel info aiusage-db --json` 验证、私下留存时间戳与 bookmark。涉及 schema 变化时另有可独立恢复的加密备份（受限位置、校验值、保留期、恢复责任人），并在隔离库演练恢复。确认恢复窗口、恢复点之后设备写入/数据损失与重放方案。bookmark 可读不等价于演练通过。生产数据、备份和 token 都不能放公开 Issue/Actions 日志。
5. 在本仓库 Issue 评论记下目标 SHA、CI 链接、当前 Worker UUID、待迁移文件、兼容性/演练结果、私有备份凭据位置的脱敏引用与风险结论。审批人据此核对并拒绝缺项或 NO-GO 的计划。选择 Actions → **Deploy production** → Run workflow → **main**；填 `target_sha`、`expected_worker`、`expected_pending`（逗号分隔，无空格；空列表用 `none`）、`release_evidence` 评论 URL 和 `reviewed`。默认由另一名 reviewer 通过 GitHub 确认。
6. 生产 job 取得固定 `aiusage-production` 锁后验证审批和排队目标；构建并预装 smoke 工具后重新读取 Worker 版本、迁移 ledger 和 Time Travel（只记时间、不记 bookmark），与审阅计划比对，**在首个写入前再次查 live main 和 CI**。失效、漂移或无凭据均停止。待迁移非空才 apply；共享 action 部署；从 Wrangler 的 deploy JSONL 取实际上传的版本，与 Cloudflare 的 100% 流量版本比较；前后检查 ledger。最后验证 `/`、`/pricing`、`/embed/docs` 的准确路径、无重定向、HTML 与浏览器渲染结果，以及 Overview/Health JSON 状态和契约。对并发的 smoke 检查汇总失败，不把 200 空壳或错误 JSON 当通过；这是发布烟测，不代替损益对账或客户端验收。

`cancel-in-progress: false` 保护正在运行的生产 job，不代表所有 pending run 都保留或 FIFO：GitHub 可能用新的 pending 替换老 pending。过期的排队目标、Worker 版本变化或迁移计划漂移一律停跑，重新预检并发起新请求。最终门禁之后 main 可能继续前进；已进入发布区的任务应完成，不因新 main 中断迁移。固定并发组是仓库内互斥，**不覆盖**历史工作流、Cloudflare 直接写入或其他仓库。禁止同时开旁路，不手动取消运行中的迁移，不使用 Actions rerun；记录本次 run URL、SHA、前后版本和 smoke 结果。

## 故障、回滚与恢复边界

| 情况 | 处理 |
| --- | --- |
| 迁移失败/ledger 仍有待项 | Worker deploy 不运行。暂停后续发布，核实已应用批次、实际 schema 与旧 Worker 健康；不要假定整批回滚。修复和续跑使用新证据/新审批。 |
| Worker deploy 失败或版本对不上 | D1 改动可能已完成，部署命令的失败也不代表流量未切换。先查真实 UUID/流量、迁移 ledger 及页面，再选择兼容的前向修复。 |
| 部署后 smoke 失败 | 任务失败但可能已切流，**无自动回滚**。保留现状证据、停止后续发布并发起事故处置；V 线的已知静态 500 仍会失败，不能绕过探针。 |
| 回滚 Worker | 单独审批、单独记录事故；先确认没有进行中的生产 job、冻结其他发布及派发，再核验旧 Worker 对当前 D1 schema、bindings 和流量配置兼容。首选从 main 前向修复；确需切回旧 Worker 则由事故负责人独占生产发布窗口处置，不经常规 workflow 传旧 SHA。Worker rollback 不撤销 D1。 |
| D1 Time Travel/备份恢复 | 独立数据变更授权；明确停写/重放策略、恢复点、RPO/数据损失范围、数据库身份及 Worker 绑定、恢复后对账，之后才恢复服务。不可把 schema 逆迁移或全库恢复当成 Worker rollback 的附带动作。 |

## npm 独立发行

`Release npm package` 只接受 main 的人工 dispatch：完整 green SHA、单个包（`pricing` 或 `cli`）、与选中 manifest 相等的明确版本。版本更新走开发 PR，合并本身并不发布；无需为触发发布而 push tag。`npm-production` 独立于 Cloudflare：启用 main-only，推荐 required reviewers，只放环境级 `NPM_RELEASE_TOKEN`（粒度尽可能限制至选定包/组织；上传凭据前核查 npm 组织、首次创建和 2FA 策略）。凭据仅 publish 单步可见，`npm whoami` 静默验证鉴权，不打印 token；包写权限仍需 npm 侧确认。静态核查未发现旧 `NPM_TOKEN` 或 `npm-production` 环境，故凭据未配置，未执行发布。

- `@aiusage/pricing`（当前 manifest `1.0.0`）由 shared 数据构建成目录产物；`@0verme/aiusage-cli`（`1.1.0`）直接从 workspace shared 捆绑定价代码，**不依赖 npm 上的 `@aiusage/pricing`**。技术上不存在 pricing→CLI 强制顺序；同批建议先 pricing 验证目录版本，再单独发行 CLI。两个流程使用同一个 npm 发行锁，和 Cloudflare 锁互不耦合。
- 实测 `pnpm pack` 将 CLI 的 `@aiusage/memory-core: workspace:*` 转为 `@aiusage/memory-core@1.0.0`；虽然构建打包了实现，tarball manifest 仍声明它为安装依赖。该 workspace 包是 `private`，公开 registry 查询为 404。**CLI 在本方案下明确阻断**，应有独立 packaging 变更验证清理已捆绑依赖或以批准方案提供可安装的依赖，再发行 CLI；不改包名、版本，不发布 private 包或悄悄重写 manifest。
- 两个目标包都查到公共 registry 404（不能证明 scope 归属或私有版本不存在）。首次发布必须明示 `first_publish`，核查 `@aiusage` / `@0verme` 权限；不可将网络、401/403、5xx 当作未发行。打包前和发布前查询 exact version，已有版本失败退出；最终仍由 npm registry 原子拒绝重复 publish。发布的是验证过的 tarball，不能覆盖既有版本，本 PR 不发布。

## 验证矩阵（无生产凭据、mock 与静态检查）

| 场景 | 预期 / 可复验依据 |
| --- | --- |
| `pull_request` 到 main | `ci.yml` 唯一 `build` job：lint（各包 `tsc --noEmit`）、build、test；两个 release workflow 没有 PR trigger。 |
| `main push`（包括合并本 PR） | 该提交的 CI 定义只有 `build`、无 deploy/publish/secret 引用。另两个文件只监听 `workflow_dispatch`。静态 YAML/触发测试验收，不用真的先合并或推 main 试写；合并后仓库负责人再次核对 run 和外部发布入口。 |
| 人工部署 | 非 main、PR CI、未成功/错误 SHA、没有独立审批、缺 ruleset、版本/迁移漂移、bookmark 不可读均失败；有效计划 mock 按 preflight→migration→deploy→verify→smoke。 |
| 并发部署 | 同一个 rollout job 内覆盖两种生产写入及核验，静态校验锁名和 `cancel-in-progress: false`；GitHub 调度行为依其语义，未运行真实生产并发。 |
| 过期 commit | mock live main 前进；入锁或最终检查失败，不迁移也不部署。 |
| migration 失败 | mock 异常或 ledger 非空；后续 deploy 不运行。 |
| Worker 部署失败 | mock deploy 失败；不跑 smoke、不自动恢复数据库。 |
| 部署后 smoke 失败 | mock 500、重定向、200 空页面、200 错误 JSON；任务失败但不自动改流量或 D1。 |
| npm 发布 | 只手动、单包单版本；mock 新版本、已有版本、registry 错误、首次确认、workspace 依赖；本地 pack 核查，无 publish。 |
| 回滚边界 | 无回滚入口，测试正常流程拒绝旧 SHA、失败时无补偿写；事故恢复按上表另审。 |

本地检查：Node 22 / pnpm 10.6.5，`pnpm -r lint`、`pnpm turbo build`、`pnpm -r test`、`node --test scripts/release/*.test.mjs`，另跑 `actionlint`。Cloudflare、npm、GitHub 排队/环境真实执行不在本次测试范围。
