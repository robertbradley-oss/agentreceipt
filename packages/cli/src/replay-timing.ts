import { performance } from "node:perf_hooks";

export const REPLAY_STAGES = [
  "repository_before", "recipe_load", "parameters", "program_check", "tracked_files", "input_hashes",
  "action_validation", "execution", "verification", "repository_after", "receipt_creation", "receipt_write",
] as const;
export type ReplayStage = typeof REPLAY_STAGES[number];
export interface ReplayTiming {
  status: "completed" | "failed" | "dry_run";
  total_ms: number;
  stages_ms: Partial<Record<ReplayStage, number>>;
}

/** Only fixed stage names and numeric timings cross this optional diagnostic boundary. */
export class ReplayTimer {
  readonly #started = performance.now();
  readonly #durations: ReplayTiming["stages_ms"] = {};
  async measure<T>(stage: ReplayStage, run: () => T | Promise<T>): Promise<T> {
    const started = performance.now();
    try { return await run(); }
    finally { this.#durations[stage] = (this.#durations[stage] ?? 0) + performance.now() - started; }
  }
  report(status: ReplayTiming["status"], callback?: (timing: ReplayTiming) => void | Promise<void>): void {
    try {
      const pending = callback?.({ status, total_ms: performance.now() - this.#started, stages_ms: { ...this.#durations } });
      if (pending && typeof pending.catch === "function") void pending.catch(() => undefined);
    } catch { /* Diagnostics cannot change replay's outcome. */ }
  }
}
