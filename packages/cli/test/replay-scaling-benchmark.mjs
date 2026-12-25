import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { observeFiles, executeCli } from "../dist/src/index.js";
import { readGitExecutableVersion } from "../dist/src/git.js";
import { createFixture, git, outputPath } from "./support/protected-files-fixture.mjs";

const worker = fileURLToPath(new URL("./support/replay-profile-child.mjs", import.meta.url));
const samples = Number(process.argv[2] ?? 5);
assert.ok(Number.isInteger(samples) && samples >= 1 && samples <= 10);
assert.ok(process.argv[3] === undefined || process.argv[3] === "--batch");
const batchComparison = process.argv[3] === "--batch";
const modes = batchComparison ? ["batch", "sequential"] : ["replay", "direct"];
async function measure(root, mode, recipePath) {
  const started = performance.now();
  const result = await new Promise((resolve, reject) => {
    const child = fork(worker, [mode, recipePath], { cwd: root, silent: true, windowsHide: true });
    let message;
    child.stdout.on("data", () => {});
    child.stderr.on("data", () => {});
    const timeout = setTimeout(() => { child.kill(); reject(new Error("Benchmark child timed out")); }, 60_000);
    child.on("message", (value) => { message = value; });
    child.once("error", () => { clearTimeout(timeout); reject(new Error("Benchmark child could not start")); });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      if (signal || code !== (message?.status === "preflight_failed" ? 1 : 0)) reject(new Error("Unexpected benchmark child exit"));
      else resolve(message);
    });
  });
  assert.ok(result && ["passed", "preflight_failed"].includes(result.status), "Unexpected benchmark outcome");
  return { ...result, whole_process_ms: performance.now() - started };
}
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const summary = (runs) => ({
  whole_process_median_ms: median(runs.map((run) => run.whole_process_ms)),
  whole_process_samples_ms: runs.map((run) => run.whole_process_ms),
  internal_median_ms: median(runs.map((run) => run.timing.total_ms)),
  startup_shutdown_residual_median_ms: median(runs.map((run) => run.whole_process_ms - run.timing.total_ms)),
  stage_medians_ms: Object.fromEntries([...new Set(runs.flatMap((run) => Object.keys(run.timing.stages_ms)))].map((stage) =>
    [stage, median(runs.map((run) => run.timing.stages_ms[stage] ?? 0))])),
});
const scenarios = [];
let gitVersion;
for (const count of [2, 20, 100]) {
  const { root, cleanup } = await createFixture();
  try {
    gitVersion = await readGitExecutableVersion(root);
    const files = ["contract.txt", "policy.txt"];
    for (let index = 2; index < count; index++) {
      const path = `protected-${String(index).padStart(3, "0")}.txt`;
      files.push(path);
      await writeFile(join(root, path), "Synthetic protected content\n");
    }
    await git(root, ["add", "."]);
    if (count > 2) await git(root, ["commit", "-m", "scaled fixture"]);
    const observation = await observeFiles({ cwd: root, files });
    const learned = await executeCli(["learn", observation.capsulePath], { cwd: root });
    const recipePath = outputPath(learned, "Recipe");
    const runs = Object.fromEntries(modes.map((mode) => [mode, []]));
    for (let index = 0; index < samples; index++) {
      for (const mode of index % 2 ? [...modes].reverse() : modes) {
        const result = await measure(root, mode, recipePath);
        assert.equal(result.status, "passed");
        assert.equal(result.command_count, mode === "batch" ? 1 : count);
        if (mode === "batch") {
          assert.equal(result.execution_mode, "batch");
          assert.equal(result.batch.requested_steps, count);
          assert.equal(result.batch.observed_output_records, count);
          assert.equal(result.batch.outcome, "completed");
        }
        assert.equal(result.verification, "passed");
        assert.equal(result.digest_valid, true);
        runs[mode].push(result);
      }
    }
    await writeFile(join(root, "contract.txt"), "Intentional protected drift\n");
    await git(root, ["add", "contract.txt"]);
    await git(root, ["commit", "-m", "drift"]);
    const refusal = {};
    for (const mode of modes) {
      const result = await measure(root, mode, recipePath);
      assert.equal(result.status, "preflight_failed");
      assert.equal(result.timing.stages_ms.execution, undefined);
      refusal[mode] = result.whole_process_ms;
    }
    const scenario = { files: count, ...Object.fromEntries(modes.map((mode) => [mode, summary(runs[mode])])), drift_refusal_ms: refusal };
    scenarios.push(scenario);
    process.stdout.write(`${JSON.stringify({ scenario })}\n`);
  } finally { await cleanup(); }
}
process.stdout.write(`${JSON.stringify({ schema: batchComparison ? "agentreceipt-hash-batch-benchmark/v1" : "agentreceipt-replay-scaling/v1", node: process.version, platform: process.platform, git: gitVersion,
  samples_per_mode: samples, alternating_order: true, scenarios,
  limits: ["Separate child processes; warm filesystem caches; small synthetic files.",
    batchComparison ? "Batch and sequential replay share artifact, version, tracking, and independent pre/post verification checks; receipts reflect actual process counts."
      : "Both modes run sequentially. The direct mode checks tracking with one Git invocation per file.",
    "Residual includes module startup, IPC, receipt assertion, and process shutdown; it is not pure startup time.",
    "Stage medians need not sum to whole-process median. No model or token-savings claim."],
})}\n`);
