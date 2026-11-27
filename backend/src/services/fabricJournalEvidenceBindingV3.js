/**
 * NexusMed M15 - candidate journal/commit evidence binding.
 *
 * Inputs must come from independently trusted sources:
 * - registry: authenticated SQLite database
 * - journal: authenticated SQLite database
 * - ledger: authenticated Fabric world-state query
 * - block: authenticated Fabric historical block query
 *
 * This module does not authenticate those sources.
 *
 * No database writes, Fabric calls, retry authorization,
 * registry commit authorization, or patient ID logging.
 */

import {
  verifyFabricCommitEvidenceV3,
} from "./fabricCommitEvidenceV3.js";

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HASH = /^[a-f0-9]{64}$/;

function fail(reason) {
  throw new Error(`FABRIC_JOURNAL_EVIDENCE_${reason}`);
}

function isObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

export function verifyFabricJournalEvidenceV3({
  registry,
  journal,
  ledger,
  block,
} = {}) {
  if (
    !isObject(registry) ||
    !isObject(journal) ||
    !isObject(ledger) ||
    !isObject(block)
  ) {
    fail("MISSING_TRUSTED_INPUT");
  }

  const referralId = registry.referral_id;
  const hash = registry.document_hash;

  if (
    typeof referralId !== "string" ||
    !ID.test(referralId) ||
    typeof hash !== "string" ||
    !HASH.test(hash) ||
    !["pending_ledger", "committed"].includes(
      registry.status
    )
  ) {
    fail("INVALID_REGISTRY");
  }

  if (
    registry.sender_institution_id !== "org1" ||
    registry.receiver_institution_id !== "org2" ||
    typeof registry.target_department_id !== "string" ||
    !ID.test(registry.target_department_id)
  ) {
    fail("INVALID_REGISTRY_CONTEXT");
  }

  if (
    journal.referral_id !== referralId ||
    journal.document_hash !== hash ||
    journal.status !== "prepared" ||
    typeof journal.transaction_id !== "string" ||
    !HASH.test(journal.transaction_id) ||
    typeof journal.submission_timestamp !== "string" ||
    !Number.isFinite(
      Date.parse(journal.submission_timestamp)
    )
  ) {
    fail("JOURNAL_MISMATCH");
  }

  if (
    ledger.referralId !== referralId ||
    typeof ledger.patientId !== "string" ||
    !ID.test(ledger.patientId) ||
    ledger.senderHospitalId !== "Org1MSP" ||
    ledger.receiverHospitalId !== "Org2MSP" ||
    ledger.recordHash !== hash ||
    ledger.timestamp !== journal.submission_timestamp ||
    ledger.status !== "Aktif"
  ) {
    fail("LEDGER_CONTEXT_MISMATCH");
  }

  if (
    registry.status === "committed" &&
    registry.fabric_transaction_id !==
      journal.transaction_id
  ) {
    fail("COMMITTED_TXID_MISMATCH");
  }

  const evidence = verifyFabricCommitEvidenceV3({
    block,
    expected: {
      transactionId: journal.transaction_id,
      referralId,
      patientId: ledger.patientId,
      senderHospitalId: "Org1MSP",
      receiverHospitalId: "Org2MSP",
      documentHash: hash,
      timestamp: journal.submission_timestamp,
    },
  });

  return Object.freeze({
    evidenceConsistent: evidence.verified === true,
    referralId,
    transactionId: journal.transaction_id,
    registryStatus: registry.status,
    validationCode: evidence.validationCode,
    allowRegistryCommit: false,
    allowFabricRetry: false,
  });
}
