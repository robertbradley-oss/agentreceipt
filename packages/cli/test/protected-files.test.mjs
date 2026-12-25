import assert from "node:assert/strict";
import { link, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { validateReceipt, receiptContentDigestMatches } from "@agentreceipt/schema";
import { executeCli, observeFiles, readPrivateJson, replayRecipe, validatePrivateCapsule, sourceReceiptDigestExists } from "../dist/src/index.js";
import { hashRepositoryFile } from "../dist/src/git.js";
import { sha256OmittingIntegrity } from "../dist/src/json.js";
import { createFixture, git, outputPath } from "./support/protected-files-fixture.mjs";

async function learn(root) {
  const observed = await observeFiles({ cwd: root, files: ["contract.txt", "policy.txt"] });
  const learned = await executeCli(["learn", observed.capsulePath], { cwd: root });
  return { ...observed, recipePath: outputPath(learned, "Recipe") };
}

test("real owned observation learns and replays protected files across unrelated commits", async () => {
  const { root, cleanup } = await createFixture();
  try {
    const output = await executeCli(["observe", "--file", "contract.txt", "--file", "policy.txt"], {
      cwd: root,
      runCodexCapture: async () => { throw new Error("Model must not run"); },
      runCodexCaptureWithPrivateProjection: async () => { throw new Error("Model must not run"); },
    });
    const capsulePath = outputPath(output, "Private capsule");
    const capsule = await readPrivateJson(root, capsulePath, "capsule");
    validatePrivateCapsule(capsule);
    assert.equal(capsule.capsule_version, "0.2");
    assert.equal(capsule.capture.surface, "agentreceipt_direct_process");
    assert.equal("usage" in capsule.measurements, false);
    assert.equal(output.includes(root), false);
    const source = JSON.parse(await readFile(join(root, outputPath(output, "Receipt")), "utf8"));
    const summary = await executeCli(["inspect"], { cwd: root });
    assert.match(summary, /^PROTECTED-FILE OBSERVATION RECEIPT/);
    assert.doesNotMatch(summary, /CODEX RECEIPT|contract\.txt|policy\.txt/);
    assert.equal(validateReceipt(source).valid, true);
    assert.equal(receiptContentDigestMatches(source, source.integrity.content_digest), true);
    assert.equal(source.capture.surface, capsule.capture.surface);
    assert.equal(capsule.source_receipt_content_digest, source.integrity.content_digest);
    assert.equal(await sourceReceiptDigestExists(root, source.integrity.content_digest, capsule.repository), false);
    assert.equal(await sourceReceiptDigestExists(root, source.integrity.content_digest, capsule.repository, capsule.capture.surface), true);
    const learned = await executeCli(["learn", capsulePath], { cwd: root });
    const recipePath = outputPath(learned, "Recipe");
    const recipe = await readPrivateJson(root, recipePath, "recipe");
    assert.equal(recipe.source.private_capsule_digest, capsule.integrity.content_digest);
    assert.equal(recipe.preconditions.required_files.length, 2);
    const beforeDryRun = await readdir(join(root, ".agentreceipt", "receipts"));
    await replayRecipe({ cwd: root, recipePath, dryRun: true, parameters: new Map(), environment: process.env }, {
      runDirectProcess: async () => { throw new Error("Dry run must not execute"); },
      writeCompletedReceipt: async () => { throw new Error("Dry run must not write"); },
    });
    assert.deepEqual(await readdir(join(root, ".agentreceipt", "receipts")), beforeDryRun);
    await writeFile(join(root, "unrelated.txt"), "New work outside the protected set\n");
    await git(root, ["add", "unrelated.txt"]);
    await git(root, ["commit", "-m", "unrelated work"]);
    const replay = await replayRecipe({ cwd: root, recipePath, dryRun: false, parameters: new Map(), environment: process.env });
    assert.equal(replay.receipt.verification.status, "passed");
    assert.equal(validateReceipt(replay.receipt).valid, true);
    assert.equal(receiptContentDigestMatches(replay.receipt, replay.receipt.integrity.content_digest), true);
    assert.equal(replay.receipt.extensions["dev.agentreceipt.recipe-replay"].recipe_digest, recipe.integrity.content_digest);
    assert.notEqual(replay.receipt.receipt_id, source.receipt_id);
    for (const artifact of [source, capsule, recipe, replay.receipt]) {
      assert.equal(JSON.stringify(artifact).includes("PRIVATE_CONTENT_CANARY"), false);
    }
    for (const receipt of [source, replay.receipt]) {
      assert.equal(JSON.stringify(receipt).includes("contract.txt"), false);
      assert.equal(JSON.stringify(receipt).includes("policy.txt"), false);
    }
    await writeFile(join(root, "contract.txt"), "Changed protected contract\n");
    await git(root, ["add", "contract.txt"]);
    await git(root, ["commit", "-m", "contract drift"]);
    let executions = 0;
    await assert.rejects(replayRecipe({ cwd: root, recipePath, dryRun: false, parameters: new Map(), environment: process.env }, {
      runDirectProcess: async () => { executions++; return 0; },
    }), (error) => error.code === "preflight_failed");
    assert.equal(executions, 0);
  } finally { await cleanup(); }
});

test("private recipe prose cannot enter public replay receipts or CLI summaries", async () => {
  const { root, cleanup } = await createFixture();
  try {
    const { recipePath } = await learn(root);
    const recipe = await readPrivateJson(root, recipePath, "recipe");
    recipe.limitations.push("PRIVATE_RECIPE_PROSE_CANARY");
    recipe.integrity.content_digest = sha256OmittingIntegrity(recipe);
    await writeFile(join(root, recipePath), JSON.stringify(recipe));
    const result = await executeCli(["replay", recipePath, "--timings"], { cwd: root });
    const summary = await executeCli(["inspect"], { cwd: root });
    const receipt = await executeCli(["inspect", "--json"], { cwd: root });
    assert.doesNotMatch(result + summary + receipt, /PRIVATE_RECIPE_PROSE_CANARY/);
    assert.deepEqual(Object.keys(JSON.parse(receipt).extensions), ["dev.agentreceipt.recipe-replay"]);
  } finally { await cleanup(); }
});

test("postflight detects drift in a file other than the final verification file", async () => {
  const { root, cleanup } = await createFixture();
  try {
    const { recipePath } = await learn(root);
    const reads = new Map();
    const result = await replayRecipe({ cwd: root, recipePath, dryRun: false, parameters: new Map(), environment: process.env }, {
      hashRepositoryFile: async (cwd, path) => {
        const count = (reads.get(path) ?? 0) + 1;
        reads.set(path, count);
        return path === "contract.txt" && count > 1 ? `sha256:${"f".repeat(64)}` : hashRepositoryFile(cwd, path);
      },
    });
    assert.equal(result.receipt.verification.status, "failed");
    assert.equal(result.receipt.session.status, "failed");
    assert.equal(reads.get("contract.txt"), 2);
  } finally { await cleanup(); }
});

test("observation rejects unsafe paths and hardlinks before owned execution", async () => {
  const { root, cleanup } = await createFixture();
  try {
    let calls = 0;
    const overrides = { runDirectProcess: async () => { calls++; return 0; } };
    for (const files of [[], ["../outside"], ["contract.txt;echo"], [".git/config"], ["contract.txt", "contract.txt"], ["/absolute"]]) {
      await assert.rejects(observeFiles({ cwd: root, files }, overrides));
    }
    await link(join(root, "contract.txt"), join(root, "linked.txt"));
    await git(root, ["add", "linked.txt"]);
    await git(root, ["commit", "-m", "hardlink fixture"]);
    await assert.rejects(observeFiles({ cwd: root, files: ["linked.txt"] }, overrides));
    assert.equal(calls, 0);
  } finally { await cleanup(); }
});

test("missing ignore rules stop observation before execution or any artifact writes", async () => {
  const { root, cleanup } = await createFixture();
  try {
    await writeFile(join(root, ".gitignore"), "# storage is not ignored\n");
    await git(root, ["add", ".gitignore"]);
    await git(root, ["commit", "-m", "remove ignore rule"]);
    let calls = 0;
    await assert.rejects(observeFiles({ cwd: root, files: ["contract.txt"] }, {
      runDirectProcess: async () => { calls++; return 0; },
    }), /ignored, untracked/);
    assert.equal(calls, 0);
    assert.equal(await git(root, ["status", "--porcelain"]), "");
    await assert.rejects(readdir(join(root, ".agentreceipt")), { code: "ENOENT" });
  } finally { await cleanup(); }
});

test("observation and replay leave a tracked latest pointer untouched", async () => {
  const { root, cleanup } = await createFixture();
  try {
    const { recipePath } = await learn(root);
    const pointer = join(root, ".agentreceipt", "latest.json");
    const original = await readFile(pointer, "utf8");
    await git(root, ["add", "-f", ".agentreceipt/latest.json"]);
    await git(root, ["commit", "-m", "track synthetic pointer"]);
    await assert.rejects(observeFiles({ cwd: root, files: ["policy.txt"] }), /ignored, untracked/);
    await assert.rejects(executeCli(["replay", recipePath], { cwd: root }), /ignored, untracked/);
    assert.equal(await readFile(pointer, "utf8"), original);
    assert.equal(await git(root, ["status", "--porcelain"]), "");
  } finally { await cleanup(); }
});

test("observation refuses a linked receipt directory before writing", async () => {
  const { root, cleanup } = await createFixture();
  try {
    const store = join(root, ".agentreceipt");
    const other = join(store, "other");
    await mkdir(other, { recursive: true });
    await symlink(other, join(store, "receipts"), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(observeFiles({ cwd: root, files: ["contract.txt"] }), { code: "unsafe_private_path" });
    assert.deepEqual(await readdir(other), []);
    await assert.rejects(readFile(join(store, "latest.json")), { code: "ENOENT" });
  } finally { await cleanup(); }
});

test("failed owned execution saves a failed receipt and produces no learnable capsule", async () => {
  const { root, cleanup } = await createFixture();
  try {
    await assert.rejects(observeFiles({ cwd: root, files: ["contract.txt"] }, { runDirectProcess: async () => 7 }), /failure receipt was saved/);
    const pointer = JSON.parse(await readFile(join(root, ".agentreceipt", "latest.json"), "utf8"));
    const receipt = JSON.parse(await readFile(join(root, ".agentreceipt", pointer.receipt_path), "utf8"));
    assert.equal(receipt.capture.status, "failed");
    assert.match(await executeCli(["inspect"], { cwd: root }), /^FAILED PROTECTED-FILE OBSERVATION RECEIPT/);
    assert.equal(receipt.verification.status, "passed");
    assert.equal(receipt.events.find((event) => event.type === "command").details.exit_code, 7);
    await assert.rejects(readdir(join(root, ".agentreceipt", "private", "capsules")), { code: "ENOENT" });
  } finally { await cleanup(); }
});

test("capsule versions cannot disguise a direct observation as Codex or retain fabricated token usage", async () => {
  const { root, cleanup } = await createFixture();
  try {
    const observed = await observeFiles({ cwd: root, files: ["contract.txt"] });
    const original = await readPrivateJson(root, observed.capsulePath, "capsule");
    for (const change of [
      (value) => { value.capsule_version = "0.1"; },
      (value) => { value.capture.surface = "codex_exec_jsonl"; },
      (value) => { value.measurements.usage = { input_tokens: 0 }; },
      (value) => { value.capture.raw_command = "PRIVATE_CONTENT_CANARY"; },
      (value) => { value.actions.at(-1).path = "policy.txt"; },
      (value) => {
        value.actions.at(-1).sequence = 2;
        value.actions.splice(1, 0, { ...value.actions[0], sequence: 1 });
      },
      (value) => {
        const path = "x".repeat(1025);
        value.actions[0].arguments[2] = path;
        value.actions[0].file_inputs[0].path = path;
        value.actions.at(-1).path = path;
      },
    ]) {
      const value = structuredClone(original);
      change(value);
      value.integrity.content_digest = sha256OmittingIntegrity(value);
      assert.throws(() => validatePrivateCapsule(value));
    }
  } finally { await cleanup(); }
});
