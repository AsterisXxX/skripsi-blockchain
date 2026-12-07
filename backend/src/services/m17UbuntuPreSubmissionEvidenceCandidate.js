/**
 * M17 Ubuntu pre-submission evidence candidate.
 *
 * Read-only inspection only.
 * No Fabric SDK, MinIO client, HTTP, migration or write.
 *
 * Readiness NEVER authorizes a Fabric submission.
 */

import {
  verifyReferralDocumentHash,
} from "./versionedReferralIntegrity.js";

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_BYTES = 1024 * 1024;

function blocked(reason) {
  return Object.freeze({
    status: "rejected",
    reason,
    allowFabricSubmit: false,
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}

export async function inspectUbuntuM17PreSubmissionEvidence({
  db,
  referralId,
  loadStoredDocument,
} = {}) {
  if (
    !ID.test(referralId ?? "") ||
    typeof db?.prepare !== "function" ||
    typeof loadStoredDocument !== "function"
  ) {
    return blocked("M17_PRE_SUBMIT_INVALID_INPUT");
  }

  let row;

  try {
    row = db.prepare(`
      SELECT
        r.referral_id,
        r.document_hash AS registry_hash,
        r.status,
        r.fabric_transaction_id,
        a.document_hash AS admission_hash,
        c.document_hash AS context_hash,
        c.patient_id,
        c.submitted_timestamp,

        EXISTS (
          SELECT 1
          FROM fabric_submission_ownership_txid_candidate_v3 o
          WHERE o.referral_id = r.referral_id
        ) AS ownership_exists,

        EXISTS (
          SELECT 1
          FROM fabric_submission_journal_v3 j
          WHERE j.referral_id = r.referral_id
        ) AS journal_exists

      FROM referral_registry r

      LEFT JOIN fabric_submission_admission_candidate_v3 a
        ON a.referral_id = r.referral_id

      LEFT JOIN fabric_submission_context_m17 c
        ON c.referral_id = r.referral_id

      WHERE r.referral_id = ?
    `).get(referralId);
  } catch {
    return blocked("M17_PRE_SUBMIT_DATABASE_UNAVAILABLE");
  }

  if (!row) {
    return blocked("M17_PRE_SUBMIT_REGISTRY_MISSING");
  }

  if (
    row.ownership_exists !== 0 ||
    row.journal_exists !== 0 ||
    row.fabric_transaction_id !== null
  ) {
    return blocked("M17_PRE_SUBMIT_EXISTING_ATTEMPT");
  }

  if (
    row.referral_id !== referralId ||
    row.status !== "pending_ledger" ||
    !HASH.test(row.registry_hash ?? "") ||
    row.admission_hash !== row.registry_hash ||
    row.context_hash !== row.registry_hash ||
    !ID.test(row.patient_id ?? "") ||
    typeof row.submitted_timestamp !== "string" ||
    !Number.isFinite(Date.parse(row.submitted_timestamp)) ||
    new Date(row.submitted_timestamp).toISOString() !==
      row.submitted_timestamp
  ) {
    return blocked("M17_PRE_SUBMIT_DURABLE_MISMATCH");
  }

  const objectKey = `referrals/${referralId}.json`;

  let document;

  try {
    const stored = await loadStoredDocument(objectKey);

    // Only accept serialized objects from a trusted adapter.
    // Caller-supplied parsed objects are not storage evidence.
    if (!Buffer.isBuffer(stored)) {
      return blocked("M17_PRE_SUBMIT_STORAGE_FORMAT_INVALID");
    }

    if (
      stored.length === 0 ||
      stored.length > MAX_BYTES
    ) {
      return blocked("M17_PRE_SUBMIT_STORAGE_SIZE_INVALID");
    }

    document = JSON.parse(stored.toString("utf8"));
  } catch {
    return blocked("M17_PRE_SUBMIT_STORAGE_UNAVAILABLE");
  }

  if (
    !document ||
    typeof document !== "object" ||
    Array.isArray(document) ||
    document.referralId !== referralId ||
    document.storedAt !== row.submitted_timestamp
  ) {
    return blocked("M17_PRE_SUBMIT_STORAGE_MISMATCH");
  }

  try {
    const verified = verifyReferralDocumentHash(
      document.payload,
      row.registry_hash
    );

    if (verified?.verified !== true) {
      return blocked("M17_PRE_SUBMIT_HASH_UNVERIFIED");
    }
  } catch {
    return blocked("M17_PRE_SUBMIT_HASH_MISMATCH");
  }

  // Storage I/O is asynchronous. Another process may have
  // claimed ownership or changed registry state meanwhile.
  // Recheck durable state before reporting readiness.
  let latest;

  try {
    latest = db.prepare(`
      SELECT
        r.referral_id,
        r.document_hash AS registry_hash,
        r.status,
        r.fabric_transaction_id,
        a.document_hash AS admission_hash,
        c.document_hash AS context_hash,
        c.patient_id,
        c.submitted_timestamp,
        EXISTS (
          SELECT 1
          FROM fabric_submission_ownership_txid_candidate_v3 o
          WHERE o.referral_id = r.referral_id
        ) AS ownership_exists,
        EXISTS (
          SELECT 1
          FROM fabric_submission_journal_v3 j
          WHERE j.referral_id = r.referral_id
        ) AS journal_exists
      FROM referral_registry r
      LEFT JOIN fabric_submission_admission_candidate_v3 a
        ON a.referral_id = r.referral_id
      LEFT JOIN fabric_submission_context_m17 c
        ON c.referral_id = r.referral_id
      WHERE r.referral_id = ?
    `).get(referralId);
  } catch {
    return blocked("M17_PRE_SUBMIT_DURABLE_RECHECK_FAILED");
  }

  if (
    !latest ||
    latest.referral_id !== row.referral_id ||
    latest.status !== "pending_ledger" ||
    latest.registry_hash !== row.registry_hash ||
    latest.admission_hash !== row.admission_hash ||
    latest.context_hash !== row.context_hash ||
    latest.patient_id !== row.patient_id ||
    latest.submitted_timestamp !== row.submitted_timestamp ||
    latest.fabric_transaction_id !== null ||
    latest.ownership_exists !== 0 ||
    latest.journal_exists !== 0
  ) {
    return blocked("M17_PRE_SUBMIT_DURABLE_STATE_CHANGED");
  }

  // Readiness remains a snapshot, never a reservation.
  // A later executor must atomically recheck invariants.
  return Object.freeze({
    status: "requires_independent_authorization",
    reason: "M17_PRE_SUBMIT_EVIDENCE_CONSISTENT",
    referralId,
    documentHash: row.registry_hash,
    objectKey,
    allowFabricSubmit: false,
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}
