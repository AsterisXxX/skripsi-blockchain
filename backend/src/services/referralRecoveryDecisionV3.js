/**
 * NexusMed M15 - candidate recovery decision model.
 *
 * Pure function. No network, database, logs, or writes.
 *
 * Evidence flags are assertions supplied by a trusted
 * verifier; this function does not verify them itself.
 *
 * It NEVER authorizes direct Fabric retry or SQLite commit.
 */

const STATUSES = new Set([
  "pending_storage",
  "pending_ledger",
  "committed",
]);

const EVIDENCE = new Set([
  "verified",
  "missing",
  "unavailable",
  "mismatch",
]);

function decision(action, reason) {
  return Object.freeze({
    action,
    reason,
    allowFabricSubmit: false,
    allowRegistryCommit: false,
  });
}

export function planReferralRecoveryV3(input) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    !STATUSES.has(input.registryStatus) ||
    !EVIDENCE.has(input.storageStatus) ||
    !EVIDENCE.has(input.ledgerStatus) ||
    typeof input.contextVerified !== "boolean" ||
    typeof input.commitEvidenceVerified !== "boolean" ||
    typeof input.recoveryMetadataAvailable !== "boolean"
  ) {
    throw new Error("INVALID_RECOVERY_EVIDENCE");
  }

  const {
    registryStatus,
    storageStatus,
    ledgerStatus,
    contextVerified,
    commitEvidenceVerified,
    recoveryMetadataAvailable,
  } = input;

  if (
    storageStatus === "mismatch" ||
    ledgerStatus === "mismatch"
  ) {
    return decision(
      "investigate",
      "INTEGRITY_OR_IDENTITY_MISMATCH"
    );
  }

  if (
    storageStatus === "unavailable" ||
    ledgerStatus === "unavailable"
  ) {
    return decision(
      "wait_for_evidence",
      "EVIDENCE_UNAVAILABLE"
    );
  }

  if (storageStatus === "missing") {
    return decision(
      "manual_review",
      "STORAGE_MISSING"
    );
  }

  if (ledgerStatus === "verified") {
    if (!contextVerified) {
      return decision(
        "investigate",
        "REFERRAL_CONTEXT_NOT_VERIFIED"
      );
    }

    if (!commitEvidenceVerified) {
      return decision(
        "verify_commit_evidence",
        "FABRIC_COMMIT_EVIDENCE_REQUIRED"
      );
    }

    if (registryStatus === "committed") {
      return decision(
        "no_action",
        "CONSISTENT_COMMITTED_RECORD"
      );
    }

    return decision(
      "review_registry_transition",
      "VERIFIED_LEDGER_AWAITING_REGISTRY_REVIEW"
    );
  }

  // Ledger missing must not trigger automatic resubmission.
  if (registryStatus === "committed") {
    return decision(
      "investigate",
      "COMMITTED_REGISTRY_WITH_MISSING_LEDGER"
    );
  }

  if (!recoveryMetadataAvailable) {
    return decision(
      "manual_review",
      "DURABLE_RECOVERY_CONTEXT_UNAVAILABLE"
    );
  }

  return decision(
    "manual_review",
    "FABRIC_RESUBMISSION_REQUIRES_SEPARATE_AUTHORIZATION"
  );
}
