#!/usr/bin/env node
/**
 * Turn raw field data into a TrafficSim case file (trafficsim-case/1).
 *
 *   node scripts/make-case.mjs <kind> --in <file> --out <file> [options]
 *
 * kinds
 *   tmc      turning-movement counts        -> intersection case
 *   counts   equal-interval count series    -> demand curve + mean rate (any pack)
 *   orders   order-line history             -> warehouse demand + SKU popularity
 *   gridmap  MAPF .map / text grid          -> warehouse layout
 *   plan     floor-plan JSON                -> building case (wraps the plan)
 *
 * common options
 *   --id <id> --label <text> --note <text>
 *   --source <text> --license <text> --url <text> --retrieved <yyyy-mm-dd>
 *   --caveat <text>          (repeatable)
 *   --set key=value          (repeatable) extra scalar parameters
 *
 * Run `node scripts/make-case.mjs help <kind>` for the options of one kind.
 * The output is checked and run with `node scripts/run-case.mjs <file>`.
 *
 * No dependencies: this file has to run on a machine that only has Node.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const FORMAT = 'trafficsim-case/1';
const ARMS = ['N', 'E', 'S', 'W'];

const HELP = {
  tmc: `tmc — 转向量计数 → 交叉口案例
  输入（CSV 或 JSON 记录数组 / CKAN datastore_search 结果），两种列格式任选：
    宽表  start_time, {n|e|s|w}_appr_{cars|truck|bus}_{r|t|l}, {n|e|s|w}_appr_peds
    长表  time, arm(N/E/S/W), movement(L/T/R/P), count[, class(car/truck/bus)]
  选项
    --from HH:MM --to HH:MM   取数窗口；省略时按 --peak 自动找
    --peak am|pm|max          自动窗口所在时段（默认 max）
    --window <分钟>           自动窗口长度（默认 60）
    --bin <分钟>              每行的统计间隔（默认 15）
    --lanes 4 | N=4,E=3,S=4,W=3   每进口车道数
    --speed <km/h>            限速`,
  counts: `counts — 等间隔计数序列 → 需求曲线 + 平均到达率
  输入 CSV / JSON：一列时间（可选）、一列或多列计数（多列求和）
  选项
    --scenario building|warehouse|intersection   目标场景（默认 building）
    --time-col <列名>  --count-col <列名[,列名]>
    --bin <分钟>              每行的统计间隔（默认 60）
    --from <标签> --to <标签>  取数窗口（按时间列的值，如 11 或 11:00；不含 to）
    --scale <系数>            计数乘以该系数（如只取进入比例）
    --rate-key <参数名>       到达率写入哪个参数（默认按场景）`,
  orders: `orders — 订单行流水 → 仓储需求与 SKU 热度
  输入 CSV：每行一条订单行
  选项
    --order-col <列名> --sku-col <列名> --time-col <列名> [--qty-col <列名>]
    --from <时> --to <时>     日内取数窗口（整点，默认自动取 4 小时峰值段）
    --day mean|p95|max        需求水平取平均日 / 95 分位日 / 最大日（默认 mean）
    --lines-per-visit <n>     一次到站平均完成的订单行数（默认 1）
    --skip-prefix <前缀>      订单号以此开头的行跳过（如退货 C）`,
  gridmap: `gridmap — MAPF .map / 文本栅格 → 仓储布局
  输入 Moving AI .map（type/height/width/map 头）或纯文本栅格
    . 通道   @ T # 货架   W 墙   S 工位   C 充电位   P 停车位
  选项
    --cell <米>               单元尺寸（默认 1）
    --stations <n> --station-side west|east|south|north   自动布置工位
    --chargers <n> --charger-side west|east|south|north   自动布置充电位
    --keep-border-racks       不把与外框相连的障碍改为墙`,
  plan: `plan — 楼层平面 JSON → 建筑案例
  输入：楼层平面对象（字段见 src/scenarios/building/plan.ts 文件头）
  本命令只做包装，几何校验在 run-case / 界面导入时完成`,
};

// ------------------------------------------------------------------ helpers
function parseArgs(argv) {
  const args = { _: [], set: [], caveat: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      args._.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    const value = next === undefined || next.startsWith('--') ? true : (i++, next);
    if (key === 'set' || key === 'caveat') args[key].push(String(value));
    else args[key] = value;
  }
  return args;
}

function die(message) {
  process.stderr.write(`make-case: ${message}\n`);
  process.exit(1);
}

/** RFC-4180-ish CSV: quoted fields, doubled quotes, CRLF. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Load a table as an array of plain records, from CSV or JSON. */
async function loadRecords(path) {
  const text = await readFile(path, 'utf8');
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const doc = JSON.parse(text);
    const records = Array.isArray(doc) ? doc : (doc.result?.records ?? doc.results ?? doc.records ?? doc.data);
    if (!Array.isArray(records)) die(`${path}: JSON 中找不到记录数组`);
    return records;
  }
  const rows = parseCsv(text);
  if (rows.length < 2) die(`${path}: CSV 至少需要表头和一行数据`);
  const header = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

function toNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const n = Number(String(v ?? '').replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : 0;
}

/** Minutes after midnight from "08:15", "2024-06-11T08:15:00" or "8". */
function minutesOf(v) {
  const s = String(v ?? '');
  const m = s.match(/(\d{1,2}):(\d{2})/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  const h = s.match(/^\s*(\d{1,2})\s*$/);
  return h ? Number(h[1]) * 60 : NaN;
}

function clock(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** Same construction as core/demand.ts profileFromCounts: mean exactly 1. */
function profileFromCounts(counts) {
  const clean = counts.map((c) => (Number.isFinite(c) && c > 0 ? c : 0));
  const n = clean.length;
  if (n === 0 || clean.every((c) => c === 0)) return [{ t: 0, f: 1 }, { t: 1, f: 1 }];
  const pts = [{ t: 0, f: clean[0] }];
  for (let i = 0; i < n; i++) pts.push({ t: (i + 0.5) / n, f: clean[i] });
  pts.push({ t: 1, f: clean[n - 1] });
  let area = 0;
  for (let i = 1; i < pts.length; i++) area += ((pts[i].f + pts[i - 1].f) / 2) * (pts[i].t - pts[i - 1].t);
  return pts.map((p) => ({ t: Math.round(p.t * 1e5) / 1e5, f: Math.round((p.f / area) * 1e4) / 1e4 }));
}

function snap(value, step, min, max) {
  const v = Math.round(value / step) * step;
  return Math.min(max, Math.max(min, Math.round(v * 1e6) / 1e6));
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const k = (sorted.length - 1) * p;
  const lo = Math.floor(k);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (k - lo);
}

function extraValues(args) {
  const out = {};
  for (const item of args.set) {
    const eq = item.indexOf('=');
    if (eq < 1) die(`--set 需要 key=value，得到 ${item}`);
    const key = item.slice(0, eq);
    const raw = item.slice(eq + 1);
    out[key] = raw === 'true' ? true : raw === 'false' ? false : raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw;
  }
  return out;
}

function meta(args, derivation, caveats = []) {
  const m = {
    source: typeof args.source === 'string' ? args.source : '未注明来源',
    license: typeof args.license === 'string' ? args.license : '未注明许可',
  };
  if (typeof args.url === 'string') m.url = args.url;
  if (typeof args.retrieved === 'string') m.retrieved = args.retrieved;
  m.derivation = derivation;
  const all = [...caveats, ...args.caveat];
  if (all.length > 0) m.caveats = all;
  return m;
}

async function emit(args, doc) {
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  if (typeof args.out !== 'string') {
    process.stdout.write(text);
    return;
  }
  await mkdir(dirname(args.out), { recursive: true });
  await writeFile(args.out, text, 'utf8');
  process.stderr.write(`wrote ${args.out} (${doc.scenario}: ${doc.label})\n`);
}

function head(args, scenario, fallbackLabel) {
  const label = typeof args.label === 'string' ? args.label : fallbackLabel;
  const id = typeof args.id === 'string' ? args.id : label.replace(/[^\p{L}\p{N}]+/gu, '-').toLowerCase();
  const doc = { format: FORMAT, scenario, id, label };
  if (typeof args.note === 'string') doc.note = args.note;
  return doc;
}

// ---------------------------------------------------------------------- tmc
function tmcBins(records, binMinutes) {
  const sample = records[0] ?? {};
  const keys = Object.keys(sample).map((k) => k.toLowerCase());
  const long = keys.includes('arm') && keys.includes('movement');
  const bins = new Map(); // minute -> { veh: {arm:{L,T,R}}, cls:{car,truck,bus}, ped:{arm} }
  const get = (minute) => {
    let b = bins.get(minute);
    if (!b) {
      b = {
        minute,
        veh: Object.fromEntries(ARMS.map((a) => [a, { L: 0, T: 0, R: 0 }])),
        cls: { car: 0, truck: 0, bus: 0 },
        ped: Object.fromEntries(ARMS.map((a) => [a, 0])),
      };
      bins.set(minute, b);
    }
    return b;
  };
  for (const raw of records) {
    const rec = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.toLowerCase(), v]));
    const minute = minutesOf(rec.start_time ?? rec.time ?? rec.start);
    if (!Number.isFinite(minute)) continue;
    const b = get(Math.floor(minute / binMinutes) * binMinutes);
    if (long) {
      const arm = String(rec.arm).trim().toUpperCase()[0];
      const mv = String(rec.movement).trim().toUpperCase()[0];
      const count = toNumber(rec.count);
      if (!ARMS.includes(arm)) continue;
      if (mv === 'P') b.ped[arm] += count;
      else if (mv === 'L' || mv === 'T' || mv === 'R') {
        b.veh[arm][mv] += count;
        const cls = String(rec.class ?? 'car').trim().toLowerCase();
        b.cls[cls === 'truck' || cls === 'bus' ? cls : 'car'] += count;
      }
    } else {
      for (const arm of ARMS) {
        const a = arm.toLowerCase();
        for (const [cls, col] of [['car', 'cars'], ['truck', 'truck'], ['bus', 'bus']]) {
          for (const mv of ['L', 'T', 'R']) {
            const count = toNumber(rec[`${a}_appr_${col}_${mv.toLowerCase()}`]);
            b.veh[arm][mv] += count;
            b.cls[cls] += count;
          }
        }
        b.ped[arm] += toNumber(rec[`${a}_appr_peds`]);
      }
    }
  }
  return [...bins.values()].sort((x, y) => x.minute - y.minute);
}

