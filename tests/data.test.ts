import { describe, expect, it } from 'vitest';
import { minSeparation, run } from './helpers';
import { Catalog, SCENARIOS, createScenario, getScenario, presetsOf } from '../src/scenarios';
import { BUILTIN_CASES } from '../src/cases';
import { CASE_FORMAT, buildCaseFile, isSuperseded, parseCase, parseCaseText } from '../src/core/casefile';
import { PoissonSource, profileFromCounts, profileMean, resolveProfile } from '../src/core/demand';
import { Rng } from '../src/core/rng';
import { POSE_STRIDE, dataOf, type ParamValues } from '../src/core/types';
import { buildIntersection } from '../src/scenarios/intersection/geometry';
import { applyPickCurve, parsePickCurve, type PickPoint } from '../src/scenarios/warehouse/layout';
import { buildWarehouseFromMap, parseGridMap } from '../src/scenarios/warehouse/map-layout';
import { buildFromPlan, parseFloorPlan } from '../src/scenarios/building/plan';
import stationPlan from '../examples/data/station-concourse.plan.json';

const minimalCase = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  format: CASE_FORMAT,
  scenario: 'intersection',
  id: 'unit',
  label: '单元测试案例',
  meta: { source: 'unit test', license: 'n/a' },
  ...extra,
});

describe('case files', () => {
  it('accepts a minimal case and merges it with the pack defaults', () => {
    const parsed = parseCase(minimalCase({ values: { volN: 1234, control: 'actuated' } }), SCENARIOS);
    expect(parsed.ok).toBe(true);
    expect(parsed.issues).toEqual([]);
    const values = parsed.preset!.values;
    expect(values.volN).toBe(1234);
    expect(values.control).toBe('actuated');
    expect(values.lanes).toBe(getScenario('intersection').defaults.lanes);
    expect(parsed.preset!.kind).toBe('data');
    expect(dataOf(values)).toEqual({});
  });

  it('rejects a wrong format tag, an unknown scenario and a missing label', () => {
    expect(parseCase({ ...minimalCase(), format: 'something/9' }, SCENARIOS).ok).toBe(false);
    expect(parseCase({ ...minimalCase(), scenario: 'airport' }, SCENARIOS).ok).toBe(false);
    expect(parseCase({ ...minimalCase(), label: '' }, SCENARIOS).ok).toBe(false);
    expect(parseCase([1, 2, 3], SCENARIOS).ok).toBe(false);
  });

  it('repairs what is repairable and says so', () => {
    const parsed = parseCase(minimalCase({ values: { volN: 99999, notAParam: 1 } }), SCENARIOS);
    expect(parsed.ok).toBe(true);
    expect(parsed.preset!.values.volN).toBe(2400); // clamped to the declared maximum
    expect(parsed.preset!.values.notAParam).toBeUndefined();
    const paths = parsed.issues.map((i) => i.path);
    expect(paths).toContain('values.volN');
    expect(paths).toContain('values.notAParam');
    expect(parsed.issues.every((i) => i.level === 'warn')).toBe(true);
  });

  it('refuses wrong types and malformed data blocks', () => {
    expect(parseCase(minimalCase({ values: { volN: '900' } }), SCENARIOS).ok).toBe(false);
    expect(parseCase(minimalCase({ values: { control: 'psychic' } }), SCENARIOS).ok).toBe(false);
    expect(parseCase(minimalCase({ values: { protectedLeft: 1 } }), SCENARIOS).ok).toBe(false);
    expect(parseCase(minimalCase({ data: { turns: { N: { L: -5, T: 10, R: 1 } } } }), SCENARIOS).ok).toBe(false);
    expect(parseCase(minimalCase({ data: { lanes: { N: 9 } } }), SCENARIOS).ok).toBe(false);
    expect(parseCase(minimalCase({ data: { profile: [{ t: 0, f: 1 }] } }), SCENARIOS).ok).toBe(false);
    expect(parseCase(minimalCase({ data: { profile: [{ t: 0, f: 0 }, { t: 1, f: 0 }] } }), SCENARIOS).ok).toBe(false);
  });

  it('reports JSON syntax errors as issues and tolerates a byte-order mark', () => {
    const broken = parseCaseText('{ not json', SCENARIOS);
    expect(broken.ok).toBe(false);
    expect(broken.issues[0].level).toBe('error');
    expect(parseCaseText(`﻿${JSON.stringify(minimalCase())}`, SCENARIOS).ok).toBe(true);
  });

  it('round-trips through export: same values, same data, same result', () => {
    const mod = getScenario('intersection');
    const source = presetsOf(mod.id).find((p) => p.id === 'toronto-bay-dundas-pm')!;
    const doc = buildCaseFile(mod, source.values, { id: 'rt', label: '往返', meta: source.meta!, seed: 7 });
    // Only what differs from the defaults is written.
    expect(doc.values!.idmT).toBeUndefined();
    expect(doc.values!.lanes).toBe(2);
    const parsed = parseCaseText(JSON.stringify(doc), SCENARIOS);
    expect(parsed.ok).toBe(true);
    expect(parsed.seed).toBe(7);
    const a = run('intersection', source.values, 7, 300);
    const b = run('intersection', parsed.preset!.values, 7, 300);
    expect(b).toEqual(a);
  });
});

