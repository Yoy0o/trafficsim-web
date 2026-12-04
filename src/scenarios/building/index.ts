import type { ScenarioModule } from '../../core/types';
import { describeBuildingData, validateBuildingData } from './data';
import { BuildingScenario } from './scenario';
import { defaults, kpis, params, presets } from './schema';

/**
 * Pack assembly: schema (what can be set and what is reported), data contract
 * (what structured input is accepted) and the simulation itself live in their
 * own files; this is the only place they meet.
 */
export const buildingModule: ScenarioModule = {
  id: 'building',
  name: '大型综合建筑 · 人流',
  blurb:
    '双层商业综合体的人流推演：社会力模型 + Weidmann 基本图 + Fruin 服务水平，含入口安检、扶梯排队、商铺驻留与疏散（RSET）推演。',
  horizon: 3600,
  params,
  defaults,
  kpis,
  presets,
  validateData: validateBuildingData,
  describeData: describeBuildingData,
  create(values, seed) {
    return new BuildingScenario({ ...defaults, ...values }, seed);
  },
};
