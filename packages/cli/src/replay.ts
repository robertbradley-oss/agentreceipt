import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import { assertReceipt, type AgentReceipt } from "@agentreceipt/schema";

import { CliError } from "./errors.js";
import {
  controlledGitEnvironment,
  areTrackedRepositoryFiles,
  hashRepositoryFile,
  isTrackedRepositoryFile,
  readGitExecutableVersion,
  readRepository,
} from "./git.js";
import { sha256 } from "./json.js";
import { assertReadOnlyStorage, readPrivateJson } from "./private-artifacts.js";
import { type AgentRecipe, type StoredParameter, REPLAY_LIMITATIONS, validateRecipe } from "./recipe.js";
import { writeCompletedReceipt } from "./storage.js";
import { ReplayTimer, type ReplayTiming } from "./replay-timing.js";
import { eligibleHashBatchPaths, runHashBatch, type HashBatchResult } from "./hash-batch.js";
import type { RepositorySnapshot } from "./types.js";

const PARAMETER_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const PLACEHOLDER = /^\{\{param\.([A-Z][A-Z0-9_]{0,63})\}\}$/;
const SAFE_PATH = /^(?!-)(?!(?:\.git|\.agentreceipt|\.agents|\.codex-scope)(?:\/|$))(?!~)(?![A-Za-z]:)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const CREDENTIAL_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}\b/,
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

export type ReplayErrorCode =
  | "parameter_missing"
  | "preflight_failed"
  | "repository_state_mismatch"
  | "unsupported_action"
  | "verification_failed"
  | "execution_failed"
  | "read_only_violation"
  | "internal_error";

export class ReplayError extends CliError {
  readonly code: ReplayErrorCode;

  constructor(code: ReplayErrorCode) {
    const guidance: Record<ReplayErrorCode, string> = {
      parameter_missing: "Supply every declared parameter exactly once.",
      preflight_failed: "Check the recorded Git version and protected-file baselines. Intentionally changed protected files require a new reviewed baseline.",
      repository_state_mismatch: "Use the bound repository with a clean Git worktree.",
      unsupported_action: "The recipe contains an operation outside the supported read-only grammar.",
      verification_failed: "The run failed verification. Inspect the saved receipt before another attempt.",
      execution_failed: "A read-only process failed. Inspect the latest receipt for the recorded outcome.",
      read_only_violation: "Repository state changed during execution. Inspect the saved receipt and repository changes.",
      internal_error: "The result could not be recorded reliably. Check local artifact storage before another attempt.",
    };
    super(`Replay failed safely (${code}). ${guidance[code]}`);
    this.name = "ReplayError";
    this.code = code;
  }
}

export interface ReplayOptions {
  cwd: string;
  recipePath: string;
  dryRun: boolean;
  parameters: Map<string, string>;
  environment: NodeJS.ProcessEnv;
  now?: () => Date;
  randomUUID?: () => string;
  onTiming?: (timing: ReplayTiming) => void | Promise<void>;
  execution?: "auto" | "sequential";
}

export interface ReplayResult {
  dryRun: boolean;
  stepCount: number;
  parameterNames: string[];
  receiptPath?: string;
  receipt?: AgentReceipt;
  executionMode: "batch" | "sequential";
  failure?: "execution_failed" | "read_only_violation" | "verification_failed";
}

export interface ReplayDependencies {
  readRepository: typeof readRepository;
  hashRepositoryFile: typeof hashRepositoryFile;
  isTrackedRepositoryFile: typeof isTrackedRepositoryFile;
  areTrackedRepositoryFiles: typeof areTrackedRepositoryFiles;
  readGitExecutableVersion: typeof readGitExecutableVersion;
  runDirectProcess: (
    executable: string,
    args: string[],
    cwd: string,
    environment: NodeJS.ProcessEnv,
  ) => Promise<number>;
  writeCompletedReceipt: typeof writeCompletedReceipt;
  runHashBatch: typeof runHashBatch;
}

interface ReceiptEvent {
  id: string;
  sequence: number;
  timestamp: string;
  type: "session" | "command" | "file" | "git";
  outcome: "started" | "succeeded" | "failed" | "info";
  summary: string;
  duration_ms?: number;
  details: Record<string, unknown>;
}

function containsCredential(value: string): boolean {
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(value));
}

