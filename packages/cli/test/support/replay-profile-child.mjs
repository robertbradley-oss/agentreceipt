import { assertReceipt, receiptContentDigestMatches } from "@agentreceipt/schema";
import { isTrackedRepositoryFile } from "../../dist/src/git.js";
import { replayRecipe } from "../../dist/src/replay.js";

let timing;
try {
  const [mode, path] = process.argv.slice(2);
  if (!["replay", "direct", "batch", "sequential"].includes(mode)) throw new Error("invalid_mode");
  // Use production replay in every case and vary only the operation under measurement.
  const { receipt } = await replayRecipe({
    cwd: process.cwd(), recipePath: path, dryRun: false, parameters: new Map(), environment: process.env,
    execution: mode === "batch" ? "auto" : "sequential",
    onTiming: (value) => { timing = value; },
  }, mode === "direct" ? { isTrackedRepositoryFile } : {});
  assertReceipt(receipt);
  if (!receiptContentDigestMatches(receipt, receipt.integrity.content_digest)) throw new Error("invalid_receipt");
  process.send?.({ status: receipt.session.status === "failed" ? "failed" : "passed", timing,
    command_count: receipt.events.filter((event) => event.type === "command").length,
    execution_mode: receipt.events.find((event) => event.type === "command").details.hash_batch ? "batch" : "sequential",
    batch: receipt.events.find((event) => event.type === "command").details.hash_batch,
    verification: receipt.verification.status, digest_valid: true });
} catch (error) {
  process.send?.({ status: error.code === "preflight_failed" || error.message === "preflight_failed" ? "preflight_failed" : "error", timing });
  process.exitCode = 1;
}