async function makeTmc(args) {
  if (typeof args.in !== 'string') die('tmc 需要 --in <文件>');
  const binMinutes = Number(args.bin ?? 15);
  const bins = tmcBins(await loadRecords(args.in), binMinutes);
  if (bins.length === 0) die('没有解析出任何计数行：请检查时间列与列名');
  const total = (b) => ARMS.reduce((s, a) => s + b.veh[a].L + b.veh[a].T + b.veh[a].R, 0);

  let from = typeof args.from === 'string' ? minutesOf(args.from) : NaN;
  let to = typeof args.to === 'string' ? minutesOf(args.to) : NaN;
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    const span = Math.max(1, Math.round(Number(args.window ?? 60) / binMinutes));
    const range = { am: [360, 600], pm: [900, 1200], max: [0, 1440] }[String(args.peak ?? 'max')] ?? [0, 1440];
    let best = -1;
    let bestSum = -1;
    for (let i = 0; i + span <= bins.length; i++) {
      if (bins[i].minute < range[0] || bins[i].minute >= range[1]) continue;
      if (bins[i + span - 1].minute - bins[i].minute !== (span - 1) * binMinutes) continue; // gap in the count
      const sum = bins.slice(i, i + span).reduce((s, b) => s + total(b), 0);
      if (sum > bestSum) {
        bestSum = sum;
        best = i;
      }
    }
    if (best < 0) die('在指定时段内找不到连续的计数窗口');
    from = bins[best].minute;
    to = from + span * binMinutes;
  }
  const window = bins.filter((b) => b.minute >= from && b.minute < to);
  if (window.length === 0) die(`窗口 ${clock(from)}–${clock(to)} 内没有计数`);
  const hours = (window.length * binMinutes) / 60;

  const turns = {};
  const peds = {};
  const volumes = {};
  for (const arm of ARMS) {
    const sum = { L: 0, T: 0, R: 0 };
    let ped = 0;
    for (const b of window) {
      sum.L += b.veh[arm].L;
      sum.T += b.veh[arm].T;
      sum.R += b.veh[arm].R;
      ped += b.ped[arm];
    }
    turns[arm] = sum;
    peds[arm] = Math.round(ped / hours);
    volumes[arm] = (sum.L + sum.T + sum.R) / hours;
  }
  const cls = { car: 0, truck: 0, bus: 0 };
  for (const b of window) for (const k of Object.keys(cls)) cls[k] += b.cls[k];
  const vehicles = cls.car + cls.truck + cls.bus || 1;

  const values = {
    volN: snap(volumes.N, 1, 0, 2400),
    volE: snap(volumes.E, 1, 0, 2400),
    volS: snap(volumes.S, 1, 0, 2400),
    volW: snap(volumes.W, 1, 0, 2400),
    truckShare: snap((cls.truck / vehicles) * 100, 1, 0, 30),
    busShare: snap((cls.bus / vehicles) * 100, 1, 0, 15),
    profile: 'custom',
    horizon: snap(hours * 3600, 300, 600, 7200),
  };
  const data = { turns, peds, profile: profileFromCounts(window.map(total)) };
  if (typeof args.lanes === 'string') {
    if (args.lanes.includes('=')) {
      const lanes = {};
      for (const part of args.lanes.split(',')) {
        const [k, v] = part.split('=');
        if (ARMS.includes(k.toUpperCase())) lanes[k.toUpperCase()] = Number(v);
      }
      data.lanes = lanes;
      values.lanes = Math.min(4, Math.max(...Object.values(lanes)));
    } else values.lanes = snap(Number(args.lanes), 1, 1, 4);
  }
  if (args.speed !== undefined) values.speedLimit = snap(Number(args.speed), 5, 20, 80);

  const sumVol = Math.round(volumes.N + volumes.E + volumes.S + volumes.W);
  const doc = head(args, 'intersection', `转向量计数 ${clock(from)}–${clock(to)}`);
  doc.meta = meta(
    args,
    `窗口 ${clock(from)}–${clock(to)}（${window.length} 个 ${binMinutes} 分钟计数），各进口流量取窗口小时均值，转向比例取窗口合计；车型比例 = 货车 ${cls.truck}、公交 ${cls.bus} / 机动车 ${vehicles}；行人量为各横道窗口小时均值；需求曲线由逐 ${binMinutes} 分钟机动车总量归一化`,
    ['流量计数是通过量而非到达需求：过饱和时段的真实需求会高于计数'],
  );
  doc.values = { ...values, ...extraValues(args) };
  doc.data = data;
  // Counts are measured at the stop line, i.e. they are served volume.
  doc.observed = { throughput: sumVol };
  await emit(args, doc);
}

