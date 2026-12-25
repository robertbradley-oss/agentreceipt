import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { executeCli, observeFiles, replayRecipe } from "../dist/src/index.js";
import { areTrackedRepositoryFiles, hashRepositoryFile } from "../dist/src/git.js";
import { REPLAY_STAGES } from "../dist/src/replay-timing.js";
import { createFixture, git, outputPath } from "./support/protected-files-fixture.mjs";

test("batched tracking is exact, literal, and handles multiple bounded argv batches", async () => {
  const { root, cleanup } = await createFixture();
  try {
    const paths = Array.from({ length: 40 }, (_, i) => `${String(i).padStart(3, "0")}-${"a".repeat(165)}.txt`);
    await mkdir(join(root, "folder"));
    paths.push("literal[1].txt", "folder/nested.txt");
    for (const path of paths) await writeFile(join(root, path), "synthetic\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "batched tracking fixture"]);
    assert.equal(await areTrackedRepositoryFiles(root, paths), true);
    assert.equal(await areTrackedRepositoryFiles(root, ["contract.txt", "contract.txt"]), true);
    for (const invalid of [[], ["missing.txt"], ["folder"], ["../outside"], ["literal*.txt"], [...paths, "untracked.txt"]]) {
      assert.equal(await areTrackedRepositoryFiles(root, invalid), false);
    }
  } finally { await cleanup(); }
});

test("replay timing is optional, aggregate-only, and cannot alter execution or receipts", async () => {
  const { root, cleanup } = await createFixture();
  try {
    const observed = await observeFiles({ cwd: root, files: ["contract.txt", "policy.txt"] });
    const recipePath = outputPath(await executeCli(["learn", observed.capsulePath], { cwd: root }), "Recipe");
    const options = { cwd: root, recipePath, dryRun: false, parameters: new Map(), environment: process.env };
    const profiles = [];
    const result = await replayRecipe({ ...options, onTiming: (value) => { profiles.push(value); throw new Error("PRIVATE_CALLBACK_CANARY"); } });
    assert.equal(result.receipt.verification.status, "passed");
    assert.equal(profiles.length, 1);
    const profile = profiles[0];
    assert.deepEqual(Object.keys(profile).sort(), ["stages_ms", "status", "total_ms"]);
    assert.equal(profile.status, "completed");
    assert.ok(Number.isFinite(profile.total_ms) && profile.total_ms >= 0);
    for (const [stage, ms] of Object.entries(profile.stages_ms)) {
      assert.ok(REPLAY_STAGES.includes(stage));
      assert.ok(Number.isFinite(ms) && ms >= 0 && ms <= profile.total_ms);
    }
    assert.equal(JSON.stringify(profile).includes("contract.txt"), false);
    const saved = await readFile(result.receiptPath, "utf8");
    assert.equal(saved.includes("stages_ms"), false);
    assert.equal(saved.includes("PRIVATE_CALLBACK_CANARY"), false);

    let dryTiming;
    await replayRecipe({ ...options, dryRun: true, onTiming: async (value) => { dryTiming = value; throw new Error("private"); } }, {
      runDirectProcess: async () => { assert.fail("dry run executed a step"); },
    });
    assert.equal(dryTiming.status, "dry_run");
    assert.equal(dryTiming.stages_ms.execution, undefined);
    let failedTiming;
    await assert.rejects(replayRecipe({ ...options, parameters: new Map([["PRIVATE_PARAMETER_CANARY", "PRIVATE_VALUE_CANARY"]]),
      onTiming: (value) => { failedTiming = value; } }));
    assert.equal(failedTiming.status, "failed");
    assert.equal(failedTiming.stages_ms.execution, undefined);
    assert.equal(JSON.stringify(failedTiming).includes("PRIVATE_"), false);

    const cliOutput = await executeCli(["replay", recipePath, "--dry-run", "--timings"], { cwd: root });
    const cliTiming = JSON.parse(outputPath(cliOutput, "Replay timings (ms)"));
    assert.equal(cliTiming.status, "dry_run");
    assert.equal(cliTiming.stages_ms.execution, undefined);
    const defaultOutput = await executeCli(["replay", recipePath, "--dry-run"], { cwd: root });
    assert.equal(defaultOutput.includes("stages_ms"), false);
  } finally { await cleanup(); }
});

test("batched preflight preserves tracked-file refusal, postflight drift, and sequential process failure evidence", async () => {
  const { root, cleanup } = await createFixture();
  try {
    const observed = await observeFiles({ cwd: root, files: ["contract.txt", "policy.txt"] });
    const recipePath = outputPath(await executeCli(["learn", observed.capsulePath], { cwd: root }), "Recipe");
    const options = { cwd: root, recipePath, dryRun: false, parameters: new Map(), environment: process.env };
    let executions = 0;
    let batchCalls = 0;
    await assert.rejects(replayRecipe(options, {
      areTrackedRepositoryFiles: async (_, paths) => { batchCalls++; assert.deepEqual(paths, ["contract.txt", "policy.txt"]); return false; },
      runDirectProcess: async () => { executions++; return 0; },
    }), (error) => error.code === "preflight_failed");
    assert.equal(batchCalls, 1);
    assert.equal(executions, 0);

    let failureTiming;
    const failed = await replayRecipe({ ...options, onTiming: (value) => { failureTiming = value; } }, {
      runDirectProcess: async () => { executions++; return 7; },
    });
    assert.equal(executions, 1);
    assert.equal(failed.receipt.session.status, "failed");
    assert.equal(failed.receipt.events.filter((event) => event.type === "command").length, 1);
    assert.equal(failureTiming.status, "failed");
    assert.equal(failed.failure, "execution_failed");
    assert.equal(failed.receipt.verification.status, "passed");
    assert.ok(failureTiming.stages_ms.verification >= 0);

    const reads = new Map();
    const drift = await replayRecipe(options, {
      hashRepositoryFile: async (cwd, path) => {
        reads.set(path, (reads.get(path) ?? 0) + 1);
        return path === "contract.txt" && reads.get(path) === 2 ? `sha256:${"0".repeat(64)}` : hashRepositoryFile(cwd, path);
      },
    });
    assert.equal(drift.receipt.verification.status, "failed");
    assert.equal(drift.failure, "verification_failed");
    assert.deepEqual([...reads.values()], [2, 2]);
    await writeFile(join(root, "contract.txt"), "changed protected file\n");
    await git(root, ["add", "contract.txt"]);
    await git(root, ["commit", "-m", "protected drift"]);
    for (const flags of [[], ["--timings"], ["--dry-run", "--timings"]]) {
      await assert.rejects(executeCli(["replay", recipePath, ...flags], { cwd: root }), {
        code: "preflight_failed",
        message: "Replay failed safely (preflight_failed). Check the recorded Git version and protected-file baselines. Intentionally changed protected files require a new reviewed baseline.",
      });
    }
  } finally { await cleanup(); }
});
