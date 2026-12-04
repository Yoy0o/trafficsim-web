import { validateProfileData } from '../../core/demand';
import { isFiniteNumber, type DataIssue, type ParamData } from '../../core/types';
import { buildFromPlan, parseFloorPlan } from './plan';

/**
 * Case data accepted by this pack (all entries optional):
 *
 *   plan           explicit floor plan — see plan.ts. Replaces the procedural
 *                  mall generator and every geometry parameter.
 *   entranceShares [w0, w1, ...]  split of arrivals over the main entrances,
 *                  in layout order (generator: west, east). A plan can carry
 *                  the same thing as `share` on each main door.
 *   profile        [{t, f}]  measured arrival curve, used when profile = custom.
 */
export function parseShares(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  if (!raw.every((v) => isFiniteNumber(v) && v >= 0)) return null;
  return (raw as number[]).some((v) => v > 0) ? (raw as number[]) : null;
}

export function validateBuildingData(data: ParamData): DataIssue[] {
  const issues: DataIssue[] = [];
  const known = new Set(['plan', 'entranceShares', 'profile']);
  for (const key of Object.keys(data)) {
    if (!known.has(key)) issues.push({ level: 'warn', path: `data.${key}`, message: '建筑场景不识别该数据项，已忽略' });
  }
  if (data.plan !== undefined) {
    const plan = parseFloorPlan(data.plan, issues);
    if (plan) {
      // Rasterise once here so a sealed room is reported at import time, with
      // the element's name, instead of as a worker error on the first run.
      try {
        buildFromPlan(plan);
      } catch (err) {
        issues.push({ level: 'error', path: 'data.plan', message: (err as Error).message });
      }
    }
  }
  if (data.entranceShares !== undefined && !parseShares(data.entranceShares)) {
    issues.push({ level: 'error', path: 'data.entranceShares', message: '应为非负数数组，且至少一个大于 0' });
  }
  validateProfileData(data, issues);
  return issues;
}

export function describeBuildingData(data: ParamData): string[] {
  const out: string[] = [];
  const plan = data.plan !== undefined ? parseFloorPlan(data.plan) : null;
  if (plan) {
    out.push(
      `楼层平面 ${plan.width}×${plan.height} m · ${plan.levels.length} 层 · ${plan.zones.length} 个区域 · ${plan.doors.length} 个出入口（取代参数化布局）`,
    );
  } else if (data.plan !== undefined) out.push('楼层平面（格式有误，未生效）');
  if (parseShares(data.entranceShares)) out.push('各入口客流分担比例');
  if (Array.isArray(data.profile)) out.push(`实测客流曲线（${data.profile.length} 个采样点）`);
  return out;
}