// ------------------------------------------------------------------- counts
async function makeCounts(args) {
  if (typeof args.in !== 'string') die('counts 需要 --in <文件>');
  const records = await loadRecords(args.in);
  const scenario = String(args.scenario ?? 'building');
  const limits = {
    building: { key: 'arrivalRate', min: 300, max: 20000, step: 100, hMax: 10800 },
    warehouse: { key: 'orderRate', min: 60, max: 3000, step: 20, hMax: 14400 },
    intersection: { key: null, min: 0, max: 2400, step: 1, hMax: 7200 },
  }[scenario];
  if (!limits) die(`未知场景 ${scenario}`);
  const cols = Object.keys(records[0] ?? {});
  const timeCol = typeof args['time-col'] === 'string' ? args['time-col'] : cols.find((c) => /time|hour|date|时/i.test(c));
  const countCols = typeof args['count-col'] === 'string'
    ? args['count-col'].split(',')
    : cols.filter((c) => c !== timeCol && records.some((r) => toNumber(r[c]) > 0));
  if (countCols.length === 0) die('找不到计数列，请用 --count-col 指定');
  const binMinutes = Number(args.bin ?? 60);
  const scale = Number(args.scale ?? 1);

  let rows = records.map((r, i) => ({
    label: timeCol ? String(r[timeCol]) : String(i),
    minute: timeCol ? minutesOf(r[timeCol]) : i * binMinutes,
    count: countCols.reduce((s, c) => s + toNumber(r[c]), 0) * scale,
  }));
  if (typeof args.from === 'string' || typeof args.to === 'string') {
    const lo = typeof args.from === 'string' ? minutesOf(args.from) : -Infinity;
    const hi = typeof args.to === 'string' ? minutesOf(args.to) : Infinity;
    rows = rows.filter((r) => r.minute >= lo && r.minute < hi);
  }
  if (rows.length < 2) die('窗口内至少需要 2 个计数');

  const seconds = rows.length * binMinutes * 60;
  const meanPerHour = (rows.reduce((s, r) => s + r.count, 0) / rows.length) * (60 / binMinutes);
  const horizon = snap(Math.min(seconds, limits.hMax), 300, 600, limits.hMax);
  const caveats = [];
  if (seconds > limits.hMax) {
    caveats.push(
      `实测窗口 ${(seconds / 3600).toFixed(1)} h 超过该场景仿真时长上限，时间轴被压缩为 ${(horizon / 3600).toFixed(1)} h：到达率保持实测量级，但驻留/排队的累积效应会被低估`,
    );
  }
  const rateKey = typeof args['rate-key'] === 'string' ? args['rate-key'] : limits.key;
  const values = { profile: 'custom', horizon };
  if (rateKey) values[rateKey] = snap(meanPerHour, limits.step, limits.min, limits.max);

  const doc = head(args, scenario, `计数序列 ${rows[0].label}–${rows[rows.length - 1].label}`);
  doc.meta = meta(
    args,
    `${rows.length} 个 ${binMinutes} 分钟计数（${rows[0].label} 起），列 ${countCols.join(' + ')}${scale !== 1 ? ` × ${scale}` : ''}；到达率取窗口小时均值 ${Math.round(meanPerHour)}/h，曲线归一化为均值 1`,
    caveats,
  );
  doc.values = { ...values, ...extraValues(args) };
  doc.data = { profile: profileFromCounts(rows.map((r) => r.count)) };
  await emit(args, doc);
}

