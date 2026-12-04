import { validateProfileData } from '../../core/demand';
import { isFiniteNumber, isPlainObject, type DataIssue, type ParamData } from '../../core/types';

export const ARM_KEYS = ['N', 'E', 'S', 'W'] as const;

/**
 * Case data accepted by this pack (all entries optional):
 *
 *   turns   { N: {L, T, R}, E: ..., S: ..., W: ... }
 *           Turning movements per approach, in any consistent unit — only the
 *           ratios within an approach are used; the approach totals stay on
 *           the volN/volE/volS/volW parameters so they remain sweepable.
 *           Replaces the uniform leftShare / rightShare.
 *   peds    { N, E, S, W }  pedestrians per hour on the crosswalk across that
 *           arm (both directions). Replaces the uniform pedRate.
 *   lanes   { N, E, S, W }  approach lanes per arm. Replaces `lanes`.
 *   profile [{t, f}]        measured demand curve, used when profile = custom.
 *
 * Arm N is the approach whose traffic arrives from the north (southbound) —
 * the convention of a turning-movement count sheet.
 */
export interface ArmShares {
  left: number;
  right: number;
}

export function armRecord(raw: unknown): (number | undefined)[] | null {
  if (!isPlainObject(raw)) return null;
  return ARM_KEYS.map((k) => (isFiniteNumber(raw[k]) ? (raw[k] as number) : undefined));
}

export function parseTurns(raw: unknown): (ArmShares | undefined)[] | null {
  if (!isPlainObject(raw)) return null;
  return ARM_KEYS.map((k) => {
    const row = raw[k];
    if (!isPlainObject(row)) return undefined;
    const l = isFiniteNumber(row.L) ? Math.max(0, row.L) : 0;
    const t = isFiniteNumber(row.T) ? Math.max(0, row.T) : 0;
    const r = isFiniteNumber(row.R) ? Math.max(0, row.R) : 0;
    const total = l + t + r;
    return total > 0 ? { left: l / total, right: r / total } : undefined;
  });
}

export function validateIntersectionData(data: ParamData): DataIssue[] {
  const issues: DataIssue[] = [];
  const known = new Set(['turns', 'peds', 'lanes', 'profile']);
  for (const key of Object.keys(data)) {
    if (!known.has(key)) issues.push({ level: 'warn', path: `data.${key}`, message: '交叉口场景不识别该数据项，已忽略' });
  }
  if (data.turns !== undefined) {
    if (!isPlainObject(data.turns)) {
      issues.push({ level: 'error', path: 'data.turns', message: '应为 { N: {L,T,R}, E: ..., S: ..., W: ... }' });
    } else {
      for (const arm of ARM_KEYS) {
        const row = data.turns[arm];
        if (row === undefined) {
          issues.push({ level: 'warn', path: `data.turns.${arm}`, message: '缺少该进口，将回退到统一的左/右转比例' });
          continue;
        }
        if (!isPlainObject(row)) {
          issues.push({ level: 'error', path: `data.turns.${arm}`, message: '应为 {L, T, R} 三个非负数' });
          continue;
        }
        for (const mv of ['L', 'T', 'R']) {
          const v = row[mv];
          if (v !== undefined && (!isFiniteNumber(v) || v < 0)) {
            issues.push({ level: 'error', path: `data.turns.${arm}.${mv}`, message: '应为非负数' });
          }
        }
        if (['L', 'T', 'R'].every((mv) => !isFiniteNumber(row[mv]) || (row[mv] as number) <= 0)) {
          issues.push({ level: 'warn', path: `data.turns.${arm}`, message: '三个转向量都为 0，将回退到统一比例' });
        }
      }
    }
  }
  for (const key of ['peds', 'lanes'] as const) {
    const raw = data[key];
    if (raw === undefined) continue;
    if (!isPlainObject(raw)) {
      issues.push({ level: 'error', path: `data.${key}`, message: '应为 { N, E, S, W } 四个数' });
      continue;
    }
    for (const arm of ARM_KEYS) {
      const v = raw[arm];
      if (v === undefined) continue;
      const bad = key === 'lanes' ? !isFiniteNumber(v) || v < 1 || v > 6 : !isFiniteNumber(v) || v < 0;
      if (bad) {
        issues.push({
          level: 'error',
          path: `data.${key}.${arm}`,
          message: key === 'lanes' ? '车道数应在 1–6 之间' : '行人量应为非负数（人/小时）',
        });
      }
    }
  }
  validateProfileData(data, issues);
  return issues;
}

export function describeIntersectionData(data: ParamData): string[] {
  const out: string[] = [];
  if (isPlainObject(data.turns)) out.push('分进口转向量表（取代统一左/右转比例）');
  if (isPlainObject(data.peds)) out.push('分横道行人量（取代统一过街行人量）');
  if (isPlainObject(data.lanes)) out.push('分进口车道数（取代统一车道数）');
  if (Array.isArray(data.profile)) out.push(`实测需求曲线（${data.profile.length} 个采样点）`);
  return out;
}
