import { validateProfileData } from '../../core/demand';
import { isPlainObject, type DataIssue, type ParamData } from '../../core/types';
import { parsePickCurve } from './layout';
import { parseGridMap, validateGridMap } from './map-layout';

/**
 * Case data accepted by this pack (all entries optional):
 *
 *   map       { cell?, rows: string[] }
 *             Explicit grid map (Moving AI / MAPF alphabet plus S, C, P role
 *             letters). Replaces the rack-block generator and its parameters.
 *   pickCurve [{ share, picks }]
 *             Measured SKU popularity: the top `share` of SKUs account for
 *             `picks` of all picks. Replaces the single-point abcSkew.
 *   profile   [{t, f}]  measured order-arrival curve, used when profile = custom.
 */
export function validateWarehouseData(data: ParamData): DataIssue[] {
  const issues: DataIssue[] = [];
  const known = new Set(['map', 'pickCurve', 'profile']);
  for (const key of Object.keys(data)) {
    if (!known.has(key)) issues.push({ level: 'warn', path: `data.${key}`, message: '仓储场景不识别该数据项，已忽略' });
  }
  if (data.map !== undefined) validateGridMap(data.map, issues);
  if (data.pickCurve !== undefined && !parsePickCurve(data.pickCurve)) {
    issues.push({
      level: 'error',
      path: 'data.pickCurve',
      message: '应为 [{share, picks}] 数组：share、picks 均在 (0,1]，按 share 递增且 picks 不减',
    });
  }
  validateProfileData(data, issues);
  return issues;
}

export function describeWarehouseData(data: ParamData): string[] {
  const out: string[] = [];
  const map = parseGridMap(data.map);
  if (map) out.push(`栅格地图 ${map.rows[0].length}×${map.rows.length}（取代货架区块生成器）`);
  const curve = parsePickCurve(data.pickCurve);
  if (curve) out.push(`SKU 热度曲线（${curve.length} 个分位点，取代 ABC 集中度）`);
  if (Array.isArray(data.profile)) out.push(`实测订单曲线（${data.profile.length} 个采样点）`);
  if (isPlainObject(data.map) && !map) out.push('栅格地图（格式有误，未生效）');
  return out;
}
