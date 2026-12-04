#!/usr/bin/env node
/**
 * Check and run a case file headlessly.
 *
 *   node scripts/run-case.mjs <case.json> [options]
 *   node scripts/run-case.mjs --preset <scenario>/<presetId> [options]
 *   node scripts/run-case.mjs --list
 *
 * options
 *   --check            validate only, do not simulate
 *   --seeds <n>        replications (default 3)
 *   --seed <n>         first seed (default: the case's seed, else 20261125)
 *   --horizon <s>      simulated seconds (default: the case's horizon parameter)
 *   --set key=value    override a scalar parameter (repeatable)
 *   --sweep key=a,b,c  run once per value of one parameter
 *   --csv <file>       write one row per run with every summary field
 *   --json <file>      write the aggregated result
 *
 * The simulation kernel has no DOM dependency, so this runs the very same code
 * the browser worker runs — a case that passes here behaves identically in the
 * UI. TypeScript sources are loaded through Vite's SSR loader, which is
 * already a dev dependency; nothing is bundled or written to disk.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'vite';

function parseArgs(argv) {
  const args = { _: [], set: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      args._.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    const value = next === undefined || next.startsWith('--') ? true : (i++, next);
    if (key === 'set') args.set.push(String(value));
    else args[key] = value;
  }
  return args;
}

function scalar(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw;
}

function stats(values) {
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / Math.max(1, n);
  const variance = n > 1 ? values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0;
  // Student-t 97.5 % quantiles for small n; 1.96 beyond the table.
  const t = [0, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228][n - 1] ?? 1.96;
  return { mean, ci95: n > 1 ? (t * Math.sqrt(variance)) / Math.sqrt(n) : 0, n };
}

function pad(text, width) {
  // CJK glyphs take two columns in a terminal.
  let w = 0;
  for (const ch of String(text)) w += ch.charCodeAt(0) > 0x2e80 ? 2 : 1;
  return String(text) + ' '.repeat(Math.max(0, width - w));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const server = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom',
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { SCENARIOS, getScenario, presetsOf } = await server.ssrLoadModule('/src/scenarios/index.ts');
    const { parseCaseText, formatIssues } = await server.ssrLoadModule('/src/core/casefile.ts');
    const { dataOf } = await server.ssrLoadModule('/src/core/types.ts');

    if (args.list) {
      for (const mod of SCENARIOS) {
        process.stdout.write(`\n${mod.id} — ${mod.name}\n`);
        for (const p of presetsOf(mod.id)) {
          process.stdout.write(`  ${p.kind === 'data' ? '[data]' : '      '} ${pad(`${mod.id}/${p.id}`, 46)} ${p.label}\n`);
        }
      }
      return 0;
    }

    let preset;
    let scenarioId;
    let caseSeed;
    if (typeof args.preset === 'string') {
      const [sid, pid] = args.preset.split('/');
      const mod = SCENARIOS.find((m) => m.id === sid);
      preset = (mod ? presetsOf(mod.id) : []).find((p) => p.id === pid);
      if (!mod || !preset) {
        process.stderr.write(`未找到预设 ${args.preset}；用 --list 查看全部\n`);
        return 1;
      }
      scenarioId = sid;
    } else {
      const file = args._[0];
      if (!file) {
        process.stderr.write('用法: node scripts/run-case.mjs <case.json> [--check] [--seeds 3] [--set k=v] [--sweep k=a,b,c]\n');
        return 1;
      }
      const parsed = parseCaseText(await readFile(file, 'utf8'), SCENARIOS);
      if (parsed.issues.length > 0) process.stdout.write(`${formatIssues(parsed.issues)}\n`);
      if (!parsed.ok) {
        process.stderr.write(`\n✖ ${file} 未通过校验\n`);
        return 1;
      }
      preset = parsed.preset;
      scenarioId = parsed.scenario;
      caseSeed = parsed.seed;
    }
    const mod = getScenario(scenarioId);

    process.stdout.write(`\n案例  ${preset.label}\n场景  ${mod.name}\n`);
    if (preset.meta) {
      process.stdout.write(`来源  ${preset.meta.source}\n许可  ${preset.meta.license}\n`);
      if (preset.meta.derivation) process.stdout.write(`口径  ${preset.meta.derivation}\n`);
      for (const c of preset.meta.caveats ?? []) process.stdout.write(`注意  ${c}\n`);
    }
    for (const line of mod.describeData?.(dataOf(preset.values)) ?? []) process.stdout.write(`数据  ${line}\n`);

    const base = { ...preset.values };
    for (const item of args.set) {
      const eq = item.indexOf('=');
      const key = item.slice(0, eq);
      if (eq < 1 || !mod.params.some((p) => p.key === key && p.type !== 'data')) {
        process.stderr.write(`--set ${item}: 该场景没有参数 ${key}\n`);
        return 1;
      }
      base[key] = scalar(item.slice(eq + 1));
    }

    // Build once before reporting success: geometry problems (a sealed room,
    // a map with no reachable station) surface here.
    try {
      mod.create(base, 1).world();
    } catch (err) {
      process.stderr.write(`\n✖ 模型构建失败：${err.message}\n`);
      return 1;
    }
    process.stdout.write('\n✔ 校验通过，模型可构建\n');
    if (args.check) return 0;

    const variants = [{ label: '', values: base }];
    if (typeof args.sweep === 'string') {
      const eq = args.sweep.indexOf('=');
      const key = args.sweep.slice(0, eq);
      const def = mod.params.find((p) => p.key === key);
      if (eq < 1 || !def) {
        process.stderr.write(`--sweep ${args.sweep}: 该场景没有参数 ${key}\n`);
        return 1;
      }
      variants.length = 0;
      for (const raw of args.sweep.slice(eq + 1).split(',')) {
        variants.push({ label: `${def.label} = ${raw}`, values: { ...base, [key]: scalar(raw) } });
      }
    }

    const seeds = Math.max(1, Math.round(Number(args.seeds ?? 3)));
    const seed0 = Math.round(Number(args.seed ?? caseSeed ?? 20261125));
    const rows = [];
    const aggregated = [];
    for (const variant of variants) {
      const horizon = Number(args.horizon ?? variant.values.horizon ?? mod.horizon);
      const summaries = [];
      for (let s = 0; s < seeds; s++) {
        const seed = seed0 + s * 7919; // same seed spacing as the UI's experiment runner
        const started = performance.now();
        const sim = mod.create(variant.values, seed);
        const steps = Math.round(horizon / sim.dt);
        for (let i = 0; i < steps; i++) sim.step();
        const summary = sim.summary();
        const wall = (performance.now() - started) / 1000;
        summaries.push(summary);
        rows.push({ case: variant.label || preset.label, seed, horizon, wallS: Math.round(wall * 10) / 10, ...summary });
        process.stderr.write(
          `  ${variant.label ? `${variant.label}  ` : ''}seed ${seed}: ${horizon}s 仿真用时 ${wall.toFixed(1)}s（${(horizon / wall).toFixed(0)}× 实时）\n`,
        );
      }
      const kpis = {};
      for (const kpi of mod.kpis) kpis[kpi.key] = stats(summaries.map((x) => x[kpi.key]));
      aggregated.push({ label: variant.label, horizon, kpis });

      process.stdout.write(`\n${variant.label || '结果'}（${seeds} 个种子，仿真 ${horizon} s）\n`);
      process.stdout.write(`  ${pad('指标', 30)}${pad('均值', 12)}${pad('±95%CI', 10)}${preset.observed ? pad('实测', 10) : ''}单位\n`);
      for (const kpi of mod.kpis) {
        const st = kpis[kpi.key];
        const d = kpi.decimals ?? 1;
        const obs = preset.observed?.[kpi.key];
        process.stdout.write(
          `  ${pad(kpi.label, 30)}${pad(st.mean.toFixed(d), 12)}${pad(st.ci95.toFixed(Math.max(1, d)), 10)}` +
            `${preset.observed ? pad(obs === undefined ? '—' : String(obs), 10) : ''}${kpi.unit}\n`,
        );
      }
    }

    if (typeof args.csv === 'string') {
      const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
      const esc = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
      const text = [keys.join(','), ...rows.map((r) => keys.map((k) => esc(r[k])).join(','))].join('\n');
      await writeFile(args.csv, `﻿${text}\n`, 'utf8');
      process.stdout.write(`\n已写出 ${args.csv}（${rows.length} 行）\n`);
    }
    if (typeof args.json === 'string') {
      await writeFile(
        args.json,
        `${JSON.stringify({ case: preset.label, scenario: mod.id, meta: preset.meta, observed: preset.observed, seeds, results: aggregated }, null, 2)}\n`,
        'utf8',
      );
      process.stdout.write(`已写出 ${args.json}\n`);
    }
    return 0;
  } finally {
    await server.close();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`run-case failed: ${err.stack ?? err.message}\n`);
    process.exit(1);
  },
);
