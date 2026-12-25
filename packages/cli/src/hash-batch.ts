import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { validProtectedFiles } from "./protected-files.js";

export type HashBatchOutcome = "completed" | "process_failed" | "timed_out" | "spawn_failed" | "invalid_output";
export interface HashBatchResult {
  exitCode: number | null;
  processStarted: boolean;
  requestedSteps: number;
  observedOutputRecords: number;
  outcome: HashBatchOutcome;
}
export interface HashBatchOptions {
  executable: string;
  cwd: string;
  paths: readonly string[];
  environment: NodeJS.ProcessEnv;
  objectIdLength: 40 | 64;
  timeoutMs?: number;
}

export function eligibleHashBatchPaths(paths: readonly string[]): boolean {
  return paths.length >= 2 && validProtectedFiles(paths);
}

/** Count bounded hex output records without retaining their bytes or inferring per-file outcomes. */
export async function runHashBatch(options: HashBatchOptions): Promise<HashBatchResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!eligibleHashBatchPaths(options.paths) || ![40, 64].includes(options.objectIdLength)
    || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new Error("Invalid bounded hash batch request.");
  }
  return new Promise<HashBatchResult>((resolve) => {
    let started = false;
    let timedOut = false;
    let invalid = false;
    let records = 0;
    let length = 0;
    let carriageReturn = false;
    let bytes = 0;
    const limit = options.paths.length * (options.objectIdLength + 2);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(options.executable, ["hash-object", "--no-filters", "--stdin-paths"], {
        cwd: options.cwd, shell: false, windowsHide: true, env: options.environment, stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      resolve({ exitCode: null, processStarted: false, requestedSteps: options.paths.length, observedOutputRecords: 0, outcome: "spawn_failed" });
      return;
    }
    const stop = () => { try { child.kill(); } catch { /* Close/error handlers retain the bounded outcome. */ } };
    const timeout = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    child.once("spawn", () => { started = true; });
    child.once("error", () => { /* The close event follows error, including failed spawn. */ });
    child.stderr.on("data", () => {});
    child.stdout.on("data", (chunk: Buffer) => {
      if (invalid || timedOut) return;
      for (const byte of chunk) {
        bytes++;
        if (bytes > limit) { invalid = true; break; }
        if (byte === 10) {
          if (length !== options.objectIdLength || records >= options.paths.length) { invalid = true; break; }
          records++;
          length = 0;
          carriageReturn = false;
        } else if (byte === 13 && length === options.objectIdLength && !carriageReturn) {
          carriageReturn = true;
        } else if (!carriageReturn && ((byte >= 48 && byte <= 57) || (byte >= 97 && byte <= 102)) && length < options.objectIdLength) {
          length++;
        } else { invalid = true; break; }
      }
      if (invalid) stop();
    });
    child.stdin.on("error", () => {});
    child.once("close", (code) => {
      clearTimeout(timeout);
      const outcome: HashBatchOutcome = !started ? "spawn_failed" : timedOut ? "timed_out" : invalid ? "invalid_output"
        : code !== 0 ? "process_failed" : records !== options.paths.length || length !== 0 || carriageReturn ? "invalid_output" : "completed";
      resolve({ exitCode: started ? code : null, processStarted: started, requestedSteps: options.paths.length, observedOutputRecords: records, outcome });
    });
    // The input grammar excludes quoting, newlines, shell syntax, and absolute/private paths.
    child.stdin.end(`${options.paths.join("\n")}\n`);
  });
}
