# G1：模型路由、计费身份与 G2 只读交接

子任务 [#44](https://github.com/0verme/aiusage/issues/44)，总控 [#31](https://github.com/0verme/aiusage/issues/31)。基线 `origin/main=48ec738703782370e2f9e1489fc72a06c34fb68c`，`upstream/main=35ff1a78760005c7ab2272a01160c18558496cef`。对照 [3c985e3](https://github.com/imetn/aiusage/commit/3c985e3)、[458b4ad](https://github.com/imetn/aiusage/commit/458b4ad)、[35ff1a7](https://github.com/imetn/aiusage/commit/35ff1a7)。不复制目录、无条件剥离规则、上游跨产品影子价或旧行清理 SQL。

## 先复现，再改

在未改实现的基线先跑 `routing-pricing.test.ts` 的初版 6 项，**6 项失败**。其中三项是旧计算器在没有该产品价目时仍借用同厂商唯一目录：Anthropic 模型在 Antigravity 借 Claude Code 价，OpenAI 模型在 Cursor 借 Codex 价，未核验 Gemini 变体在 Antigravity 借 API 前缀价；不是线上误收费数量。`claude-opus-4-8[99m]` 被直接算作 `exact`。两个已知包装未按底层模型展示。

旧链路：Claude scanner 自行截日期/窗口并任取第一个斜杠前缀当 provider → shared `model.ts` 只剥登记 namespace（展示）→ `identity.ts` 再截窗口和档位，`calculate.ts` 对结果再次归一化 → 按同厂商任意唯一产品回退 → Worker 用存储模型做展示归并。Overview 原始名 SQL 只取一条 `raw_model`，还会拆分带逗号的值；它本身没有重新定价。

## 新链路与边界

1. `shared/src/routing.ts` 记录原串、语法归一串、厂商提示、provider namespace、包装类型（Agent / 网关 / 产品）、产品提示、可解析模型和限定符。只识别一层登记包装，允许一个与厂商一致的内层 namespace。`group/` 只识别 `auto-` 形式；不把未辨认目标、冲突厂商、任意嵌套代理或 `model_api/experimental_0630` 截为另一个 SKU。已识别包装可用于展示；`:high`、`[1m]`、Ultrafast、未知档位等信息不因拆分消失。配置端点和显式 provider 优先于 Claude 模型家族提示；`product=claude-code` 仍是扫描器来源。
2. 计价从上报 provider/product、wire `pricingModelKey`、`rawModel` 和适用的请求证据开始，不读展示 alias。已登记包装也不是账单证据；`group/auto-*`、`factory/*`、`auto/*`、`opensource/*`、`grok/*`、`claude/*`、`cursor/*` 未获得新的价格推断。只在 Google + Antigravity 来源互相吻合时允许 `agy-cli/`、`antigravity/` 的模型进入精确目录匹配。`:high` 不视为已核实服务档位。`[1m]` 保留已支持的 Claude/DeepSeek API 口径；容量并不是实际输入量，仍按实际输入含缓存选择阶梯，未登记的窗口/冲突选择器不套价。旧 Claude 带原串的载荷只在 wire key 匹配旧截断规则时恢复上下文/日期；已知目录别名照旧，不将展示等价当计费等价。
3. 不再凭目录唯一性跨产品回退。保留 C 线 Google Antigravity 的标准 Gemini API 等价参考和既有 DeepSeek Claude Code / Pi 的 API 峰价参考：须命中具体 SKU、来源 URL、核验日，结果为 `estimated`/`catalog_estimate`，`pricingReference` 记录参考产品、模型，`sourceUrl` 和 `checkedAt` 提供所选历史节点证据。不继承其他产品的免费或速度档。Carbon Medium、Neon High 只按两个实际观察的精确 ID 维持 API 参考；不泛化 `-high` 或 `-medium`，不声称它们的订阅费率。C 线费率、生效日、FX、显式免费和历史调价未改。E 线 Codex Ultrafast 仍严格依 SKU、请求证据和时间，维持 `2027-03-01 08:00 UTC` 的 3×/6× 边界；只有日粒度的边界限制不变。已有同产品但无专属速率的旧兼容参考保持 Standard 金额并标估算。
4. CLI 报告和 Worker 入库用同一解析；显示分组只 SUM 已确定的金额及覆盖信息。Overview/消费小票仍共用 Overview API，原始模型集合用 JSON 聚合，不按逗号拆、不展开为计费行。D1 PK、`ingest_source`、完整性事件证据、顺序、DELETE/UPSERT、历史费用字段均不改。供应商实付优先、未知不是免费、客户端估算作为 sidecar 的规则维持；`pricing-authority` 的目录来源/版本协商不改，目录版本升为 `2026-12-10-routing-identity-v1`，不同版本仍按旧权威机制回退，不复用不匹配的逐请求金额。定价 API 参考不是实付。

## 本机近七个完整日：实际模型对账

macOS，`Asia/Shanghai`，**2026-12-03～12-09**。两次分别用基线和分支 `scanDates` 只读扫描所有注册工具，随后对 78 个日/项目 breakdown 用各自 CLI 报告及 Worker 入库计算器离线聚合。删除路径、别名与事件标识后，排序比较两次输入：除预期的 `pricingVersion` 更新之外，事实多重集一致。共 **14,777 个事件、2,232,884,230 token**，78 个 breakdown 均有已知参考价，未知 **0→0**。下表为估算 USD 合计，不是 D1 余额或真实付款；CLI 与 Worker 本样本逐模型一致。

| 原始模型 | 厂商 / 实际调用产品（来源） | 展示 key | 定价身份 / 实际参考 | 改前 USD | 改后 USD |
| --- | --- | --- | --- | ---: | ---: |
| `gemini-4-carbon-medium` | Google / Antigravity | `gemini-4-carbon-medium` | `google/antigravity` → `google/gemini-cli/gemini-4-carbon`（原前缀回退 → 精确登记） | 20.2005 | 20.2005 |
| `gemini-4-neon-high` | Google / Antigravity | `gemini-4-neon-high` | `google/antigravity` → `google/gemini-cli/gemini-4-neon`（原前缀回退 → 精确登记） | 21.8655 | 21.8655 |
| `gpt-6.2-astra` | OpenAI / Codex | `gpt-6.2-astra` | `openai/codex/gpt-6.2-astra` | 356.6889 | 356.6889 |
| `gpt-6.2-sol` | OpenAI / Codex | `gpt-6.2-sol` | `openai/codex/gpt-6.2-sol` | 289.2731 | 289.2731 |
| `gpt-6-astra` | OpenAI / Pi（`openai-codex`） | `gpt-6-astra` | `openai/codex/gpt-6-astra` | 89.4670 | 89.4670 |
| `gpt-6.2-astra` | OpenAI / Pi（`openai-codex`） | `gpt-6.2-astra` | `openai/codex/gpt-6.2-astra` | 23.8582 | 23.8582 |
| `gpt-6.2-sol` | OpenAI / Pi（`openai-codex`） | `gpt-6.2-sol` | `openai/codex/gpt-6.2-sol` | 36.3235 | 36.3235 |
| | | | **合计** | **837.6767** | **837.6767** |

真实七日样本没有发生金额或展示变化；AGY 两条估算从隐式改为显式参考，金额和 `estimated` 状态不变。未观察到 Claude 网关包装、Ultrafast 或不明原串。受影响口径由可重放测试而非本机观察证明：同名 Claude/Codex 的无依据跨产品费从估算变为不可用，之前能回退的未核验 AGY 变体也改为不可用。无法识别的路由包括未知 namespace、非 `auto-` 的 `group/`、私有别名/嵌套、产品或厂商冲突；即便解析出目标但缺费率，也继续未知。不能把样本覆盖率外推到其他设备。

## G2 只读候选与风险

只审查当前代码、schema、匿名本机用量与隔离测试；未查询生产 D1，候选是分类规则，不是确认命中或删除清单。当前 PK 为 `(device_id, usage_date, provider, product, channel, model, project)`，不包含来源或原始计费事件。`ingest_source` 由服务端分配，旧行可能是 `legacy`。任何下列筛选都只用于排队复核：

| 候选 | 审查与停止条件 |
| --- | --- |
| 旧路由包装行 | 并列比较 storage key、`raw_models`、`raw_providers`、产品、设备/日期和计费证据；有路由包装不证明对应的裸 SKU 是同一调用，更不证明哪条是旧行。 |
| 镜像项目行 | 仅名字、脱敏路径、工作区别名或相同计数不足。需要记录身份交集和覆盖证明；CAS/时间戳不是事件见证。 |
| 模型别名重复行 | 按共享展示模型做候选簇，同时输出费用状态、实际产品/档位、旧 key 和 raw key。展示别名可能对应不同价格或独立重试，不能 SUM 或去重后回写。新 Claude 完整 key 与未分类的旧短 key 可能共存，F 线不自动接管前者的历史。 |
| 不明来源 legacy 行 | `channel=cli`、`project=unknown`、隐私编码和模型名均不能独立证明所有权。保留 CSV/Admin API 和人工导入；找不到来源就不接管。 |
| 跨来源主键碰撞 | 分开统计同键重传与不同内容：import/scanner/legacy 可同键，F 线拒绝接管或保留旧行，不把两份独立账单覆写或相加。旧唯一键上的碰撞不等于重复事件；先保全双方证据和方案回滚点。 |

G2 需另行批准基于隔离备份的有界只读预览。展示原串、同键不同来源、跨产品/档位、历史溯源缺失、旧版本供应商实付、历史重估基准都须单列。沿用 F 的来源登记、事件覆盖、版本及事务契约；AGY 的证据不能给 Claude 历史行授权。历史费用程序无批量操作，不对生产重算；已有多原串的按日旧行不足以复原逐请求档位。

## 兼容性与验收

无需 migration，无新增 API 字段要求或 CLI 发布版本变更；旧 CLI 可继续走 F 所定义入口，但无 raw 证据不能恢复已丢信息，旧 Worker 也不会实施 G1 路由策略。旧客户端与新 Worker 的目录版本不匹配时，逐请求成本可能退化为按聚合档估算或不可用（不得混用版本）。既有 D1 历史金额不会被 G1 自行更新。SQLite 回归用真实 migrations 和同一个 Overview API 验证原始名完整、已知/未知费用同时存在时显示分组与筛选小票对齐；F 隔离 D1 测试保持运行。

本地 Node 22.23.5 / pnpm 10.6.5：冻结安装、`pnpm -r lint`（即全仓 `tsc --noEmit`）、`pnpm turbo build --force`、隔离 HOME `pnpm -r test` 通过，共 773 项（shared 205、CLI 373、Worker 122 + 8、Dashboard 58、memory-core 6、pricing 1）。运行隔离测试时没有生产凭据或写入生产。

**GO：独立人工 Review 和 V 线集成验收。NO-GO：合并、部署、发布及生产历史写入。** `main` 合并会触发生产 workflow；必须先完成 V 线并获人工批准。
