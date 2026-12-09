# C 线定价变更报告：上游增量与官方证据

核验日：**2026-12-09 UTC**。子 Issue [#34](https://github.com/0verme/aiusage/issues/34)，总控 [#31](https://github.com/0verme/aiusage/issues/31)。Fork `1900eef`、Upstream `35ff1a7`，共同祖先 `65fc30e`。候选来自 [458b4ad](https://github.com/imetn/aiusage/commit/458b4ad)、[287f707](https://github.com/imetn/aiusage/commit/287f707)、[cf73e48](https://github.com/imetn/aiusage/commit/cf73e48)、[ec768cc](https://github.com/imetn/aiusage/commit/ec768cc) 及两端完整目录；未合并上游仓库。

## 1. 实际差集

分别用 `git show 1900eef:packages/pricing/catalog.json` 与 `git show 35ff1a7:packages/pricing/catalog.json` 取快照。展开各快照的 `.providers[provider][product].models[model]`，按三元组比较键集与同键完整 JSON 对象（忽略字段顺序）；alias、历史表、汇率独立对比，不能把 metadata-only 或同 SKU 跨产品副本算成新模型。

| 口径 | 数量 | 结果 |
| --- | ---: | --- |
| Fork / 上游常规模型键 | 194 / 234 | 两端共有 173，完全相同 147 |
| 仅上游有的键 | 61 | 采纳 3，跳过 58 |
| 同键但字段有变化 | 26 | 更新 8，保留 Fork 18；其中 Sonnet 5.5 的历史缓存节点是独立核验发现，不是复制上游 |
| 仅 Fork 有的键 | 21 | 全部保留 |
| 仅一端有的 alias | 上游 7 / Fork 7 | 无同名冲突，无新 alias，不删除已有 alias |
| 仅一端有的 provider/product | 上游 5 / Fork 5 | 不新增或删除产品 |
| `historical_models` | Fork 1 / 上游 0 | 保留 OpenCode `hy3-free` 的有界历史免费记录 |
| `fx.CNY` | 7.2 / 7.2 | 不变。本次无实际人民币变价；测试以合成费率覆盖汇率链路 |

## 2. 采纳的价格及证据

均为 **USD / 百万 Token**。`输入 / 输出 / 缓存读 / 缓存写`，`—` 表示没有适用的每 Token 缓存写入价，不表示免费存储。`2026-12-09` 核验节点随目录发布。新增 SKU 以官方发布日为可计价起点；原目录无可验证起点的基价不补造日期。

| 目录产品及模型 | 档位、价格及生效日期 | 官方证据 |
| --- | --- | --- |
| `google/gemini-cli` Gemini 4 Carbon、Argon | Standard。保留截至 **2026-11-30** 的 `2 / 10 / 0.10 / —`；**2026-12-01** 起 `4 / 20 / 0.20 / —`。只有隐式缓存，输出含 thinking | [Google 11 月发布及 12 月切价公告](https://aistudio.google.com/docs/changelog#12-01-2026)、[Carbon 定价](https://aistudio.google.com/docs/pricing#gemini-4-carbon)、[Argon 定价](https://aistudio.google.com/docs/pricing#gemini-4-argon)。历史缓存读基价沿用 Fork 的 11 月核验，现行价格另有切价证据 |
| `google/gemini-cli` Gemini 3.6、3.7、3.8 Flash | Standard。保留至 **2026-12-31** 的 `0.75 / 3.75 / 0.075 / —`，**2027-01-01** 后才用 `1.50 / 7.50 / 0.15 / —`；不含缓存存储费。3.7 只继承已确认重定向后的节点，不添加无日期限制的 alias，3.8 保留 exact-only | [3.6](https://aistudio.google.com/docs/pricing#gemini-3.6-flash)、[3.8](https://aistudio.google.com/docs/pricing#gemini-3.8-flash)、[10 月 8 日 3.7 → 3.8 API 重定向](https://aistudio.google.com/docs/changelog#10-08-2026) |
| **新增** `google/gemini-cli` Gemini 3.5 Flash-Lite | **2026-07-21** GA 起 Standard `0.30 / 2.50 / 0.03 / —`；不再误用 3.5 Flash 的回退价，不含缓存存储费 | [GA](https://aistudio.google.com/docs/changelog#07-21-2026)、[计价](https://aistudio.google.com/docs/pricing#gemini-3.5-flash-lite) |
| **新增** `anthropic/claude-code` Claude Fable 5.1 / 5.2 | Standard Claude API 等价估算，不是订阅付款。**2026-09-01** 起 5.1 `10 / 50 / 0.25 / 12.50 (5m), 20 (1h)`；**2026-11-09** 起 5.2 `8 / 40 / 0.20 / 10 (5m), 16 (1h)`。不从模型名推断 Fast | [Anthropic 计价](https://platform.claude.com/docs/en/about-claude/pricing#model-pricing)、[5.1 发布](https://platform.claude.com/docs/en/release-notes/overview#september-1-2026)、[5.2 发布](https://platform.claude.com/docs/en/release-notes/overview#november-9-2026) |
| `anthropic/claude-code` Claude Haiku 5.5 | **2026-10-07** 发布。Standard 单请求全部输入（含缓存读写）**≤100,000**：`0.10 / 0.50 / 0.01 / 0.125 (5m), 0.20 (1h)`；**>100,000**：`0.50 / 2.50 / 0.05 / 0.625 (5m), 1.00 (1h)`，整次请求用长档 | [发布](https://platform.claude.com/docs/en/release-notes/overview#october-7-2026)、[长上下文](https://platform.claude.com/docs/en/about-claude/pricing#long-context-pricing)、[模型价表](https://platform.claude.com/docs/en/about-claude/pricing#model-pricing) |
| `anthropic/claude-code` Claude Sonnet 5.5 | **2026-09-28** 上线：`2 / 10 / 0.20 / 2.50 (5m), 4 (1h)`；**2026-10-07** 起缓存读改 `0.10`，其余不变 | [上线](https://platform.claude.com/docs/en/release-notes/overview#september-28-2026)、[缓存读降价](https://platform.claude.com/docs/en/release-notes/overview#october-7-2026)、[价表](https://platform.claude.com/docs/en/about-claude/pricing#model-pricing) |
| `anthropic/claude-code` Claude Sonnet 5 | **仅订正说明**，保留 `2 / 10 / 0.20 / 2.50 (5m), 4 (1h)`；删除虚假的 **2026-09-01** 涨价/到期标注，不补造原始启用日期 | [8 月 10 日官方取消涨价](https://platform.claude.com/docs/en/release-notes/overview#august-10-2026) |

真实用量优先的是 Antigravity Carbon。既有唯一 API 参考查找已能命中 Carbon 和 Neon；不为 Antigravity 复制模型表，本次修正 Carbon 费率并将跨产品回退明确标作 `estimated`，保持 `catalog_estimate`，不会把 [Antigravity 的订阅、额度或企业平面](https://antigravity.google/pricing/) 当作实际账单。其它已有唯一跨产品参考价的金额与归一化不变，同样不再标 `exact`。

## 3. 跳过及保留：逐组处置

| 范围 | 未采纳条目 | 理由 / 已核验证据 |
| --- | --- | --- |
| Alibaba / Qwen Code | **6 新**：`qwen3.5-flash`、`qwen3.5-plus`、`qwen3.6-plus`、`qwen3.7-max`、`qwen3.8-max`、`qwen4-max` | [百炼价表](https://help.aliyun.com/zh/model-studio/model-pricing) 按地域/部署区、上下文及缓存折扣，不能作为 [Qwen Code 所有认证方式](https://qwenlm.github.io/qwen-code-docs/en/users/configuration/auth/) 的统一 CNY 价；本地样本无该路由证据。不采纳不完整的 128K/256K 阶梯 |
| Anthropic / Antigravity、Claude Code | **2 新**：Antigravity 的 `claude-opus-5-5`、`claude-sonnet-5-5`；**1 同键**：Claude Code `claude-opus-5-5` | 不复制订阅产品的 API 影子价。现有 Opus 5.5 的官方价及发布日期继续保留，上游此条未带来源；5.1/5.2 显示名不自动证明点号是账单 SKU |
| DeepSeek | **1 新** `deepseek-v4-flash`；**4 同键** `deepseek-v4.1-flash`、`deepseek-v4-pro`、`deepseek-chat`、`deepseek-reasoner` | [现行官网](https://api-docs.deepseek.com/quick_start/pricing/) 确认 Flash/Pro 峰价、峰谷及 legacy Flash 重定向；上游用旧价覆盖现行别名，并丢失 `force_estimated` 与来源。V4 Pro 的 05-31/06-01/08-13 三档无法从已核验资料完整确认单价、生效时刻及峰谷适用范围；[V4.1 Flash 公告](https://api-docs.deepseek.com/news/news261017/) 还区分上线与正式计费时点（10-31 16:00 UTC），不硬填历史节点 |
| GitHub Copilot CLI / Amp | **12 新** Copilot：`claude-fable-5-1/-5-2`、`claude-haiku-5-5`、`claude-opus-5-5`、`claude-sonnet-5-5`、`gpt-6-astra/-luna/-sol`、`gpt-6.1-sol/-terra`、`gpt-6.2-astra/-sol`；**2 同键**：Copilot、Amp 的 `claude-sonnet-5` | [GitHub 专属 Token 价表](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing) 已存在：超额额度按 1 credit = USD 0.01，另有旧年度套餐与旧 premium requests。不能用上游 Claude/OpenAI 复制价倒推历史各账户生效期、服务档位或 TTL；本地无 Copilot 使用缺口证据。两个 Sonnet 5 的上游差异仅为影子价注释，不拿 Anthropic 的涨价公告重写 Copilot 或 Amp 的计价机制 |
| Google / Antigravity、Gemini CLI | **7 新**：Antigravity `gemini-3.6-flash`、`gemini-3.7-flash`、`gemini-3.8-flash`、`gemini-4-argon`、`gemini-4-carbon`、`gemini-4-hydrogen`、`gemini-4-neon`；**2 同键**：Gemini CLI `gemini-4-hydrogen`、`gemini-4-neon` | 保留唯一 API 参考，不复制套餐表或凭内部变体猜价。Hydrogen、Neon 的官方基价相同，无需删除来源或再新增价；Argon 重定向不增加 alias，12-15 不再额外切价 |
| Moonshot / Kimi Code | **2 新**：`kimi-k3.1-pro`、`kimi-k3.1-pro-highspeed`；**1 同键**：`kimi-k3` | [Kimi API](https://platform.kimi.com/docs/pricing/chat) 确认 K3 系列 API 独立 5m/1h 缓存写入及部分 SKU 的 Batch；不代表 Kimi Code 套餐或存量 token 的实际 TTL。产品、CNY 价格、切换日期、`kimi-k3.1` 路由缺充分证据，保留 Fork 既有估算逻辑 |
| xAI | **24 新**：`grok-4.20`、`grok-4.3`、`grok-4.5`、`grok-4.6`、`grok-4.7`、`grok-build-0.1` 分别复制至 `xai/{claude-code,copilot-cli,grok-cli,opencode}` | [Grok API](https://docs.grok.com/developers/pricing) 部分 SKU 明确在 **≥200K** 换档；不是 Grok Build 订阅、Copilot、OpenCode 的同档同价凭据。保留 Fork 单一 `xai/grok-build` 的既有估算和精确 4.20 变体，不采用上游跨产品表、通用 4.20 或未证实的 cache-write=输入价 |
| Zhipu / GLM | **4 新**：`glm-5.2`、`glm-5.3`、`glm-5.3-flash`、`glm-5.3-flashx` | [国内 BigModel](https://bigmodel.cn/pricing) 页面无法静态确认候选全量 CNY 价格和生效日；[国际 Z.AI](https://docs.z.ai/guides/overview/pricing) 能核到的是不同产品的 USD 价，不能反推国内人民币。Fork `zai/pi`、`opencode-go/pi` 独立保留 |
| OpenAI / Codex | **8 同键**：`gpt-5.6-sol`、`gpt-6-astra`、`gpt-6-luna`、`gpt-6-sol`、`gpt-6.1-sol`、`gpt-6.1-terra`、`gpt-6.2-astra`、`gpt-6.2-sol` | Fork 已独立实现长上下文、缓存写入、Fast/Priority 和 exact-only 护栏；不覆盖来源、档位或起点，也不把促销描述当历史费率；Ultrafast 见第 6 节 |

上游的 7 个 alias 未吸收：`claude-fable-5.1`、`claude-fable-5.2`、`claude-opus-5.5`、`claude-sonnet-5.5`（显示格式不证明请求 ID）；`deepseek-v4.1-flash-1017`（官方模型版本，不等同于受支持的请求名）；`grok-4-7`、`kimi-k3.1`（目标未加，路由待验证）。Fork 的 `claude-opus-4-5-20251101`、`claude-sonnet-4-5-20250929`、`grok-4.5-latest`、`grok-code-fast-1`、`grok-build`、`deepseek-v4-flash`、`deepseek-v4-flash-vision-exp` 均未变。

Fork 的 21 个独有常规模型键：`custom/deepseek-chat` 与 `opencode-go/deepseek-chat` 各 4（`deepseek-chat`、`deepseek-reasoner`、`deepseek-v4-pro`、`deepseek-v4.1-flash`）；`opencode-go/pi` 3（`claude-haiku-5-5`、`glm-5.3`、`gpt-5.6-luna`）；`opencode/opencode` 2（`deepseek-v4.1-flash-free`、`glm-5.3-flash-free`）；`xai/grok-build` 7（`grok-4.20-0309-{non-reasoning,reasoning}`、`grok-4.20-multi-agent-0309`、`grok-4.3`、`grok-4.5`、`grok-4.6`、`grok-build-0.1`）；`zai/pi/glm-5.2` 1。历史免费 SKU 另计。没有修改 `identity.ts`、`rawModel`、`pricingModelKey`、`costEvidence`、`costSource` 契约、Worker 权威配置、历史重算或回滚程序。

## 4. 真实本地用量：只读复核

现有 CLI 本地 7 日报告（**2026-12-03 至 2026-12-09**）出现 Codex/Pi 及 Antigravity。以同一批本机 Antigravity 用量事实分别运行基线和新目录/计算器；不上传日志、项目路径或设备身份。金额为本地 API 等价估算，不是 D1 已存金额或订阅账单。无权限依据将该样本外推至其它设备。

| 匿名设备 | 模型 | 本地使用日 | 原 USD | 新 USD | 差值 USD |
| --- | --- | --- | ---: | ---: | ---: |
| `local-01` | Gemini 4 Carbon | 2026-12-04 | 3.9858 | 7.9716 | +3.9858 |
| `local-01` | Gemini 4 Carbon | 2026-12-05 | 5.8185 | 11.6371 | +5.8186 |
| `local-01` | Gemini 4 Neon | 2026-12-03、07、09 | 21.3740 | 21.3740 | 0.0000 |

Carbon 合计 `9.8043 → 19.6087 USD`，`+9.8044`（按 breakdown 四位小数舍入）；Carbon 和 Neon 都从 `exact` 改为 `estimated`。此 Antigravity 样本已知价格覆盖率 **100% → 100%**，无未知模型；修好的是费率和证据标签，**不是生产覆盖率提升**。

## 5. 历史费用：隔离 D1 dry-run

现有脚本只读路径执行 `PRAGMA`、`SELECT`，默认不进 apply 分支；`--apply --yes` 和显式回滚均未调用。未查询生产 D1。在 C 线 worktree 独立本地 D1 中加载了匿名合成样本，实际运行（只在独立、空的本地 D1 复现，不可换成 `--remote`）：

```bash
corepack pnpm --filter @aiusage/worker exec wrangler d1 migrations apply aiusage-db --local
corepack pnpm --filter @aiusage/worker exec wrangler d1 execute aiusage-db --local --file scripts/fixtures/pricing-c-dry-run.sql
corepack pnpm --filter @aiusage/worker run db:recalculate -- --local --dry-run \
  --device fixture-c --from 2026-11-30 --to 2026-12-02
```

| 设备 | 用量日 | 模型 | 原 USD | 新 USD | 差值 USD |
| --- | --- | --- | ---: | ---: | ---: |
| `fixture-c` | 2026-11-30 | Gemini 4 Carbon | 12.10 | 12.10 | 0.00 |
| `fixture-c` | 2026-12-01 | Gemini 4 Carbon | 12.10 | 24.20 | +12.10 |
| `fixture-c` | 2026-12-02 | Gemini 4 Carbon | 12.10 | 24.20 | +12.10 |
| `fixture-c` | 2026-12-02 | Claude Fable 5.2 | 缺价 | 48.20 | +48.20（原存储金额 0，不是免费） |
| `fixture-c` | 2026-12-02 | `gemini-3.8-flash-tiered` | 缺价 | 缺价 | 不适用 |
| | | **合计** | **36.30** | **108.70** | **+72.40** |

已知覆盖率 **60% → 80%**（15M 合成 Token 中 9M → 12M 可计价，提升来自 Fable 5.2 的缺价修复）；未知从 2 行降到 1 行，内部 `-tiered` 未强行补价。`appliedBatches=0`，两张费用表的完整排序查询前后字节一致（SHA-256 `230fd37a8a335239cc475d6b73f97e4a7f156d23aac9f6c1d81505af762bcf5c`）。本机 Wrangler 首次并发连接本地 SQLite 遇到 `SQLITE_BUSY_RECOVERY`，重试只读命令后成功；未修改脚本。若环境代理提示混入 `--json` 输出，可仅在本地命令子 shell 取消代理。

**建议：不执行生产重算。** 经另行授权，优先对明确有 Carbon 的 Antigravity 设备，从 **2026-12-01** 到最近已完整同步日按设备/产品/模型做有界只读预览，按需要复核 Argon 同期、Sonnet 5.5 缓存读 **09-28～10-06**、Haiku 5.5 **10-07 起**及三个新增确切 SKU 的缺价或误价行。不要用平均请求规模覆盖具备逐请求证据的历史费用；不计划回刷尚未生效的 Gemini 3.x 价格。不采集/重写厂商实付或未知等级，不执行全库重算。

## 6. 依赖与兼容性

- **E 线**：[OpenAI GPT-6.2 Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra) / [Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol) 核验 Ultrafast 是同上下文档 Standard 的 **3×**（截至 2027-02-28 Pacific），**2027-03-01 00:00 Pacific** 起 **6×**。需逐请求时间、适用 SKU 和明确 tier；无时间/等级不得用未来倍率或配置默认值倒推。C 未实现解析、倍率或日期代码；Anthropic Fable 5.2 Fast 同样未从日志推断。
- **G 线**：后续核实 AGY/Antigravity 内部 ID、`:high`、`-tiered`、命名空间、DeepSeek 历史重定向时点、实际网关及账单证据；保留 raw/pricing 身份。禁止仅凭模型显示名跨产品继承账单、删除不明变体或补零价。Google 公告的新旧 API 自动路由没有被泛化成跨产品 alias。
- **A 线**已通知：顶层字段仍是基价，`price_changes` 含后续节点。旧 CLI/只读 JSON 消费者忽略新字段时仍可读，但可能展示旧基价（尤其 Carbon、Argon）或把历史 Sonnet 缓存读基价当现价；需要升级支持日期节点的消费端。Worker/API 和新 CLI 复用同一 TS 价表；现有 D1 行不自动迁移。定价按用量日，不声称可重建供应商时区边界的逐请求账单。
- 未改 Dashboard、同步入口或大规模路由，未部署 Worker、未发布 CLI、未改远端定价配置、未写生产 D1。

## 7. 验证与生成

- 仓库锁定 pnpm 10.6.5（Corepack），`pnpm -r lint` 即全仓 `tsc --noEmit`；`pnpm turbo build`、`pnpm -r test`。新 shared 套件在基线 12 失败 / 1 通过，更新后 13 通过。验证了生效前/当日/后、未来节点当前不提前、100K 边界及聚合估算、缓存读写两种 TTL、合成 CNY FX、未知/免费区分、Worker 实付优先及 Fork 既有回归。
- 运行 `corepack pnpm --filter @aiusage/pricing build` 从 shared TS 生成 `packages/pricing/catalog.json`；测试以逐字节比较防止漂移。Turbo 显式缓存目录产物，pricing 和 CLI 都直接读 shared 源码，不需要 CLI 等待定价 JSON；Worker build 仍依赖 Dashboard 构建，不引入独立发布或部署步骤。
- **GO：人工 Review。NO-GO：自动合并、部署、发布、历史生产写入。**
