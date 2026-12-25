import assert from "node:assert/strict";
import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { validateReceipt, receiptContentDigestMatches } from "@agentreceipt/schema";
import { observeFiles, executeCli, replayRecipe, finalizeReceipt } from "../dist/src/index.js";
import { eligibleHashBatchPaths, runHashBatch } from "../dist/src/hash-batch.js";
import { controlledGitEnvironment } from "../dist/src/git.js";
import { createFixture, outputPath, git } from "./support/protected-files-fixture.mjs";

async function learned(root) {
  const observed = await observeFiles({ cwd: root, files: ["contract.txt", "policy.txt"] });
  const recipePath = outputPath(await executeCli(["learn", observed.capsulePath], { cwd: root }), "Recipe");
  return { cwd: root, recipePath, dryRun: false, parameters: new Map(), environment: process.env };
}
function valid(receipt) {
  assert.equal(validateReceipt(receipt).valid, true);
  assert.equal(receiptContentDigestMatches(receipt, receipt.integrity.content_digest), true);
}
async function fake(root, body) {
  const cwd = join(root, ".agentreceipt", "batch-fixture");
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, "hash-object"), `process.stdin.resume();\n${body}\n`);
  return cwd;
}

test("real SHA-1 and SHA-256 batches preserve checks and record one process for two recipe steps", async () => {
  for (const objectFormat of ["sha1", "sha256"]) {
    const { root, cleanup } = await createFixture({ objectFormat });
    try {
      const options = await learned(root);
      const before = await readdir(join(root, ".agentreceipt", "receipts"));
      const dry = await replayRecipe({ ...options, dryRun: true }, {
        runHashBatch: async () => { assert.fail("dry run executed batch"); },
      });
      assert.equal(dry.executionMode, "batch");
      assert.deepEqual(await readdir(join(root, ".agentreceipt", "receipts")), before);
      const batch = await replayRecipe(options);
      const sequential = await replayRecipe({ ...options, execution: "sequential" });
      for (const result of [batch, sequential]) {
        valid(result.receipt);
        assert.equal(result.receipt.verification.status, "passed");
        assert.equal(result.receipt.capture.status, "complete_for_declared_surface");
      }
      assert.equal(batch.receipt.events.filter((event) => event.type === "command").length, 1);
      assert.equal(sequential.receipt.events.filter((event) => event.type === "command").length, 2);
      assert.deepEqual(Object.keys(batch.receipt.extensions), ["dev.agentreceipt.recipe-replay"]);
      assert.deepEqual(batch.receipt.extensions, sequential.receipt.extensions);
      assert.deepEqual(batch.receipt.events.find((event) => event.type === "command").details.hash_batch, {
        version: 1, operation: "git_hash_object_stdin_paths", requested_steps: 2,
        observed_output_records: 2, process_started: true, outcome: "completed",
      });
      assert.equal(sequential.receipt.events.find((event) => event.type === "command").details.hash_batch, undefined);
      for (const canary of ["contract.txt", "policy.txt", "PRIVATE_CONTENT_CANARY", "--stdin-paths"]) {
        assert.equal(JSON.stringify(batch.receipt).includes(canary), false);
      }
      const cli = await executeCli(["replay", options.recipePath, "--dry-run", "--sequential"], { cwd: root });
      assert.match(cli, /Execution mode: sequential/);
      await writeFile(join(root, "receipt-draft.json"), JSON.stringify(batch.receipt));
      await git(root, ["add", "receipt-draft.json"]);
      await git(root, ["commit", "-m", "record batch receipt"]);
      const head = await git(root, ["rev-parse", "HEAD"]);
      const eventPath = join(root, ".agentreceipt", "event.json");
      await writeFile(eventPath, JSON.stringify({ before: batch.receipt.repository.capture_start_sha }));
      const finalized = await finalizeReceipt({
        cwd: root, inputPath: "receipt-draft.json", outputPath: ".agentreceipt/finalized/batch.json", allowPartial: false,
        environment: { GITHUB_ACTIONS: "true", GITHUB_WORKSPACE: root, GITHUB_EVENT_NAME: "push",
          GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: "example/protected-files", GITHUB_SHA: head },
      });
      valid(finalized.receipt);
      assert.deepEqual(finalized.receipt.extensions, batch.receipt.extensions);
      assert.deepEqual(finalized.receipt.events, batch.receipt.events);
    } finally { await cleanup(); }
  }
});

