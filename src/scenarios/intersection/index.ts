import type { ScenarioModule } from '../../core/types';
import { describeIntersectionData, validateIntersectionData } from './data';
import { IntersectionScenario } from './scenario';
import { defaults, kpis, params, presets } from './schema';

/**
 * Pack assembly: schema (what can be set and what is reported), data contract
 * (what structured input is accepted) and the simulation itself live in their
 * own files; this is the only place they meet.
 */
export const intersectionModule: ScenarioModule = {
  id: 'intersection',
  name: '道路交叉口 · 人车通行',
  blurb:
    '四路信号交叉口的人车混行推演：IDM 跟驰 + HCM 间隙接受 + Webster/感应/Max-Pressure 三种控制，输出 HCM 控制延误、排队、冲突与排放。',
  horizon: 3600,
  params,
  defaults,
  kpis,
  presets,
  validateData: validateIntersectionData,
  describeData: describeIntersectionData,
  create(values, seed) {
    return new IntersectionScenario({ ...defaults, ...values }, seed);
  },
};
