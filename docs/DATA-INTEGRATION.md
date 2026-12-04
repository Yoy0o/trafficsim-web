# 自定义数据接入

> 目标读者：手里有自己的数据（路口转向量调查、闸机/客流计数、订单流水、仓库或楼层图纸），想用它替换平台里的假设数据做推演的人。
> 不需要改 TypeScript 代码。

整个流程只有三步：

```
原始数据 (CSV / JSON / 图纸)
   │  ① scripts/make-case.mjs      把原始数据转成"案例文件"
   ▼
案例文件 my-site.case.json        一份自包含的 JSON：参数 + 结构化数据 + 来源说明
   │  ② scripts/run-case.mjs --check   校验（格式、定义域、几何连通性）
   ▼
推演                               ③ 界面「数据 → 导入案例」，或命令行 run-case 批量跑
```

仓库里 `examples/` 是一套可以直接照着改的样例（输入数据 + 生成出的案例文件）；`src/cases/` 是 9 个用公开真实数据做的内置案例，走的是完全相同的代码路径。

---

## 1. 五分钟跑通

```bash
# ① 生成：把 15 分钟转向量计数表转成交叉口案例
node scripts/make-case.mjs tmc --in examples/data/tmc-long-sample.csv \
  --peak max --window 60 --lanes N=3,E=2,S=3,W=2 --speed 50 \
  --label "某路口 · 高峰小时" --source "2026-03 人工调查" --license "项目自有" \
  --out cases/my-junction.case.json

# ② 校验
node scripts/run-case.mjs cases/my-junction.case.json --check

# ③ 推演：3 个随机种子，报均值 ± 95% 置信区间
node scripts/run-case.mjs cases/my-junction.case.json --seeds 3

#    或者扫一个参数（这里比较周期 60 / 90 / 120 s）
node scripts/run-case.mjs cases/my-junction.case.json \
  --set cycleMode=manual --sweep cycleLength=60,90,120 --csv out.csv
```

> Windows PowerShell 不认行尾的 `\`：把命令写成一行，或把 `\` 换成反引号。每个子命令的全部选项：`node scripts/make-case.mjs help tmc`。

想在界面里看：`npm run dev` → 左侧 **数据** 面板 → **导入案例** → 选刚才的 JSON。导入后它会出现在预设下拉的“真实数据案例”分组里，参数扫描、案例对比、CSV 导出全部可用。

---

## 2. 案例文件格式（`trafficsim-case/1`）

```jsonc
{
  "format":   "trafficsim-case/1",        // 固定
  "scenario": "intersection",              // intersection | building | warehouse
  "id":       "my-junction-am",            // 唯一标识，重复导入会覆盖同 id 的旧案例
  "label":    "某路口 · 早高峰",
  "note":     "一句话说明（可选）",
  "meta": {                                // 来源说明：会显示在界面上，并随导出保留
    "source":     "谁提供的数据、哪一次调查",
    "license":    "数据许可",
    "url":        "https://…",             // 可选
    "retrieved":  "2026-03-15",            // 可选
    "derivation": "原始记录如何变成参数：时间窗口、聚合方式、剔除规则",
    "caveats":    ["哪些是实测、哪些是假设"]
  },
  "values": { "volN": 1039, "lanes": 4, "profile": "custom" },   // 标量参数：只写与默认值不同的
  "data":   { "turns": { … }, "peds": { … }, "profile": [ … ] }, // 结构化数据：滑块表达不了的
  "observed": { "throughput": 3804 },      // 可选：现场实测指标，界面与报表里并列显示
  "seed": 20261125                         // 可选：随机种子，复现用
}
```

三条规则：

1. **`values` 里的键就是界面上的参数。** 完整清单（键名、单位、定义域）在各场景包的 `params` 数组里：`src/scenarios/<场景>/schema.ts`（数据块的格式在同目录的 `data.ts`）。超出定义域的数值会被截断并给出警告；类型不对或枚举值不存在会拒绝导入。
2. **`data` 取代它所对应的滑块，而不是和滑块叠加。** 例如给了 `data.turns`，“左转比例 / 右转比例”两个滑块就失效并在界面上置灰标注“由数据给定”。点 **清除数据** 可回到纯参数化。
3. **到达率参数永远是“仿真窗口内的平均到达率”。** 实测时变曲线（`data.profile`，配合 `"profile": "custom"`）被归一化为时间均值 = 1，只描述形状。所以换曲线不会改变总量，扫描到达率也不需要动曲线。

校验规则的严格程度：**结构从严、范围从宽**——未知参数、越界数值是警告（已修复）；类型错误、数据块格式错误、几何不连通是错误（拒绝导入并指出具体字段）。

---

## 3. 分场景：准备什么数据，放到哪里

### 3.1 道路交叉口

| 你手里的数据 | 放到案例文件的 | 取代的滑块 |
| --- | --- | --- |
| 各进口小时流量 | `values.volN / volE / volS / volW`（veh/h） | —（本来就是参数） |
| 分进口 左/直/右 转向量 | `data.turns = { N: {L, T, R}, E: …, S: …, W: … }`，任意一致单位，只用比例 | 左转比例、右转比例 |
| 各横道行人量 | `data.peds = { N, E, S, W }`（人/h，双向合计） | 单侧过街行人 |
| 分进口车道数 | `data.lanes = { N, E, S, W }`（1–6） | 每进口车道数 |
| 15 分钟流量序列 | `data.profile = [{t, f}, …]` + `values.profile = "custom"` | 需求时变曲线 |
| 货车 / 公交比例 | `values.truckShare / busShare`（%） | — |
| 限速、车道宽、进口道长度 | `values.speedLimit / laneWidth / approachLength` | — |
| 信号方案 | `values.control`（fixed / actuated / maxpressure）、`cycleMode: "manual"` + `cycleLength`、`protectedLeft`、`rightTurnOnRed`、`yellow`、`allRed` | — |
| 实测通过量 / 延误 / 排队 | `observed.throughput / delayMean / queueP95` | —（只用于并列对照） |

**进口命名约定**：`N` 进口 = 从北边驶来的车流（南向行驶），与转向量调查表一致。横道 `N` = 横跨北进口道路的那条人行横道。

**用脚本生成**（`make-case.mjs tmc`）。输入支持两种列格式，CSV 或 JSON 均可：

```text
长表（推荐自己整理时用）               宽表（多伦多开放数据原样）
time,arm,movement,class,count          start_time, n_appr_cars_r, n_appr_cars_t, n_appr_cars_l,
07:00,N,T,car,142                      n_appr_truck_*, n_appr_bus_*, n_appr_peds, s_appr_…, …
07:00,N,T,truck,7
07:00,N,P,,16          ← movement=P 表示该横道的行人
```

```bash
node scripts/make-case.mjs tmc --in counts.csv \
  --from 07:30 --to 09:30 \
  --lanes 4 --speed 60 \
  --set protectedLeft=false \
  --label "…" --source "…" --license "…" --out cases/x.case.json
