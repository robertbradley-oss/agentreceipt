import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { ComponentCatalog, normalizeNeed, scoreComponent } from "../dist/src/index.js";

const now = () => new Date("2026-09-06T12:00:00.000Z");
const catalog = new ComponentCatalog({ now });
const componentCount = 1000;
const evidencePerComponent = 8;
const setupStart = performance.now();
for (let index = 0; index < componentCount; index++) {
  for (let evidence = 0; evidence < evidencePerComponent; evidence++) {
    catalog.submitTrace({ traceRef: `trace_${index}_${evidence}`, components: [{
      tool: `tool_${index}`, function: "observe", capability: `capability_${index}`,
      inputs: ["repository_file"], outputs: ["digest"], requiredScopes: ["repository:read"],
      risk: "read", outcome: evidence === 0 ? "failure" : "success", durationMs: 10,
    }] });
  }
}
const setupMs = performance.now() - setupStart;
const need = normalizeNeed({ id: "hash", function: "observe", capability: "capability_501", inputs: ["repository_file"], outputs: ["digest"] });
const policy = { allowedScopes: ["repository:read"] };
// Reproduce the previous full-scan algorithm, including defensive component copies.
const fullScan = () => catalog.components(need.function).map((entry) => scoreComponent(entry, need, policy, now()))
  .filter(Boolean).sort((a, b) => b.score - a.score || a.component.id.localeCompare(b.component.id));
const indexed = () => catalog.rank(need, policy);
assert.deepEqual(indexed(), fullScan());
for (let index = 0; index < 3; index++) { fullScan(); indexed(); }
const timings = { full_scan_ms: [], indexed_ms: [] };
for (let index = 0; index < 21; index++) {
  for (const [name, operation] of index % 2 ? [["indexed_ms", indexed], ["full_scan_ms", fullScan]] : [["full_scan_ms", fullScan], ["indexed_ms", indexed]]) {
    const start = performance.now();
    const result = operation();
    timings[name].push(performance.now() - start);
    assert.equal(result.length, 1);
  }
}
const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)], p95: sorted[Math.ceil(sorted.length * 0.95) - 1] };
};
const full = summary(timings.full_scan_ms);
const fast = summary(timings.indexed_ms);
process.stdout.write(`${JSON.stringify({
  schema: "agentreceipt-ranking-benchmark/v1", node: process.version, platform: process.platform,
  components: componentCount, evidence_per_component: evidencePerComponent, samples: 21,
  warmups: 3, alternating_order: true, identical_result: true, setup_ms: setupMs,
  full_scan_ms: full, indexed_ms: fast, median_ratio: full.median / fast.median,
  boundary: "One in-memory rank call; excludes CLI startup, release loading, and catalog construction.",
  limitations: ["Synthetic sparse capability lookup with one matching component.", "No claim about end-to-end runback latency or model usage."],
}, null, 2)}\n`);
