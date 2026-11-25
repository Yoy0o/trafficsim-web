# 公开数据源与接入方式

> 许可证一栏务必在商用前自行复核：几个常用轨迹数据集是 **非商用 (NC)** 授权，可用于标定验证但不能直接打包进商业交付物。
> 本仓库只内置**派生聚合量**（一张转向表、十来个曲线点、一张基准栅格图），不内置原始下载；每个内置案例的来源、许可与取数口径都写在案例文件的 `meta` 里，并显示在界面的“数据”面板上。
> 自己的数据怎么接：见 [DATA-INTEGRATION.md](DATA-INTEGRATION.md)。

---

## 〇、内置案例实际使用的数据（2026-11-25 取数）

| 内置案例 | 数据集 | 发布方 / 许可 | 取了什么 | 怎么取 |
| --- | --- | --- | --- | --- |
| 交叉口 · Kennedy Rd / Finch Ave E 早、晚高峰 | Traffic Volumes – Multimodal Intersection Turning Movement Counts，count_id 109732（2024-06-11，14 h 视频计数） | City of Toronto · **Open Government Licence – Toronto** | 逐 15 分钟、分进口分转向分车型流量 + 各横道行人 | CKAN `datastore_search`，resource `262469c2-abfe-4756-9068-4ea5c7ba1af7`，`filters={"count_id":109732}` |
| 交叉口 · Bay St / Dundas St W 晚高峰 | 同上，count_id 113697（2025-10-15） | 同上 | 同上 | 同上 |
| 上述路口的车道数与限速 | OpenStreetMap（`lanes` / `turn:lanes` / `maxspeed`） | © OpenStreetMap contributors · **ODbL** | 每进口车道数、限速（人工读取后写入案例） | `npm run fetch-osm -- --lat 43.8012682 --lon -79.2965988 --radius 160` |
| 建筑 · Bourke St Mall 工作日 / 周六 | Pedestrian Counting System (counts per hour)，传感器 1 + 2（Bourke Street Mall North / South），2026-10-14、2026-10-17 | City of Melbourne · **CC BY 4.0** | 逐小时双向行人计数 | Opendatasoft API `…/pedestrian-counting-system-monthly-counts-per-hour/records?where=sensing_date=date'2026-10-14' and location_id in (1,2)` |
| 建筑 · Grand Central-42 St 晚高峰进站流 | MTA Subway Hourly Ridership: 2020-2024，station_complex_id 610，2024-10-16 | Metropolitan Transportation Authority · New York State Open Data（数据集未单列许可条款，商用前请复核） | 逐小时进站量 | Socrata `data.ny.gov/resource/wujg-7c2s.json`，`$select=transit_timestamp,sum(ridership)`，按 `transit_timestamp` 分组 |
| 仓储 · Online Retail 订单画像（平均日 / P95 日） | Online Retail（Daqing Chen，LSBU），DOI 10.24432/C5BW33 | UCI Machine Learning Repository · **CC BY 4.0** | 528,886 条有效订单行 → 逐小时到达曲线、日行数分位、SKU 热度曲线 | `archive.ics.uci.edu/static/public/352/online+retail.zip`（23.7 MB），导出四列 CSV 后 `make-case.mjs orders` |
| 仓储 · MAPF 基准图 | MAPF Benchmarks `warehouse-10-20-10-2-1.map`（Stern et al., SoCS 2019） | Moving AI Lab · **Open Data Commons Attribution (ODC-By)** | 161×63 障碍栅格 | `movingai.com/benchmarks/mapf/warehouse-10-20-10-2-1.map.zip` → `make-case.mjs gridmap` |

每个案例里**哪些是实测、哪些是假设**写在其 `meta.caveats` 中，归纳起来：

- 路口：流量、转向、行人、车型比例、时变曲线为实测；车道数与限速来自 OSM；**信号配时不是实测**（由流量自动配时）。
- Bourke St Mall：到达强度与时变形态为实测的**步行街断面流量**，不是某栋建筑的进门客流；建筑几何为参数化商业体。
- Grand Central：逐小时进站量为实测；**站厅平面是示意几何**，站厅分担系数 1/3 是假设；只模拟进站流。
- Online Retail：订单到达曲线、日波动、SKU 热度为实测；“一行 = 一次到站”和仓库布局是设定。
- MAPF 基准图：地图为公开基准；工位/充电位位置、订单量、机队规模是设定。

这些数据集都还有大量可以直接换着用的记录：多伦多有 6449 个路口的最新计数（按 `location_name` 或 `count_id` 取），墨尔本有 90+ 个行人传感器、两年逐小时数据，MTA 有全部 420+ 个车站综合体。换一条记录重跑同一条 `make-case` 命令即可得到新案例。

---

## 一、道路交叉口

### 1.1 路网几何

