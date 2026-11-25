import { Grid } from '../../core/grid';
import type { BlockShape, Bounds, MarkerShape, PathShape } from '../../core/types';
import { rectRing } from '../../core/math';

/**
 * Procedural warehouse layout on a 1 m cell grid.
 *
 * Double-deep rack blocks run along Y, separated by picking aisles, with cross
 * aisles at a configurable pitch, goods-to-person stations along the south
 * edge, chargers along the north edge, and a staging band where idle robots
 * park (so they never squat in a travel aisle).
 *
 * The generated structure is intentionally the same shape as the GeoJSON
 * location files a WMS exports — rack blocks, aisle centrelines, station
 * points — so a real layout can be loaded in place of the generator without
 * touching the simulation (see docs/DATA-SOURCES.md).
 */

export interface PickPoint {
  /** Aisle cell the robot must stand on to serve the rack face. */
  cell: number;
  /** Relative pick frequency; set by the ABC/class-based storage policy. */
  weight: number;
  /** Travel distance to the nearest station, cells — drives the ABC ranking. */
  distance: number;
}

export interface WarehouseLayout {
  grid: Grid;
  cellSize: number;
  width: number;
  height: number;
  pickPoints: PickPoint[];
  stationCells: number[];
  chargerCells: number[];
  parkCells: number[];
  blocks: BlockShape[];
  paths: PathShape[];
  markers: MarkerShape[];
  bounds: Bounds;
}

export interface WarehouseOptions {
  /** Number of double-deep rack blocks across the hall. */
  rackBlocks: number;
  /** Rack block length, cells (= metres). */
  blockLength: number;
  /** Picking aisle width, cells. */
  aisleWidth: number;
  /** Cross-aisle pitch, cells. */
  crossAisleEvery: number;
  stations: number;
  chargers: number;
  /** Fraction of picks that fall in the closest 20% of locations (0.2 = none). */
  abcSkew: number;
  robots: number;
}

const CELL = 1;
const MARGIN = 3;
const STATION_ROW = 1;

export function buildWarehouse(opts: WarehouseOptions): WarehouseLayout {
  const rackW = 2; // double-deep rack block
  const pitch = rackW + opts.aisleWidth;
  const nx = MARGIN * 2 + opts.rackBlocks * pitch + opts.aisleWidth;
  // The staging band must hold the whole fleet, otherwise idle robots get
  // assigned the same park cell and fight over it on the first planning tick.
  const perRow = Math.max(1, Math.floor((nx - 2 * MARGIN) / 2));
  const parkRows = Math.max(2, Math.ceil((opts.robots + 4) / perRow));
  const parkY0 = MARGIN + STATION_ROW + 2;
  const ny = parkY0 + parkRows + opts.blockLength + MARGIN + 1;
  const grid = new Grid(nx, ny, CELL, 0, 0);
  const blocks: BlockShape[] = [];
  const paths: PathShape[] = [];
  const markers: MarkerShape[] = [];
  const rackCells: number[] = [];

  const rackY0 = parkY0 + parkRows + 1;
  const rackY1 = rackY0 + opts.blockLength;

  // Rack blocks with cross aisles punched through them.
  for (let b = 0; b < opts.rackBlocks; b++) {
    const x0 = MARGIN + opts.aisleWidth + b * pitch;
    for (let iy = rackY0; iy < rackY1; iy++) {
      const alongBlock = iy - rackY0;
      const inCrossAisle =
        opts.crossAisleEvery > 0 &&
        alongBlock > 0 &&
        alongBlock % opts.crossAisleEvery < 2 &&
        alongBlock < opts.blockLength - 1;
      if (inCrossAisle) continue;
      for (let ix = x0; ix < x0 + rackW; ix++) {
        if (ix >= nx) continue;
        const k = grid.idx(ix, iy);
        grid.blocked[k] = 1;
        rackCells.push(k);
      }
    }
    // One extruded shape per block (visual only; cross aisles show as gaps).
    blocks.push({
      ring: rectRing(x0, rackY0, rackW, opts.blockLength),
      z: 0,
      height: 4.5,
      color: 0x3f4d63,
      role: 'rack',
    });
    paths.push({
      id: `aisle-${b}`,
      points: [x0 - opts.aisleWidth / 2, rackY0 - 1, x0 - opts.aisleWidth / 2, rackY1 + 1],
      z: 0.01,
      width: opts.aisleWidth,
      color: 0x1e293b,
      role: 'aisle',
    });
  }

  grid.sealBorder();

  // Stations along the south edge, evenly spaced.
  const stationCells: number[] = [];
  for (let s = 0; s < opts.stations; s++) {
    const frac = (s + 1) / (opts.stations + 1);
    const ix = Math.round(frac * (nx - 2 * MARGIN)) + MARGIN;
    const cell = grid.idx(Math.min(nx - 2, Math.max(1, ix)), MARGIN + STATION_ROW);
    stationCells.push(cell);
    blocks.push({
      ring: rectRing(grid.centreX(cell) - 1.5, grid.centreY(cell) - 1.2, 3, 2.4),
      z: 0,
      height: 1.1,
      color: 0x166534,
      role: 'station',
    });
    markers.push({
      id: `station-${s}`,
      x: grid.centreX(cell),
      y: grid.centreY(cell),
      z: 0,
      kind: 'station',
      label: `拣选工位 ${s + 1}`,
      color: 0x22c55e,
      size: 1.2,
    });
  }

  // Chargers along the north edge.
  const chargerCells: number[] = [];
  for (let c = 0; c < opts.chargers; c++) {
    const frac = (c + 1) / (opts.chargers + 1);
    const ix = Math.round(frac * (nx - 2 * MARGIN)) + MARGIN;
    const cell = grid.idx(Math.min(nx - 2, Math.max(1, ix)), ny - MARGIN);
    chargerCells.push(cell);
    markers.push({
      id: `charger-${c}`,
      x: grid.centreX(cell),
      y: grid.centreY(cell),
      z: 0,
      kind: 'charger',
      label: `充电位 ${c + 1}`,
      color: 0xfacc15,
      size: 0.9,
    });
  }

  // Staging band: idle robots park here instead of blocking picking aisles.
  const parkCells: number[] = [];
  for (let row = 0; row < parkRows; row++) {
    const iy = parkY0 + row;
    for (let ix = MARGIN; ix < nx - MARGIN; ix += 2) {
      const cell = grid.idx(ix, iy);
      if (!grid.blocked[cell] && !stationCells.includes(cell)) parkCells.push(cell);
    }
  }
  blocks.push({
    ring: rectRing(MARGIN - 0.5, parkY0 - 0.5, nx - 2 * MARGIN, parkRows),
    z: -0.01,
    height: 0.02,
    color: 0x1f2937,
    opacity: 0.8,
    role: 'staging',
  });

  // Floor slab.
  blocks.push({
    ring: rectRing(0, 0, nx, ny),
    z: -0.06,
    height: 0.05,
    color: 0x151b24,
    role: 'floor',
  });

  // Pick points: free cells orthogonally adjacent to a rack cell.
  const seen = new Set<number>();
  const pickPoints: PickPoint[] = [];
  const stationDist = grid.potential(stationCells);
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
      if (grid.blocked[k] || seen.has(k)) continue;
      const d = stationDist[k];
      if (!Number.isFinite(d)) continue;
      seen.add(k);
      pickPoints.push({ cell: k, weight: 1, distance: d });
    }
  }

  applyAbcStorage(pickPoints, opts.abcSkew);

  return {
    grid,
    cellSize: CELL,
    width: nx,
    height: ny,
    pickPoints,
    stationCells,
    chargerCells,
    parkCells,
    blocks,
    paths,
    markers,
    bounds: { minX: 0, minY: 0, maxX: nx, maxY: ny },
  };
}

