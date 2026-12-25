import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import * as addFormatsModule from "ajv-formats";
import receiptSchema from "../schemas/receipt.v0.1.schema.json" with { type: "json" };

import type { AgentReceipt, ValidationIssue, ValidationResult } from "./types.js";

export { computeReceiptContentDigest, receiptContentDigestMatches } from "./integrity.js";

const ajv = new Ajv2020({
  allErrors: true,
  strict: true,
  // Conditional event requirements refer to properties declared by eventDetails.
  strictRequired: false,
});

const addFormats = addFormatsModule.default as unknown as (instance: Ajv2020) => Ajv2020;
addFormats(ajv);

const validate = ajv.compile(receiptSchema);

interface ReceiptForSemanticValidation {
  created_at: string;
  repository: {
    capture_start_sha: string;
    capture_end_sha: string;
    base_sha?: string;
    head_sha?: string;
  };
  finalization?: {
    finalized_at: string;
  };
  session: {
    status: string;
    started_at: string;
    ended_at: string;
  };
  events: Array<{
    id: string;
    sequence: number;
    timestamp: string;
    type: string;
    outcome: string;
    details: {
      exit_code?: number;
      hash_batch?: {
        requested_steps: number;
        observed_output_records: number;
        process_started: boolean;
        outcome: string;
      };
    };
  }>;
  files: Array<{
    path: string;
    previous_path?: string;
  }>;
  verification: {
    checks: Array<{
      event_id?: string;
    }>;
  };
  capture: { adapter: string; source: string; surface: string; status: string };
  extensions?: {
    "dev.agentreceipt.recipe-replay"?: unknown;
  };
}

function normalizeError(error: ErrorObject): ValidationIssue {
  return {
    instancePath: error.instancePath,
    schemaPath: error.schemaPath,
    keyword: error.keyword,
    message: error.message ?? "Schema validation failed",
    params: error.params as Record<string, unknown>,
  };
}

function semanticIssue(
  instancePath: string,
  keyword: string,
  message: string,
  params: Record<string, unknown> = {},
): ValidationIssue {
  return {
    instancePath,
    schemaPath: `#/$semantic/${keyword}`,
    keyword,
    message,
    params,
  };
}