```

- `--from / --to`：取数窗口；省略则按 `--peak am|pm|max` 与 `--window <分钟>` 自动找峰值窗口
- `--lanes 4`：各进口同为 4 车道；不对称时写 `--lanes N=4,E=3,S=4,W=3`
- `--set key=value`：任意标量参数，可重复

脚本会：取窗口内各进口小时均值作流量、窗口合计作转向比例、按车型列算货车/公交比例、逐 15 分钟总量归一化为需求曲线、并把总流量写入 `observed.throughput`（计数是停车线通过量，可以直接拿来检验模型是否“放得掉”）。

**模型边界（接入前须知）**：四路十字路口；每个进口的渠化固定为“最内侧左转专用 + 其余直行 + 最外侧直右共用”（2 车道为 左直 / 直右，1 车道为混行）；全路口统一限速；信号为单环 2 或 4 相位，由流量自动配时或手动给周期。不规则路口、T 型路口、多路口干线、实测信号配时表（分相位绿灯时长）目前不能直接导入，见第 6 节。

### 3.2 大型综合建筑（人流）

| 你手里的数据 | 放到案例文件的 | 取代的滑块 |
| --- | --- | --- |
| 逐小时 / 逐 15 分钟进入人数 | `values.arrivalRate`（窗口平均 P/h）+ `data.profile` + `profile: "custom"` | 客流时变曲线 |
| 各入口分担比例 | `data.entranceShares = [w0, w1, …]`（按入口顺序），或平面里每个主入口的 `share` | —（默认均分） |
| 楼层平面 | `data.plan = { … }`（见下） | 全部“建筑”几何参数、二层目的地占比 |
| 安检 / 闸机 | `values.securityEnabled / securityLanes / securityTime` | — |
| 驻留时长、到访数 | `values.dwellMean / visitsMean` | — |
| 疏散 | `values.evacAt / preMovement` | — |

**计数序列**（`make-case.mjs counts`）——一列时间、一列或多列计数（多列求和）：

```bash
node scripts/make-case.mjs counts --scenario building --in gate-counts.csv \
  --time-col hour --count-col gate_a,gate_b --bin 60 \
  --from 17:00 --to 20:00 --scale 0.6 \
  --label "…" --source "…" --license "…" --out cases/venue.case.json
