import { PROFILE_OPTIONS } from '../../core/demand';
import { DATA_PARAM, type KpiDef, type ParamDef, type ParamValues, type ScenarioPreset } from '../../core/types';
import { CRITICAL_GAP, HCM_LOS_BANDS } from '../../models/vehicle';

export const params: ParamDef[] = [
  // 几何
  { key: 'lanes', label: '每进口车道数', group: '几何', type: 'number', min: 1, max: 4, step: 1, unit: '条', supersededBy: 'lanes' },
  { key: 'approachLength', label: '进口道长度', group: '几何', type: 'number', min: 60, max: 300, step: 10, unit: 'm' },
  { key: 'laneWidth', label: '车道宽度', group: '几何', type: 'number', min: 2.8, max: 4, step: 0.1, unit: 'm' },
  { key: 'speedLimit', label: '限速', group: '几何', type: 'number', min: 20, max: 80, step: 5, unit: 'km/h' },
  // 需求
  { key: 'volN', label: '北进口流量', group: '需求', type: 'number', min: 0, max: 2400, step: 50, unit: 'veh/h' },
  { key: 'volE', label: '东进口流量', group: '需求', type: 'number', min: 0, max: 2400, step: 50, unit: 'veh/h' },
  { key: 'volS', label: '南进口流量', group: '需求', type: 'number', min: 0, max: 2400, step: 50, unit: 'veh/h' },
  { key: 'volW', label: '西进口流量', group: '需求', type: 'number', min: 0, max: 2400, step: 50, unit: 'veh/h' },
  { key: 'leftShare', label: '左转比例', group: '需求', type: 'number', min: 0, max: 45, step: 1, unit: '%', supersededBy: 'turns' },
  { key: 'rightShare', label: '右转比例', group: '需求', type: 'number', min: 0, max: 45, step: 1, unit: '%', supersededBy: 'turns' },
  { key: 'truckShare', label: '货车比例', group: '需求', type: 'number', min: 0, max: 30, step: 1, unit: '%' },
  { key: 'busShare', label: '公交比例', group: '需求', type: 'number', min: 0, max: 15, step: 1, unit: '%' },
  { key: 'pedRate', label: '单侧过街行人', group: '需求', type: 'number', min: 0, max: 1500, step: 25, unit: 'ped/h', supersededBy: 'peds' },
  {
    key: 'profile',
    label: '需求时变曲线',
    group: '需求',
    type: 'enum',
    options: PROFILE_OPTIONS,
    sweepable: false,
  },
  // 信号
  {
    key: 'control',
    label: '控制方式',
    group: '信号控制',
    type: 'enum',
    options: [
      { value: 'fixed', label: '定时（Webster 配时）' },
      { value: 'actuated', label: '感应（gap-out/max-out）' },
      { value: 'maxpressure', label: '自适应（Max-Pressure）' },
    ],
    sweepable: false,
  },
  { key: 'protectedLeft', label: '左转保护相位', group: '信号控制', type: 'bool' },
  { key: 'rightTurnOnRed', label: '允许红灯右转', group: '信号控制', type: 'bool' },
  {
    key: 'cycleMode',
    label: '周期来源',
    group: '信号控制',
    type: 'enum',
    options: [
      { value: 'webster', label: 'Webster 最优周期' },
      { value: 'manual', label: '手动指定' },
    ],
    sweepable: false,
  },
  { key: 'cycleLength', label: '周期（手动）', group: '信号控制', type: 'number', min: 40, max: 180, step: 5, unit: 's' },
  { key: 'minGreen', label: '最短绿灯', group: '信号控制', type: 'number', min: 5, max: 30, step: 1, unit: 's' },
  { key: 'yellow', label: '黄灯', group: '信号控制', type: 'number', min: 2, max: 5, step: 0.5, unit: 's' },
  { key: 'allRed', label: '全红清空', group: '信号控制', type: 'number', min: 0, max: 5, step: 0.5, unit: 's' },
  { key: 'gapOut', label: '感应控制放行间隙', group: '信号控制', type: 'number', min: 1.5, max: 6, step: 0.5, unit: 's' },
  // 行为
  { key: 'idmT', label: '期望车头时距 T', group: '驾驶行为', type: 'number', min: 0.6, max: 2.5, step: 0.1, unit: 's' },
  { key: 'idmA', label: '最大加速度 a', group: '驾驶行为', type: 'number', min: 0.6, max: 3, step: 0.1, unit: 'm/s²' },
  { key: 'idmB', label: '舒适减速度 b', group: '驾驶行为', type: 'number', min: 1, max: 4, step: 0.1, unit: 'm/s²' },
  { key: 'idmS0', label: '最小静止间距 s₀', group: '驾驶行为', type: 'number', min: 1, max: 4, step: 0.1, unit: 'm' },
  { key: 'criticalGapLeft', label: '左转临界间隙', group: '驾驶行为', type: 'number', min: 3, max: 8, step: 0.1, unit: 's' },
  { key: 'pedSpeed', label: '行人步速', group: '驾驶行为', type: 'number', min: 0.8, max: 1.8, step: 0.05, unit: 'm/s' },
  // 运行
  { key: 'warmup', label: '预热时间（不计入指标）', group: '运行', type: 'number', min: 0, max: 900, step: 30, unit: 's' },
  { key: 'horizon', label: '仿真时长', group: '运行', type: 'number', min: 600, max: 7200, step: 300, unit: 's', sweepable: false },
  DATA_PARAM,
];

