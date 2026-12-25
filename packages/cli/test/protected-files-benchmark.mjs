import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { receiptContentDigestMatches, validateReceipt } from "@agentreceipt/schema";
import { createFixture, git, outputPath } from "./support/protected-files-fixture.mjs";

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/src/bin.js", import.meta.url));
const { root, cleanup } = await createFixture();
const timings = {};
async function command(stage, args, expectFailure = false) {
  const start = performance.now();
  let result;
  try {
    result = await execFileAsync(process.execPath, [cli, ...args], { cwd: root, windowsHide: true, encoding: "utf8", timeout: 30_000 });
  } catch (error) {
    timings[stage] = performance.now() - start;
    if (expectFailure && error.code === 1 && error.stderr.includes("preflight_failed")) return null;
    throw new Error(`Benchmark stage failed: ${stage}`);
  }
  timings[stage] = performance.now() - start;
  assert.equal(expectFailure, false);
  return result.stdout;
}
function validReceipt(receipt) {
  assert.equal(validateReceipt(receipt).valid, true);
  assert.equal(receiptContentDigestMatches(receipt, receipt.integrity.content_digest), true);
}
try {
  const observation = await command("observe", ["observe", "--file", "contract.txt", "--file", "policy.txt"]);
  const source = JSON.parse(await readFile(join(root, outputPath(observation, "Receipt")), "utf8"));
  validReceipt(source);
  const capsulePath = outputPath(observation, "Private capsule");
  const capsule = JSON.parse(await readFile(join(root, capsulePath), "utf8"));
  assert.equal(capsule.source_receipt_content_digest, source.integrity.content_digest);
  const learned = await command("learn", ["learn", capsulePath]);
  const recipePath = outputPath(learned, "Recipe");
  const recipe = JSON.parse(await readFile(join(root, recipePath), "utf8"));
  assert.equal(recipe.source.private_capsule_digest, capsule.integrity.content_digest);
  const beforeDryRun = await readdir(join(root, ".agentreceipt", "receipts"));
  await command("dry_run", ["replay", recipePath, "--dry-run"]);
  assert.deepEqual(await readdir(join(root, ".agentreceipt", "receipts")), beforeDryRun);
  await writeFile(join(root, "unrelated.txt"), "unrelated committed work\n");
  await git(root, ["add", "unrelated.txt"]);
  await git(root, ["commit", "-m", "unrelated change"]);
  const receiptIds = new Set([source.receipt_id]);
  const samples = [];
  for (let index = 0; index < 7; index++) {
    const stage = `replay_${index}`;
    const output = await command(stage, ["replay", recipePath]);
    samples.push(timings[stage]);
    const receipt = JSON.parse(await readFile(outputPath(output, "Receipt"), "utf8"));
    validReceipt(receipt);
    assert.equal(receipt.verification.status, "passed");
    assert.equal(receipt.extensions["dev.agentreceipt.recipe-replay"].recipe_digest, recipe.integrity.content_digest);
    assert.equal(receiptIds.has(receipt.receipt_id), false);
    receiptIds.add(receipt.receipt_id);
  }
  await writeFile(join(root, "contract.txt"), "changed protected file\n");
  await git(root, ["add", "contract.txt"]);
  await git(root, ["commit", "-m", "protected drift"]);
  await command("drift_refusal", ["replay", recipePath], true);
  const sorted = [...samples].sort((a, b) => a - b);
  process.stdout.write(`${JSON.stringify({
    schema: "agentreceipt-protected-files-benchmark/v1", node: process.version, platform: process.platform,
    git: await git(root, ["--version"]), files: 2, successful_replays: 7, samples_ms: samples,
    observe_ms: timings.observe, learn_ms: timings.learn, dry_run_ms: timings.dry_run,
    replay_median_ms: sorted[3], replay_p95_ms: sorted[6], drift_refusal_ms: timings.drift_refusal,
    total_setup_and_seven_replays_ms: timings.observe + timings.learn + timings.dry_run + samples.reduce((a, b) => a + b, 0),
    model_invocations: 0, token_usage: null, comparable_model_baseline: false, break_even_reuses: null,
    verified: { digest_chain: true, unrelated_commit_allowed: true, protected_drift_refused: true, fresh_receipts: true, dry_run_wrote_no_receipt: true },
    boundary: "Complete separate Node CLI process, including startup, preflight, execution, verification, and artifact writes.",
    limitations: ["One synthetic two-file repository on one machine; repeated warm filesystem caches.", "Setup and replay perform different work; their timings do not establish a speedup.", "No model baseline, token savings, or break-even claim."],
  }, null, 2)}\n`);
} finally { await cleanup(); }