function safePublicParameters(recipe: AgentRecipe, supplied: Map<string, string>): Map<string, string> {
  const publicParameters = recipe.parameters.filter(
    (parameter): parameter is Extract<StoredParameter, { sensitivity: "public" }> => parameter.sensitivity === "public",
  );
  const expected = new Set(publicParameters.map((parameter) => parameter.name));
  if (
    supplied.size !== expected.size
    || [...supplied.keys()].some((name) => !expected.has(name) || !PARAMETER_NAME.test(name))
    || [...supplied.values()].some((value) => value.length === 0 || value.length > 1024)
  ) throw new ReplayError("parameter_missing");
  if ([...supplied.values()].some(containsCredential)) throw new ReplayError("preflight_failed");
  return new Map(supplied);
}

function resolveValue(value: string, parameters: Map<string, string>): string {
  const name = value.match(PLACEHOLDER)?.[1];
  if (!name) return value;
  const resolved = parameters.get(name);
  if (resolved === undefined) throw new ReplayError("parameter_missing");
  return resolved;
}

function resolvePath(value: string, parameters: Map<string, string>): string {
  const path = resolveValue(value, parameters);
  if (containsCredential(path) || !SAFE_PATH.test(path)) throw new ReplayError("preflight_failed");
  return path;
}

function assertSecretNames(recipe: AgentRecipe, environment: NodeJS.ProcessEnv): void {
  for (const parameter of recipe.parameters) {
    if (parameter.sensitivity !== "secret") continue;
    if (!Object.hasOwn(environment, parameter.source_environment)) throw new ReplayError("parameter_missing");
    if (
      parameter.source_environment !== parameter.target_environment
      && Object.hasOwn(environment, parameter.target_environment)
    ) throw new ReplayError("preflight_failed");
  }
}

function controlledEnvironment(
  recipe: AgentRecipe,
  environment: NodeJS.ProcessEnv,
  requiredNames: string[],
): NodeJS.ProcessEnv {
  const controlled = controlledGitEnvironment(environment);
  const secretParameters = recipe.parameters.filter(
    (parameter): parameter is Extract<StoredParameter, { sensitivity: "secret" }> => parameter.sensitivity === "secret",
  );
  for (const targetName of requiredNames) {
    const declaration = secretParameters.find((parameter) => parameter.target_environment === targetName);
    if (!declaration) throw new ReplayError("unsupported_action");
    const value = environment[declaration.source_environment];
    if (value === undefined || value.length === 0) throw new ReplayError("parameter_missing");
    controlled[targetName] = value;
  }
  return controlled;
}

export async function runDirectProcess(
  executable: string,
  args: string[],
  cwd: string,
  environment: NodeJS.ProcessEnv,
): Promise<number> {
  const child = spawn(executable, args, {
    cwd,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: environment,
    timeout: 30_000,
  });
  child.stdout?.on("data", () => undefined);
  child.stderr?.on("data", () => undefined);
  return new Promise<number>((resolveExit) => {
    child.once("close", (code) => resolveExit(code ?? 1));
    child.once("error", () => resolveExit(1));
  });
}

function receiptEvent(event: ReceiptEvent): ReceiptEvent & { evidence_digest: `sha256:${string}` } {
  return { ...event, evidence_digest: sha256(event) };
}

interface ReadOnlyChecks {
  processExitCodes: number[];
  verificationPassed: boolean;
  readOnlyViolation: boolean;
  hashBatch?: HashBatchResult;
}

function readOnlyFailure(checks: ReadOnlyChecks): ReplayResult["failure"] {
  if (checks.readOnlyViolation) return "read_only_violation";
  if (checks.processExitCodes.some((code) => code !== 0)
    || (checks.hashBatch && checks.hashBatch.outcome !== "completed")) return "execution_failed";
  return checks.verificationPassed ? undefined : "verification_failed";
}