describe('measured demand curves', () => {
  it('normalises a count series to a mean of exactly one', () => {
    for (const counts of [[708, 839, 919, 1044, 1085, 1090, 1040, 882], [10, 0, 30], [5, 5, 5, 5]]) {
      expect(profileMean(profileFromCounts(counts))).toBeCloseTo(1, 3);
    }
    // Shape is preserved: the busiest bin is the highest point.
    const points = profileFromCounts([100, 300, 200]);
    expect(Math.max(...points.map((p) => p.f))).toBe(points[2].f);
  });

  it('selects the custom curve only when asked for, and falls back to flat without one', () => {
    const data = { profile: profileFromCounts([1, 3]) };
    expect(resolveProfile('custom', data).points.length).toBe(4);
    expect(resolveProfile('flat', data).id).toBe('flat');
    expect(resolveProfile('custom', {}).id).toBe('flat');
  });

  it('delivers the mean rate over the window whatever the curve', () => {
    const profile = resolveProfile('custom', { profile: profileFromCounts([200, 900, 400, 100]) });
    const source = new PoissonSource(1800, new Rng(5), profile, 3600);
    let total = 0;
    for (let t = 0; t < 3600; t += 0.5) total += source.sample(t, 0.5);
    expect(total).toBeGreaterThan(1800 * 0.93);
    expect(total).toBeLessThan(1800 * 1.07);
  });
});

describe('built-in real-data cases', () => {
  it('registers nine cases with provenance, three per pack', () => {
    expect(BUILTIN_CASES.length).toBe(9);
    for (const mod of SCENARIOS) {
      const cases = presetsOf(mod.id).filter((p) => p.kind === 'data');
      expect(cases.length, `${mod.id} data cases`).toBe(3);
      for (const preset of cases) {
        expect(preset.meta?.source.length, `${preset.id} source`).toBeGreaterThan(10);
        expect(preset.meta?.license.length, `${preset.id} license`).toBeGreaterThan(3);
        expect(preset.meta?.derivation, `${preset.id} derivation`).toBeTruthy();
        expect(preset.meta?.caveats?.length, `${preset.id} caveats`).toBeGreaterThan(0);
        expect(mod.describeData!(dataOf(preset.values)).length).toBeGreaterThan(0);
      }
      // Hand-set presets stay labelled as such.
      expect(presetsOf(mod.id).filter((p) => p.kind === 'synthetic').length).toBe(5);
    }
  });

  it('builds and steps every case, reporting finite KPIs inside its bounds', () => {
    for (const mod of SCENARIOS) {
      for (const preset of presetsOf(mod.id).filter((p) => p.kind === 'data')) {
        const sim = mod.create(preset.values, 3);
        const world = sim.world();
        for (let i = 0; i < 150; i++) sim.step();
        const summary = sim.summary();
        for (const kpi of mod.kpis) {
          expect(Number.isFinite(summary[kpi.key]), `${preset.id}: ${kpi.key}`).toBe(true);
        }
        const snap = sim.snapshot();
        for (const field of world.fields) {
          expect(snap.fields.find((f) => f.id === field.id)?.data.length, `${preset.id}: ${field.id}`).toBe(
            field.nx * field.ny,
          );
        }
        for (let i = 0; i < snap.count; i++) {
          expect(snap.pose[i * POSE_STRIDE]).toBeGreaterThanOrEqual(world.bounds.minX - 5);
          expect(snap.pose[i * POSE_STRIDE]).toBeLessThanOrEqual(world.bounds.maxX + 5);
        }
      }
    }
  });

  it('greys out exactly the controls a case replaces', () => {
    const mod = getScenario('intersection');
    const withData = presetsOf(mod.id).find((p) => p.id === 'toronto-kennedy-finch-am')!.values;
    const superseded = (values: ParamValues): string[] =>
      mod.params.filter((p) => isSuperseded(p.supersededBy, values)).map((p) => p.key);
    expect(superseded(withData).sort()).toEqual(['leftShare', 'pedRate', 'rightShare']);
    expect(superseded(mod.defaults)).toEqual([]);
  });
});

