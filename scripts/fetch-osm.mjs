#!/usr/bin/env node
/**
 * Fetch an intersection's road network from OpenStreetMap via Overpass.
 *
 * Output is a trimmed intermediate JSON: only the tags this platform actually
 * uses (lane counts, turn lanes, oneway, speed limit, signal nodes), plus
 * node coordinates already projected to a local metric frame centred on the
 * requested point — which is the frame `LaneNetwork` works in.
 *
 * The conversion from this file to `LaneSpec[]` (lane centrelines, connectors,
 * turn restrictions) is the M2 roadmap item; this script is the data half.
 *
 * Data © OpenStreetMap contributors, ODbL. If you redistribute a derived
 * database you inherit the share-alike obligation — see docs/DATA-SOURCES.md.
 *
 * Usage:
 *   npm run fetch-osm -- --lat 39.9087 --lon 116.3975 --radius 250 \
 *     --out public/data/osm-intersection.json
 */

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

/** Tags worth keeping; everything else is noise for a traffic model. */
const WAY_TAGS = [
  'highway',
  'name',
  'lanes',
  'lanes:forward',
  'lanes:backward',
  'turn:lanes',
  'turn:lanes:forward',
  'turn:lanes:backward',
  'oneway',
  'maxspeed',
  'junction',
  'crossing',
  'footway',
  'cycleway',
  'bus',
  'width',
];

const NODE_TAGS = ['highway', 'crossing', 'traffic_signals', 'traffic_signals:direction'];

const DRIVABLE = new Set([
  'motorway',
  'trunk',
  'primary',
  'secondary',
  'tertiary',
  'unclassified',
  'residential',
  'service',
  'motorway_link',
  'trunk_link',
  'primary_link',
  'secondary_link',
  'tertiary_link',
  'living_street',
]);

function parseArgs(argv) {
  const args = { lat: null, lon: null, radius: 250, out: 'public/data/osm-intersection.json' };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    const value = argv[i + 1];
    if (name === 'out') args.out = value;
    else if (name in args) args[name] = Number(value);
    i++;
  }
  return args;
}

function buildQuery(lat, lon, radius) {
  // Ways for the carriageway, footways/crossings for pedestrian context, and
  // nodes carrying signal or crossing information.
  return `[out:json][timeout:60];
(
  way(around:${radius},${lat},${lon})["highway"];
  node(around:${radius},${lat},${lon})["highway"="traffic_signals"];
  node(around:${radius},${lat},${lon})["highway"="crossing"];
);
out body;
>;
out skel qt;`;
}

async function overpass(query) {
  let lastError = null;
  for (const endpoint of ENDPOINTS) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          // Overpass rejects requests without a User-Agent (HTTP 406) and asks
          // that tools identify themselves.
          'User-Agent': 'trafficsim-web/0.1 (OSM road network import)',
          Accept: 'application/json',
        },
        body: new URLSearchParams({ data: query }),
      });
      if (!response.ok) throw new Error(`${endpoint} -> HTTP ${response.status}`);
      return await response.json();
    } catch (err) {
      lastError = err;
      process.stderr.write(`  ${endpoint} failed: ${err.message}\n`);
    }
  }
  throw lastError ?? new Error('all Overpass endpoints failed');
}

/** Local equirectangular projection, metres, origin at (lat0, lon0). */
function project(lat, lon, lat0, lon0) {
  const R = 6378137;
  const rad = Math.PI / 180;
  return {
    x: (lon - lon0) * rad * R * Math.cos(lat0 * rad),
    y: (lat - lat0) * rad * R,
  };
}

function pick(tags, keys) {
  if (!tags) return undefined;
  const out = {};
  let found = false;
  for (const key of keys) {
    if (tags[key] !== undefined) {
      out[key] = tags[key];
      found = true;
    }
  }
  return found ? out : undefined;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.lat === null || args.lon === null || Number.isNaN(args.lat) || Number.isNaN(args.lon)) {
    process.stderr.write(
      'usage: npm run fetch-osm -- --lat <deg> --lon <deg> [--radius 250] [--out path.json]\n',
    );
    process.exit(1);
  }

  process.stdout.write(`Querying Overpass around ${args.lat},${args.lon} r=${args.radius}m ...\n`);
  const raw = await overpass(buildQuery(args.lat, args.lon, args.radius));

  const nodes = new Map();
  for (const element of raw.elements) {
    if (element.type !== 'node') continue;
    const { x, y } = project(element.lat, element.lon, args.lat, args.lon);
    const tags = pick(element.tags, NODE_TAGS);
    const existing = nodes.get(element.id);
    // The query ends with `>; out skel qt;`, which re-emits every way node
    // *without* tags. Those skeletons must not overwrite the tagged signal and
    // crossing nodes emitted by `out body` — merge instead of replace.
    if (existing) {
      if (tags && !existing.tags) existing.tags = tags;
      continue;
    }
    nodes.set(element.id, {
      id: element.id,
      x: Math.round(x * 100) / 100,
      y: Math.round(y * 100) / 100,
      lat: element.lat,
      lon: element.lon,
      tags,
    });
  }

  const ways = [];
  for (const element of raw.elements) {
    if (element.type !== 'way' || !element.tags?.highway) continue;
    const kind = DRIVABLE.has(element.tags.highway)
      ? 'drivable'
      : ['footway', 'pedestrian', 'steps', 'path'].includes(element.tags.highway)
        ? 'pedestrian'
        : element.tags.highway === 'cycleway'
          ? 'cycle'
          : 'other';
    ways.push({
      id: element.id,
      kind,
      tags: pick(element.tags, WAY_TAGS) ?? {},
      nodes: element.nodes,
      // Geometry inline, so the consumer does not have to resolve node refs.
      points: element.nodes
        .map((ref) => nodes.get(ref))
        .filter(Boolean)
        .map((n) => [n.x, n.y]),
    });
  }

  // Only nodes referenced by a kept way, plus tagged nodes, are worth storing.
  const referenced = new Set(ways.flatMap((w) => w.nodes));
  const keptNodes = [...nodes.values()].filter((n) => referenced.has(n.id) || n.tags);

  const result = {
    source: 'OpenStreetMap via Overpass API',
    attribution: '© OpenStreetMap contributors, ODbL',
    fetchedAt: new Date().toISOString(),
    origin: { lat: args.lat, lon: args.lon },
    radius: args.radius,
    projection: 'local equirectangular, metres, origin at origin{lat,lon}',
    counts: {
      ways: ways.length,
      drivable: ways.filter((w) => w.kind === 'drivable').length,
      pedestrian: ways.filter((w) => w.kind === 'pedestrian').length,
      signals: keptNodes.filter((n) => n.tags?.highway === 'traffic_signals').length,
      crossings: keptNodes.filter((n) => n.tags?.highway === 'crossing').length,
      nodes: keptNodes.length,
    },
    ways,
    nodes: keptNodes,
  };

  await mkdir(dirname(args.out), { recursive: true });
  await writeFile(args.out, JSON.stringify(result, null, 1), 'utf8');
  process.stdout.write(
    `Wrote ${args.out}\n  ways=${result.counts.ways} (drivable ${result.counts.drivable}, ` +
      `pedestrian ${result.counts.pedestrian})  signals=${result.counts.signals}  ` +
      `crossings=${result.counts.crossings}\n`,
  );
  process.stdout.write('Remember: ODbL attribution is required for any published use.\n');
}

main().catch((err) => {
  process.stderr.write(`fetch-osm failed: ${err.message}\n`);
  process.exit(1);
});