export function createReadOnlyReceipt(options: ReadOnlyChecks & {
  receiptId: string;
  sessionId: string;
  startedAt: Date;
  endedAt: Date;
  repositoryBefore: RepositorySnapshot;
  repositoryAfter: RepositorySnapshot;
  processDurations: number[];
} & ({ mode: "replay"; recipe: AgentRecipe } | { mode: "observe"; limitations: string[] })): AgentReceipt {
  const observation = options.mode === "observe";
  const operation = observation ? "observation" : "replay";
  const eventId = (sequence: number) => `evt_${options.mode}_${String(sequence).padStart(6, "0")}`;
  const failed = readOnlyFailure(options) !== undefined;
  const timestamp = (date: Date) => date.toISOString();
  const events: ReceiptEvent[] = [{
    id: eventId(0),
    sequence: 0,
    timestamp: timestamp(options.startedAt),
    type: "session",
    outcome: "started",
    summary: `Guarded AgentReceipt ${operation} started.`,
    details: { phase: "start", source_event: "adapter", time_basis: "adapter_observed" },
  }];
  options.processExitCodes.forEach((exitCode, index) => {
    const batch = options.hashBatch;
    const reportedCode = batch ? batch.exitCode : exitCode;
    const succeeded = batch ? batch.outcome === "completed" : exitCode === 0;
    events.push({
      id: eventId(events.length),
      sequence: events.length,
      timestamp: timestamp(options.endedAt),
      type: "command",
      outcome: succeeded ? "succeeded" : "failed",
      summary: batch
        ? batch.processStarted ? "One batch process finished. Individual file outcomes are unavailable." : "The batch process could not start."
        : "A read-only process was attempted. Arguments and output were discarded.",
      duration_ms: options.processDurations[index] ?? 0,
      details: {
        command: "<redacted deterministic read-only process>",
        ...(reportedCode === null ? {} : { exit_code: reportedCode }),
        ...(batch ? {
          hash_batch: {
            version: 1,
            operation: "git_hash_object_stdin_paths",
            requested_steps: batch.requestedSteps,
            observed_output_records: batch.observedOutputRecords,
            process_started: batch.processStarted,
            outcome: batch.outcome,
          },
        } : {}),
        source_event: "adapter",
        time_basis: "adapter_observed",
      },
    });
  });
  const verificationEventId = eventId(events.length);
  events.push({
    id: verificationEventId,
    sequence: events.length,
    timestamp: timestamp(options.endedAt),
    type: "file",
    outcome: options.verificationPassed ? "succeeded" : "failed",
    summary: "The declared repository file assertions were checked independently.",
    details: {
      file_path: "<redacted-repository-relative-path>",
      file_action: "read",
      source_event: "verification",
      time_basis: "adapter_observed",
    },
  });
  const gitEventId = eventId(events.length);
  events.push({
    id: gitEventId,
    sequence: events.length,
    timestamp: timestamp(options.endedAt),
    type: "git",
    outcome: options.readOnlyViolation ? "failed" : "info",
    summary: options.readOnlyViolation
      ? "Independent repository inspection detected a read-only policy violation."
      : `Independent repository inspection found no ${operation} mutation.`,
    details: {
      git_action: "status",
      commit_sha: options.repositoryAfter.headSha,
      source_event: "git",
      time_basis: "adapter_observed",
    },
  });
  events.push({
    id: eventId(events.length),
    sequence: events.length,
    timestamp: timestamp(options.endedAt),
    type: "session",
    outcome: failed ? "failed" : "succeeded",
    summary: `Guarded AgentReceipt ${operation} finished.`,
    details: { phase: "finish", source_event: "adapter", time_basis: "adapter_observed" },
  });

  const receiptWithoutIntegrity = {
    schema_version: "0.1",
    receipt_id: options.receiptId,
    created_at: timestamp(options.endedAt),
    task: {
      title: observation ? "Record a protected-file baseline" : "Replay a learned local recipe",
      description: observation ? "Observe explicitly selected tracked files through the owned read-only runner." : "Execute one explicitly selected deterministic read-only AgentReceipt recipe.",
      source: "automation",
    },
    session: {
      id: options.sessionId,
      started_at: timestamp(options.startedAt),
      ended_at: timestamp(options.endedAt),
      status: failed ? "failed" : "completed",
    },
    agent: { name: observation ? "AgentReceipt Observe" : "AgentReceipt Replay", version: "0.1.0" },
    repository: {
      provider: "github",
      owner: options.repositoryBefore.owner,
      name: options.repositoryBefore.name,
      branch: options.repositoryAfter.branch,
      binding_status: "draft",
      capture_start_sha: options.repositoryBefore.headSha,
      capture_end_sha: options.repositoryAfter.headSha,
    },
    capture: {
      adapter: observation ? "agentreceipt-observe" : "agentreceipt-replay",
      adapter_version: "0.1.0",
      source: "direct_observation",
      surface: observation ? "agentreceipt_direct_process" : "agentreceipt_recipe_replay",
      status: failed ? "failed" : "complete_for_declared_surface",
      capabilities: ["lifecycle", "commands", "files", "git"],
      observed_capabilities: ["lifecycle", "commands", "files", "git"],
      unavailable_capabilities: [
        "host activity outside the AgentReceipt read-only runner",
        "general shell, network, interactive, random, clock-dependent, and write-capable actions",
      ],
      record_counts: {
        parsed: options.processExitCodes.length + 1,
        discarded_sensitive: options.processExitCodes.length,
        unknown: 0,
        malformed: 0,
      },
      terminal_event_received: true,
      // A reviewed local recipe can still contain private prose. Only publish the runner's own limitations.
      limitations: [...(options.mode === "replay" ? REPLAY_LIMITATIONS : options.limitations),
        ...(options.hashBatch ? ["Batch output records are counted without retaining digests. Partial output does not prove which individual steps completed."] : [])],
    },
    privacy: {
      capture_level: "metadata",
      raw_content_included: false,
      redactions: options.processExitCodes.length > 0
        ? [{ category: "command_argument", count: options.processExitCodes.length }]
        : [],
    },
    events: events.map(receiptEvent),
    files: [],
    verification: {
      status: options.verificationPassed && !options.readOnlyViolation ? "passed" : "failed",
      tests: { passed: 0, failed: 0, skipped: 0 },
      checks: [
        {
          name: "Declared read-only file assertions",
          status: options.verificationPassed ? "passed" : "failed",
          event_id: verificationEventId,
        },
        {
          name: "Read-only repository state",
          status: options.readOnlyViolation ? "failed" : "passed",
          event_id: gitEventId,
        },
      ],
    },
    extensions: options.mode === "observe" ? {} : {
      "dev.agentreceipt.recipe-replay": {
        recipe_digest: options.recipe.integrity.content_digest,
        source_receipt_content_digest: options.recipe.source.source_receipt_content_digest,
        mode: "executed",
      },
    },
  };
  const receipt = {
    ...receiptWithoutIntegrity,
    integrity: {
      algorithm: "sha256",
      canonicalization: "RFC8785",
      content_digest: sha256(receiptWithoutIntegrity),
    },
  };
  assertReceipt(receipt);
  return receipt;
}

