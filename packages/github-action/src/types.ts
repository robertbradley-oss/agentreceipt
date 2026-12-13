export type CheckStatus = "pass" | "fail" | "warning" | "not_run";

export type CheckName =
  | "schema"
  | "privacy"
  | "integrity"
  | "finalization"
  | "repository_binding"
  | "capture_completeness";

export interface ValidationCheck {
  name: CheckName;
  status: CheckStatus;
  reason: string;
}

export type VerificationStatus = "passed" | "failed" | "partial" | "not_run";

// Only accepted receipts can supply a recorded result to downstream steps.
export type ValidationReport = { checks: ValidationCheck[] } & (
  | { passed: true; verificationStatus: VerificationStatus }
  | { passed: false; failureCode: string; verificationStatus: "unavailable" }
);

export interface GitHubBinding {
  owner: string;
  name: string;
  headSha: string;
  baseSha?: string;
  eventName: "pull_request" | "push" | "workflow_dispatch";
}

export interface ValidationOptions {
  workspace: string;
  receiptPath: string;
  allowPartial: boolean;
  binding: GitHubBinding;
  maxBytes?: number;
}
