# TrafficSim Web

> 浏览器里的交通与人流**仿真推演平台**：一个确定性内核，三个场景包 ——
> 大型综合建筑人流、仓储设施设备运行、真实道路交叉口人车通行。
> 自带 9 个用公开真实数据做的案例，并且可以用**案例文件**接入你自己的数据。

参数可调、结果可复现、方案可并行推演、指标有解析校核。纯前端运行（Vite + TypeScript + Three.js），仿真跑在 Web Worker 里；同一份内核也能在 Node 里无界面批量跑。

```bash
npm install
npm run dev       # http://127.0.0.1:5174
npm test          # 153 个自动化测试
npm run build     # 类型检查 + 生产构建

node scripts/run-case.mjs --list                                   # 全部预设与真实数据案例
node scripts/run-case.mjs --preset intersection/toronto-kennedy-finch-am --seeds 3
node scripts/make-case.mjs help                                    # 把自己的数据转成案例文件
```

---

## 三个场景

| 场景 | 核心算法 | 主要指标 | 典型问题 |
| --- | --- | --- | --- |
| **道路交叉口 · 人车通行** | IDM 跟驰、MOBIL 换道、HCM 临界间隙、Webster/感应/Max-Pressure 三种信号控制、冲突点让行、行人过街相位 | HCM 控制延误与 LOS、95% 排队长度、通过量、人均停车、行人等待、冲突暴露 (PET)、CO₂ | 周期多长最优？保护左转值不值？红灯右转对行人的代价？自适应控制能赢多少？ |
| **大型综合建筑 · 人流** | 社会力模型 + Weidmann 基本图锚定、楼层势场、Logit 出口选择、多服务员排队（安检/闸机/扶梯/出口门）、疏散预动作 | Fruin LOS 与 95% 密度、安检等待与排队、扶梯等待、入口到目的地步行时间、RSET₉₅/₉₉、出口流率 | 安检开几条通道？中庭多宽不拥堵？扶梯够不够？疏散要多久？ |
| **仓储设施 · 设备运行** | 栅格许可运动、WHCA\* 多机器人路径规划（时空预约表）、四种任务调度规则、ABC 货位、电量调度 | 拣选行吞吐、订单吞吐与 95% 周转、AMR 利用率、工位利用率、积压与超期率、拥堵热力 | 加机器人到第几台开始不划算？调度规则换一个值多少？巷道该多宽？货位优化的收益？ |

每个场景内置 5 个参数化预设方案（基准 / 高峰 / 过饱和或拥堵 / 脉冲 / 对照）和 3 个真实数据案例，可直接一键对比。

## 真实数据案例

页眉“方案”下拉里的“真实数据案例”分组。每个案例在左栏“数据”标签页上显示来源、许可、取数口径，以及**哪些是实测、哪些是假设**。

| 场景 | 案例 | 数据（发布方 · 许可） | 接入了什么 |
| --- | --- | --- | --- |
| 交叉口 | 多伦多 Kennedy Rd / Finch Ave E · 早高峰、晚高峰 | 多伦多市转向量计数 · OGL-Toronto；车道数来自 OpenStreetMap · ODbL | 分进口分转向流量、各横道行人、车型比例、15 分钟需求曲线、车道数 |
| 交叉口 | 多伦多 Bay St / Dundas St W · 晚高峰 | 同上 | 同上（市中心路口：每小时 4000+ 过街行人，左转近乎禁行） |
| 建筑 | 墨尔本 Bourke St Mall · 工作日午间、周六午后 | 墨尔本市行人计数系统 · CC BY 4.0 | 逐小时客流曲线与到达强度 |
| 建筑 | 纽约 Grand Central-42 St · 晚高峰进站流 | MTA 地铁逐小时客流 · NY Open Data | 逐小时进站量 + **自定义两层站厅平面**（闸机 → 扶梯 → 站台上车） |
| 仓储 | UCI Online Retail 订单画像 · 平均日、旺季 P95 日 | UCI ML Repository · CC BY 4.0 | 52.9 万条订单行 → 到达曲线、日波动分位、SKU 热度曲线 |
| 仓储 | MAPF 基准图 warehouse-10-20-10-2-1 | Moving AI Lab · ODC-By | 161×63 栅格地图直接作为仓库布局 |

三个路口案例是第一次与现场数据的定量对照：仿真通过量与实测计数相差 1% 以内（见 [VALIDATION.md](docs/VALIDATION.md)）。数据来源与取数方式的完整清单见 [DATA-SOURCES.md](docs/DATA-SOURCES.md)。

