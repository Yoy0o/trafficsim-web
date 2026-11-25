import { Grid } from '../../core/grid';
import { rectRing } from '../../core/math';
import { isFiniteNumber, isPlainObject, type BlockShape, type DataIssue, type MarkerShape } from '../../core/types';
import { type PickPoint, type WarehouseLayout } from './layout';

/**
 * Warehouse layout from an explicit grid map.
 *
 * This is the import path for a real site: rasterise the WMS location export
 * (or a CAD drawing) to one character per cell and the simulation runs on it
 * unchanged. The alphabet is the Moving AI / MAPF benchmark format plus four
 * role letters, so published benchmark maps load directly:
 *
 *   .   free floor (travel aisle)
 *   @ T # rack / shelving  — blocked; the free cells beside it are pick faces
 *   W   wall, column, plant — blocked, never picked from
 *   S   goods-to-person station (the robot presents the rack here)
 *   C   charger
 *   P   parking / staging cell for idle robots
 *
 * Row 0 of `rows` is the top (far) edge of the plan, as it reads in a text
 * editor. `cell` is the cell size in metres (default 1).
 */
export interface GridMapData {
  cell?: number;
  rows: string[];
}

const RACK = new Set(['@', 'T', '#']);
const KNOWN = new Set(['.', '@', 'T', '#', 'W', 'S', 'C', 'P']);
/** Largest map accepted: the planner's reservation table is cells x window. */
const MAX_CELLS = 40_000;

export function parseGridMap(raw: unknown): GridMapData | null {
  if (!isPlainObject(raw) || !Array.isArray(raw.rows) || raw.rows.length < 3) return null;
  if (!raw.rows.every((r) => typeof r === 'string')) return null;
  const rows = raw.rows as string[];
  const width = rows[0].length;
  if (width < 3 || rows.some((r) => r.length !== width)) return null;
  if (width * rows.length > MAX_CELLS) return null;
  const cell = isFiniteNumber(raw.cell) && raw.cell >= 0.5 && raw.cell <= 3 ? raw.cell : 1;
  return { cell, rows };
}

export function validateGridMap(raw: unknown, issues: DataIssue[]): void {
  const path = 'data.map';
  if (!isPlainObject(raw) || !Array.isArray(raw.rows)) {
    issues.push({ level: 'error', path, message: '应为 { cell?, rows: string[] }，rows 每个元素是一行栅格字符' });
    return;
  }
  const rows = raw.rows as unknown[];
  if (rows.length < 3 || !rows.every((r) => typeof r === 'string')) {
    issues.push({ level: 'error', path: `${path}.rows`, message: '至少 3 行，且每行都是字符串' });
    return;
  }
  const text = rows as string[];
  const width = text[0].length;
  const ragged = text.findIndex((r) => r.length !== width);
  if (width < 3 || ragged >= 0) {
    issues.push({
      level: 'error',
      path: `${path}.rows`,
      message: ragged >= 0 ? `第 ${ragged + 1} 行长度 ${text[ragged].length} 与首行 ${width} 不一致` : '每行至少 3 个字符',
    });
    return;
  }
  if (width * text.length > MAX_CELLS) {
    issues.push({ level: 'error', path: `${path}.rows`, message: `栅格数 ${width * text.length} 超过上限 ${MAX_CELLS}，请加大单元尺寸` });
    return;
  }
  if (raw.cell !== undefined && (!isFiniteNumber(raw.cell) || raw.cell < 0.5 || raw.cell > 3)) {
    issues.push({ level: 'error', path: `${path}.cell`, message: '单元尺寸应在 0.5–3 m 之间' });
  }
  const counts = new Map<string, number>();
  for (const row of text) for (const ch of row) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  const unknown = [...counts.keys()].filter((ch) => !KNOWN.has(ch));
  if (unknown.length > 0) {
    issues.push({
      level: 'warn',
      path: `${path}.rows`,
      message: `未知字符 ${unknown.map((c) => JSON.stringify(c)).join(' ')} 按墙体（W）处理`,
    });
  }
  if ((counts.get('S') ?? 0) === 0) issues.push({ level: 'error', path: `${path}.rows`, message: '地图中没有工位（S）' });
  if ([...RACK].every((ch) => (counts.get(ch) ?? 0) === 0)) {
    issues.push({ level: 'error', path: `${path}.rows`, message: '地图中没有货架（@ / T / #）' });
  }
  if ((counts.get('C') ?? 0) === 0) {
    issues.push({ level: 'warn', path: `${path}.rows`, message: '没有充电位（C）：机器人将在停车位就地充电' });
  }
  if ((counts.get('P') ?? 0) === 0) {
    issues.push({ level: 'warn', path: `${path}.rows`, message: '没有停车位（P）：将自动在远离巷道的空地上布置' });
  }
}

/** Merge same-kind cells into rectangles so a 5000-cell rack field is a few hundred blocks. */
function mergeRuns(
  nx: number,
  ny: number,
  test: (ix: number, iy: number) => boolean,
): [number, number, number, number][] {
  const rects: [number, number, number, number][] = [];
  // Open rectangles from the previous row, keyed by their x-extent.
  let open = new Map<string, [number, number, number, number]>();
  for (let iy = 0; iy < ny; iy++) {
    const next = new Map<string, [number, number, number, number]>();
    let ix = 0;
    while (ix < nx) {
      if (!test(ix, iy)) {
        ix++;
        continue;
      }
      let end = ix;
      while (end + 1 < nx && test(end + 1, iy)) end++;
      const key = `${ix}:${end}`;
      const above = open.get(key);
      if (above) {
        above[3] += 1;
        next.set(key, above);
        open.delete(key);
      } else {
        next.set(key, [ix, iy, end - ix + 1, 1]);
      }
      ix = end + 1;
    }
    for (const rect of open.values()) rects.push(rect);
    open = next;
  }
  for (const rect of open.values()) rects.push(rect);
  return rects;
}

