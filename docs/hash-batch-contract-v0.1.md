# Batched Git hashing

After replay validates the recipe and its file baselines, it can combine 2 to 100 distinct eligible Git hashing steps into one process. Use `--dry-run` to see the selected mode or `--sequential` to run one process per step.

The batch sends one validated path per line to `git hash-object --no-filters --stdin-paths`. Path checks exclude quoting, newlines, shell punctuation and storage paths. The runner drains standard error, counts fixed-length hexadecimal output records for the repository object format and discards their contents. It accepts LF or CRLF and requires exactly one record for each requested step.

## Receipt rules

The public receipt records one command event. Its `details.hash_batch` field contains a version, operation, requested step count, observed record count, whether the process started and the outcome. The sole replay extension remains the [digest-only recipe linkage](observe-learn-replay-contract-v0.1.md#recipe-binding). Finalization preserves the event and the linkage unchanged.

| Outcome | Meaning |
| --- | --- |
| `completed` | Git exited successfully with all expected records. |
| `spawn_failed` | The process never started. There are no records or exit code. |
| `timed_out` | The runner reached the time limit of 30 seconds. |
| `process_failed` | Git failed or ended without a successful exit. |
| `invalid_output` | The output was malformed, incomplete or too large. |

A failed batch ends the attempt. There is no automatic retry. Counts cannot identify which individual steps succeeded. Every selected file gets an independent postflight digest check even after a failed batch. A completed batch can still fail replay if any digest or the repository state changes.

## Measurements

`--timings` adds aggregate stage durations and outcome to successful replay or dry-run output. CLI errors remain fixed with or without the flag. Programmatic callers can receive aggregate timings through a callback even on failure. No timing diagnostics enter receipts, recipes or capsules.

After building the workspace, run the following from the repository root.

```bash
node packages/cli/test/replay-scaling-benchmark.mjs 3 --batch
node packages/cli/test/replay-scaling-benchmark.mjs 3
```

The first command compares batched and sequential execution. The second compares batched Git tracking checks with one tracking call per file while keeping execution sequential. Both alternate order and check receipt integrity, verification, command counts and refusal of changed files for 2, 20 and 100 small synthetic files.

Whole-process time includes module loading, receipt validation and process shutdown. The tests use warm filesystem caches. Results apply to the measured workload and cannot establish model or token savings.
