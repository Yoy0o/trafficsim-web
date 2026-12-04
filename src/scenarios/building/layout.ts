import { Grid } from '../../core/grid';
import type { BlockShape, Bounds, MarkerShape, PathShape } from '../../core/types';
import { rectRing } from '../../core/math';

/**
 * Procedural layout for a large mixed-use building.
 *
 * Two levels, a central spine corridor, retail units in bands north and south
 * of it, screened entrances on the east and west facades, escalator wells in
 * the spine, and emergency exits on the north and south facades.
 *
 * The layout is generated rather than drawn because the product needs to
 * answer "what if the corridor were 2 m wider" or "what if we add a security
 * lane" without a CAD round-trip. For real projects the same structures are
 * the import target for IFC/BIM floor plates and IndoorGML (see
 * docs/DATA-SOURCES.md) — geometry in, identical downstream model.
 */

export const LEVEL_HEIGHT = 6;
export const WALL = 0.5;

export interface Zone {
  id: number;
  label: string;
  level: number;
  /** Destination point, world metres. */
  x: number;
  y: number;
  /** Footprint for drawing and for the dwell area. */
  rect: [number, number, number, number];
  /** Relative attractiveness for destination choice. */
  weight: number;
  /** Mean dwell time multiplier. */
  dwellScale: number;
  /**
   * Centres of the unit's doorways, when it has any. Visitors keep walking
   * past them before they start to dwell, and nobody stands in their aprons.
   */
  doors?: [number, number][];
  /**
   * Visitors leave the model when their dwell here ends (they board a train,
   * pass a ticket line). Only set by imported floor plans.
   */
  sink?: boolean;
}

export interface Portal {
  id: number;
  label: string;
  /** Level the rider boards on, and the level they arrive at. */
  from: number;
  to: number;
  /** Boarding point (queue head) and alighting point. */
  bx: number;
  by: number;
  ax: number;
  ay: number;
  /** Ride time, s. */
  travel: number;
  /** Maximum boarding rate, persons/s. */
  rate: number;
}

export interface ExitDoor {
  id: number;
  label: string;
  level: number;
  x: number;
  y: number;
  /** Clear width, m — sets the flow capacity. */
  width: number;
  /** True for screened main entrances (which also host security). */
  main: boolean;
}

export interface BuildingLayout {
  width: number;
  height: number;
  cell: number;
  grids: Grid[];
  zones: Zone[];
  portals: Portal[];
  exits: ExitDoor[];
  /**
   * Entrance spawn points, by level 0 door. `inward` is the unit vector into
   * the building (screening sits along it); `share` is this entrance's
   * fraction of all arrivals and sums to 1.
   */
  entrances: { x: number; y: number; exitId: number; inward: [number, number]; share: number }[];
  blocks: BlockShape[];
  paths: PathShape[];
  markers: MarkerShape[];
  bounds: Bounds;
  levelLabels: string[];
  /** True when built from an imported floor plan rather than the generator. */
  planned: boolean;
}

export interface BuildingOptions {
  width: number;
  height: number;
  cell: number;
  corridorWidth: number;
  shopsPerBand: number;
  exitWidth: number;
  escalators: number;
  escalatorTravel: number;
  escalatorRate: number;
}

function stampWall(grid: Grid, x: number, y: number, w: number, h: number): void {
  grid.fillRect(x, y, w, h, 1);
}

function carve(grid: Grid, x: number, y: number, w: number, h: number): void {
  grid.fillRect(x, y, w, h, 0);
}

