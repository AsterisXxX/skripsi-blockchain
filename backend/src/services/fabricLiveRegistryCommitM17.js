import {
  inspectLiveReconciliationM17,
} from "./fabricLiveReconciliationM17.js";

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HASH = /^[a-f0-9]{64}$/;

const STAGING_DB =
  "/home/nexus/nexusmed-m17/data/backend-home/" +
  ".local/share/nexusmed/test/auth-test.db";

function pending(reason) {
  return Object.freeze({
    status: "pending_evidence",
    reason,
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}

function runtimeAllowed(db) {
  return (
    process.env.NODE_ENV === "staging" &&
    process.env.WSL_DISTRO_NAME === "NEXUSMED-M17" &&
    process.env.HOME ===
      "/home/nexus/nexusmed-m17/data/backend-home" &&
    process.env.NEXUSMED_M17_STAGING_GATEWAY_ENABLED === "true" &&
    process.env.NEXUSMED_M17_STAGING_DATABASE_ENABLED === "true" &&
    db?.name === STAGING_DB &&
    typeof db.transaction === "function"
  );
}

/**
 * No injected evidence callbacks.
 * No Fabric submission.
 * No retry.
 * No production wiring.
 *
 * Commit is possible only following live evidence
 * inspection using M17's real Gateway and MinIO adapter.
 */
export async function reconcileAndCommitLiveM17({
  db,
  referralId,
  objectKey,
} = {}) {
  if (!runtimeAllowed(db)) {
    return pending("M17_COMMIT_RUNTIME_REJECTED");
  }

  if (!ID.test(referralId ?? "")) {
    return pending("M17_INVALID_REFERRAL_ID");
  }

  const canonicalObjectKey = `referrals/${referralId}.json`;

  if (
    objectKey !== undefined &&
    objectKey !== canonicalObjectKey
  ) {
    return pending("M17_NONCANONICAL_STORAGE_KEY");
  }

  // First: actual MinIO + replay + GetReferral checks.
  // This is the trusted adapter, not a caller-supplied
  // verification result.
  let evidence;

  try {
    evidence = await inspectLiveReconciliationM17({
      db,
      referralId,
      objectKey: canonicalObjectKey,
    });
  } catch {
    return pending("M17_EVIDENCE_INSPECTION_FAILED");
  }

  if (
    evidence?.status !== "evidence_verified" ||
    evidence.referralId !== referralId ||
    !HASH.test(evidence.documentHash ?? "") ||
    !HASH.test(evidence.transactionId ?? "") ||
    !["legacy", "journal"].includes(evidence.owner)
  ) {
    return pending(
      evidence?.reason ?? "M17_FINALITY_UNCONFIRMED"
    );
  }

  // Recheck everything durable inside BEGIN IMMEDIATE.
  // A concurrent writer cannot change registry status
  // between this predicate and the UPDATE.
  try {
    return db.transaction(() => {
      const result = db.prepare(`
        UPDATE referral_registry
        SET
          status = 'committed',
          fabric_transaction_id = ?
        WHERE referral_id = ?
          AND status = 'pending_ledger'
          AND fabric_transaction_id IS NULL
          AND document_hash = ?

          AND EXISTS (
            SELECT 1
            FROM fabric_submission_admission_candidate_v3 a
            WHERE a.referral_id = referral_registry.referral_id
              AND a.document_hash = referral_registry.document_hash
          )

          AND EXISTS (
            SELECT 1
            FROM fabric_submission_ownership_txid_candidate_v3 o
            WHERE o.referral_id = referral_registry.referral_id
              AND o.document_hash = referral_registry.document_hash
              AND o.transaction_id = ?
              AND o.owner = ?
          )

          AND EXISTS (
            SELECT 1
            FROM fabric_submission_context_m17 c
            WHERE c.referral_id = referral_registry.referral_id
              AND c.document_hash = referral_registry.document_hash
              AND length(c.patient_id) BETWEEN 1 AND 80
              AND c.patient_id NOT GLOB '*[^A-Za-z0-9_-]*'
              AND length(c.submitted_timestamp) > 0
          )
      `).run(
        evidence.transactionId,
        referralId,
        evidence.documentHash,
        evidence.transactionId,
        evidence.owner
      );

      if (result.changes !== 1) {
        throw new Error("M17_ATOMIC_COMMIT_PREDICATE_FAILED");
      }

      const row = db.prepare(`
        SELECT
          status,
          fabric_transaction_id,
          document_hash
        FROM referral_registry
        WHERE referral_id = ?
      `).get(referralId);

      if (
        row?.status !== "committed" ||
        row.fabric_transaction_id !== evidence.transactionId ||
        row.document_hash !== evidence.documentHash
      ) {
        throw new Error("M17_ATOMIC_COMMIT_READBACK_FAILED");
      }

      return Object.freeze({
        status: "committed",
        referralId,
        transactionId: evidence.transactionId,
        documentHash: evidence.documentHash,
        allowFabricRetry: false,
        allowRegistryCommit: false,
      });
    }).immediate();
  } catch {
    return pending("M17_ATOMIC_COMMIT_FAILED");
  }
}