function validateSemantics(value: AgentReceipt): ValidationIssue[] {
  const receipt = value as unknown as ReceiptForSemanticValidation;
  const issues: ValidationIssue[] = [];
  const startedAt = Date.parse(receipt.session.started_at);
  const endedAt = Date.parse(receipt.session.ended_at);
  const createdAt = Date.parse(receipt.created_at);

  if (endedAt < startedAt) {
    issues.push(semanticIssue(
      "/session/ended_at",
      "timeOrder",
      "must not be earlier than session.started_at",
    ));
  }

  if (createdAt < endedAt) {
    issues.push(semanticIssue(
      "/created_at",
      "timeOrder",
      "must not be earlier than session.ended_at",
    ));
  }

  if (receipt.finalization && Date.parse(receipt.finalization.finalized_at) < createdAt) {
    issues.push(semanticIssue(
      "/finalization/finalized_at",
      "timeOrder",
      "must not be earlier than created_at",
    ));
  }

  const repositoryShas = [
    receipt.repository.capture_start_sha,
    receipt.repository.capture_end_sha,
    receipt.repository.base_sha,
    receipt.repository.head_sha,
  ].filter((sha): sha is string => sha !== undefined);
  const shaLength = repositoryShas[0]?.length;
  if (shaLength !== undefined && repositoryShas.some((sha) => sha.length !== shaLength)) {
    issues.push(semanticIssue(
      "/repository",
      "objectFormat",
      "all repository commit identifiers must use the same Git object format",
    ));
  }

  const eventIds = new Set<string>();
  let previousTimestamp = startedAt;

  receipt.events.forEach((event, index) => {
    const path = `/events/${index}`;
    const timestamp = Date.parse(event.timestamp);

    if (event.sequence !== index) {
      issues.push(semanticIssue(
        `${path}/sequence`,
        "eventSequence",
        `must equal its zero-based event position (${index})`,
        { expected: index, actual: event.sequence },
      ));
    }

    if (eventIds.has(event.id)) {
      issues.push(semanticIssue(
        `${path}/id`,
        "uniqueEventId",
        "must be unique within the receipt",
        { id: event.id },
      ));
    }
    eventIds.add(event.id);

    if (timestamp < startedAt || timestamp > endedAt) {
      issues.push(semanticIssue(
        `${path}/timestamp`,
        "sessionTimeRange",
        "must fall within the session time range",
      ));
    }

    if (timestamp < previousTimestamp) {
      issues.push(semanticIssue(
        `${path}/timestamp`,
        "eventTimeOrder",
        "must not be earlier than the preceding event",
      ));
    }
    previousTimestamp = timestamp;
  });

  const filePaths = new Set<string>();
  receipt.files.forEach((file, index) => {
    if (filePaths.has(file.path)) {
      issues.push(semanticIssue(
        `/files/${index}/path`,
        "uniqueFilePath",
        "must be unique within the file summary",
        { path: file.path },
      ));
    }
    filePaths.add(file.path);

    if (file.previous_path === file.path) {
      issues.push(semanticIssue(
        `/files/${index}/previous_path`,
        "renamePath",
        "must differ from path",
      ));
    }
  });

  receipt.verification.checks.forEach((check, index) => {
    if (check.event_id !== undefined && !eventIds.has(check.event_id)) {
      issues.push(semanticIssue(
        `/verification/checks/${index}/event_id`,
        "eventReference",
        "must reference an event in this receipt",
        { eventId: check.event_id },
      ));
    }
  });

  const { adapter, source, surface } = receipt.capture;
  if (adapter === "agentreceipt-observe" || surface === "agentreceipt_direct_process") {
    const commands = receipt.events.filter((event) => event.type === "command");
    if (adapter !== "agentreceipt-observe" || surface !== "agentreceipt_direct_process"
      || source !== "direct_observation" || receipt.extensions?.["dev.agentreceipt.recipe-replay"] !== undefined
      || receipt.files.length !== 0 || commands.length < 1 || commands.length > 100
      || (receipt.capture.status === "complete_for_declared_surface" && (receipt.session.status !== "completed"
        || commands.some((event) => event.outcome !== "succeeded" || event.details.exit_code !== 0)))) {
      issues.push(semanticIssue("/capture", "observationEvidence", "direct observation requires its own adapter and bounded read-only process evidence"));
    }
  }
  const batchEvents = receipt.events.filter((event) => event.details.hash_batch !== undefined);
  const command = batchEvents[0];
  const batch = command?.details.hash_batch;
  if (batch) {
    const commands = receipt.events.filter((event) => event.type === "command");
    const completed = batch.outcome === "completed";
    if (adapter !== "agentreceipt-replay" || surface !== "agentreceipt_recipe_replay" || source !== "direct_observation"
      || (receipt.capture.status === "complete_for_declared_surface" && receipt.session.status !== "completed")
      || batchEvents.length !== 1 || command?.type !== "command" || commands.length !== 1
      || batch.observed_output_records > batch.requested_steps
      || batch.process_started === (batch.outcome === "spawn_failed")
      || (!batch.process_started && (batch.observed_output_records !== 0 || command?.details.exit_code !== undefined))
      || command?.outcome !== (completed ? "succeeded" : "failed")
      || (completed && (batch.observed_output_records !== batch.requested_steps || command?.details.exit_code !== 0))
      || (batch.outcome === "process_failed" && command?.details.exit_code === 0)
      || (!completed && (receipt.session.status !== "failed" || receipt.capture.status !== "failed"))) {
      issues.push(semanticIssue("/events", "batchEvidence", "batch metadata must agree with one process attempt and its observed outcome"));
    }
  }
  return issues;
}

export function validateReceipt(value: unknown): ValidationResult {
  const structurallyValid = validate(value);

  if (!structurallyValid) {
    return {
      valid: false,
      errors: (validate.errors ?? []).map(normalizeError),
    };
  }

  const errors = validateSemantics(value as AgentReceipt);

  return {
    valid: errors.length === 0,
    errors,
  };
}

export function assertReceipt(value: unknown): asserts value is AgentReceipt {
  const result = validateReceipt(value);

  if (!result.valid) {
    const message = result.errors
      .map((error) => `${error.instancePath || "/"}: ${error.message}`)
      .join("\n");

    throw new Error(`Invalid AgentReceipt:\n${message}`);
  }
}

export { receiptSchema };
export type {
  AgentReceipt,
  Digest,
  EventOutcome,
  EventType,
  ValidationIssue,
  ValidationResult,
} from "./types.js";