```

- `--bin`：每行的统计间隔（分钟）；`--from / --to`：窗口，不含 `to`
- `--scale`：计数乘以系数，例如只有 60% 的过街客流进入本建筑

同一个命令加 `--scenario warehouse` 可给仓储生成订单到达曲线，加 `--scenario intersection` 只生成曲线（流量另设）。

> **时间窗口长度**：建筑场景单次仿真上限 3 小时（10800 s），仓储 4 小时，路口 2 小时。窗口超长时脚本会把时间轴压缩到上限并在 `caveats` 里写明——到达率量级不变，但驻留/排队的累积会被低估。做全天研究请分时段各出一个案例。

**楼层平面**（`data.plan`）——把图纸化简成 5 个列表，坐标原点在平面西南角，单位米：

```jsonc
{
  "width": 90, "height": 50, "cell": 0.5,
  "levels": [{ "label": "站厅层" }, { "label": "站台层" }],
  "walls": [                                   // 一切走不过去的东西：墙、柱、设备房、轨道区
    { "level": 0, "rect": [38, 44, 14, 5.5] }, //   矩形 [x, y, 宽, 高]
    { "level": 1, "ring": [0,0, 20,0, 20,8, 0,8] }  // 或任意多边形（顶点序列）
  ],
  "zones": [                                   // 目的地
    { "label": "上行站台候车区", "level": 1, "rect": [4, 18.2, 82, 2.6],
      "weight": 1, "dwellScale": 1, "sink": true }   // sink：驻留结束即离开模型（上车、进场）
  ],
  "doors": [                                   // 外墙上的门，只在首层
    { "label": "A 口", "x": 0, "y": 25, "width": 8, "main": true, "share": 0.55 },  // main：到达客流入口 + 安检/闸机
    { "label": "北侧疏散口", "x": 30, "y": 50, "width": 4 }                         // 其余只出不进
  ],
  "portals": [                                 // 扶梯 / 楼梯 / 电梯，每个方向一条
    { "label": "下行扶梯 1", "from": 0, "to": 1, "board": [29.3, 19.6], "alight": [29.3, 30.4],
      "well": [28, 21, 2.6, 8] }               // well：两层都要挡住的井道；travel / rate 省略则用界面滑块
  ]
}
```

外墙自动生成；楼层按下标自下而上堆叠显示（与真实标高无关）。完整样例：`examples/data/station-concourse.plan.json`。包装成案例：

```bash
node scripts/make-case.mjs plan --in my-floor.plan.json \
  --set arrivalRate=4000 --set securityLanes=5 --set securityTime=2.5 \
  --label "…" --source "…" --license "…" --out cases/my-floor.case.json
```

**连通性审计**：导入时平面会被栅格化一次，逐个检查“每个区域、每个竖向通道、每个出入口是否能从入口走到”。导入图纸最常见的问题是门洞与栅格没对齐、把房间封死——这时导入会失败并点名出问题的元素（例如 `区域「上行站台候车区」从任何入口都无法到达`），而不是带着走不到的目的地跑完整场仿真。

**从 CAD / BIM 来**：IFC 取 `IfcSpace`（→ zones）、`IfcWall` / `IfcColumn`（→ walls）、`IfcDoor`（→ doors）的平面轮廓；DXF 按图层导出墙线多边形（→ `ring`）。平台不内置 IFC/DXF 解析器——用任意工具（FME、IfcOpenShell、ezdxf、QGIS）导出为上面的 JSON 即可。墙厚小于 `cell` 的会在栅格化时消失，薄墙请加厚到 0.5 m 或把 `cell` 调到 0.25。

### 3.3 仓储设施

| 你手里的数据 | 放到案例文件的 | 取代的滑块 |
| --- | --- | --- |
| 订单行流水 | `values.orderRate` + `data.profile` + `data.pickCurve` | 订单时变曲线、ABC 热区集中度 |
| 库位 / 布局图 | `data.map = { cell, rows: [ … ] }` | 全部布局参数（区块、巷道、工位、充电位） |
| 设备规格 | `values.robots / robotSpeed / liftTime / battery*` | — |
| 工位缓冲位数 | `values.stationBuffer`（单工位在途上限，含作业中的一台） | — |
| 作业时间 | `values.pickBase / pickPerLine / linesPerOrder / dueSlack` | — |

**订单流水**（`make-case.mjs orders`）——每行一条订单行，至少三列：订单号、SKU、时间：

```bash
node scripts/make-case.mjs orders --in order-lines.csv \
  --order-col order_id --sku-col sku --time-col created_at --qty-col qty \
  --day p95 --from 11 --to 15 --lines-per-visit 1.5 --skip-prefix C \
  --set robots=10 --set stations=3 \
  --label "…" --source "…" --license "…" --out cases/dc.case.json