export async function replayRecipe(
  options: ReplayOptions,
  overrides: Partial<ReplayDependencies> = {},
): Promise<ReplayResult> {
  const timer = new ReplayTimer();
  let status: ReplayTiming["status"] = "failed";
  try {
    const result = await replayMeasured(options, overrides, timer);
    status = result.dryRun ? "dry_run" : result.failure ? "failed" : "completed";
    return result;
  } finally { timer.report(status, options.onTiming); }
}

async function replayMeasured(options: ReplayOptions, overrides: Partial<ReplayDependencies>, timer: ReplayTimer): Promise<ReplayResult> {
  const now = options.now ?? (() => new Date());
  const uuid = options.randomUUID ?? randomUUID;
  const dependencies: ReplayDependencies = {
    readRepository,
    hashRepositoryFile,
    isTrackedRepositoryFile,
    areTrackedRepositoryFiles,
    readGitExecutableVersion,
    runDirectProcess,
    writeCompletedReceipt,
    runHashBatch,
    ...overrides,
  };
  const repository = await timer.measure("repository_before", () => dependencies.readRepository(options.cwd));
  if (!repository.isClean) throw new ReplayError("repository_state_mismatch");
  const recipe = await timer.measure("recipe_load", async () => {
    const value = await readPrivateJson(repository.root, options.recipePath, "recipe");
    validateRecipe(value);
    await assertReadOnlyStorage(repository.root, "replay");
    return value;
  });
  if (
    recipe.repository.owner.toLowerCase() !== repository.owner.toLowerCase()
    || recipe.repository.name.toLowerCase() !== repository.name.toLowerCase()
  ) throw new ReplayError("repository_state_mismatch");

  const parameters = await timer.measure("parameters", () => {
    const values = safePublicParameters(recipe, options.parameters);
    assertSecretNames(recipe, options.environment);
    return values;
  });
  const expectedVersion = recipe.preconditions.required_programs[0]?.version;
  if (!expectedVersion || await timer.measure("program_check", () => dependencies.readGitExecutableVersion(repository.root)) !== expectedVersion) {
    throw new ReplayError("preflight_failed");
  }
  const files = recipe.preconditions.required_files.map((file) => ({ ...file, path: resolvePath(file.path, parameters) }));
  const tracked = await timer.measure("tracked_files", async () => {
    // Preserve existing injected single-file guards for callers and fault-injection tests.
    if (overrides.isTrackedRepositoryFile && !overrides.areTrackedRepositoryFiles) {
      for (const file of files) if (!await dependencies.isTrackedRepositoryFile(repository.root, file.path)) return false;
      return true;
    }
    return dependencies.areTrackedRepositoryFiles(repository.root, files.map((file) => file.path));
  });
  if (!tracked) throw new ReplayError("preflight_failed");
  for (const file of files) {
    if (
      await timer.measure("input_hashes", () => dependencies.hashRepositoryFile(repository.root, file.path).catch(() => undefined)) !== file.digest
    ) {
      throw new ReplayError("preflight_failed");
    }
  }
  const resolvedSteps = await timer.measure("action_validation", () => recipe.steps.map((step) => {
    const args = step.arguments.map((argument) => resolveValue(argument, parameters));
    if (
      step.executable !== "git"
      || args.length !== 3
      || args[0] !== "hash-object"
      || args[1] !== "--no-filters"
      || !SAFE_PATH.test(args[2] ?? "")
      || step.environment_names.length !== 0
    ) throw new ReplayError("unsupported_action");
    return { step, args };
  }));

  if (options.execution !== undefined && options.execution !== "auto" && options.execution !== "sequential") throw new ReplayError("unsupported_action");
  const batchPaths = resolvedSteps.map(({ args }) => args[2]!);
  const useBatch = options.execution !== "sequential" && eligibleHashBatchPaths(batchPaths)
    && (!overrides.runDirectProcess || overrides.runHashBatch !== undefined);
  const executionMode = useBatch ? "batch" as const : "sequential" as const;

  if (options.dryRun) {
    return {
      dryRun: true,
      stepCount: resolvedSteps.length,
      parameterNames: recipe.parameters.map((parameter) => parameter.name).sort(),
      executionMode,
    };
  }

  for (const parameter of recipe.parameters) {
    if (parameter.sensitivity === "secret") {
      const value = options.environment[parameter.source_environment];
      if (value === undefined || value.length === 0) throw new ReplayError("parameter_missing");
    }
  }

  const startedAt = now();
  const processExitCodes: number[] = [];
  const processDurations: number[] = [];
  let hashBatch: HashBatchResult | undefined;
  if (useBatch) {
    const processStarted = now();
    hashBatch = await timer.measure("execution", () => dependencies.runHashBatch({
      executable: process.env.AGENTRECEIPT_GIT_PATH ?? "git", cwd: repository.root, paths: batchPaths,
      environment: controlledEnvironment(recipe, options.environment, []), objectIdLength: repository.headSha.length === 64 ? 64 : 40,
    }));
    processExitCodes.push(hashBatch.exitCode ?? 1);
    processDurations.push(Math.max(0, now().getTime() - processStarted.getTime()));
  } else {
    for (const { step, args } of resolvedSteps) {
      const processStarted = now();
      const exitCode = await timer.measure("execution", () => dependencies.runDirectProcess(
        process.env.AGENTRECEIPT_GIT_PATH ?? step.executable,
        args,
        repository.root,
        controlledEnvironment(recipe, options.environment, step.environment_names),
      ).catch(() => 1));
      processExitCodes.push(exitCode);
      processDurations.push(Math.max(0, now().getTime() - processStarted.getTime()));
      if (exitCode !== step.expected_exit_code) break;
    }
  }

  // Process status and file verification are independent evidence, even after a failed attempt.
  let verificationPassed = true;
  for (const file of files) {
    if (await timer.measure("verification", () => dependencies.hashRepositoryFile(repository.root, file.path).catch(() => undefined)) !== file.digest) {
      verificationPassed = false;
    }
  }
  const repositoryAfter = await timer.measure("repository_after", () => dependencies.readRepository(repository.root).catch(() => ({
    ...repository,
    isClean: false,
  })));
  const readOnlyViolation = !repositoryAfter.isClean
    || repositoryAfter.headSha !== repository.headSha
    || repositoryAfter.branch !== repository.branch
    || repositoryAfter.owner.toLowerCase() !== repository.owner.toLowerCase()
    || repositoryAfter.name.toLowerCase() !== repository.name.toLowerCase();
  const endedAt = now();
  const receiptId = uuid();
  const checks = { processExitCodes, verificationPassed, readOnlyViolation, ...(hashBatch ? { hashBatch } : {}) };
  const failure = readOnlyFailure(checks);
  let receipt: AgentReceipt;
  try {
    receipt = await timer.measure("receipt_creation", () => createReadOnlyReceipt({
      mode: "replay",
      recipe,
      receiptId,
      sessionId: uuid(),
      startedAt,
      endedAt,
      repositoryBefore: repository,
      repositoryAfter,
      processDurations,
      ...checks,
    }));
  } catch {
    throw new ReplayError("internal_error");
  }
  const receiptPath = await timer.measure("receipt_write", async () => {
    await assertReadOnlyStorage(repository.root, "replay");
    return dependencies.writeCompletedReceipt(repository.root, receiptId, receipt).catch(() => {
      throw new ReplayError("internal_error");
    });
  });
  return {
    dryRun: false,
    stepCount: resolvedSteps.length,
    parameterNames: recipe.parameters.map((parameter) => parameter.name).sort(),
    receiptPath,
    receipt,
    executionMode,
    ...(failure ? { failure } : {}),
  };
}
