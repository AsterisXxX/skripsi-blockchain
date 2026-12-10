/**
 * Legacy recovery orchestration.
 *
 * No HTTP endpoint.
 * No Fabric submission or automatic retry.
 * The caller cannot supply ledger evidence.
 */

import {
  discoverVerifiedLegacyTx,
} from "./legacyFabricTxDiscovery.js";

import {
  finalizeVerifiedLegacyReferral,
} from "./legacyAtomicRecovery.js";

const VALID_ID = /^[A-Za-z0-9_-]{1,80}$/;
const VALID_TXID = /^[a-fA-F0-9]{64}$/;

export async function recoverPendingLegacyReferral(
  db,
  referralId,
) {
  if (
    typeof referralId !== "string" ||
    !VALID_ID.test(referralId)
  ) {
    return { status: "invalid_id" };
  }

  const record = db.prepare(`
    SELECT status, document_hash, fabric_transaction_id
    FROM referral_registry
    WHERE referral_id = ?
  `).get(referralId);

  if (!record) {
    return { status: "not_found" };
  }

  if (
    record.status !== "pending_ledger" ||
    record.fabric_transaction_id !== null
  ) {
    return {
      status: "not_pending",
      registryStatus: record.status,
    };
  }

  let discovered;

  try {
    discovered = await discoverVerifiedLegacyTx({
      referralId,
      documentHash: record.document_hash,
    });
  } catch {
    return {
      status: "manual_review",
      reason: "LEDGER_EVIDENCE_UNCONFIRMED",
      allowResubmit: false,
    };
  }

  if (
    discovered.referralId !== referralId ||
    discovered.documentHash !== record.document_hash ||
    discovered.channel !== "referralchannel" ||
    discovered.chaincode !== "rujukan" ||
    discovered.functionName !== "CreateReferral" ||
    discovered.validationCode !== 0 ||
    discovered.matchCount !== 1 ||
    !VALID_TXID.test(discovered.transactionId ?? "") ||
    !Number.isSafeInteger(discovered.blockNumber) ||
    !Number.isSafeInteger(discovered.scannedBlocks) ||
    discovered.blockNumber < 0 ||
    discovered.blockNumber >= discovered.scannedBlocks
  ) {
    return {
      status: "manual_review",
      reason: "LEDGER_EVIDENCE_INVALID",
      allowResubmit: false,
    };
  }

  return finalizeVerifiedLegacyReferral(db, {
    referralId,
    documentHash: record.document_hash,
    evidence: {
      verified: true,
      referralId,
      documentHash: record.document_hash,
      transactionId: discovered.transactionId,
      channel: discovered.channel,
      chaincode: discovered.chaincode,
      functionName: discovered.functionName,
      validationCode: discovered.validationCode,
      matchCount: discovered.matchCount,
    },
  });
}