describe('intersection data', () => {
  const mod = getScenario('intersection');

  it('builds asymmetric junctions with a receiving lane for every through lane', () => {
    const geo = buildIntersection({
      lanesPerApproach: 3,
      lanesByArm: [4, 2, 4, 2],
      laneWidth: 3.3,
      approachLength: 120,
      crosswalkWidth: 4,
      speedLimit: 14,
      protectedLeft: true,
    });
    expect(geo.approaches.map((a) => a.length)).toEqual([4, 2, 4, 2]);
    expect(geo.exits.map((a) => a.length)).toEqual([4, 2, 4, 2]);
    // Every approach lane has at least one way out, and connectors stay linked.
    for (const arm of geo.approaches) {
      for (const lane of arm) expect(geo.net.lane(lane).next.length).toBeGreaterThan(0);
    }
    for (const c of geo.connectors) expect(geo.net.lane(c.laneId).next.length).toBe(1);
  });

  it('runs a major/minor junction without stacking vehicles', () => {
    const values = {
      ...mod.defaults,
      volN: 1100,
      volS: 1100,
      volE: 350,
      volW: 350,
      data: { lanes: { N: 4, E: 2, S: 4, W: 2 } },
    };
    const sim = createScenario('intersection', values, 23);
    let worst = Infinity;
    for (let i = 0; i < 6000; i++) {
      sim.step();
      if (i % 200 === 0) worst = Math.min(worst, minSeparation(sim.snapshot(), 0));
    }
    expect(worst).toBeGreaterThan(0.8);
    expect(sim.summary().departed).toBeGreaterThan(200);
  });

  it('follows the turning table instead of the uniform shares', () => {
    // No lefts and no rights anywhere: with protected lefts the left lane must
    // stay empty, which shows up as fewer vehicles served per lane-second and,
    // directly, as a queue-free left phase. Compare against all-left demand.
    const through = { L: 0, T: 100, R: 0 };
    const lefts = { L: 100, T: 0, R: 0 };
    const base = { ...mod.defaults, volN: 500, volE: 500, volS: 500, volW: 500, warmup: 120 };
    const a = run('intersection', { ...base, data: { turns: { N: through, E: through, S: through, W: through } } }, 9, 900);
    const b = run('intersection', { ...base, data: { turns: { N: lefts, E: lefts, S: lefts, W: lefts } } }, 9, 900);
    // 500 veh/h on one protected left lane per arm is far over its capacity.
    expect(b.delayMean).toBeGreaterThan(a.delayMean * 2);
    expect(a.denied).toBe(0);
  });

  it('holds arrivals at a blocked entry instead of dropping them', () => {
    // Under capacity every arrival is eventually served: nothing waits outside
    // at the end and the served volume matches demand closely.
    const offered = 4 * 450;
    const s = run('intersection', { ...mod.defaults, volN: 450, volE: 450, volS: 450, volW: 450, warmup: 300 }, 11, 2100);
    expect(s.denied).toBeLessThan(5);
    expect(s.throughput).toBeGreaterThan(offered * 0.92);
    expect(s.throughput).toBeLessThan(offered * 1.08);
  });

  it('times a wide junction so protected lefts are not starved', () => {
    // Four lanes per approach stretch the pedestrian minimum; the left phases
    // must grow with the cycle. Before the fix this ran at well over 80 s/veh.
    const s = run(
      'intersection',
      { ...mod.defaults, lanes: 4, volN: 928, volE: 969, volS: 1102, volW: 806, approachLength: 300, warmup: 300 },
      20261125,
      2400,
    );
    expect(s.delayMean).toBeLessThan(60);
    expect(s.denied).toBeLessThan(10);
  });

  it('serves the measured volume of the Kennedy / Finch count', () => {
    const preset = presetsOf(mod.id).find((p) => p.id === 'toronto-kennedy-finch-am')!;
    const s = run('intersection', preset.values, 20261125, 7200);
    const observed = preset.observed!.throughput;
    // The count is served volume; the model must carry it (±6 %) without a
    // standing backlog at the entries.
    expect(Math.abs(s.throughput - observed) / observed).toBeLessThan(0.06);
    expect(s.denied).toBeLessThan(20);
    expect(s.delayMean).toBeLessThan(80); // LOS E or better
  });
});