// ------------------------------------------------------------------- orders
async function makeOrders(args) {
  if (typeof args.in !== 'string') die('orders 需要 --in <文件>');
  const records = await loadRecords(args.in);
  const cols = Object.keys(records[0] ?? {});
  const pick = (opt, re) => (typeof args[opt] === 'string' ? args[opt] : cols.find((c) => re.test(c)));
  const orderCol = pick('order-col', /order|invoice|单号/i);
  const skuCol = pick('sku-col', /sku|stock|item|product|货/i);
  const timeCol = pick('time-col', /date|time|时间/i);
  const qtyCol = pick('qty-col', /qty|quantity|数量/i);
  if (!orderCol || !skuCol || !timeCol) die(`需要订单号、SKU、时间三列（识别到：${orderCol}, ${skuCol}, ${timeCol}）`);
  const skipPrefix = typeof args['skip-prefix'] === 'string' ? args['skip-prefix'] : null;

  const byDayHour = new Map(); // day -> Float64Array(24) lines
  const skuLines = new Map();
  const orders = new Map(); // order -> lines
  let kept = 0;
  for (const r of records) {
    const order = String(r[orderCol] ?? '').trim();
    const sku = String(r[skuCol] ?? '').trim();
    const ts = String(r[timeCol] ?? '');
    if (!order || !sku || (skipPrefix && order.startsWith(skipPrefix))) continue;
    if (qtyCol && toNumber(r[qtyCol]) <= 0) continue;
    const day = ts.match(/\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4}/)?.[0];
    const minute = minutesOf(ts);
    if (!day || !Number.isFinite(minute)) continue;
    let hours = byDayHour.get(day);
    if (!hours) byDayHour.set(day, (hours = new Float64Array(24)));
    hours[Math.floor(minute / 60)] += 1;
    skuLines.set(sku, (skuLines.get(sku) ?? 0) + 1);
    orders.set(order, (orders.get(order) ?? 0) + 1);
    kept++;
  }
  if (kept === 0) die('没有解析出有效订单行：请检查列名与时间格式');

  const days = [...byDayHour.values()];
  const meanHour = Array.from({ length: 24 }, (_, h) => days.reduce((s, d) => s + d[h], 0) / days.length);
  const daily = days.map((d) => d.reduce((a, b) => a + b, 0)).sort((a, b) => a - b);
  const meanDay = daily.reduce((a, b) => a + b, 0) / daily.length;
  const level = String(args.day ?? 'mean');
  const dayTotal = level === 'p95' ? percentile(daily, 0.95) : level === 'max' ? daily[daily.length - 1] : meanDay;
  const factor = dayTotal / meanDay;

  let from = args.from !== undefined ? Number(args.from) : NaN;
  let to = args.to !== undefined ? Number(args.to) : NaN;
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    let best = 0;
    for (let h = 0; h + 4 <= 24; h++) {
      const s = meanHour.slice(h, h + 4).reduce((a, b) => a + b, 0);
      if (s > meanHour.slice(best, best + 4).reduce((a, b) => a + b, 0)) best = h;
    }
    from = best;
    to = best + 4;
  }
  const window = meanHour.slice(from, to).map((v) => v * factor);
  const linesPerHour = window.reduce((a, b) => a + b, 0) / window.length;
  const perVisit = Math.max(1, Number(args['lines-per-visit'] ?? 1));

  const ranked = [...skuLines.values()].sort((a, b) => b - a);
  const pickCurve = [];
  let cum = 0;
  let mark = 0;
  const marks = [0.01, 0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 0.8];
  ranked.forEach((v, i) => {
    cum += v;
    while (mark < marks.length && i + 1 >= marks[mark] * ranked.length) {
      pickCurve.push({ share: marks[mark], picks: Math.round((cum / kept) * 1e4) / 1e4 });
      mark++;
    }
  });
  const lpo = [...orders.values()].sort((a, b) => a - b);

  const doc = head(args, 'warehouse', `订单画像 ${from}:00–${to}:00（${level}）`);
  doc.meta = meta(
    args,
    `${kept} 条有效订单行、${orders.size} 张订单、${ranked.length} 个 SKU、${days.length} 个作业日；` +
      `日内窗口 ${from}:00–${to}:00 的逐小时平均行数 × ${level} 日系数 ${factor.toFixed(2)}（日行数：均值 ${Math.round(meanDay)}，P95 ${Math.round(percentile(daily, 0.95))}，最大 ${daily[daily.length - 1]}）；` +
      `到站任务率 = 行/小时 ${Math.round(linesPerHour)} ÷ 每次到站 ${perVisit} 行；热度曲线为 SKU 按行数降序的累计占比；` +
      `单均行数 均值 ${(kept / orders.size).toFixed(1)}、中位 ${percentile(lpo, 0.5)}`,
    [
      '模型中一张“订单”= 一次货架到站任务；到站行数按 --lines-per-visit 折算，是假设而非实测',
      '热度曲线按“最畅销 SKU 放最近货位”铺到货位上，是给定需求偏度下的乐观上界',
    ],
  );
  doc.values = {
    orderRate: snap(linesPerHour / perVisit, 20, 60, 3000),
    linesPerOrder: snap(perVisit, 0.1, 1, 8),
    profile: 'custom',
    horizon: snap((to - from) * 3600, 300, 600, 14400),
    ...extraValues(args),
  };
  doc.data = { profile: profileFromCounts(window), pickCurve };
  await emit(args, doc);
}

