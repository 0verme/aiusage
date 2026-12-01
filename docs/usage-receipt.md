# AI 消费小票 / AI Usage Receipt

| 桌面端 | 移动端 |
| --- | --- |
| ![桌面端小票预览](assets/receipt/preview-1440.webp) | ![移动端小票预览](assets/receipt/preview-390.webp) |

[完整移动端打印机及小票](assets/receipt/full-390.webp) · [实际导出的 PNG](assets/receipt/aiusage-receipt-20261126.png) · [出纸与撕取动图](assets/receipt/print-and-tear.gif)

## 打印、筛选与分享

从看板右上角打开消费小票。每日小票默认使用最近有用量明细的日期。选择周、月或年时，日期控件指定该周期内的任意一天。自然周为周一至周日，自定义日期包含首尾两天。Worker 使用 UTC 日历计算窗口，按 CLI 上传的设备用量日期分组，不把各设备的历史记录重新切分到同一时区。

选择「沿用看板筛选」可带入已选工具、模型、设备与项目，并沿用当前的模型别名设置。在「筛选与打印选项」中可选项目，或直接使用看板日期与筛选。小票的调整只在本次弹窗内生效。刷新按钮可重新查询已选时段，纳入迟到的设备用量。

滚动纸面查看明细，向下拉动底边撕纸。键盘可用 Tab 切换控件、Enter 撕取或保存、Esc 关闭。系统开启减少动态效果时直接显示纸面。保存按钮生成三倍分辨率的整张 PNG。支持文件分享的浏览器会打开系统分享面板，其余浏览器下载图片。PNG 生成失败时可打开独立纸面，通过浏览器保存或打印。

默认图像仅包含站点品牌、当前部署地址、统计维度及汇总数据。设备和项目筛选默认只打印数量。主动勾选打印名称后，会使用当前公开可见的标签。装饰条码对应日期编号。

## 核对用量与费用

- 小票和看板使用同一 Overview、筛选条件、模型合并及 Pricing Truth。Token 总量取现有互斥桶之和。缓存读取、缓存写入分别列出，输出包含推理。仅能记录事件的来源缺少 Token 指标时显示破折号。模型按已知金额排序，超过五个时展示前四个，其余模型的 Token 和费用合并到末行。
- 「API 等效估算费用」描述所记录调用按 API 口径的用量价值，订阅实际扣款需以供应商账单为准。明确免费可显示零。破折号表示没有可信费用；星号表示部分记录已定价。来源未验证的非零历史金额另外列出，保留与看板历史金额的对应关系。Token 定价覆盖率继承 Overview 的覆盖定义。模型行使用紧凑 Token 和美元分位显示，核对使用未格式化的汇总值。
- T+1 同步期间，有记录只能证明已收到部分设备的数据。每个已收快照都有完整性标志，系统缺少所有预期设备逐日上报的证明。没有快照、已收快照中无匹配记录、未验证快照各有对应状态。连续天数以最后有记录的日期为基准，仅在热力图覆盖足够历史时展示。Demo、API 异常及对账失败时均无图片导出入口。
- 小票沿用公开 Overview。新增的 `range=latest` 和 `range=custom&startDate=YYYY-MM-DD&endDate=YYYY-MM-DD` 返回精确日期边界，采用 `no-store`。模型附带已知金额、未验证金额和已定价行数。部署时一并更新 Worker 及 Dashboard。无新增依赖、配置项或数据库迁移。

## Example and browser support

The previews use a local Worker running anonymized November 2026 usage rows. On November 26, six models accounted for **98,734,759 tokens**. Known cost was **USD 30.2703** and **779,467 tokens** had no price. The original PNG displays the known subtotal rounded to cents. The full mobile image joins two scroll positions from the same viewport.

Receipts use the browser’s native dialog, SVG, Canvas and Pointer Events. Native file sharing requires the browser and operating system to accept PNG files, typically in a secure context. Download and print are available as fallbacks. Images are generated locally and the host name follows the deployment.