export function buildBuilding(opts: BuildingOptions): BuildingLayout {
  const { width: W, height: H, cell } = opts;
  const cw = opts.corridorWidth;
  const nx = Math.ceil(W / cell);
  const ny = Math.ceil(H / cell);
  const grids = [new Grid(nx, ny, cell, 0, 0), new Grid(nx, ny, cell, 0, 0)];
  const zones: Zone[] = [];
  const portals: Portal[] = [];
  const exits: ExitDoor[] = [];
  const entrances: BuildingLayout['entrances'] = [];
  const blocks: BlockShape[] = [];
  const paths: PathShape[] = [];
  const markers: MarkerShape[] = [];

  const corridorY0 = H / 2 - cw / 2;
  const corridorY1 = H / 2 + cw / 2;
  let zoneId = 0;
  let exitId = 0;

  for (let level = 0; level < 2; level++) {
    const grid = grids[level];
    const z = level * LEVEL_HEIGHT;

    // Perimeter walls.
    stampWall(grid, 0, 0, W, WALL);
    stampWall(grid, 0, H - WALL, W, WALL);
    stampWall(grid, 0, 0, WALL, H);
    stampWall(grid, W - WALL, 0, WALL, H);
    blocks.push(
      { ring: rectRing(0, 0, W, WALL), z, height: 3, color: 0x334155, role: 'wall' },
      { ring: rectRing(0, H - WALL, W, WALL), z, height: 3, color: 0x334155, role: 'wall' },
      { ring: rectRing(0, 0, WALL, H), z, height: 3, color: 0x334155, role: 'wall' },
      { ring: rectRing(W - WALL, 0, WALL, H), z, height: 3, color: 0x334155, role: 'wall' },
    );
    // Floor slab, for the renderer.
    blocks.push({
      ring: rectRing(0, 0, W, H),
      z: z - 0.05,
      height: 0.05,
      color: level === 0 ? 0x1f2937 : 0x232c3b,
      role: 'floor',
    });

    // Retail bands: units with a door onto the spine corridor.
    const bandDepth = Math.min(18, (H - cw) / 2 - WALL - 1);
    for (const side of [0, 1]) {
      const y0 = side === 0 ? WALL : corridorY1;
      const unitH = side === 0 ? corridorY0 - WALL : H - WALL - corridorY1;
      const depth = Math.min(bandDepth, unitH);
      const unitW = (W - 2 * WALL) / opts.shopsPerBand;
      for (let k = 0; k < opts.shopsPerBand; k++) {
        const x0 = WALL + k * unitW;
        const roomY = side === 0 ? y0 + unitH - depth : y0;
        // Party walls between units.
        if (k > 0) {
          stampWall(grid, x0 - WALL / 2, roomY, WALL, depth);
          blocks.push({
            ring: rectRing(x0 - WALL / 2, roomY, WALL, depth),
            z,
            height: 3,
            color: 0x3b4758,
            role: 'wall',
          });
        }
        // Shopfront wall with its doorways. An anchor store opens onto the
        // corridor through two entrances, as a 20 m frontage does in practice,
        // which also halves the two-way traffic each doorway carries — the
        // walking model's weak side (docs/VALIDATION.md 7.1).
        const frontY = side === 0 ? roomY + depth - WALL : roomY;
        const anchor = k % 4 === 0;
        const doorW = Math.min(4, unitW * (anchor ? 0.2 : 0.4));
        const doorXs = (anchor ? [0.27, 0.73] : [0.5]).map((f) => x0 + unitW * f - doorW / 2);
        stampWall(grid, x0, frontY, unitW, WALL);
        let wallFrom = x0;
        for (const doorX of [...doorXs, x0 + unitW]) {
          if (doorX < x0 + unitW) carve(grid, doorX, frontY, doorW, WALL);
          blocks.push({ ring: rectRing(wallFrom, frontY, doorX - wallFrom, WALL), z, height: 3, color: 0x3b4758, role: 'shopfront' });
          wallFrom = doorX + doorW;
        }
        zones.push({
          id: zoneId++,
          label: `${level === 0 ? 'L1' : 'L2'}-${side === 0 ? '南' : '北'}${k + 1}${anchor ? ' 主力店' : ''}`,
          level,
          x: x0 + unitW / 2,
          y: roomY + depth / 2,
          rect: [x0, roomY, unitW, depth],
          weight: anchor ? 2.6 : 1,
          dwellScale: anchor ? 1.8 : 1,
          doors: doorXs.map((doorX) => [doorX + doorW / 2, frontY + WALL / 2]),
        });
        blocks.push({
          ring: rectRing(x0 + 0.3, roomY + 0.3, unitW - 0.6, depth - 0.6),
          z: z + 0.001,
          height: 0.03,
          color: anchor ? 0x4c1d95 : 0x312e81,
          opacity: 0.5,
          role: 'tenancy',
        });
      }
    }

    // Escalator wells in the spine, laid *along* the corridor.
    //
    // They used to lie across it: an 11 m well in a 14 m corridor left two
    // 1.5 m slots against the shopfronts, and the boarding and alighting
    // points sat in exactly those slots. Every east-west walker, everyone
    // queueing to ride and everyone stepping off shared them, and over a
    // multi-hour run the whole floor silted up (9 in 10 visitors never left).
    // Parallel to the spine the well takes 2.6 m of the width, traffic passes
    // on both sides, and each mouth opens onto the corridor axis.
    for (let e = 0; e < opts.escalators; e++) {
      const frac = (e + 1) / (opts.escalators + 1);
      const ex = W * frac;
      const wellW = 2.6;
      const wellL = Math.min(11, W / (opts.escalators + 1) - 6);
      const x0 = ex - wellL / 2;
      const yMid = H / 2;
      stampWall(grid, x0, yMid - wellW / 2, wellL, wellW);
      blocks.push({
        ring: rectRing(x0, yMid - wellW / 2, wellL, wellW),
        z,
        height: 1.1,
        color: 0x475569,
        role: 'escalator',
      });
      paths.push({
        id: `esc-${level}-${e}`,
        points: [x0, yMid, x0 + wellL, yMid],
        z: z + 1.15,
        width: wellW - 0.4,
        color: 0x64748b,
        dash: 0.6,
        role: 'escalator-run',
      });
      // Up runs board at the west mouth and alight at the east mouth; down
      // runs do the reverse, so on each floor one mouth is for boarding and
      // the other for alighting — the two streams never share a landing.
      const west = x0 - 1.4;
      const east = x0 + wellL + 1.4;
      if (level === 0) {
        portals.push({
          id: portals.length,
          label: `扶梯${e + 1} 上行`,
          from: 0,
          to: 1,
          bx: west,
          by: yMid,
          ax: east,
          ay: yMid,
          travel: opts.escalatorTravel,
          rate: opts.escalatorRate,
        });
      } else {
        portals.push({
          id: portals.length,
          label: `扶梯${e + 1} 下行`,
          from: 1,
          to: 0,
          bx: west,
          by: yMid,
          ax: east,
          ay: yMid,
          travel: opts.escalatorTravel,
          rate: opts.escalatorRate,
        });
      }
      markers.push({
        id: `esc-marker-${level}-${e}`,
        x: west,
        y: yMid,
        z,
        kind: 'portal',
        label: level === 0 ? '上行扶梯' : '下行扶梯',
        color: 0x22d3ee,
        size: 1.1,
      });
    }

    if (level === 0) {
      // Main entrances, east and west, on the spine axis.
      const mains: [number, number, string][] = [
        [WALL / 2, H / 2, '西主入口'],
        [W - WALL / 2, H / 2, '东主入口'],
      ];
      for (const [x, y, label] of mains) {
        carve(grid, x - WALL, y - opts.exitWidth / 2, WALL * 3, opts.exitWidth);
        const id = exitId++;
        exits.push({ id, label, level: 0, x, y, width: opts.exitWidth, main: true });
        entrances.push({
          x: x < W / 2 ? WALL + 0.6 : W - WALL - 0.6,
          y,
          exitId: id,
          inward: [x < W / 2 ? 1 : -1, 0],
          share: 1 / mains.length,
        });
        markers.push({
          id: `exit-${id}`,
          x,
          y,
          z: 0,
          kind: 'entry',
          label,
          color: 0x34d399,
          size: opts.exitWidth / 2,
        });
      }
      // Emergency exits, north and south facades.
      const emergency: [number, number, string][] = [
        [W * 0.2, WALL / 2, '南疏散口'],
        [W * 0.8, H - WALL / 2, '北疏散口'],
      ];
      for (const [x, y, label] of emergency) {
        carve(grid, x - opts.exitWidth / 2, y - WALL, opts.exitWidth, WALL * 3);
        const id = exitId++;
        exits.push({ id, label, level: 0, x, y, width: opts.exitWidth * 0.75, main: false });
        markers.push({
          id: `exit-${id}`,
          x,
          y,
          z: 0,
          kind: 'exit',
          label,
          color: 0xf87171,
          size: opts.exitWidth / 2.6,
        });
      }
    }

    grid.sealBorder();
    // Re-carve the openings the border seal just closed.
    if (level === 0) {
      for (const e of exits) {
        if (e.x < 1) carve(grid, 0, e.y - e.width / 2, WALL * 3, e.width);
        else if (e.x > W - 1) carve(grid, W - WALL * 3, e.y - e.width / 2, WALL * 3, e.width);
        else if (e.y < 1) carve(grid, e.x - e.width / 2, 0, e.width, WALL * 3);
        else carve(grid, e.x - e.width / 2, H - WALL * 3, e.width, WALL * 3);
      }
    }
  }

  return {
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
    levelLabels: ['一层', '二层'],
    planned: false,
  };
}

