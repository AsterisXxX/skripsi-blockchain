/**
 * Ubuntu M17 isolated strict durable claim candidate.
 *
 * Offline library only.
 * No Gateway, network, MinIO, HTTP, or production wiring.
 * Does not authorize Fabric submission or registry commit.
 */

import {
  claimAdmittedSubmissionCandidateV3,
} from "./fabricAdmissionCandidateV3.js";

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HASH = /^[a-f0-9]{64}$/;

export function claimUbuntuM17StrictCandidate(
  db,
  input = {},
) {
  const {
    referralId,
    documentHash,
    patientId,
    timestamp,
    transactionId,
    owner,
  } = input;

  if (
    typeof db?.prepare !== "function" ||
    typeof db?.transaction !== "function" ||
    !ID.test(referralId ?? "") ||
    !ID.test(patientId ?? "") ||
    !HASH.test(documentHash ?? "") ||
    !HASH.test(transactionId ?? "") ||
    !["legacy", "journal"].includes(owner) ||
    typeof timestamp !== "string" ||
    !Number.isFinite(Date.parse(timestamp)) ||
    new Date(timestamp).toISOString() !== timestamp
  ) {
    throw new Error("M17_STRICT_CLAIM_INVALID_INPUT");
  }

  return db.transaction(() => {
    let context;

    try {
      context = db.prepare(`
        SELECT
          c.document_hash,
          c.patient_id,
          c.submitted_timestamp,
          r.status,
          r.document_hash AS registry_hash,
          a.document_hash AS admission_hash
        FROM fabric_submission_context_m17 c
        JOIN referral_registry r
          ON r.referral_id = c.referral_id
        JOIN fabric_submission_admission_candidate_v3 a
          ON a.referral_id = c.referral_id
        WHERE c.referral_id = ?
      `).get(referralId);
    } catch {
      throw new Error("M17_STRICT_CONTEXT_UNAVAILABLE");
    }

    if (
      !context ||
      context.status !== "pending_ledger" ||
      context.document_hash !== documentHash ||
      context.registry_hash !== documentHash ||
      context.admission_hash !== documentHash ||
      context.patient_id !== patientId ||
      context.submitted_timestamp !== timestamp
    ) {
      throw new Error("M17_STRICT_CONTEXT_MISMATCH");
    }

    // Nested better-sqlite3 transactions use a savepoint.
    // The outer IMMEDIATE transaction covers context,
    // admission and durable ownership.
    const claim = claimAdmittedSubmissionCandidateV3(
      db,
      input,
    );

    if (
      claim?.status !== "claimed" ||
      claim.referralId !== referralId ||
      claim.transactionId !== transactionId ||
      claim.owner !== owner ||
      claim.allowFabricRetry !== false ||
      claim.allowRegistryCommit !== false
    ) {
      throw new Error("M17_STRICT_CLAIM_RESULT_INVALID");
    }

    return Object.freeze({
      ...claim,
      contextVerified: true,
      allowFabricRetry: false,
      allowRegistryCommit: false,
      allowFabricSubmit: false,
    });
  }).immediate();
}