export function buildWarehouseFromMap(map: GridMapData, robots: number): WarehouseLayout {
  const cell = map.cell ?? 1;
  const ny = map.rows.length;
  const nx = map.rows[0].length;
  const grid = new Grid(nx, ny, cell, 0, 0);
  const blocks: BlockShape[] = [];
  const markers: MarkerShape[] = [];
  const rackCells: number[] = [];
  const stationCells: number[] = [];
  const chargerCells: number[] = [];
  let parkCells: number[] = [];
  const isRack = new Uint8Array(nx * ny);
  const isWall = new Uint8Array(nx * ny);

  for (let r = 0; r < ny; r++) {
    // Text row 0 is the far edge; world y grows away from the viewer.
    const iy = ny - 1 - r;
    for (let ix = 0; ix < nx; ix++) {
      const ch = map.rows[r][ix];
      const k = grid.idx(ix, iy);
      if (RACK.has(ch)) {
        grid.blocked[k] = 1;
        isRack[k] = 1;
        rackCells.push(k);
      } else if (ch === 'S') stationCells.push(k);
      else if (ch === 'C') chargerCells.push(k);
      else if (ch === 'P') parkCells.push(k);
      else if (ch !== '.') {
        grid.blocked[k] = 1;
        isWall[k] = 1;
      }
    }
  }
  grid.sealBorder();
  // The border seal may have closed a role cell drawn on the edge.
  const open = (cells: number[]): number[] => cells.filter((k) => !grid.blocked[k]);
  const stations = open(stationCells);
  const chargers = open(chargerCells);
  parkCells = open(parkCells);

  // Pick faces: free cells orthogonally adjacent to a rack, reachable from a station.
  const stationDist = grid.potential(stations);
  const role = new Set<number>([...stations, ...chargers, ...parkCells]);
  const seen = new Set<number>();
  const pickPoints: PickPoint[] = [];
  for (const rc of rackCells) {
    const rx = grid.cellX(rc);
    const ry = grid.cellY(rc);
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as [number, number][]) {
      const ix = rx + dx;
      const iy = ry + dy;
      if (!grid.inside(ix, iy)) continue;
      const k = grid.idx(ix, iy);
      if (grid.blocked[k] || seen.has(k) || role.has(k)) continue;
      const d = stationDist[k];
      if (!Number.isFinite(d)) continue;
      seen.add(k);
      pickPoints.push({ cell: k, weight: 1, distance: d });
    }
  }

  // Staging: the fleet must fit, or idle robots end up squatting in aisles.
  // Top up from open floor away from rack faces, on a checkerboard so parked
  // robots never wall a region in, farthest-from-station cells first.
  const need = robots + 4;
  if (parkCells.length < need) {
    const candidates: number[] = [];
    for (let k = 0; k < grid.length; k++) {
      if (grid.blocked[k] || seen.has(k) || role.has(k)) continue;
      if (!Number.isFinite(stationDist[k])) continue;
      if ((grid.cellX(k) + grid.cellY(k)) % 2 !== 0) continue;
      candidates.push(k);
    }
    candidates.sort((a, b) => stationDist[b] - stationDist[a] || a - b);
    for (const k of candidates) {
      if (parkCells.length >= need) break;
      parkCells.push(k);
    }
  }
  // Without chargers, robots charge where they park.
  const chargerList = chargers.length > 0 ? chargers : parkCells.slice(0, Math.max(1, Math.min(8, parkCells.length)));

  // --- static geometry ------------------------------------------------------
  const width = nx * cell;
  const height = ny * cell;
  blocks.push({ ring: rectRing(0, 0, width, height), z: -0.06, height: 0.05, color: 0x151b24, role: 'floor' });
  for (const [ix, iy, w, h] of mergeRuns(nx, ny, (x, y) => isRack[grid.idx(x, y)] === 1)) {
    blocks.push({ ring: rectRing(ix * cell, iy * cell, w * cell, h * cell), z: 0, height: 4.5, color: 0x3f4d63, role: 'rack' });
  }
  for (const [ix, iy, w, h] of mergeRuns(nx, ny, (x, y) => isWall[grid.idx(x, y)] === 1)) {
    blocks.push({ ring: rectRing(ix * cell, iy * cell, w * cell, h * cell), z: 0, height: 1.2, color: 0x334155, role: 'wall' });
  }
  stations.forEach((k, s) => {
    markers.push({
      id: `station-${s}`,
      x: grid.centreX(k),
      y: grid.centreY(k),
      z: 0,
      kind: 'station',
      label: `拣选工位 ${s + 1}`,
      color: 0x22c55e,
      size: Math.max(0.8, cell * 1.1),
    });
  });
  chargers.forEach((k, c) => {
    markers.push({
      id: `charger-${c}`,
      x: grid.centreX(k),
      y: grid.centreY(k),
      z: 0,
      kind: 'charger',
      label: `充电位 ${c + 1}`,
      color: 0xfacc15,
      size: Math.max(0.6, cell * 0.8),
    });
  });

  return {
    grid,
    cellSize: cell,
    width,
    height,
    pickPoints,
    stationCells: stations,
    chargerCells: chargerList,
    parkCells,
    blocks,
    paths: [],
    markers,
    bounds: { minX: 0, minY: 0, maxX: width, maxY: height },
  };
}
