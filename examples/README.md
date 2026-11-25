# 样例：从原始数据到案例文件

`data/` 是每种输入的最小样例（**示意数据，不是真实场站**），`cases/` 是用下面的命令从它们生成的案例文件。照着改成自己的数据即可；完整说明见 [docs/DATA-INTEGRATION.md](../docs/DATA-INTEGRATION.md)。

| 输入 | 内容 | 生成的案例 |
| --- | --- | --- |
| `data/tmc-long-sample.csv` | 15 分钟转向量计数（长表：time, arm, movement, class, count） | `cases/intersection-sample.case.json` |
| `data/hourly-counts-sample.csv` | 两个闸口的逐小时进入人数 | `cases/building-sample.case.json` |
| `data/station-concourse.plan.json` | 两层站厅的楼层平面（墙、区域、门、扶梯） | `cases/building-plan-sample.case.json` |
| `data/order-lines-sample.csv` | 订单行流水（order_id, sku, qty, created_at） | `cases/warehouse-orders-sample.case.json` |
| `data/warehouse-sample.map.txt` | 一个字符一格的仓库栅格图 | `cases/warehouse-map-sample.case.json` |

在项目根目录执行（PowerShell 下每条写成一行）：

```bash
node scripts/make-case.mjs tmc --in examples/data/tmc-long-sample.csv --peak max --window 60 --lanes N=3,E=2,S=3,W=2 --speed 50 --label "示例路口 · 高峰小时" --source "示例数据" --license "CC0" --out examples/cases/intersection-sample.case.json

node scripts/make-case.mjs counts --scenario building --in examples/data/hourly-counts-sample.csv --time-col hour --count-col gate_a,gate_b --from 17:00 --to 20:00 --label "示例场馆 · 晚间入场" --source "示例数据" --license "CC0" --out examples/cases/building-sample.case.json

node scripts/make-case.mjs plan --in examples/data/station-concourse.plan.json --set securityLanes=5 --set securityTime=2.5 --set dwellMean=150 --set visitsMean=1 --set arrivalRate=4000 --set profile=flat --label "示例站厅 · 自定义平面" --source "示意性平面" --license "CC0" --out examples/cases/building-plan-sample.case.json

node scripts/make-case.mjs orders --in examples/data/order-lines-sample.csv --order-col order_id --sku-col sku --time-col created_at --qty-col qty --lines-per-visit 1.5 --set robots=10 --set stations=3 --label "示例订单 · 峰值 4 小时" --source "示例数据" --license "CC0" --out examples/cases/warehouse-orders-sample.case.json

node scripts/make-case.mjs gridmap --in examples/data/warehouse-sample.map.txt --set robots=10 --set orderRate=500 --label "示例仓库 · 文本栅格图" --source "示例数据" --license "CC0" --out examples/cases/warehouse-map-sample.case.json
```

校验与运行：

```bash
node scripts/run-case.mjs examples/cases/intersection-sample.case.json --check
node scripts/run-case.mjs examples/cases/warehouse-map-sample.case.json --seeds 3 --sweep robots=6,10,14
```

或在界面左侧 **数据 → 导入案例** 选择 `cases/` 里的任意文件。