| 数据 | 内容 | 许可 | 接入方式 |
| --- | --- | --- | --- |
| **OpenStreetMap** / Overpass API<br>`https://overpass-api.de/api/interpreter` | 路网拓扑、车道数 (`lanes`)、转向限制 (`turn:lanes`)、信号点 (`highway=traffic_signals`)、人行横道 | **ODbL**（需署名 + 衍生库共享） | ✅ `scripts/fetch-osm.mjs` 拉取，读出每进口车道数与限速填入案例（`data.lanes`）；⬜ 自动转 `LaneSpec[]` 未做 |
| **ASAM OpenDRIVE** (`.xodr`) | 车道级参考线、宽度、连接关系 | 规范开放，数据视来源 | `LaneNetwork` 的结构（有向中心线 + 显式连接）即按此约定设计，导入无需中间层 |
| **SUMO** `net.xml` | 已成熟的车道网与连接 | EPL-2.0（工具） | 同上，一对一映射 |
| 高德/百度开放平台 | 国内路网与实时路况 | 商用需授权，有配额 | 需自备 key；注意 GCJ-02 坐标偏移 |

**国内注意事项**：中国地区地图数据受测绘法规约束；OSM 数据在国内区域完整度与精度不均。生产项目建议使用有资质的商业底图，并注意 GCJ-02/WGS-84 坐标转换。

### 1.2 流量需求

| 数据 | 内容 | 许可 | 接入 |
| --- | --- | --- | --- |
| 转向量调查 (TMC) | 各进口 左/直/右 小时量 | 项目自有 | ✅ `make-case.mjs tmc` → `data.turns`（宽表 / 长表均可） |
| **多伦多开放数据 TMC** `https://open.toronto.ca/dataset/traffic-volumes-at-intersections-for-all-modes/` | 6449 个路口、15 分钟粒度、分转向分车型 + 行人 + 自行车 | Open Government Licence – Toronto | ✅ 内置 3 个案例；CKAN API 原样可喂给 `make-case.mjs tmc` |
| **英国 DfT 路段流量** `https://roadtraffic.dft.gov.uk` | 逐年逐点分车型流量 | OGL v3（开放） | 作为流量与车型比例的量级参考 |
| **Caltrans PeMS** `https://pems.dot.ca.gov` | 加州高速 5 分钟粒度流量/占有率/速度 | 注册后可用 | 标定需求时变曲线 |
| **纽约市开放数据** `https://data.cityofnewyork.us` | 路口流量计数、信号配时清单 | 公共领域 | 配时方案对照 |
| **GTFS / Mobility Database** `https://gtfs.org`, `https://mobilitydatabase.org` | 公交线路与时刻 | 多为开放 | ⬜ 公交专用道/停靠场景 |

### 1.3 行为标定与验证（轨迹级）

| 数据集 | 内容 | 许可 | 用途 |
| --- | --- | --- | --- |
| **highD / inD / rounD / exiD** `https://levelxdata.com` | 德国无人机俯拍车辆轨迹（inD = **交叉口**，rounD = 环岛） | **研究用途免费，商用需授权** | 标定 IDM/MOBIL 参数、验证间隙接受分布、SSM 分布 |
| **NGSIM** (FHWA) `https://data.transportation.gov` | 美国高速/干道车辆轨迹 | 公共领域 | 经典跟驰标定集 |
| **pNEUMA** `https://open-traffic.epfl.ch` | 雅典城区无人机群多模式轨迹 | CC BY-NC-SA | 城市路网宏观基本图 |
| **Argoverse / Waymo Open / nuScenes** | 自动驾驶感知轨迹 | 各自条款（多为非商用） | 转向轨迹形态参考 |

**标定建议口径**：用 inD 的交叉口轨迹拟合 (T, s₀, a, b) 与临界间隙分布，再用本平台的"Webster 解析延误 vs 仿真延误"做交叉验证（见 VALIDATION.md）。

---

## 二、大型综合建筑（人流）

### 2.1 几何

| 数据 | 内容 | 接入 |
| --- | --- | --- |
| **IFC / BIM** (buildingSMART) | 楼板、墙、门、楼梯、扶梯 | 取 `IfcSpace`/`IfcWall`/`IfcDoor` 的平面轮廓，导出为楼层平面 JSON（`data.plan`：walls / zones / doors / portals）；✅ 平面导入与连通性审计已实现，⬜ IFC 解析器未内置 |
| **IndoorGML** (OGC) | 室内拓扑与连通性 | 直接映射到楼层场目标点与 `Portal[]` |
| **OSM indoor / Simple Indoor Tagging** | 公开场馆室内平面 | ODbL；完整度有限 |
| CAD (DXF) 图层 | 墙线/店铺边界 | 按图层过滤后多边形栅格化 |

> 栅格化后务必检查门洞连通性：导入图纸最常见的问题是门洞与栅格不对齐导致区域不可达。本项目的 `nearestFreeCell` 恢复机制和 `rescued` 计数就是为此设的哨兵。

### 2.2 客流需求