// ------------------------------------------------------------------ gridmap
function sideCells(rows, side, count, taken) {
  const h = rows.length;
  const w = rows[0].length;
  const free = (x, y) => rows[y][x] === '.' && !taken.has(`${x},${y}`);
  // Walk inward from the chosen wall until a line with enough free cells is found.
  const depth = side === 'west' || side === 'east' ? w : h;
  for (let d = 1; d < depth - 1; d++) {
    const line = [];
    if (side === 'west' || side === 'east') {
      const x = side === 'west' ? d : w - 1 - d;
      for (let y = 1; y < h - 1; y++) if (free(x, y)) line.push([x, y]);
    } else {
      const y = side === 'north' ? d : h - 1 - d;
      for (let x = 1; x < w - 1; x++) if (free(x, y)) line.push([x, y]);
    }
    if (line.length >= count * 2) {
      const out = [];
      for (let i = 0; i < count; i++) out.push(line[Math.floor(((i + 0.5) / count) * line.length)]);
      return out;
    }
  }
  return [];
}

async function makeGridmap(args) {
  if (typeof args.in !== 'string') die('gridmap 需要 --in <文件>');
  const lines = (await readFile(args.in, 'utf8')).split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === 'map');
  let rows = (start >= 0 ? lines.slice(start + 1) : lines).filter((l) => l.length > 0);
  const width = Math.max(...rows.map((r) => r.length));
  rows = rows.map((r) => r.padEnd(width, 'W'));
  let grid = rows.map((r) => [...r].map((ch) => (ch === 'G' ? '.' : ch === 'O' ? 'W' : ch)));
  const h = grid.length;
  const w = width;

  if (!args['keep-border-racks']) {
    // Obstacles touching the outer frame are building shell, not shelving.
    const rack = (ch) => ch === '@' || ch === 'T' || ch === '#';
    const stack = [];
    for (let x = 0; x < w; x++) stack.push([x, 0], [x, h - 1]);
    for (let y = 0; y < h; y++) stack.push([0, y], [w - 1, y]);
    while (stack.length > 0) {
      const [x, y] = stack.pop();
      if (x < 0 || y < 0 || x >= w || y >= h || !rack(grid[y][x])) continue;
      grid[y][x] = 'W';
      stack.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
    }
  }
  const text = () => grid.map((r) => r.join(''));
  const taken = new Set();
  const place = (letter, n, side) => {
    if (!(n > 0)) return 0;
    const cells = sideCells(text(), side, n, taken);
    for (const [x, y] of cells) {
      grid[y][x] = letter;
      taken.add(`${x},${y}`);
      // Keep the neighbours clear so two role cells never touch.
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) taken.add(`${x + dx},${y + dy}`);
    }
    return cells.length;
  };
  const stations = place('S', Number(args.stations ?? 0), String(args['station-side'] ?? 'west'));
  const chargers = place('C', Number(args.chargers ?? 0), String(args['charger-side'] ?? 'east'));
  const count = (ch) => grid.reduce((s, r) => s + r.filter((c) => c === ch).length, 0);
  if (count('S') === 0) die('地图中没有工位：在文本里标 S，或用 --stations <n> 自动布置');
  const racks = count('@') + count('T') + count('#');
  if (racks === 0) die('地图中没有货架单元（@ / T / #）');

  const cell = Number(args.cell ?? 1);
  const doc = head(args, 'warehouse', `栅格地图 ${w}×${h}`);
  doc.meta = meta(
    args,
    `${w}×${h} 栅格，单元 ${cell} m；货架 ${racks} 格，工位 ${count('S')}${stations ? `（自动布置 ${stations}）` : ''}，充电位 ${count('C')}${chargers ? `（自动布置 ${chargers}）` : ''}，停车位 ${count('P')}（不足时运行时自动补足）`,
    ['基准地图只给出障碍物；工位、充电位位置与单元尺寸为本案例的设定'],
  );
  doc.values = extraValues(args);
  doc.data = { map: { cell, rows: text() } };
  await emit(args, doc);
}

