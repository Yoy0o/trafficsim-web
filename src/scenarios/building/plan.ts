import { Grid } from '../../core/grid';
import { rectRing } from '../../core/math';
import {
  isFiniteNumber,
  isPlainObject,
  type BlockShape,
  type DataIssue,
  type MarkerShape,
  type PathShape,
} from '../../core/types';
import { LEVEL_HEIGHT, WALL, type BuildingLayout, type ExitDoor, type Portal, type Zone } from './layout';

/**
 * Building layout from an explicit floor plan.
 *
 * This is the import target for a real building: whatever the source (IFC
 * spaces and walls, a DXF layer export, an IndoorGML graph, a hand survey) it
 * is reduced to five lists on a metric frame with the origin at the plan's
 * south-west corner, and rasterised here onto the same occupancy grid the
 * procedural generator produces. Nothing downstream can tell the difference.
 *
 *   width, height   plan extent, m
 *   cell            raster cell, m (default 0.5; walls thinner than this vanish)
 *   levels          [{ label }]   floors, index 0 first
 *   walls           [{ level, rect: [x, y, w, h] } | { level, ring: [x0,y0,...] }]
 *                   anything people cannot walk through
 *   zones           [{ label, level, rect, weight?, dwellScale?, sink? }]
 *                   destinations; `sink` zones remove the visitor when the
 *                   dwell ends (boarding a train, entering a ticketed hall)
 *   doors           [{ label, x, y, width, main?, share? }]
 *                   openings in the perimeter of level 0; `main` doors admit
 *                   arrivals (in proportion to `share`) and host the screening
 *                   bank, the rest are exit-only
 *   portals         [{ label, from, to, board: [x, y], alight: [x, y],
 *                      travel?, rate?, well?: [x, y, w, h] }]
 *                   escalators / stairs / lifts, one entry per direction;
 *                   ride time and boarding rate default to the pack's
 *                   escalator sliders, so they stay available as levers
 *
 * The perimeter wall is implied. Levels are drawn stacked upward in index
 * order regardless of their real elevation.
 */

export interface FloorPlan {
  width: number;
  height: number;
  cell: number;
  levels: { label: string }[];
  walls: { level: number; rect?: [number, number, number, number]; ring?: number[] }[];
  zones: {
    label: string;
    level: number;
    rect: [number, number, number, number];
    weight: number;
    dwellScale: number;
    sink: boolean;
  }[];
  doors: { label: string; x: number; y: number; width: number; main: boolean; share: number }[];
  portals: {
    label: string;
    from: number;
    to: number;
    board: [number, number];
    alight: [number, number];
    /** Ride time and boarding rate; omitted = the pack's escalator sliders. */
    travel?: number;
    rate?: number;
    well?: [number, number, number, number];
  }[];
}

const MAX_SIDE = 400;
const MAX_LEVELS = 4;
const MAX_ZONES = 120;

function isRect(v: unknown): v is [number, number, number, number] {
  return Array.isArray(v) && v.length === 4 && v.every(isFiniteNumber) && v[2] > 0 && v[3] > 0;
}

function isPoint(v: unknown): v is [number, number] {
  return Array.isArray(v) && v.length === 2 && v.every(isFiniteNumber);
}

/**
 * Check and normalise a raw plan. Returns null (with errors pushed to
 * `issues`) when the plan cannot be built.
 */