| 数据 | 内容 | 接入 |
| --- | --- | --- |
| 商场客流计数器 / WiFi / 摄像头 OD | 逐 15 min 进出客流、停留时长 | ✅ `make-case.mjs counts` → `arrivalRate` + `data.profile`；`dwellMean` 手设 |
| **墨尔本行人计数系统** `https://data.melbourne.vic.gov.au` | 90+ 传感器逐小时双向计数 | ✅ 内置 2 个案例（CC BY 4.0） |
| **MTA 地铁逐小时客流** `https://data.ny.gov` | 420+ 车站综合体逐小时进站量 | ✅ 内置 1 个案例 |
| 闸机/POS 流水 | 到达强度与波峰 | 同上 |
| 手机信令 OD | 宏观到访量 | 用于总量标定 |

### 2.3 行人行为标定与验证

| 数据集 | 内容 | 许可 | 用途 |
| --- | --- | --- | --- |
| **Jülich 行人动力学数据库** `https://ped.fz-juelich.de/da` | 受控实验：走廊、瓶颈、交叉流的轨迹与基本图 | 多为 CC BY（逐集核对） | **最重要**：验证速度-密度基本图与瓶颈比流量 |
| **ETH / UCY**（Hotel, Zara, University） | 真实场景行人轨迹 | 研究用途 | 避让行为、期望速度分布 |
| **Grand Central Station** 轨迹 | 大厅高密度人流 | 研究用途 | 大空间交叉流 |
| **Stanford Drone Dataset** `https://cvgl.stanford.edu/projects/uav_data/` | 校园多模式俯拍轨迹 | 研究用途 | 混合人车交互 |

### 2.4 规范与设计口径

- **Fruin LOS**（步道/楼梯/排队三套分级）—— 本项目内置步道分级
- **SFPE Handbook of Fire Protection Engineering** —— 疏散工程（预动作时间、比流量、RSET/ASET）
- 《建筑设计防火规范》GB 50016、《消防安全疏散》相关条文 —— 疏散宽度与距离指标（本项目输出物理量，不做法规判定）

---

## 三、仓储设施

公开数据最稀缺的一类，务实做法是"布局自带生成器 + 客户 WMS 导出数据接入"。

| 数据 | 内容 | 接入 |
| --- | --- | --- |
| **客户 WMS 库位导出 (GeoJSON/CSV)** | 库位坐标、巷道、工位、充电位 | 栅格化成文本图后 ✅ `make-case.mjs gridmap` → `data.map`；⬜ GeoJSON 直读未做 |
| **订单流水 (WMS/OMS)** | 逐小时订单量、单均行数、SKU 热度分布 | ✅ `make-case.mjs orders` → `orderRate` + `data.profile` + `data.pickCurve` |
| **UCI Online Retail** `https://archive.ics.uci.edu/dataset/352/online+retail` | 54 万条真实零售订单行（CC BY 4.0） | ✅ 内置 2 个案例 |
| **MAPF 基准地图** `https://movingai.com/benchmarks/mapf/` | 标准多机器人路径规划地图与场景 | ✅ `.map` 文件可直接导入，内置 1 个案例；⬜ `.scen` 起终点场景回放未做 |
| **MAPF 竞赛/跟踪** `https://tracker.pathfinding.ai` | 规划器横评 | 对标规划质量 |
| **Robotic Warehouse (RWARE)** `https://github.com/semitable/robotic-warehouse` | 开源仓储多智能体环境 | MIT；对照吞吐量级 |
| 设备厂商规格书 | AMR 速度/加减速/载重/充电曲线、顶升时间 | 设 `robotSpeed` / `liftTime` / 电池参数 |
| MTM / 时间研究 | 人工拣选作业时间要素 | 设 `pickBase` / `pickPerLine` |

---

## 四、接入脚本

| 脚本 | 作用 |
| --- | --- |
| `scripts/make-case.mjs` | 原始数据（CSV / JSON / 文本栅格 / 平面 JSON）→ 案例文件；五个子命令 `tmc` `counts` `orders` `gridmap` `plan` |
| `scripts/run-case.mjs` | 校验案例文件并在 Node 里无界面批量推演（多种子、参数扫描、CSV / JSON 输出） |
| `scripts/fetch-osm.mjs` | 经 Overpass 取某点周边路网，输出只保留本平台用得到的标签的中间 JSON |

用法详见 [DATA-INTEGRATION.md](DATA-INTEGRATION.md)。下面是 `fetch-osm`：

```bash
npm run fetch-osm -- --lat 39.9087 --lon 116.3975 --radius 250 --out public/data/osm-intersection.json
```

输出已去除无关标签，并保留 `lanes` / `turn:lanes` / `oneway` / `maxspeed` / `highway=traffic_signals` 等本平台会用到的字段。下载的数据默认被 `.gitignore` 排除——数据不进仓库，脚本进仓库。

**使用 OSM 数据时须遵守 ODbL**：署名 "© OpenStreetMap contributors"，且对衍生数据库有共享义务。