// --------------------------------------------------------------------- plan
async function makePlan(args) {
  if (typeof args.in !== 'string') die('plan 需要 --in <文件>');
  const plan = JSON.parse(await readFile(args.in, 'utf8'));
  const doc = head(args, 'building', '楼层平面');
  doc.meta = meta(args, `楼层平面 ${plan.width}×${plan.height} m，${(plan.levels ?? []).length || 1} 层，${(plan.zones ?? []).length} 个区域，${(plan.doors ?? []).length} 个出入口`);
  doc.values = extraValues(args);
  doc.data = { plan };
  await emit(args, doc);
}

// --------------------------------------------------------------------- main
const [kind, ...rest] = process.argv.slice(2);
const args = parseArgs(rest);
const KINDS = { tmc: makeTmc, counts: makeCounts, orders: makeOrders, gridmap: makeGridmap, plan: makePlan };
if (!kind || kind === 'help' || kind === '--help') {
  const topic = args._[0];
  process.stdout.write(
    topic && HELP[topic]
      ? `${HELP[topic]}\n`
      : `用法: node scripts/make-case.mjs <${Object.keys(KINDS).join('|')}> --in <文件> --out <文件> [选项]\n\n${Object.values(HELP).join('\n\n')}\n`,
  );
} else if (!KINDS[kind]) {
  die(`未知类型 ${kind}，可选 ${Object.keys(KINDS).join(' / ')}`);
} else {
  KINDS[kind](args).catch((err) => die(err.message));
}
