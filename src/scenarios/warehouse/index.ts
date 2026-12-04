import type { ScenarioModule } from '../../core/types';
import { describeWarehouseData, validateWarehouseData } from './data';
import { WarehouseScenario } from './scenario';
import { defaults, kpis, params, presets } from './schema';

/**
 * Pack assembly: schema (what can be set and what is reported), data contract
 * (what structured input is accepted) and the simulation itself live in their
 * own files; this is the only place they meet.
 */
export const warehouseModule: ScenarioModule = {
  id: 'warehouse',
  name: '仓储设施 · 设备运行',
  blurb:
    'AMR 货到人仓库推演：窗口化协同 A*（WHCA*）多机器人路径规划 + 四种任务分配规则 + 电量调度，输出吞吐、周转、利用率与拥堵热力。',
  horizon: 3600,
  params,
  defaults,
  kpis,
  presets,
  validateData: validateWarehouseData,
  describeData: describeWarehouseData,
  create(values, seed) {
    return new WarehouseScenario({ ...defaults, ...values }, seed);
  },
};