export const defaults: ParamValues = {
  data: {},
  lanes: 3,
  approachLength: 140,
  laneWidth: 3.3,
  speedLimit: 50,
  volN: 900,
  volE: 650,
  volS: 900,
  volW: 650,
  leftShare: 18,
  rightShare: 14,
  truckShare: 4,
  busShare: 2,
  pedRate: 300,
  profile: 'flat',
  control: 'fixed',
  protectedLeft: true,
  rightTurnOnRed: true,
  cycleMode: 'webster',
  cycleLength: 90,
  minGreen: 8,
  yellow: 3,
  allRed: 2,
  gapOut: 3,
  idmT: 1.2,
  idmA: 1.4,
  idmB: 2,
  idmS0: 2,
  criticalGapLeft: CRITICAL_GAP.majorLeft,
  pedSpeed: 1.25,
  warmup: 300,
  horizon: 3600,
};

export const kpis: KpiDef[] = [
  {
    key: 'delayMean',
    label: '平均控制延误',
    unit: 's/veh',
    better: 'lower',
    decimals: 1,
    headline: true,
    bands: HCM_LOS_BANDS.map((b) => ({ max: b.max, label: `LOS ${b.label}`, color: b.color })),
  },
  { key: 'throughput', label: '通过量', unit: 'veh/h', better: 'higher', decimals: 0, headline: true },
  { key: 'queueP95', label: '95% 排队长度', unit: 'm', better: 'lower', decimals: 0, headline: true },
  { key: 'stops', label: '人均停车次数', unit: '次/veh', better: 'lower', decimals: 2 },
  { key: 'pedDelay', label: '行人平均等待', unit: 's', better: 'lower', decimals: 1, headline: true },
  { key: 'conflicts', label: '冲突事件（PET<1.5s）', unit: '次', better: 'lower', decimals: 0 },
  { key: 'co2', label: 'CO₂ 排放', unit: 'kg', better: 'lower', decimals: 1 },
  { key: 'delayWebster', label: 'Webster 解析延误（校核）', unit: 's/veh', better: 'none', decimals: 1 },
  { key: 'vehicles', label: '在场车辆', unit: 'veh', better: 'none', decimals: 0 },
];


/** The hand-set what-if configurations this pack ships with. */
export const presets: ScenarioPreset[] = [
    { id: 'base', label: '基准：主次干路平峰', values: { ...defaults } },
    {
      id: 'ampeak',
      label: '早高峰：主路拥堵',
      note: '南北向 1500 veh/h，双峰需求曲线',
      values: { ...defaults, volN: 1500, volS: 1450, volE: 700, volW: 680, profile: 'am-peak', control: 'actuated' },
    },
    {
      id: 'oversat',
      label: '过饱和：验证溢出与锁死',
      note: '四向 1600 veh/h，定时控制',
      values: { ...defaults, volN: 1600, volE: 1600, volS: 1600, volW: 1600, cycleMode: 'manual', cycleLength: 120 },
    },
    {
      id: 'pedheavy',
      label: '行人密集：商圈路口',
      note: '每侧 1200 ped/h，允许红灯右转',
      values: { ...defaults, pedRate: 1200, volN: 700, volE: 700, volS: 700, volW: 700, protectedLeft: false },
    },
    {
      id: 'adaptive',
      label: '自适应对照：Max-Pressure',
      values: { ...defaults, control: 'maxpressure', volN: 1300, volS: 1250, volE: 820, volW: 760 },
    },
];