## 接入自己的数据

不用改代码。把数据转成一个 JSON **案例文件**，导入即可：

```bash
# 15 分钟转向量计数表 → 交叉口案例
node scripts/make-case.mjs tmc --in counts.csv --from 07:30 --to 09:30 --lanes 4 --out cases/x.case.json
# 闸机 / 客流计数序列 → 建筑人流案例
node scripts/make-case.mjs counts --in gate-counts.csv --from 17:00 --to 20:00 --out cases/y.case.json
# 订单行流水 → 仓储需求与 SKU 热度
node scripts/make-case.mjs orders --in order-lines.csv --day p95 --out cases/z.case.json
# 文本栅格图 / MAPF .map → 仓库布局；楼层平面 JSON → 建筑布局
node scripts/make-case.mjs gridmap --in layout.map.txt --out cases/w.case.json
node scripts/make-case.mjs plan --in floor.plan.json --out cases/f.case.json

node scripts/run-case.mjs cases/x.case.json --check              # 校验
node scripts/run-case.mjs cases/x.case.json --seeds 3            # 命令行推演
```

然后在界面左侧 **数据 → 导入案例**。被数据取代的滑块会置灰，其余参数照常可调、可扫描；**导出当前** 把调好的方案连同数据与种子存回案例文件。`examples/` 里有每种输入的样例。完整说明（格式、每个场景要准备什么数据、校验信息对照、目前接不进来的东西）见 **[DATA-INTEGRATION.md](docs/DATA-INTEGRATION.md)**。

## 为什么是"一个内核 + 三个场景包"

三个领域在**需求生成、空间索引、势场寻路、排队服务台、确定性时钟、指标采集、热力图、参数扫描、渲染管线**上完全重合；差异只在**运动模型、拓扑、控制逻辑**三层——正好做成插件。

于是：加一个新场景（轨道站台、航站楼、港口堆场）= 写一个 `ScenarioModule`（参数 schema + KPI schema + 预设 + 工厂），**渲染、图表、LOS 分级、参数扫描、CSV 报告、案例文件导入导出全部自动获得**。

完整论证与模块边界见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 推演，不只是动画

- **确定性**：`(场景, 参数与案例数据, 种子)` 决定全部结果。倍速、掉帧都不影响结论；复现一次运行只需一个案例文件。
- **并行扫描**：单因子响应曲线 / 参数化预设排名 / 真实数据案例对比 / 重复试验，按 CPU 核数分片到多个 worker，报 **均值 ± 95% 置信区间**（配对种子设计），可导出 CSV。
- **解析校核并列输出**：Webster 延误、Erlang-C (M/M/c) 等待、Little 定律残差——仿真值旁边就是解析值，背离了一眼能看见。
- **实测并列输出**：案例文件里的现场实测指标（`observed`）显示在对应 KPI 旁边。
- **预热窗口**：默认前 300 s 不计入指标；报告口径用时间均值而非平滑瞬时值。

详见 [docs/EXPERIMENTS.md](docs/EXPERIMENTS.md)。

## 实测性能（稳态，单核 Node 24）

| 场景 | 规模 | 实体数 | 实时倍率 |
| --- | --- | --- | --- |
| 交叉口 | 1600 veh/h | 95 | ≈3970× |
| 交叉口 | 3800 veh/h（Kennedy / Finch 案例，4 车道） | 60–190 | ≈1300–2500× |
| 交叉口 | 6400 veh/h 过饱和 | 229 | ≈1960× |
| 建筑人流 | 4800 P/h | 1382 | ≈35× |
| 建筑人流 | 12000 P/h | 3887 | ≈8× |
| 仓储 | 24 台 AMR | 24 | ≈14× |
| 仓储 | 48 台 AMR | 48 | ≈5× |

## 验证状态

153 个自动化测试全部通过，覆盖：与解析解对照（IDM 平衡间距、Webster 周期公式、M/M/1 与 Erlang-C 等待、Weidmann 基本图、Little 定律）、安全不变量（信号冲突相位、MAPF 无同格无对穿、车辆不重叠）、可复现性（同种子逐位一致、不同种子必然不同）、契约健全性与响应单调性，以及数据接入（案例文件校验与往返、实测曲线归一、分进口几何、栅格地图、楼层平面连通性审计、9 个内置案例逐个构建运行）。

