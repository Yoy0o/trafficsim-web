# TrafficSim Web

浏览器端交通与人流仿真推演平台：一个确定性内核 + 三个场景包（交叉口 / 建筑人流 / 仓储 AMR）。
架构与取舍见 `docs/ARCHITECTURE.md`，自定义数据接入见 `docs/DATA-INTEGRATION.md`。

## 常用命令

```bash
npm run dev        # 开发服务器 http://127.0.0.1:5174
npm test           # 全部测试（约 1.5 分钟）
npm run typecheck  # 严格模式类型检查
npm run build      # 类型检查 + 生产构建
node scripts/run-case.mjs --list                    # 列出预设与案例
node scripts/run-case.mjs <case.json> --seeds 1     # 无界面推演（建筑 3 小时案例单种子约 10 分钟）
node scripts/bench-bottleneck.mjs seeds=3           # 行人引擎的门洞通过能力基准（比较参数前用 3 个种子）
node scripts/bench-fd.mjs                           # 通道里涌现的速度–密度关系
```

长时程推演一次只跑一个：并行跑多个 Node 进程会把内存耗尽。

## 代码约定

- TypeScript 严格模式，无框架；格式由 `.prettierrc` 约定（单引号、120 列）。
- 场景包目录固定四个文件：`schema.ts`（参数 / 指标 / 预设）、`data.ts`（案例数据的解析与校验）、
  `scenario.ts`（模型）、`index.ts`（组装成 `ScenarioModule`）。纯规则单独成模块并直接测试
  （例：`intersection/timing.ts` ↔ `tests/timing.test.ts`）。
- 场景模块加载后不可变。可选的预设与案例由 `src/scenarios/catalog.ts` 的 `Catalog` 管理。
- 界面状态只有一处：`src/ui/app.ts` 的 `RunState`，所有改动走 `setRun()`。
- 修模型缺陷时先写能复现它的测试；没有效果的改动要撤回并记进 `docs/VALIDATION.md`。
- 行人参数是成套标定的（`socialA` 与基本图权重）：改任何一个之前先跑两个基准，改完再跑；现象不对时先把局部状态画出来，再动参数。

## 三维显示层（src/viz）

- 仿真坐标是地图：x 向东、y 向北、z 向上。显示层里凡是按仿真坐标搭建的东西都按 **(x, 高度, y)** 书写，
  并挂在 `frame.ts` 的 `planRoot()` 下——它负责把 y 翻到场景的 −Z（否则整个画面是镜像的：靠右行驶
  画成靠左）。不要在别处自己做这个换算；相机位用 `cameraPose()`，栅格叠加层用 `fieldPlane()`。
- 模型空间：**+X 向前、+Y 向上、+Z 向左**，原点在脚下地面。新实体形状加在 `agent-models.ts` 的
  `agentGeometry()`，并在 `tests/viz.test.ts` 里通过尺寸 / 朝向检查。
- 显示层的动画（步态、车灯、朝向稳定）只能从快照**推导**，写在 `motion.ts`（纯函数、可测）；
  不要为了画面往仿真里加状态。确实需要仿真发布的状态（如灯态）走 `WorldDescriptor.lamps` /
  `SnapshotData.lamps` 这类与领域无关的契约。
- 每种实体保持一次实例化绘制；不要引入逐实体的 Mesh 或骨骼动画。

## 界面（HTML / CSS / 客户端脚本）

- **改界面前先用 `modern-web-guidance` 技能**（`.agents/skills/modern-web-guidance/`）：先 `search`
  再 `retrieve` 对应指南，照指南实现。命令行默认向 Google 发送匿名遥测，运行时加 `DISABLE_TELEMETRY=1`。
- **Baseline 目标：Baseline 2024**（Chrome/Edge 123、Firefox 120、Safari 17.5，见 `vite.config.ts` 的
  `cssTarget`）。`light-dark()`、CSS 嵌套、`:has()`、原生 `<dialog>`、Popover 可直接用；更新的特性
  （`focusgroup`、`hidden="until-found"`、`closedby`、`reading-flow`）只作渐进增强，必须有回退。
- 颜色只用 `src/ui/styles.css` 顶部的设计令牌（每个令牌同时给出浅色与深色值）。配色方案由
  `<meta name="color-scheme">` 决定，样式表把它映射回 `color-scheme` 属性；不要引入 `.dark` 之类的类名。
  三维视图固定为深色舞台（`#viewport { color-scheme: dark }`）。
- 控件用原生元素：`<input type="range">` + `<label for>`、`<details>`、`<dialog>`、`popover`。
  状态用 `aria-pressed` / `aria-selected` 表达并据此写样式，不单靠颜色区分。