test("missing input during execution yields a failed batch receipt with bounded partial evidence and no retry", async () => {
  const { root, cleanup } = await createFixture();
  try {
    const options = await learned(root);
    let batches = 0;
    const result = await replayRecipe(options, {
      runHashBatch: async (request) => { batches++; await unlink(join(root, "policy.txt")); return runHashBatch(request); },
      runDirectProcess: async () => { assert.fail("failed batch retried sequentially"); },
    });
    valid(result.receipt);
    const evidence = result.receipt.events.find((event) => event.type === "command").details.hash_batch;
    assert.equal(batches, 1);
    assert.equal(evidence.outcome, "process_failed");
    assert.ok(evidence.observed_output_records <= 1);
    assert.equal(result.receipt.session.status, "failed");
    assert.equal(result.receipt.verification.status, "failed");
    assert.equal(result.receipt.events.filter((event) => event.type === "command").length, 1);
    const text = await readFile(result.receiptPath, "utf8");
    assert.equal(text.includes("policy.txt"), false);
  } finally { await cleanup(); }
});

test("timeouts, malformed or truncated output, and spawn failure preserve failed receipts without raw output", async () => {
  const { root, cleanup } = await createFixture();
  try {
    const options = await learned(root);
    for (const [body, outcome] of [
      ['setInterval(() => {}, 1000);', "timed_out"],
      ['process.stderr.write("PRIVATE_STDERR_CANARY"); process.stdout.write("PRIVATE_OUTPUT_CANARY");', "invalid_output"],
      ['process.stdout.write("a".repeat(40));', "invalid_output"],
      ['process.stdout.write(("a".repeat(40) + "\\n").repeat(3));', "invalid_output"],
    ]) {
      const cwd = await fake(root, body);
      const result = await replayRecipe(options, { runHashBatch: (request) => runHashBatch({
        ...request, cwd, executable: process.execPath, timeoutMs: outcome === "timed_out" ? 150 : 3000,
      }) });
      valid(result.receipt);
      assert.equal(result.receipt.session.status, "failed");
      assert.equal(result.receipt.verification.status, "passed"); // Files are independently checked even after failed batch execution.
      assert.equal(result.receipt.events.find((event) => event.type === "command").details.hash_batch.outcome, outcome);
      assert.equal(JSON.stringify(result.receipt).includes("PRIVATE_"), false);
    }
    const spawnFailure = await replayRecipe(options, {
      runHashBatch: (request) => runHashBatch({ ...request, executable: join(root, ".agentreceipt", "missing-executable") }),
    });
    valid(spawnFailure.receipt);
    assert.equal(spawnFailure.receipt.events.find((event) => event.type === "command").details.hash_batch.process_started, false);
    assert.equal(spawnFailure.receipt.events.find((event) => event.type === "command").details.hash_batch.outcome, "spawn_failed");
    assert.equal(spawnFailure.receipt.events.find((event) => event.type === "command").details.exit_code, undefined);
    const synchronousFailure = await runHashBatch({ executable: "", cwd: root, paths: ["a", "b"], environment: {}, objectIdLength: 40 });
    assert.deepEqual(synchronousFailure, { exitCode: null, processStarted: false, requestedSteps: 2, observedOutputRecords: 0, outcome: "spawn_failed" });
  } finally { await cleanup(); }
});

test("batch input stays bounded and cannot introduce extra stdin records or shell syntax", async () => {
  assert.equal(eligibleHashBatchPaths(["a.txt", "b.txt"]), true);
  for (const paths of [["one"], ["one", "one"], ["a\nb", "c"], ["../out", "a"], [".git/config", "a"], ["a;echo", "b"],
    [".AgentReceipt/latest.json", "b"], ["a\r", "b"], ["\"quoted\"", "b"], Array.from({ length: 101 }, (_, i) => `file-${i}`)]) {
    assert.equal(eligibleHashBatchPaths(paths), false);
    await assert.rejects(runHashBatch({ executable: "must-not-run", cwd: ".", paths, environment: {}, objectIdLength: 40 }), /Invalid bounded/);
  }
});

test("the bounded output counter accepts CRLF and rejects plausible but incomplete success", async () => {
  const { root, cleanup } = await createFixture();
  try {
    const request = { executable: process.execPath, paths: ["a.txt", "b.txt"], environment: controlledGitEnvironment(), objectIdLength: 40 };
    const cwd = await fake(root, 'process.stdout.write("a".repeat(17)); setImmediate(() => process.stdout.write("a".repeat(23) + "\\r\\n" + "b".repeat(40) + "\\r\\n"));');
    assert.equal((await runHashBatch({ ...request, cwd })).outcome, "completed");
    await fake(root, 'process.stdout.write("a".repeat(40) + "\\n");');
    const incomplete = await runHashBatch({ ...request, cwd });
    assert.equal(incomplete.outcome, "invalid_output");
    assert.equal(incomplete.observedOutputRecords, 1);
  } finally { await cleanup(); }
});