export function parseFloorPlan(raw: unknown, issues: DataIssue[] = []): FloorPlan | null {
  const base = 'data.plan';
  const errorsBefore = issues.filter((i) => i.level === 'error').length;
  const err = (path: string, message: string): void => {
    issues.push({ level: 'error', path: path ? `${base}.${path}` : base, message });
  };
  if (!isPlainObject(raw)) {
    err('', '应为楼层平面对象 { width, height, levels, walls, zones, doors, portals }');
    return null;
  }
  const { width, height } = raw;
  if (!isFiniteNumber(width) || !isFiniteNumber(height) || width < 10 || height < 10 || width > MAX_SIDE || height > MAX_SIDE) {
    err('width', `width / height 应在 10–${MAX_SIDE} m 之间`);
    return null;
  }
  const cell = isFiniteNumber(raw.cell) ? raw.cell : 0.5;
  if (cell < 0.25 || cell > 1) err('cell', '栅格单元应在 0.25–1 m 之间（行人模型按 0.5 m 标定）');

  const levelsRaw = Array.isArray(raw.levels) && raw.levels.length > 0 ? raw.levels : [{ label: '一层' }];
  if (levelsRaw.length > MAX_LEVELS) err('levels', `最多支持 ${MAX_LEVELS} 层`);
  const levels = levelsRaw.slice(0, MAX_LEVELS).map((l, i) => ({
    label: isPlainObject(l) && typeof l.label === 'string' && l.label ? l.label : `第 ${i + 1} 层`,
  }));
  const validLevel = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) < levels.length;
  const inside = (x: number, y: number): boolean => x >= 0 && y >= 0 && x <= width && y <= height;

  const plan: FloorPlan = { width, height, cell, levels, walls: [], zones: [], doors: [], portals: [] };

  for (const [i, w] of (Array.isArray(raw.walls) ? raw.walls : []).entries()) {
    if (!isPlainObject(w) || !validLevel(w.level ?? 0)) {
      err(`walls[${i}]`, '墙体需要有效的 level');
      continue;
    }
    const level = (w.level ?? 0) as number;
    if (isRect(w.rect)) plan.walls.push({ level, rect: w.rect });
    else if (Array.isArray(w.ring) && w.ring.length >= 6 && w.ring.length % 2 === 0 && w.ring.every(isFiniteNumber)) {
      plan.walls.push({ level, ring: w.ring as number[] });
    } else err(`walls[${i}]`, '墙体需为 rect: [x, y, w, h] 或 ring: [x0, y0, x1, y1, ...]（至少 3 个顶点）');
  }

  const zonesRaw = Array.isArray(raw.zones) ? raw.zones : [];
  if (zonesRaw.length === 0) err('zones', '至少需要一个目的地区域');
  if (zonesRaw.length > MAX_ZONES) err('zones', `区域数超过上限 ${MAX_ZONES}`);
  for (const [i, z] of zonesRaw.slice(0, MAX_ZONES).entries()) {
    if (!isPlainObject(z) || !isRect(z.rect) || !validLevel(z.level ?? 0)) {
      err(`zones[${i}]`, '区域需要 rect: [x, y, w, h] 与有效的 level');
      continue;
    }
    const [x, y, w, h] = z.rect;
    if (!inside(x, y) || !inside(x + w, y + h)) err(`zones[${i}].rect`, '区域超出平面范围');
    if (w < 2 || h < 2) err(`zones[${i}].rect`, '区域边长至少 2 m');
    plan.zones.push({
      label: typeof z.label === 'string' && z.label ? z.label : `区域 ${i + 1}`,
      level: (z.level ?? 0) as number,
      rect: z.rect,
      weight: isFiniteNumber(z.weight) && z.weight > 0 ? z.weight : 1,
      dwellScale: isFiniteNumber(z.dwellScale) && z.dwellScale > 0 ? z.dwellScale : 1,
      sink: z.sink === true,
    });
  }

  const doorsRaw = Array.isArray(raw.doors) ? raw.doors : [];
  for (const [i, d] of doorsRaw.entries()) {
    if (!isPlainObject(d) || !isFiniteNumber(d.x) || !isFiniteNumber(d.y) || !isFiniteNumber(d.width)) {
      err(`doors[${i}]`, '门需要 x, y, width');
      continue;
    }
    const edge = Math.min(d.x, width - d.x, d.y, height - d.y);
    if (!inside(d.x, d.y) || edge > 2) {
      err(`doors[${i}]`, '门必须位于外墙上（距平面边界不超过 2 m）');
      continue;
    }
    if (d.width < 0.9 || d.width > 30) err(`doors[${i}].width`, '门净宽应在 0.9–30 m 之间');
    plan.doors.push({
      label: typeof d.label === 'string' && d.label ? d.label : `出入口 ${i + 1}`,
      x: d.x,
      y: d.y,
      width: d.width,
      main: d.main === true,
      share: isFiniteNumber(d.share) && d.share > 0 ? d.share : 1,
    });
  }
  if (!plan.doors.some((d) => d.main)) err('doors', '至少需要一个 main: true 的主入口（到达客流从这里进入）');

  for (const [i, p] of (Array.isArray(raw.portals) ? raw.portals : []).entries()) {
    if (!isPlainObject(p) || !validLevel(p.from) || !validLevel(p.to) || p.from === p.to) {
      err(`portals[${i}]`, '竖向通道需要不同的有效 from / to 楼层');
      continue;
    }
    if (!isPoint(p.board) || !isPoint(p.alight) || !inside(p.board[0], p.board[1]) || !inside(p.alight[0], p.alight[1])) {
      err(`portals[${i}]`, '竖向通道需要平面内的 board: [x, y] 与 alight: [x, y]');
      continue;
    }
    if (p.well !== undefined && !isRect(p.well)) {
      err(`portals[${i}].well`, 'well 应为 [x, y, w, h]');
      continue;
    }
    plan.portals.push({
      label: typeof p.label === 'string' && p.label ? p.label : `竖向通道 ${i + 1}`,
      from: p.from,
      to: p.to,
      board: p.board,
      alight: p.alight,
      travel: isFiniteNumber(p.travel) && p.travel > 0 ? p.travel : undefined,
      rate: isFiniteNumber(p.rate) && p.rate > 0 ? p.rate : undefined,
      well: p.well as [number, number, number, number] | undefined,
    });
  }
  for (const [i, z] of plan.zones.entries()) {
    if (z.level > 0 && !plan.portals.some((p) => p.to === z.level)) {
      err(`zones[${i}]`, `第 ${z.level + 1} 层没有任何通往它的竖向通道`);
    }
  }

  return issues.filter((i) => i.level === 'error').length > errorsBefore ? null : plan;
}

