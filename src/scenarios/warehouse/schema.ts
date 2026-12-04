import { PROFILE_OPTIONS } from '../../core/demand';
import { DATA_PARAM, type KpiDef, type ParamDef, type ParamValues, type ScenarioPreset } from '../../core/types';

export const params: ParamDef[] = [
  { key: 'rackBlocks', label: '货架区块数', group: '仓库布局', type: 'number', min: 3, max: 16, step: 1, unit: '组', supersededBy: 'map' },
  { key: 'blockLength', label: '区块长度', group: '仓库布局', type: 'number', min: 10, max: 60, step: 2, unit: 'm', supersededBy: 'map' },
  { key: 'aisleWidth', label: '拣选巷道宽度', group: '仓库布局', type: 'number', min: 1, max: 4, step: 1, unit: 'm', supersededBy: 'map' },
  { key: 'crossAisleEvery', label: '横向通道间距', group: '仓库布局', type: 'number', min: 0, max: 30, step: 2, unit: 'm', supersededBy: 'map' },
  { key: 'stations', label: '拣选工位数', group: '仓库布局', type: 'number', min: 1, max: 10, step: 1, unit: '个', supersededBy: 'map' },
  { key: 'chargers', label: '充电位数', group: '仓库布局', type: 'number', min: 1, max: 12, step: 1, unit: '个', supersededBy: 'map' },
  { key: 'abcSkew', label: 'ABC 热区集中度', group: '仓库布局', type: 'number', min: 20, max: 90, step: 5, unit: '%', supersededBy: 'pickCurve' },

  { key: 'robots', label: 'AMR 数量', group: '设备', type: 'number', min: 2, max: 120, step: 1, unit: '台' },
  { key: 'robotSpeed', label: 'AMR 行驶速度', group: '设备', type: 'number', min: 0.4, max: 2.5, step: 0.1, unit: 'm/s' },
  {
    key: 'turnCost',
    label: '转向占用一个规划节拍',
    group: '设备',
    type: 'bool',
    help: '机器人原地转 90 度时停一个节拍（约等于一次单格通行时间）',
  },
  { key: 'liftTime', label: '顶升/取货时间', group: '设备', type: 'number', min: 1, max: 20, step: 0.5, unit: 's' },
  { key: 'battery', label: '启用电量与充电', group: '设备', type: 'bool' },
  { key: 'batteryLow', label: '低电阈值', group: '设备', type: 'number', min: 5, max: 50, step: 5, unit: '%' },
  { key: 'batteryResume', label: '离桩阈值', group: '设备', type: 'number', min: 50, max: 100, step: 5, unit: '%' },

  { key: 'orderRate', label: '订单到达率', group: '订单', type: 'number', min: 60, max: 3000, step: 20, unit: '单/h' },
  { key: 'linesPerOrder', label: '单均行数', group: '订单', type: 'number', min: 1, max: 8, step: 0.1, unit: '行' },
  { key: 'pickBase', label: '工位固定作业时间', group: '订单', type: 'number', min: 2, max: 30, step: 1, unit: 's' },
  { key: 'pickPerLine', label: '每行作业时间', group: '订单', type: 'number', min: 1, max: 20, step: 0.5, unit: 's' },
  { key: 'dueSlack', label: '订单时限', group: '订单', type: 'number', min: 120, max: 3600, step: 60, unit: 's' },
  {
    key: 'profile',
    label: '订单时变曲线',
    group: '订单',
    type: 'enum',
    options: PROFILE_OPTIONS,
    sweepable: false,
  },

  {
    key: 'dispatchRule',
    label: '任务分配规则',
    group: '调度',
    type: 'enum',
    options: [
      { value: 'fifo', label: 'FIFO（按订单先后）' },
      { value: 'nearest', label: '最近优先（吞吐最大）' },
      { value: 'regret', label: '后悔值拍卖（均衡）' },
      { value: 'deadline', label: '时限加权（保交付）' },
    ],
    sweepable: false,
  },
  { key: 'planWindow', label: '路径规划窗口', group: '调度', type: 'number', min: 16, max: 96, step: 8, unit: '步' },
  {
    key: 'stationBuffer',
    label: '单工位在途上限',
    group: '调度',
    type: 'number',
    min: 2,
    max: 12,
    step: 1,
    unit: '台',
    help: '同时派往一个工位的机器人上限（含正在作业的一台），相当于工位前的缓冲位数；超出的订单留在待分配池',
  },

  { key: 'warmup', label: '预热时间（不计入指标）', group: '运行', type: 'number', min: 0, max: 1200, step: 60, unit: 's' },
  { key: 'horizon', label: '仿真时长', group: '运行', type: 'number', min: 600, max: 14400, step: 300, unit: 's', sweepable: false },
  DATA_PARAM,
];