describe('warehouse data', () => {
  const mod = getScenario('warehouse');
  const rows = [
    'WWWWWWWWWWWWWWWWWWWW',
    'W..................W',
    'W.S..@@@@.@@@@..C..W',
    'W....@@@@.@@@@.....W',
    'W..................W',
    'W.S..@@@@.@@@@..C..W',
    'W....@@@@.@@@@.....W',
    'W..................W',
    'W.P.P.P.P.P.P.P.P..W',
    'WWWWWWWWWWWWWWWWWWWW',
  ];

  it('builds a layout from a grid map', () => {
    const map = parseGridMap({ rows })!;
    const layout = buildWarehouseFromMap(map, 6);
    expect(layout.stationCells.length).toBe(2);
    expect(layout.chargerCells.length).toBe(2);
    expect(layout.pickPoints.length).toBeGreaterThan(20);
    expect(layout.parkCells.length).toBeGreaterThanOrEqual(10); // 8 drawn + top-up to fleet + 4
    // Text row 0 is the far edge: the P row is second from the top of the
    // file, so it sits near y = 1.5 in world coordinates.
    expect(layout.grid.centreY(layout.parkCells[0])).toBeCloseTo(1.5, 5);
    // Nothing is parked on a pick face, a station or a charger.
    const taken = new Set([...layout.pickPoints.map((p) => p.cell), ...layout.stationCells, ...layout.chargerCells]);
    for (const cell of layout.parkCells) expect(taken.has(cell)).toBe(false);
  });

  it('rejects maps that cannot work', () => {
    const bad = (data: unknown): boolean => mod.validateData!({ map: data }).some((i) => i.level === 'error');
    expect(bad({ rows: rows.map((r) => r.replace(/S/g, '.')) })).toBe(true); // no station
    expect(bad({ rows: rows.map((r) => r.replace(/@/g, '.')) })).toBe(true); // no racks
    expect(bad({ rows: [...rows.slice(0, 3), 'W..W', ...rows.slice(4)] })).toBe(true); // ragged
    expect(bad({ rows, cell: 9 })).toBe(true);
    expect(bad({ rows })).toBe(false);
  });

  it('runs a fleet on a custom map without collisions and completes orders', () => {
    const values = { ...mod.defaults, robots: 6, orderRate: 400, warmup: 60, data: { map: { rows } } };
    const sim = createScenario('warehouse', values, 29);
    let worst = Infinity;
    for (let i = 0; i < 3000; i++) {
      sim.step();
      if (i % 100 === 0) worst = Math.min(worst, minSeparation(sim.snapshot()));
    }
    expect(worst).toBeGreaterThan(0.5);
    const s = sim.summary();
    expect(s.completed).toBeGreaterThan(10);
    expect(s.blockedTimeShare).toBeLessThan(85);
  });

  it('keeps a way out of a busy station (queue deadlock regression)', () => {
    // Two stations, six robots, measured order profile. Waiting robots used to
    // ring the station cell, the robot on it could never leave, and the whole
    // fleet stopped for good about 19 minutes in (68 orders completed, ever).
    const preset = presetsOf(mod.id).find((p) => p.id === 'uci-online-retail-mean-day')!;
    const s = run('warehouse', { ...preset.values, robots: 6 }, 20261125, 3600);
    expect(s.completed).toBeGreaterThan(170);
    expect(s.backlog).toBeLessThan(30);
  });

  it('keeps working when the fleet outgrows the stations (gridlock regression)', () => {
    // Sixteen robots, two stations, 95th-percentile demand. Without a cap on
    // robots committed per station the whole fleet piled up around one
    // station and froze (59 orders completed in the first hour, then none).
    const preset = presetsOf(mod.id).find((p) => p.id === 'uci-online-retail-p95-day')!;
    const s = run('warehouse', { ...preset.values, robots: 16 }, 20261125, 3600);
    expect(s.completed).toBeGreaterThan(250);
  });

  it('refuses a fleet the map has no room to park', () => {
    expect(() => createScenario('warehouse', { ...mod.defaults, robots: 120, data: { map: { rows } } }, 1)).toThrow(
      /停放/,
    );
  });

  it('lays a measured popularity curve over the locations', () => {
    const curve = parsePickCurve([
      { share: 0.2, picks: 0.64 },
      { share: 0.5, picks: 0.92 },
    ])!;
    const points: PickPoint[] = Array.from({ length: 100 }, (_, i) => ({ cell: i, weight: 1, distance: i }));
    applyPickCurve(points, curve);
    const total = points.reduce((a, p) => a + p.weight, 0);
    expect(total).toBeCloseTo(1, 6);
    const nearest20 = points.slice(0, 20).reduce((a, p) => a + p.weight, 0);
    expect(nearest20).toBeCloseTo(0.64, 6);
    expect(points.slice(0, 50).reduce((a, p) => a + p.weight, 0)).toBeCloseTo(0.92, 6);
    // Malformed curves are rejected rather than half-applied.
    expect(parsePickCurve([{ share: 0.5, picks: 0.9 }, { share: 0.2, picks: 0.95 }])).toBeNull();
    expect(parsePickCurve([{ share: 1.2, picks: 0.5 }])).toBeNull();
  });
});