/**
 * Floor-field table.
 *
 * One Dijkstra potential per (level, goal). Computed once at build time and
 * then shared by every agent heading for that goal — the reason a few thousand
 * pedestrians cost almost nothing to route. Keys are stable strings so the
 * scenario can resolve a goal without knowing the build order.
 */
export class FieldTable {
  readonly fields: Float32Array[] = [];
  private readonly index = new Map<string, number>();

  add(key: string, field: Float32Array): number {
    const i = this.fields.length;
    this.fields.push(field);
    this.index.set(key, i);
    return i;
  }

  get(key: string): number {
    const i = this.index.get(key);
    return i === undefined ? 0 : i;
  }

  has(key: string): boolean {
    return this.index.has(key);
  }

  /** Distance to the goal from a world position, metres (Infinity if cut off). */
  distance(grid: Grid, fieldIndex: number, x: number, y: number): number {
    const f = this.fields[fieldIndex];
    if (!f) return Infinity;
    return f[grid.at(x, y)];
  }
}

export function buildFieldTable(layout: BuildingLayout): FieldTable {
  const table = new FieldTable();
  for (let level = 0; level < layout.grids.length; level++) {
    const grid = layout.grids[level];
    for (const zone of layout.zones) {
      if (zone.level !== level) continue;
      table.add(`z${zone.id}`, grid.potential([grid.at(zone.x, zone.y)]));
    }
    for (const portal of layout.portals) {
      if (portal.from !== level) continue;
      table.add(`p${portal.id}`, grid.potential([grid.at(portal.bx, portal.by)]));
    }
    for (const exit of layout.exits) {
      if (exit.level !== level) continue;
      table.add(`e${exit.id}`, grid.potential([grid.at(exit.x, exit.y)]));
    }
  }
  return table;
}
