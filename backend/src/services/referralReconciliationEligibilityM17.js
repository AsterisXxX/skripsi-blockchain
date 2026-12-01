import {
  inspectRegistryCommitReadinessM17,
} from "./fabricRegistryFinalityGuardM17.js";

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HASH = /^[a-f0-9]{64}$/;

function blocked(reason) {
  return Object.freeze({
    status: "not_eligible",
    eligible: false,
    reason,
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}

/**
 * B03-A — Internal, read-only reconciliation eligibility.
 *
 * Does not:
 * - connect to Fabric or MinIO;
 * - submit or retry any transaction;
 * - update SQLite;
 * - authorize registry commit.
 *
 * Eligibility means that durable local evidence is
 * consistent enough to attempt trusted finality inspection.
 */
export function inspectReferralReconciliationEligibilityM17(
  db,
  referralId,
) {
  if (
    !ID.test(referralId ?? "") ||
    typeof db?.prepare !== "function"
  ) {
    return blocked("INVALID_ELIGIBILITY_INPUT");
  }

  let readiness;

  try {
    readiness = inspectRegistryCommitReadinessM17(
      db,
      referralId,
    );
  } catch {
    return blocked("DURABLE_READINESS_UNAVAILABLE");
  }

  if (!readiness?.ready) {
    return blocked(
      readiness?.reason ?? "DURABLE_READINESS_REJECTED"
    );
  }

  if (
    readiness.referralId !== referralId ||
    !HASH.test(readiness.documentHash ?? "") ||
    !HASH.test(readiness.transactionId ?? "") ||
    !["legacy", "journal"].includes(readiness.owner) ||
    readiness.allowFabricRetry !== false ||
    readiness.allowRegistryCommit !== false
  ) {
    return blocked("DURABLE_READINESS_INVALID");
  }

  let context;

  try {
    context = db.prepare(`
      SELECT
        referral_id,
        document_hash,
        patient_id,
        submitted_timestamp
      FROM fabric_submission_context_m17
      WHERE referral_id = ?
    `).get(referralId);
  } catch {
    return blocked("SUBMISSION_CONTEXT_UNAVAILABLE");
  }

  if (
    !context ||
    context.referral_id !== referralId ||
    context.document_hash !== readiness.documentHash ||
    !ID.test(context.patient_id ?? "") ||
    typeof context.submitted_timestamp !== "string" ||
    !context.submitted_timestamp ||
    !Number.isFinite(
      Date.parse(context.submitted_timestamp)
    ) ||
    new Date(context.submitted_timestamp).toISOString() !==
      context.submitted_timestamp
  ) {
    return blocked("SUBMISSION_CONTEXT_MISMATCH");
  }

  return Object.freeze({
    status: "eligible_for_inspection",
    eligible: true,
    referralId,
    documentHash: readiness.documentHash,
    transactionId: readiness.transactionId,
    owner: readiness.owner,
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}