describe('building data', () => {
  const mod = getScenario('building');
  // A deep copy typed loosely: the tests below mutate it to break it on purpose.
  const planDoc = structuredClone(stationPlan) as unknown as {
    walls: object[];
    zones: object[];
    doors: object[];
    portals: { from: number }[];
  };

  it('builds a two-level layout from the example floor plan', () => {
    const plan = parseFloorPlan(planDoc)!;
    expect(plan).not.toBeNull();
    const layout = buildFromPlan(plan);
    expect(layout.grids.length).toBe(2);
    expect(layout.levelLabels).toEqual(['站厅层', '站台层']);
    expect(layout.entrances.length).toBe(2);
    expect(layout.entrances.reduce((a, e) => a + e.share, 0)).toBeCloseTo(1, 9);
    expect(layout.exits.length).toBe(4);
    expect(layout.zones.every((z) => z.sink)).toBe(true);
    // Entrance spawn points are on walkable floor, inside the facade.
    for (const e of layout.entrances) expect(layout.grids[0].isBlockedAt(e.x, e.y)).toBe(false);
  });

  it('fails the connectivity audit when a wall seals a destination', () => {
    const sealed = structuredClone(planDoc);
    // A wall across the whole platform level, between the escalator landings
    // (y ≈ 30) and the up-direction waiting zone (y ≈ 19.5).
    sealed.walls.push({ level: 1, rect: [0.5, 24, 89, 1] });
    sealed.portals = sealed.portals.filter((p) => p.from === 0);
    const plan = parseFloorPlan(sealed)!;
    expect(() => buildFromPlan(plan)).toThrow(/上行站台候车区/);
    const issues = mod.validateData!({ plan: sealed });
    expect(issues.some((i) => i.level === 'error' && i.path === 'data.plan')).toBe(true);
  });

  it('rejects plans with no entrance, no destination or an unreachable floor', () => {
    const errors = (plan: unknown): number => {
      const issues: { level: string }[] = [];
      parseFloorPlan(plan, issues as never);
      return issues.filter((i) => i.level === 'error').length;
    };
    expect(errors({ ...planDoc, doors: planDoc.doors.map((d) => ({ ...d, main: false })) })).toBeGreaterThan(0);
    expect(errors({ ...planDoc, zones: [] })).toBeGreaterThan(0);
    expect(errors({ ...planDoc, portals: [] })).toBeGreaterThan(0);
    expect(errors({ ...planDoc, doors: [{ label: 'x', x: 45, y: 25, width: 4, main: true }] })).toBeGreaterThan(0);
    expect(errors(planDoc)).toBe(0);
  });

  it('carries people through gates and escalators to the platform, where they leave', () => {
    const values = {
      ...mod.defaults,
      arrivalRate: 3000,
      profile: 'flat',
      securityLanes: 5,
      securityTime: 2.5,
      dwellMean: 60,
      visitsMean: 1,
      warmup: 60,
      data: { plan: planDoc },
    };
    const s = run('building', values, 31, 600);
    expect(s.occupancy).toBeGreaterThan(40);
    expect(s.exited).toBeGreaterThan(150); // boarded at the sink zones
    expect(s.walkTime).toBeGreaterThan(20); // gate -> escalator -> platform
    expect(s.rescued).toBe(0);
    // Mean time in system is walk + ride + platform dwell, nowhere near the
    // run length — nobody is wandering back to the street doors.
    expect(s.timeInSystem).toBeLessThan(300);
  });

  it('keeps an upstairs destination pending during the ride (regression)', () => {
    // One destination, always on the upper floor. The itinerary used to drop
    // the destination when the visitor boarded the escalator, so nobody ever
    // reached a shop and the walk-time KPI stayed at zero.
    const s = run(
      'building',
      { ...mod.defaults, arrivalRate: 2000, profile: 'flat', upShare: 100, visitsMean: 1, dwellMean: 60, warmup: 60 },
      19,
      600,
    );
    expect(s.walkTime).toBeGreaterThan(30);
  });

  it('keeps the mall corridor flowing over a long run (silting regression)', () => {
    // The escalator wells used to lie across the spine corridor with their
    // landings in the two 1.5 m slots that were left. Nothing looked wrong for
    // twenty minutes; after forty, walkers outnumbered shoppers and the count
    // of people who had left stalled (275 by t = 2400 s, against ~500 now).
    const s = run('building', { ...mod.defaults, arrivalRate: 3200, profile: 'flat', warmup: 300 }, 20261125, 2400);
    expect(s.exited).toBeGreaterThan(400);
    expect(s.walkTime).toBeLessThan(150);
  });

  it('splits arrivals between entrances as the case says', () => {
    const base = { ...mod.defaults, arrivalRate: 3000, profile: 'flat', securityLanes: 2, securityTime: 6, warmup: 60 };
    const even = run('building', base, 13, 420);
    const skewed = run('building', { ...base, data: { entranceShares: [1, 0] } }, 13, 420);
    // All 3000 P/h through one two-lane bank (capacity 1200 P/h) queues far
    // more than the same demand split over two.
    expect(skewed.secQueue).toBeGreaterThan(even.secQueue * 1.5);
  });
});