export const defaults: ParamValues = {
  data: {},
  rackBlocks: 8,
  blockLength: 28,
  aisleWidth: 2,
  crossAisleEvery: 10,
  stations: 4,
  chargers: 4,
  abcSkew: 60,
  robots: 24,
  robotSpeed: 1.2,
  turnCost: true,
  liftTime: 4,
  battery: true,
  batteryLow: 25,
  batteryResume: 85,
  orderRate: 900,
  linesPerOrder: 2.4,
  pickBase: 8,
  pickPerLine: 4,
  dueSlack: 600,
  profile: 'flat',
  dispatchRule: 'regret',
  planWindow: 48,
  stationBuffer: 6,
  warmup: 300,
  horizon: 3600,
};

export const kpis: KpiDef[] = [
  { key: 'linesPerHour', label: '拣选行吞吐', unit: '行/h', better: 'higher', decimals: 0, headline: true },
  { key: 'throughput', label: '订单吞吐', unit: '单/h', better: 'higher', decimals: 0, headline: true },
  { key: 'cycleP95', label: '95% 订单周转', unit: 's', better: 'lower', decimals: 0, headline: true },
  { key: 'robotUtil', label: 'AMR 有效利用率', unit: '%', better: 'higher', decimals: 1, headline: true },
  { key: 'blockedShare', label: '受阻机器人占比', unit: '%', better: 'lower', decimals: 1 },
  { key: 'stationUtil', label: '工位利用率', unit: '%', better: 'higher', decimals: 1 },
  { key: 'backlog', label: '待分配订单', unit: '单', better: 'lower', decimals: 0 },
  { key: 'latePct', label: '超期订单占比', unit: '%', better: 'lower', decimals: 1 },
  { key: 'chargingShare', label: '充电中占比', unit: '%', better: 'lower', decimals: 1 },
  { key: 'stationWaitMmc', label: 'M/M/1 解析等待（校核）', unit: 's', better: 'none', decimals: 1 },
];


/** The hand-set what-if configurations this pack ships with. */
export const presets: ScenarioPreset[] = [
    { id: 'base', label: '基准：24 台 AMR', values: { ...defaults } },
    {
      id: 'scale',
      label: '扩机队：48 台（看边际收益）',
      note: '机器人翻倍，观察吞吐是否同比提升',
      values: { ...defaults, robots: 48, orderRate: 1800 },
    },
    {
      id: 'congested',
      label: '窄巷道拥堵',
      note: '单宽巷道 + 无横通道',
      values: { ...defaults, aisleWidth: 1, crossAisleEvery: 0, robots: 36, orderRate: 1200 },
    },
    {
      id: 'wave',
      label: '波次峰值',
      note: '脉冲订单，检验工位与机队弹性',
      values: { ...defaults, orderRate: 1500, profile: 'surge', stations: 3 },
    },
    {
      id: 'slotting',
      label: '慢位存储对照',
      note: 'ABC 集中度降到 25%，量化货位优化价值',
      values: { ...defaults, abcSkew: 25, orderRate: 1200 },
    },
];