/**
 * Class-based (ABC) storage: give the closest 20% of locations a share
 * `skew` of all picks. Slotting is one of the cheapest real throughput levers
 * — no new hardware — so it belongs in the parameter set rather than buried in
 * the generator.
 */
export function applyAbcStorage(points: PickPoint[], skew: number): void {
  if (points.length === 0) return;
  const order = [...points].sort((a, b) => a.distance - b.distance);
  const fastCount = Math.max(1, Math.round(order.length * 0.2));
  const share = Math.min(0.95, Math.max(0.2, skew));
  const fastWeight = share / fastCount;
  const slowWeight = (1 - share) / Math.max(1, order.length - fastCount);
  for (let i = 0; i < order.length; i++) {
    order[i].weight = i < fastCount ? fastWeight : slowWeight;
  }
}

/** One point of a measured popularity (Lorenz) curve. */
export interface PickCurvePoint {
  /** Cumulative share of SKUs / locations, most popular first, in (0, 1]. */
  share: number;
  /** Cumulative share of picks those SKUs account for, in (0, 1]. */
  picks: number;
}

/** Parse `data.pickCurve`; null when absent or not a valid concave-ish curve. */
export function parsePickCurve(raw: unknown): PickCurvePoint[] | null {
  if (!Array.isArray(raw) || raw.length < 1) return null;
  const points: PickCurvePoint[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') return null;
    const { share, picks } = item as { share?: unknown; picks?: unknown };
    if (typeof share !== 'number' || typeof picks !== 'number') return null;
    if (!(share > 0 && share <= 1 && picks > 0 && picks <= 1)) return null;
    points.push({ share, picks });
  }
  points.sort((a, b) => a.share - b.share);
  for (let i = 1; i < points.length; i++) {
    if (points[i].share <= points[i - 1].share || points[i].picks < points[i - 1].picks) return null;
  }
  return points;
}

/**
 * Velocity-based slotting from a measured popularity curve.
 *
 * The curve says "the top x% of SKUs account for y% of picks" at several x —
 * exactly what falls out of an order-line history. Locations are ranked by
 * travel distance to the nearest station and the curve is laid over that
 * ranking, i.e. the fastest movers sit in the best locations. That is the
 * optimistic bound for a given demand skew; a site slotted at random should
 * instead use `abcSkew` = 20 %.
 */
export function applyPickCurve(points: PickPoint[], curve: readonly PickCurvePoint[]): void {
  if (points.length === 0 || curve.length === 0) return;
  const xs = [0, ...curve.map((c) => c.share)];
  const ys = [0, ...curve.map((c) => c.picks)];
  if (xs[xs.length - 1] < 1) {
    xs.push(1);
    ys.push(1);
  }
  const cumulative = (x: number): number => {
    for (let i = 1; i < xs.length; i++) {
      if (x <= xs[i]) {
        const t = (x - xs[i - 1]) / Math.max(1e-9, xs[i] - xs[i - 1]);
        return ys[i - 1] + (ys[i] - ys[i - 1]) * t;
      }
    }
    return 1;
  };
  const order = [...points].sort((a, b) => a.distance - b.distance);
  const n = order.length;
  for (let i = 0; i < n; i++) {
    order[i].weight = Math.max(1e-9, cumulative((i + 1) / n) - cumulative(i / n));
  }
}
