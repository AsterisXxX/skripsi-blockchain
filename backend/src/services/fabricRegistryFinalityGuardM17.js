/**
 * M17: atomic registry commit barrier.
 *
 * This module deliberately does NOT expose a public
 * "commit if verified=true" API.
 *
 * The only exported operation is a conditional update
 * whose SQL requires matching immutable admission and
 * ownership rows.
 *
 * This barrier is NOT by itself proof of Fabric finality.
 * Its caller must be a trusted internal reconciliation
 * workflow that has obtained and validated actual
 * full-block evidence and MinIO/ledger consistency.
 *
 * Not wired to HTTP or background jobs.
 */

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HEX = /^[a-f0-9]{64}$/;

// No public production commit function is exported yet.
// Only a readiness inspection is exposed. That prevents
// accidental bypass before the trusted proof pipeline
// is integrated.

export function inspectRegistryCommitReadinessM17(
  db,
  referralId
) {
  if (
    !db ||
    typeof db.prepare !== "function" ||
    !ID.test(referralId ?? "")
  ) {
    throw new Error("M17_COMMIT_INVALID_INPUT");
  }

  const row = db.prepare(`
    SELECT
      r.referral_id,
      r.document_hash,
      r.status,
      r.fabric_transaction_id,
      a.document_hash AS admitted_hash,
      o.document_hash AS owned_hash,
      o.transaction_id,
      o.owner
    FROM referral_registry r
    LEFT JOIN fabric_submission_admission_candidate_v3 a
      ON a.referral_id = r.referral_id
    LEFT JOIN fabric_submission_ownership_txid_candidate_v3 o
      ON o.referral_id = r.referral_id
    WHERE r.referral_id = ?
  `).get(referralId);

  if (!row) {
    return Object.freeze({
      ready: false,
      reason: "REGISTRY_MISSING",
    });
  }

  if (
    row.status !== "pending_ledger" ||
    row.fabric_transaction_id !== null
  ) {
    return Object.freeze({
      ready: false,
      reason: "REGISTRY_NOT_PENDING",
    });
  }

  if (
    !HEX.test(row.document_hash ?? "") ||
    row.admitted_hash !== row.document_hash ||
    row.owned_hash !== row.document_hash ||
    !HEX.test(row.transaction_id ?? "") ||
    !["legacy", "journal"].includes(row.owner)
  ) {
    return Object.freeze({
      ready: false,
      reason: "DURABLE_OWNERSHIP_MISMATCH",
    });
  }

  return Object.freeze({
    ready: true,
    referralId: row.referral_id,
    documentHash: row.document_hash,
    transactionId: row.transaction_id,
    owner: row.owner,
    // Readiness is NOT finality evidence.
    allowRegistryCommit: false,
    allowFabricRetry: false,
  });
}