describe('preset catalog', () => {
  const mod = getScenario('intersection');
  const source = presetsOf(mod.id).find((p) => p.id === 'toronto-bay-dundas-pm')!;

  it('leaves the scenario modules untouched', () => {
    // Modules ship five what-if presets each; cases live in the catalog only.
    for (const m of SCENARIOS) {
      expect(m.presets.length, m.id).toBe(5);
      expect(m.presets.some((p) => p.kind === 'data')).toBe(false);
    }
  });

  it('keeps imported cases in the catalog they were added to', () => {
    const own = new Catalog(SCENARIOS);
    expect(own.presets(mod.id).length).toBe(5);
    own.add(mod.id, { ...source, id: 'my-junction', label: '我的路口' });
    expect(own.find(mod.id, 'my-junction')?.label).toBe('我的路口');
    // The application catalog — and any other — never sees it.
    expect(presetsOf(mod.id).some((p) => p.id === 'my-junction')).toBe(false);
    expect(new Catalog(SCENARIOS).find(mod.id, 'my-junction')).toBeUndefined();
  });

  it('replaces a case re-imported under the same id', () => {
    const own = new Catalog(SCENARIOS);
    own.add(mod.id, { ...source, id: 'my-junction', label: '第一版' });
    own.add(mod.id, { ...source, id: 'my-junction', label: '第二版' });
    expect(own.presets(mod.id).filter((p) => p.id === 'my-junction').length).toBe(1);
    expect(own.find(mod.id, 'my-junction')?.label).toBe('第二版');
  });

  it('merges module defaults under a preset and rejects unknown scenarios', () => {
    const values = new Catalog(SCENARIOS).values(mod.id, mod.presets[0].id);
    for (const key of Object.keys(mod.defaults)) expect(values[key]).toBeDefined();
    expect(() => new Catalog(SCENARIOS).add('nope', source)).toThrow();
    expect(() => new Catalog(SCENARIOS, [{ scenario: 'intersection' }])).toThrow(/invalid/);
  });
});
