import { PROFILE_OPTIONS } from '../../core/demand';
import { DATA_PARAM, type KpiDef, type ParamDef, type ParamValues, type ScenarioPreset } from '../../core/types';
import { DEFAULT_PED_PARAMS, FRUIN_LOS_BANDS } from '../../models/pedestrian';

export const params: ParamDef[] = [
  { key: 'width', label: '建筑长度', group: '建筑', type: 'number', min: 60, max: 200, step: 10, unit: 'm', supersededBy: 'plan' },
  { key: 'height', label: '建筑宽度', group: '建筑', type: 'number', min: 40, max: 140, step: 10, unit: 'm', supersededBy: 'plan' },
  { key: 'corridorWidth', label: '中庭/主通道宽度', group: '建筑', type: 'number', min: 6, max: 30, step: 1, unit: 'm', supersededBy: 'plan' },
  { key: 'shopsPerBand', label: '单侧商铺数', group: '建筑', type: 'number', min: 3, max: 12, step: 1, unit: '间', supersededBy: 'plan' },
  { key: 'exitWidth', label: '出入口净宽', group: '建筑', type: 'number', min: 2, max: 12, step: 0.5, unit: 'm', supersededBy: 'plan' },
  { key: 'escalators', label: '扶梯组数', group: '建筑', type: 'number', min: 1, max: 4, step: 1, unit: '组', supersededBy: 'plan' },
  { key: 'escalatorTravel', label: '扶梯运行时间', group: '建筑', type: 'number', min: 12, max: 45, step: 1, unit: 's', help: '导入楼层平面时，仅对未自带该参数的竖向通道生效' },
  { key: 'escalatorRate', label: '扶梯通行能力', group: '建筑', type: 'number', min: 0.4, max: 2.2, step: 0.1, unit: 'P/s', help: '导入楼层平面时，仅对未自带该参数的竖向通道生效' },

  { key: 'arrivalRate', label: '到达客流', group: '需求', type: 'number', min: 300, max: 20000, step: 100, unit: 'P/h' },
  {
    key: 'profile',
    label: '客流时变曲线',
    group: '需求',
    type: 'enum',
    options: PROFILE_OPTIONS,
    sweepable: false,
  },
  { key: 'dwellMean', label: '平均驻留时长', group: '需求', type: 'number', min: 60, max: 1800, step: 30, unit: 's' },
  { key: 'visitsMean', label: '人均到访店铺数', group: '需求', type: 'number', min: 1, max: 5, step: 0.1, unit: '个' },
  { key: 'upShare', label: '二层目的地占比', group: '需求', type: 'number', min: 0, max: 100, step: 5, unit: '%', supersededBy: 'plan' },

  { key: 'securityEnabled', label: '启用入口安检', group: '安检', type: 'bool' },
  { key: 'securityLanes', label: '单入口安检通道数', group: '安检', type: 'number', min: 1, max: 12, step: 1, unit: '条' },
  { key: 'securityTime', label: '单人安检时长', group: '安检', type: 'number', min: 2, max: 20, step: 0.5, unit: 's' },

  { key: 'socialA', label: '社会力强度 A', group: '行人行为', type: 'number', min: 1, max: 30, step: 0.5, unit: 'm/s²' },
  { key: 'fdWeight', label: '基本图锚定权重', group: '行人行为', type: 'number', min: 0, max: 100, step: 5, unit: '%' },
  { key: 'exitTheta', label: '出口选择随机性 θ', group: '行人行为', type: 'number', min: 2, max: 80, step: 2, unit: '-' },

  { key: 'evacAt', label: '疏散报警时刻（0=不疏散）', group: '疏散推演', type: 'number', min: 0, max: 3600, step: 60, unit: 's' },
  { key: 'preMovement', label: '平均预动作时间', group: '疏散推演', type: 'number', min: 5, max: 300, step: 5, unit: 's' },

  { key: 'warmup', label: '预热时间（不计入指标）', group: '运行', type: 'number', min: 0, max: 1200, step: 60, unit: 's' },
  { key: 'horizon', label: '仿真时长', group: '运行', type: 'number', min: 600, max: 10800, step: 300, unit: 's', sweepable: false },
  DATA_PARAM,
];

export const defaults: ParamValues = {
  data: {},
  width: 120,
  height: 80,
  corridorWidth: 14,
  shopsPerBand: 6,
  exitWidth: 6,
  escalators: 2,
  escalatorTravel: 22,
  escalatorRate: 1.1,
  arrivalRate: 4800,
  profile: 'am-peak',
  dwellMean: 420,
  visitsMean: 2.2,
  upShare: 45,
  securityEnabled: true,
  securityLanes: 6,
  securityTime: 6,
  socialA: DEFAULT_PED_PARAMS.socialA,
  fdWeight: 85,
  exitTheta: 20,
  evacAt: 0,
  preMovement: 60,
  warmup: 300,
  horizon: 3600,
};

export const kpis: KpiDef[] = [
  { key: 'occupancy', label: '在场人数', unit: '人', better: 'none', decimals: 0, headline: true },
  {
    key: 'density95',
    label: '95% 人群密度',
    unit: 'P/m²',
    better: 'lower',
    decimals: 2,
    headline: true,
    bands: FRUIN_LOS_BANDS.map((b) => ({ max: b.max, label: b.label, color: b.color })),
  },
  { key: 'secWait', label: '安检平均等待', unit: 's', better: 'lower', decimals: 1, headline: true },
  { key: 'escWait', label: '扶梯平均等待', unit: 's', better: 'lower', decimals: 1 },
  { key: 'walkTime', label: '入口到首个目的地', unit: 's', better: 'lower', decimals: 1 },
  { key: 'secQueue', label: '安检排队人数', unit: '人', better: 'lower', decimals: 0 },
  { key: 'rset99', label: '疏散完成时间 RSET₉₉', unit: 's', better: 'lower', decimals: 0, headline: true },
  { key: 'exitFlow', label: '出口通过流率', unit: 'P/h', better: 'higher', decimals: 0 },
  { key: 'secWaitMmc', label: 'M/M/c 解析等待（校核）', unit: 's', better: 'none', decimals: 1 },
  { key: 'littleError', label: 'Little 定律残差', unit: '-', better: 'lower', decimals: 3 },
];


/** The hand-set what-if configurations this pack ships with. */
export const presets: ScenarioPreset[] = [
    { id: 'weekday', label: '基准：工作日平峰', values: { ...defaults } },
    {
      id: 'weekend',
      label: '周末高峰',
      note: '客流 12000 P/h，双峰曲线',
      values: { ...defaults, arrivalRate: 12000, profile: 'double-peak', visitsMean: 2.8 },
    },
    {
      id: 'security-bottleneck',
      label: '安检瓶颈诊断',
      note: '2 条通道 + 9 s 查验，观察溢出',
      values: { ...defaults, arrivalRate: 9000, securityLanes: 2, securityTime: 9 },
    },
    {
      id: 'surge',
      label: '散场脉冲',
      note: '瞬时冲击下的通道与扶梯能力',
      values: { ...defaults, arrivalRate: 9000, profile: 'surge', dwellMean: 180 },
    },
    {
      id: 'evacuation',
      label: '疏散演练（RSET）',
      note: '第 900 s 报警，预动作 60 s',
      values: { ...defaults, arrivalRate: 9000, evacAt: 900, preMovement: 60, horizon: 2400, warmup: 0 },
    },
];
