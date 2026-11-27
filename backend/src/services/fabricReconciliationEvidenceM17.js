import {
  inspectRegistryCommitReadinessM17,
} from "./fabricRegistryFinalityGuardM17.js";

import {
  verifyReferralDocumentHash,
} from "./versionedReferralIntegrity.js";

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HASH = /^[a-f0-9]{64}$/;

function pending(reason) {
  return Object.freeze({
    status: "pending_evidence",
    reason,
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}

/**
 * Internal evidence inspection only.
 *
 * Adapters must be constructed by trusted server code:
 *  - loadStoredDocument: fetch MinIO object
 *  - replayFinality: invoke actual M17 full-block replay
 *  - readLedger: GetReferral on the SAME Fabric Network
 *
 * This function does not commit or submit.
 */
export async function inspectReconciliationEvidenceM17({
  db,
  referralId,
  loadStoredDocument,
  replayFinality,
  readLedger,
} = {}) {
  if (
    !ID.test(referralId ?? "") ||
    !db ||
    typeof db.prepare !== "function" ||
    typeof loadStoredDocument !== "function" ||
    typeof replayFinality !== "function" ||
    typeof readLedger !== "function"
  ) {
    return pending("INVALID_RECONCILIATION_INPUT");
  }

  let readiness;

  try {
    readiness = inspectRegistryCommitReadinessM17(
      db, referralId
    );
  } catch {
    return pending("REGISTRY_READ_FAILED");
  }

  if (!readiness.ready) {
    return pending(readiness.reason);
  }

  const {
    documentHash,
    transactionId,
  } = readiness;

  if (
    !HASH.test(documentHash) ||
    !HASH.test(transactionId)
  ) {
    return pending("INVALID_DURABLE_EVIDENCE");
  }

  let context;

  try {
    context = db.prepare(`
      SELECT
        c.document_hash,
        c.patient_id,
        c.submitted_timestamp
      FROM fabric_submission_context_m17 c
      WHERE c.referral_id = ?
    `).get(referralId);
  } catch {
    return pending("SUBMISSION_CONTEXT_UNAVAILABLE");
  }

  if (
    !context ||
    context.document_hash !== documentHash ||
    !ID.test(context.patient_id ?? "") ||
    typeof context.submitted_timestamp !== "string" ||
    !context.submitted_timestamp
  ) {
    return pending("SUBMISSION_CONTEXT_MISMATCH");
  }

  const expected = Object.freeze({
    referralId,
    patientId: context.patient_id,
    receiverId: "Org2MSP",
    documentHash,
    timestamp: context.submitted_timestamp,
    transactionId,
  });

  let document;

  try {
    const stored = await loadStoredDocument(referralId);

    if (Buffer.isBuffer(stored)) {
      document = JSON.parse(stored.toString("utf8"));
    } else if (typeof stored === "string") {
      document = JSON.parse(stored);
    } else {
      document = stored;
    }
  } catch {
    return pending("STORAGE_READ_UNCONFIRMED");
  }

  if (
    !document ||
    typeof document !== "object" ||
    Array.isArray(document) ||
    document.referralId !== referralId ||
    document.storedAt !== expected.timestamp
  ) {
    return pending("STORED_DOCUMENT_MISMATCH");
  }

  try {
    const integrity = verifyReferralDocumentHash(
      document.payload,
      documentHash
    );

    if (integrity?.verified !== true) {
      return pending("DOCUMENT_INTEGRITY_UNCONFIRMED");
    }
  } catch {
    return pending("DOCUMENT_INTEGRITY_MISMATCH");
  }

  let finality;

  try {
    finality = await replayFinality(expected);
  } catch {
    return pending("FABRIC_REPLAY_UNAVAILABLE");
  }

  // The adapter must use the real M17 C4 verifier.
  // A success-shaped object alone is NOT independent
  // proof; do not expose this function to client input.
  if (finality?.status !== "verified") {
    return pending("FABRIC_FINALITY_NOT_VERIFIED");
  }

  let ledger;

  try {
    ledger = await readLedger(referralId);

    if (Buffer.isBuffer(ledger)) {
      ledger = JSON.parse(ledger.toString("utf8"));
    } else if (typeof ledger === "string") {
      ledger = JSON.parse(ledger);
    }
  } catch {
    return pending("LEDGER_READ_UNAVAILABLE");
  }

  if (
    !ledger ||
    ledger.referralId !== referralId ||
    ledger.patientId !== expected.patientId ||
    ledger.senderHospitalId !== "Org1MSP" ||
    ledger.receiverHospitalId !== "Org2MSP" ||
    ledger.recordHash !== documentHash ||
    ledger.timestamp !== expected.timestamp ||
    ledger.status !== "Aktif"
  ) {
    return pending("LEDGER_EVIDENCE_MISMATCH");
  }

  // Recheck durable ownership after asynchronous I/O.
  let latest;

  try {
    latest = inspectRegistryCommitReadinessM17(
      db, referralId
    );
  } catch {
    return pending("DURABLE_RECHECK_FAILED");
  }

  if (
    !latest.ready ||
    latest.documentHash !== documentHash ||
    latest.transactionId !== transactionId ||
    latest.owner !== readiness.owner
  ) {
    return pending("DURABLE_STATE_CHANGED");
  }

  // This is evidence readiness, NOT authorization for a
  // database commit. Commit must recheck inside BEGIN IMMEDIATE.
  return Object.freeze({
    status: "evidence_verified",
    referralId,
    transactionId,
    documentHash,
    owner: readiness.owner,
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}