```

- `--day`：`mean` 平均日 / `p95` 旺季 95 分位日 / `max` 最大日
- `--from / --to`：日内窗口（整点）；省略则自动取 4 小时峰值段
- `--lines-per-visit`：一次货架到站平均完成几行（没有数据就用 1，偏保守）
- `--skip-prefix C`：订单号以 C 开头的是退货/取消，跳过

产出：窗口内逐小时订单行的到达曲线、按所选日水平折算的到站任务率、以及 **SKU 热度曲线** `pickCurve = [{share, picks}, …]`（“前 x% 的 SKU 贡献了 y% 的拣选行”）。

> 两个需要你知道的折算：① 模型里的一张“订单”是一次**货架到站任务**，不是一张客户订单——所以要给 `--lines-per-visit`；② 热度曲线是按“最畅销的 SKU 放在离工位最近的货位”铺到货位上的，这是给定需求偏度下的**乐观上界**。如果现场是随机上架，把 `data.pickCurve` 删掉并设 `abcSkew: 20`。

**布局图**（`make-case.mjs gridmap`）——一个字符一格的文本栅格，兼容 Moving AI / MAPF 基准的 `.map` 格式：

```text
WWWWWWWWWWWWWWWWWWWW     .  通道              S  拣选工位
W..................W     @ T #  货架           C  充电位
W.S..@@@@.@@@@..C..W     W  墙 / 柱 / 设备      P  停车位（空闲机器人待命）
W....@@@@.@@@@.....W
W..................W     首行 = 平面最远一侧（和在文本编辑器里看到的一样）
W.P.P.P.P.P.P.P.P..W
WWWWWWWWWWWWWWWWWWWW
```

```bash
node scripts/make-case.mjs gridmap --in layout.map.txt --cell 1 \
  --stations 6 --station-side west --chargers 6 --charger-side east \
  --set robots=40 --set orderRate=1200 --out cases/site.case.json
