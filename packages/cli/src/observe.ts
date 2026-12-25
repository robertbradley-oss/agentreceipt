import { randomUUID } from "node:crypto";

import { CliError } from "./errors.js";
import { areTrackedRepositoryFiles, controlledGitEnvironment, hashRepositoryFile, readGitExecutableVersion, readRepository } from "./git.js";
import { sha256OmittingIntegrity } from "./json.js";
import { assertReadOnlyStorage, writePrivateJson } from "./private-artifacts.js";
import { validProtectedFiles } from "./protected-files.js";
import { type CapsuleProcessAction, type PrivateCapsule, validatePrivateCapsule } from "./recipe.js";
import { createReadOnlyReceipt, runDirectProcess } from "./replay.js";
import { writeCompletedReceipt } from "./storage.js";

const LIMITATIONS = [
  "Observation covers only explicit tracked files and the AgentReceipt-owned direct-process runner.",
  "A learned recipe checks whether the selected files retain their baseline contents across unrelated commits.",
  "Checks run at specific times and can miss concurrent changes or activity outside the selected files.",
  "This workflow runs without a model.",
];

export interface ObserveOptions {
  cwd: string;
  files: string[];
  environment?: NodeJS.ProcessEnv;
  now?: () => Date;
  randomUUID?: () => string;
}

export interface ObserveDependencies {
  runDirectProcess: typeof runDirectProcess;
}

/** A typed operation boundary: callers select files, never executable text or shell syntax. */
export async function observeFiles(options: ObserveOptions, overrides: Partial<ObserveDependencies> = {}): Promise<{
  receiptPath: string;
  capsulePath: string;
  fileCount: number;
}> {
  const files = [...options.files].sort();
  if (!validProtectedFiles(files)) {
    throw new CliError("Observe requires 1 to 100 distinct safe repository-relative --file paths.", 2);
  }
  const now = options.now ?? (() => new Date());
  const uuid = options.randomUUID ?? randomUUID;
  const run = overrides.runDirectProcess ?? runDirectProcess;
  const startedAt = now();
  const before = await readRepository(options.cwd);
  if (!before.isClean) throw new CliError("Observe requires a clean Git worktree. Commit or stash existing work first.");
  await assertReadOnlyStorage(before.root, "observe");
  const version = await readGitExecutableVersion(before.root);
  if (!await areTrackedRepositoryFiles(before.root, files)) {
    throw new CliError("Observe requires tracked regular files. Check the selected files before retrying.");
  }
  const digests = new Map<string, `sha256:${string}`>();
  for (const path of files) {
    digests.set(path, await hashRepositoryFile(before.root, path).catch(() => {
      throw new CliError("Observe could not read a selected file safely.");
    }));
  }

  const actions: CapsuleProcessAction[] = [];
  for (const path of files) {
    const processStarted = now();
    const args = ["hash-object", "--no-filters", path];
    const exitCode = await run(process.env.AGENTRECEIPT_GIT_PATH ?? "git", args, before.root,
      controlledGitEnvironment(options.environment)).catch(() => 1);
    actions.push({
      sequence: actions.length, kind: "process", cwd: ".", executable: "git", executable_version: version,
      arguments: args, environment_names: [], file_inputs: [{ path, digest: digests.get(path)! }],
      read_only: true, classifier_version: "0.1", expected_exit_code: 0, observed_exit_code: exitCode,
      duration_ms: Math.max(0, now().getTime() - processStarted.getTime()),
    });
    if (exitCode !== 0) break;
  }
  const verificationStarted = now();
  const executionPassed = actions.length === files.length && actions.every((action) => action.observed_exit_code === 0);
  let verificationPassed = true;
  // Verify every selected file independently, including those before the final action.
  for (const path of files) {
    const digest = await hashRepositoryFile(before.root, path).catch(() => undefined);
    if (digest !== digests.get(path)) verificationPassed = false;
  }
  const verificationDuration = Math.max(0, now().getTime() - verificationStarted.getTime());
  const after = await readRepository(before.root).catch(() => ({ ...before, isClean: false }));
  const readOnlyViolation = !after.isClean || after.headSha !== before.headSha || after.branch !== before.branch
    || after.owner.toLowerCase() !== before.owner.toLowerCase() || after.name.toLowerCase() !== before.name.toLowerCase();
  const endedAt = now();
  const receiptId = uuid();
  const receipt = createReadOnlyReceipt({
    mode: "observe", receiptId, sessionId: uuid(), startedAt, endedAt,
    repositoryBefore: before, repositoryAfter: after,
    processExitCodes: actions.map((action) => action.observed_exit_code),
    processDurations: actions.map((action) => action.duration_ms),
    verificationPassed, readOnlyViolation,
    limitations: [...LIMITATIONS, ...before.limitations, ...after.limitations],
  });
  await assertReadOnlyStorage(before.root, "observe");
  const receiptPath = await writeCompletedReceipt(before.root, receiptId, receipt).catch(() => {
    throw new CliError("Observation could not save a receipt. Check local artifact storage.");
  });
  if (!executionPassed || !verificationPassed || readOnlyViolation) {
    throw new CliError("Observation failed; a failure receipt was saved. Inspect the latest receipt and check file or repository changes before retrying.");
  }
  const capsuleId = uuid();
  const verificationPath = files.at(-1)!;
  const capsuleWithoutIntegrity = {
    capsule_version: "0.2" as const, capsule_id: capsuleId, created_at: endedAt.toISOString(),
    source_receipt_content_digest: (receipt as unknown as { integrity: { content_digest: `sha256:${string}` } }).integrity.content_digest,
    repository: {
      provider: "github" as const, owner: before.owner, name: before.name,
      object_format: before.headSha.length === 64 ? "sha256" as const : "sha1" as const,
      capture_start_sha: before.headSha, capture_end_sha: after.headSha, clean_before: true as const, clean_after: true as const,
    },
    capture: {
      surface: "agentreceipt_direct_process" as const, status: "complete_for_declared_surface" as const,
      terminal_event_received: true as const, runner_version: "0.1.0" as const, limitations: [...LIMITATIONS],
    },
    parameters: [],
    actions: [...actions, {
      sequence: actions.length, kind: "verification" as const, verification_kind: "file_assertion" as const,
      path: verificationPath, digest: digests.get(verificationPath)!, read_only: true as const, classifier_version: "0.1" as const,
      expected_exit_code: 0 as const, observed_exit_code: 0, duration_ms: verificationDuration,
    }],
    measurements: { elapsed_ms: Math.max(0, endedAt.getTime() - startedAt.getTime()) },
  };
  const capsule: PrivateCapsule = {
    ...capsuleWithoutIntegrity,
    integrity: { algorithm: "sha256", canonicalization: "RFC8785", content_digest: sha256OmittingIntegrity(capsuleWithoutIntegrity) },
  };
  validatePrivateCapsule(capsule);
  const capsulePath = `.agentreceipt/private/capsules/${capsuleId}.json`;
  await writePrivateJson(before.root, capsulePath, "capsule", capsule);
  return { receiptPath, capsulePath, fileCount: files.length };
}
