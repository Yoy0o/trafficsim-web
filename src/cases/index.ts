/**
 * Built-in real-data cases.
 *
 * Each file here was produced by `scripts/make-case.mjs` from a public,
 * redistributable dataset and carries its own provenance in `meta` (source,
 * licence, retrieval date, how the raw records became parameters, and what is
 * assumed rather than measured). They are small derived aggregates — a
 * turning table, a dozen curve points, a benchmark grid — not raw payloads;
 * the raw downloads stay out of the repository.
 *
 * A case you build from your own data has exactly this shape and loads through
 * the same code path (UI: 数据 → 导入案例；CLI: scripts/run-case.mjs).
 * See docs/DATA-INTEGRATION.md.
 */
import kennedyFinchAm from './intersection-toronto-kennedy-finch-am.json';
import kennedyFinchPm from './intersection-toronto-kennedy-finch-pm.json';
import bayDundasPm from './intersection-toronto-bay-dundas-pm.json';
import bourkeWeekday from './building-melbourne-bourke-weekday.json';
import bourkeSaturday from './building-melbourne-bourke-saturday.json';
import grandCentral from './building-nyc-grand-central-concourse.json';
import retailMeanDay from './warehouse-uci-online-retail-mean-day.json';
import retailP95Day from './warehouse-uci-online-retail-p95-day.json';
import mapfBenchmark from './warehouse-mapf-benchmark.json';

/** Raw case documents, validated by the scenario registry at load time. */
export const BUILTIN_CASES: unknown[] = [
  kennedyFinchAm,
  kennedyFinchPm,
  bayDundasPm,
  bourkeWeekday,
  bourkeSaturday,
  grandCentral,
  retailMeanDay,
  retailP95Day,
  mapfBenchmark,
];