**行人模型的已知边界**：门洞单向通过能力已校到设计规范范围（1.2–1.3 人/米·秒），通道里实际走出的速度比 Weidmann 曲线低 8–16 %（`scripts/bench-bottleneck.mjs`、`scripts/bench-fd.mjs` 可复现）；此前长期不通过的 Bourke St 周六案例（5100 P/h）现在 3 个种子全程稳定。仍然不对的：宽门两股人流对顶时的通过量约为单向的一半，1 m 门不能双向通行；排队比真实人群松一倍；报告的人群密度在靠墙处偏低且上限约 2.5 人/m²；店铺没有容量上限。详见 VALIDATION.md 7.1、7.2 与第八节。

**与现场数据的对照刚起步**：三个路口案例的通过量已与实测计数对上，但延误、排队没有对应的实测值，信号配时也不是实测方案；行人与仓储尚未与任何轨迹数据做定量标定。真实数据案例在这一版里还抓出了 13 个模型缺陷（均已修复并加了回归测试），诚实清单见 [docs/VALIDATION.md](docs/VALIDATION.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | 路线取舍论证、数据契约、确定性、线程模型、实测性能 |
| [ALGORITHMS.md](docs/ALGORITHMS.md) | 每个算法的选型理由、实现位置、已知局限、文献 |
| [DATA-INTEGRATION.md](docs/DATA-INTEGRATION.md) | **自定义数据接入**：案例文件格式、转换脚本、校验与运行、边界 |
| [DATA-SOURCES.md](docs/DATA-SOURCES.md) | 内置案例用了哪些数据（含许可与取数方式）、其它可用公开数据源 |
| [EXPERIMENTS.md](docs/EXPERIMENTS.md) | 可视化管线、指标口径、推演模式 |
| [VALIDATION.md](docs/VALIDATION.md) | 校核结果、与实测对照、开发中抓到的真实缺陷、未验证部分 |
| [ROADMAP.md](docs/ROADMAP.md) | 产品化里程碑、商业化形态、技术债 |

## 代码结构

```
src/core/        场景无关内核：RNG、时钟、栅格/势场、空间索引、指标、需求、快照、案例文件
src/models/      行为模型库：行人(社会力)、车辆(IDM/MOBIL)、信号、MAPF、调度、服务台、车道网
src/scenarios/   三个场景包：各自 schema.ts（参数/指标/预设）+ data.ts（数据校验）+ scenario.ts（模型）+ index.ts
                 catalog.ts 管理可选的预设与案例（包自带 + 内置案例 + 本次导入）
src/cases/       9 个内置真实数据案例（JSON，带来源与许可）
src/worker/      仿真线程：交互模式（发帧）+ 批量模式（只回 summary）
src/viz/         渲染器：只认 WorldDescriptor + SnapshotData，不认领域概念；程序化实体模型、帧间插值、
                 步态 / 车灯 / 信号灯等显示层动画
src/ui/          外壳：运行状态（app.ts）、schema 驱动的参数面板、数据面板、uPlot 图表、时间轴、推演 runner、
                 标签页与浅色/深色主题
tests/           153 个测试：内核 / 模型 / 信号配时 / 行人涌现行为（门洞、让行、基本图）/ 显示层 / 场景集成 / 数据接入
scripts/         make-case.mjs（数据 → 案例）、run-case.mjs（校验 + 无界面推演）、bench-bottleneck.mjs / bench-fd.mjs（行人引擎基准）、fetch-osm.mjs
examples/        每种输入数据的样例，以及由它们生成的案例文件
```

仿真内核构建产物是独立的 168 kB chunk（含内置案例数据）且**不依赖 DOM / Three.js**，`scripts/run-case.mjs` 就是直接在 Node 里跑它。

## 数据与许可

- 代码：MIT（见 `LICENSE`）
- 内置案例只包含公开数据的**派生聚合量**（转向表、曲线点、基准栅格图），各自的发布方与许可写在案例文件的 `meta` 里并显示在界面上：Open Government Licence – Toronto、CC BY 4.0（墨尔本市、UCI）、ODC-By（Moving AI Lab）、ODbL（OpenStreetMap，署名 "© OpenStreetMap contributors"）、NY Open Data（MTA，数据集未单列许可条款）。对外再分发前请逐一复核。
- 原始下载不进仓库（`scripts/fetch-osm.mjs` 的输出默认被 `.gitignore` 排除）；用自有数据生成的案例文件建议放 `cases/private/`（同样已排除）。
- 几个常用轨迹数据集为非商用授权，商用前请逐一复核 —— 详见 [DATA-SOURCES.md](docs/DATA-SOURCES.md)。