/** Even-odd point-in-polygon on a flat ring. */
function inRing(ring: readonly number[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const xi = ring[i];
    const yi = ring[i + 1];
    const xj = ring[j];
    const yj = ring[j + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function fillRing(grid: Grid, ring: readonly number[]): void {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < ring.length; i += 2) {
    minX = Math.min(minX, ring[i]);
    maxX = Math.max(maxX, ring[i]);
    minY = Math.min(minY, ring[i + 1]);
    maxY = Math.max(maxY, ring[i + 1]);
  }
  const ix0 = Math.max(0, Math.floor(minX / grid.cell));
  const iy0 = Math.max(0, Math.floor(minY / grid.cell));
  const ix1 = Math.min(grid.nx - 1, Math.ceil(maxX / grid.cell));
  const iy1 = Math.min(grid.ny - 1, Math.ceil(maxY / grid.cell));
  for (let iy = iy0; iy <= iy1; iy++) {
    for (let ix = ix0; ix <= ix1; ix++) {
      if (inRing(ring, (ix + 0.5) * grid.cell, (iy + 0.5) * grid.cell)) grid.blocked[grid.idx(ix, iy)] = 1;
    }
  }
}

type Side = 'W' | 'E' | 'S' | 'N';

function doorSide(x: number, y: number, W: number, H: number): Side {
  const d: [number, Side][] = [
    [x, 'W'],
    [W - x, 'E'],
    [y, 'S'],
    [H - y, 'N'],
  ];
  d.sort((a, b) => a[0] - b[0]);
  return d[0][1];
}

/** Carve a door opening three wall-thicknesses deep, as the generator does. */
function carveDoor(grid: Grid, side: Side, x: number, y: number, width: number, W: number, H: number): void {
  const depth = WALL * 3;
  if (side === 'W') grid.fillRect(0, y - width / 2, depth, width, 0);
  else if (side === 'E') grid.fillRect(W - depth, y - width / 2, depth, width, 0);
  else if (side === 'S') grid.fillRect(x - width / 2, 0, width, depth, 0);
  else grid.fillRect(x - width / 2, H - depth, width, depth, 0);
}

export function buildFromPlan(
  plan: FloorPlan,
  portalDefaults: { travel: number; rate: number } = { travel: 22, rate: 1.1 },
): BuildingLayout {
  const { width: W, height: H, cell } = plan;
  const nx = Math.ceil(W / cell);
  const ny = Math.ceil(H / cell);
  const grids = plan.levels.map(() => new Grid(nx, ny, cell, 0, 0));
  const blocks: BlockShape[] = [];
  const paths: PathShape[] = [];
  const markers: MarkerShape[] = [];
  const zones: Zone[] = [];
  const portals: Portal[] = [];
  const exits: ExitDoor[] = [];
  const entrances: BuildingLayout['entrances'] = [];

  for (let level = 0; level < grids.length; level++) {
    const grid = grids[level];
    const z = level * LEVEL_HEIGHT;
    for (const [x, y, w, h] of [
      [0, 0, W, WALL],
      [0, H - WALL, W, WALL],
      [0, 0, WALL, H],
      [W - WALL, 0, WALL, H],
    ] as [number, number, number, number][]) {
      grid.fillRect(x, y, w, h, 1);
      blocks.push({ ring: rectRing(x, y, w, h), z, height: 3, color: 0x334155, role: 'wall' });
    }
    blocks.push({
      ring: rectRing(0, 0, W, H),
      z: z - 0.05,
      height: 0.05,
      color: level === 0 ? 0x1f2937 : 0x232c3b,
      role: 'floor',
    });
    for (const wall of plan.walls) {
      if (wall.level !== level) continue;
      if (wall.rect) {
        grid.fillRect(wall.rect[0], wall.rect[1], wall.rect[2], wall.rect[3], 1);
        blocks.push({ ring: rectRing(...wall.rect), z, height: 3, color: 0x3b4758, role: 'wall' });
      } else if (wall.ring) {
        fillRing(grid, wall.ring);
        blocks.push({ ring: wall.ring, z, height: 3, color: 0x3b4758, role: 'wall' });
      }
    }
    for (const p of plan.portals) {
      if (!p.well || (p.from !== level && p.to !== level)) continue;
      grid.fillRect(p.well[0], p.well[1], p.well[2], p.well[3], 1);
      // Up and down runs usually share a well; draw it once per level.
      const key = `${level}:${p.well.join(',')}`;
      if (!blocks.some((b) => b.role === `escalator:${key}`)) {
        blocks.push({ ring: rectRing(...p.well), z, height: 1.1, color: 0x475569, role: `escalator:${key}` });
      }
    }
  }

  plan.zones.forEach((zone, id) => {
    const [x, y, w, h] = zone.rect;
    zones.push({
      id,
      label: zone.label,
      level: zone.level,
      x: x + w / 2,
      y: y + h / 2,
      rect: zone.rect,
      weight: zone.weight,
      dwellScale: zone.dwellScale,
      sink: zone.sink,
    });
    blocks.push({
      ring: rectRing(x + 0.2, y + 0.2, Math.max(0.2, w - 0.4), Math.max(0.2, h - 0.4)),
      z: zone.level * LEVEL_HEIGHT + 0.001,
      height: 0.03,
      color: zone.sink ? 0x0e7490 : zone.weight >= 2 ? 0x4c1d95 : 0x312e81,
      opacity: 0.5,
      role: 'tenancy',
    });
  });

  plan.portals.forEach((p, id) => {
    portals.push({
      id,
      label: p.label,
      from: p.from,
      to: p.to,
      bx: p.board[0],
      by: p.board[1],
      ax: p.alight[0],
      ay: p.alight[1],
      travel: p.travel ?? portalDefaults.travel,
      rate: p.rate ?? portalDefaults.rate,
    });
    paths.push({
      id: `portal-run-${id}`,
      points: [p.board[0], p.board[1], p.alight[0], p.alight[1]],
      z: Math.min(p.from, p.to) * LEVEL_HEIGHT + 1.15,
      width: 1.6,
      color: 0x64748b,
      dash: 0.6,
      role: 'escalator-run',
    });
    markers.push({
      id: `portal-${id}`,
      x: p.board[0],
      y: p.board[1],
      z: p.from * LEVEL_HEIGHT,
      kind: 'portal',
      label: p.label,
      color: 0x22d3ee,
      size: 1.1,
    });
  });

  // Doors: snapped to the nearest facade of level 0.
  const sides: Side[] = [];
  const mainShare = plan.doors.filter((d) => d.main).reduce((a, d) => a + d.share, 0) || 1;
  plan.doors.forEach((d, id) => {
    const side = doorSide(d.x, d.y, W, H);
    sides.push(side);
    const x = side === 'W' ? WALL / 2 : side === 'E' ? W - WALL / 2 : d.x;
    const y = side === 'S' ? WALL / 2 : side === 'N' ? H - WALL / 2 : d.y;
    exits.push({ id, label: d.label, level: 0, x, y, width: d.width, main: d.main });
    if (d.main) {
      const inward: [number, number] = side === 'W' ? [1, 0] : side === 'E' ? [-1, 0] : side === 'S' ? [0, 1] : [0, -1];
      entrances.push({
        x: x + inward[0] * (WALL / 2 + 0.6),
        y: y + inward[1] * (WALL / 2 + 0.6),
        exitId: id,
        inward,
        share: d.share / mainShare,
      });
    }
    markers.push({
      id: `exit-${id}`,
      x,
      y,
      z: 0,
      kind: d.main ? 'entry' : 'exit',
      label: d.label,
      color: d.main ? 0x34d399 : 0xf87171,
      size: Math.max(0.8, d.width / (d.main ? 2 : 2.6)),
    });
  });

  for (const grid of grids) grid.sealBorder();
  exits.forEach((e, i) => carveDoor(grids[0], sides[i], e.x, e.y, e.width, W, H));

  const layout: BuildingLayout = {
    width: W,
    height: H,
    cell,
    grids,
    zones,
    portals,
    exits,
    entrances,
    blocks,
    paths,
    markers,
    bounds: { minX: 0, minY: 0, maxX: W, maxY: H },
    levelLabels: plan.levels.map((l) => l.label),
    planned: true,
  };
  checkConnectivity(layout);
  return layout;
}

/**
 * Reachability audit — the classic failure of an imported plan is a door
 * opening that does not line up with the raster, which silently seals a room.
 * Every zone and every portal must be reachable from an entrance (directly, or
 * through portals that are themselves reachable); otherwise the build fails
 * with the name of the offending element rather than running a model in which
 * some visitors can never arrive.
 */
export function checkConnectivity(layout: BuildingLayout): void {
  const reach: (Float32Array | null)[] = layout.grids.map(() => null);
  const seeds: number[][] = layout.grids.map(() => []);
  for (const e of layout.entrances) seeds[0].push(layout.grids[0].at(e.x, e.y));
  const problems: string[] = [];
  // Propagate level by level until no new level becomes reachable.
  for (let pass = 0; pass <= layout.grids.length; pass++) {
    let changed = false;
    for (let level = 0; level < layout.grids.length; level++) {
      if (seeds[level].length === 0) continue;
      const grid = layout.grids[level];
      const free = seeds[level].filter((k) => !grid.blocked[k]);
      if (free.length === 0) continue;
      reach[level] = grid.potential(free);
      for (const p of layout.portals) {
        if (p.from !== level) continue;
        const d = reach[level]![grid.at(p.bx, p.by)];
        if (!Number.isFinite(d)) continue;
        const target = layout.grids[p.to].at(p.ax, p.ay);
        if (!seeds[p.to].includes(target)) {
          seeds[p.to].push(target);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  for (const e of layout.entrances) {
    if (layout.grids[0].isBlockedAt(e.x, e.y)) problems.push(`入口「${layout.exits[e.exitId].label}」内侧被墙体占据`);
  }
  for (const zone of layout.zones) {
    const field = reach[zone.level];
    if (!field || !Number.isFinite(field[layout.grids[zone.level].at(zone.x, zone.y)])) {
      problems.push(`区域「${zone.label}」从任何入口都无法到达`);
    }
  }
  for (const p of layout.portals) {
    const field = reach[p.from];
    if (!field || !Number.isFinite(field[layout.grids[p.from].at(p.bx, p.by)])) {
      problems.push(`竖向通道「${p.label}」的上客点无法到达`);
    }
    if (layout.grids[p.to].isBlockedAt(p.ax, p.ay)) problems.push(`竖向通道「${p.label}」的下客点在墙体内`);
  }
  for (const door of layout.exits) {
    const field = reach[door.level];
    if (!field || !Number.isFinite(field[layout.grids[door.level].at(door.x, door.y)])) {
      problems.push(`出入口「${door.label}」与室内不连通（门洞可能未对齐栅格）`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`楼层平面连通性检查未通过：\n- ${problems.join('\n- ')}`);
  }
}