```

- `--stations / --chargers`：图里没标 `S` / `C` 时，沿指定一侧（west / east / south / north）自动布置

货架旁的空格自动成为拣选面；停车位不够整个机队停放时会在远离巷道的空地上自动补足（补不出来则报错并给出可停数量）；与外框相连的障碍自动识别为墙而不是货架。栅格上限 4 万格，大仓请把 `--cell` 调大。

画图时的两条经验：**工位和充电位四周留出至少一圈空地**（排队的机器人会占住相邻格，但始终给作业完的那台留一个出口——贴墙的工位出口更少）；每个工位同时在途的机器人数由参数 `stationBuffer` 限制（默认 6，相当于工位前的缓冲位），机队再大也不会全部涌向同一个工位。

**从 WMS 来**：库位导出（GeoJSON / CSV，库位坐标 + 类型）→ 按 1 m 栅格化成上面的文本图。货架库位标 `@`，工位 `S`，充电区 `C`。这一步没有内置转换器，因为各家 WMS 的字段不统一；栅格文本是有意选的最低公共格式。

---

## 4. 校验与运行

### 命令行（`scripts/run-case.mjs`）

```bash
node scripts/run-case.mjs --list                         # 列出全部内置预设与真实数据案例
node scripts/run-case.mjs my.case.json --check           # 只校验 + 试构建，不仿真
node scripts/run-case.mjs my.case.json --seeds 5         # 5 个种子，均值 ± 95% CI
node scripts/run-case.mjs my.case.json --set robots=12   # 临时改参数
node scripts/run-case.mjs my.case.json --sweep robots=6,8,10,12 --csv sweep.csv --json sweep.json
node scripts/run-case.mjs --preset intersection/toronto-kennedy-finch-am --seeds 3
```

命令行跑的是和浏览器 worker 里**同一份内核代码**（内核无 DOM 依赖），同样的 (案例, 种子) 两边结果逐位一致。输出里“实测”一列来自案例文件的 `observed`。

### 界面

- **导入案例**（左栏“数据”标签页）：校验通过后自动切到对应场景并载入，页眉“方案”下拉里多出这一项；有警告时在数据标签页里列出。校验不通过则弹出对话框逐条指出字段，文件不载入、当前模型不受影响。
- **导出当前**：把当前参数 + 案例数据 + 种子存成案例文件——调好一个方案后导出，就是可复现的交付物。
- **清除数据**：去掉 `data`，保留标量参数，回到纯参数化。
- **推演模式 → 案例对比**：同一场景下所有真实数据案例并排跑多种子对比（该场景有 ≥2 个数据案例时出现）。
- 被数据取代的滑块置灰；参数扫描的因子列表里也不会出现它们。

### 把案例固化为内置预设

把 JSON 放进 `src/cases/`，在 `src/cases/index.ts` 里加一行 `import` 并放入 `BUILTIN_CASES`。启动时会用同样的校验器检查，校验不过直接构建失败。

---

## 5. 常见校验信息

| 信息 | 含义与处理 |
| --- | --- |
| `values.xxx：该场景没有这个参数，已忽略` | 键名拼错，或把别的场景的参数写进来了。对照 `schema.ts` 的 `params`。 |
| `values.xxx：… 超出定义域 […]，已截断为 …` | 数值越界。若确实需要更大的范围，改对应 `ParamDef` 的 `min/max`。 |
| `data.profile：曲线时间均值为 …（约定为 1）` | 手写曲线没归一化；到达率参数的含义会跟着偏。用 `make-case.mjs counts` 生成可避免。 |
| `data.turns.N：三个转向量都为 0` | 该进口没有数据，会回退到统一比例。 |
| `楼层平面连通性检查未通过：区域「…」…无法到达` | 门洞没对齐栅格或墙体把区域封死。检查该区域周边的 `walls`，或把 `cell` 调小。 |
| `data.map.rows：第 n 行长度 … 与首行 … 不一致` | 栅格图不是矩形，补齐该行。 |
| `栅格地图的空地只够停放 n 台机器人` | 机队比地图装得下的大：减少 `robots`，或在图里多画 `P` / 留更多空地。 |

---

## 6. 目前接不进来的，以及怎么办

| 需求 | 现状 | 建议路径 |
| --- | --- | --- |
| 实测信号配时表（各相位绿灯时长） | 只能给周期（`cycleMode: manual`），绿信比由流量自动分配 | 扩展 `data.signal = { greens: [...] }`，在 `buildPhases()` 里优先采用；改动约 20 行 |
| 不规则 / T 型 / 五路路口，多路口干线 | 几何生成器只做四路十字 | `LaneNetwork` 本身支持任意车道网；需要写 OSM/OpenDRIVE → `LaneSpec[]` 转换器（ROADMAP M2/M4） |
| OSM 一键生成路口几何 | `scripts/fetch-osm.mjs` 能取 `lanes`/`turn:lanes`/`maxspeed`，但要人工读出每进口车道数填进 `--lanes` | 内置案例就是这样做的，见各案例 `caveats` |
| IFC / DXF 直接导入 | 需先转成 `data.plan` JSON | 见 3.2 末尾 |
| 出站 / 散场客流（从区域内产生、走向出口） | 只有“从入口到达”的需求源；`sink` 区域只吸收不产生 | 给 `Zone` 加 `source` 速率与脉冲曲线，属于“轨道站台”场景包（ROADMAP M5） |
| 逐条订单回放（真实订单号、真实库位） | 订单按到达率 + 热度分布随机生成 | 给仓储包加 `data.orders = [{t, pickCell, lines}]` 回放源 |
| 轨迹数据标定（inD / Jülich 等） | 未做；内置案例只对照了通过量 | ROADMAP M3 标定工作台 |

这些都是“加一种 `data` 条目 + 在场景包里消费它”的同一种改法：在 `validateData` 里校验、在构造函数里读取、给被取代的 `ParamDef` 标上 `supersededBy`。案例文件格式、校验、界面、命令行都不用动。

---

## 7. 数据合规提醒

- 案例文件会把 `meta.source` / `meta.license` 原样带到界面和导出物里——请如实填写，尤其是要对外交付时。
- 内置案例只包含公开数据的**派生聚合量**（一张转向表、十来个曲线点、一张基准栅格图），原始下载不进仓库；各自的许可见 `docs/DATA-SOURCES.md`。
- 自有数据（客户订单、客流、图纸）生成的案例文件建议放在 `cases/private/`（已在 `.gitignore` 中排除）。
- 中国境内的地图与测绘数据受法规约束，生产项目请使用有资质的底图来源。
