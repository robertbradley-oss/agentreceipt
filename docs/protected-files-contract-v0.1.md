# Protected-file observation

Use `observe` when you want to check that selected files keep their current contents across later commits. The command runs without Codex or a model. It neither reconstructs a previous session nor repeats a coding task.

## Inputs and preflight

- Start with a clean Git worktree with at least one commit. Ignore `.agentreceipt/` and keep its contents untracked.
- Select 1 to 100 distinct tracked regular files with repeated `--file` options. Use repository-relative paths of at most 1,024 characters, made up of ASCII letters, digits, dots, underscores, hyphens and forward slashes.
- Select paths without a leading hyphen, traversal or a reserved storage prefix. The runner rejects symlinks, hard links and paths outside the repository.
- Observe and replay check storage before running and again before saving a receipt. A failed preflight can stop without a receipt.

## Evidence

AgentReceipt reads the baseline, invokes Git with fixed arguments and no shell, rechecks every selected file and reads the final Git state. Each hashing process has a 30-second timeout. The public draft uses the `agentreceipt-observe` adapter and the `agentreceipt_direct_process` surface. It reports process outcomes, file verification and repository state without copying the selected path list or contents.

A successful observation also saves an ignored version 0.2 capsule. It records file paths, digests, fixed arguments, durations and a digest of the source receipt. It has no parameters or model usage. Version 0.1 Codex capsules retain their [existing surface and validation rules](observe-learn-replay-contract-v0.1.md#private-run-capsule-contract). Capture classifications remain available only through the in-process callback.

`learn` validates the capsule, source receipt digest, repository binding, successful capture and verification, and matching surface and adapter. It writes a local version 0.1 recipe and a component release. Keep these and the capsule private.

## Replay

Use `replay --dry-run` to check the selected recipe, Git version, repository, storage, tracked files and baseline digests. It skips recorded processes and writes no receipt. An unrelated commit is allowed. Review an intentional protected-file change and use `observe` and `learn` again to replace the baseline.

During execution, replay checks every required file again after the hashing processes, including after an execution failure. Eligible multi-file recipes use [bounded batching](hash-batch-contract-v0.1.md). File verification and execution have separate outcomes. A process can fail even if the files still match.

Failed observation or replay returns a nonzero CLI exit status. After an attempted execution the runner saves a failed receipt if storage permits. Only successful observations produce a capsule. The programmatic replay API returns the failed receipt and a failure code.

Read-only checks can miss changes between observations. Digests establish internal consistency. They cannot authenticate the producer. Sharing a draft through the Action still requires [finalization](receipt-finalization-contract-v0.1.md).

## Reproduce the local workflow

After building the workspace, run `node packages/cli/test/protected-files-benchmark.mjs`. It creates a temporary repository, checks source linkage, permits an unrelated commit, validates seven fresh replays and rejects protected-file drift. It does not measure model costs or establish performance on other repositories.
