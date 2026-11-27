/**
 * NexusMed M15 - offline candidate only.
 *
 * No Gateway connection or production route wiring.
 * Caller must supply an existing database and contract.
 *
 * This module never authorizes registry commit or retry.
 */

import {
  coordinateFabricSubmissionCandidateV3,
} from "./fabricSubmissionCoordinatorCandidateV3.js";

import {
  findFabricSubmissionV3,
} from "./fabricSubmissionJournalV3.js";

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HASH = /^[a-f0-9]{64}$/;

export async function submitPreparedReferralCandidateV3({
  db,
  contract,
  mode = "disabled",
  storageConfirmed = false,
  referralId,
  patientId,
  receiverId = "Org2MSP",
  documentHash,
  timestamp,
} = {}) {
  if (mode !== "prepare_only") {
    // This candidate must never silently fall back
    // to legacy submission.
    throw new Error("JOURNAL_CANDIDATE_NOT_ENABLED");
  }

  if (
    !db ||
    typeof db.prepare !== "function" ||
    !contract ||
    typeof contract.createTransaction !== "function" ||
    typeof referralId !== "string" ||
    !ID.test(referralId) ||
    typeof patientId !== "string" ||
    patientId.length === 0 ||
    receiverId !== "Org2MSP" ||
    !HASH.test(documentHash || "")
  ) {
    throw new Error("JOURNAL_CANDIDATE_INVALID_INPUT");
  }

  if (storageConfirmed !== true) {
    throw new Error("JOURNAL_CANDIDATE_STORAGE_UNCONFIRMED");
  }

  const registry = db.prepare(`
    SELECT referral_id, document_hash, status
    FROM referral_registry
    WHERE referral_id = ?
  `).get(referralId);

  if (
    !registry ||
    registry.status !== "pending_ledger" ||
    registry.document_hash !== documentHash
  ) {
    throw new Error("JOURNAL_CANDIDATE_REGISTRY_NOT_READY");
  }

  // A previous prepared attempt must never cause
  // the creation of a second SDK transaction.
  const existing = findFabricSubmissionV3(db, referralId);

  if (existing) {
    throw new Error("JOURNAL_CANDIDATE_EXISTING_ATTEMPT");
  }

  // Use the same atomic admission and TxID ownership
  // path as the unified submission coordinator.
  // The coordinator validates journal policy using
  // the actual SDK-generated TxID BEFORE durable claim.
  return coordinateFabricSubmissionCandidateV3({
    db,
    contract,
    owner: "journal",
    referralId,
    patientId,
    receiverId,
    documentHash,
    timestamp,
    storageConfirmed,
  });
}
