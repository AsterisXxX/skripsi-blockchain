/**
 * Atomic registry finalization.
 *
 * Accept evidence ONLY from a trusted Fabric
 * validation/discovery component.
 *
 * This function never submits a Fabric transaction.
 */

const VALID_ID = /^[A-Za-z0-9_-]{1,80}$/;
const VALID_HASH = /^[a-f0-9]{64}$/;
const VALID_TXID = /^[a-fA-F0-9]{64}$/;

export function finalizeVerifiedLegacyReferral(
  db,
  { referralId, documentHash, evidence }
) {
  if (
    !VALID_ID.test(referralId ?? "") ||
    !VALID_HASH.test(documentHash ?? "") ||
    evidence?.verified !== true ||
    evidence.referralId !== referralId ||
    evidence.documentHash !== documentHash ||
    evidence.channel !== "referralchannel" ||
    evidence.chaincode !== "rujukan" ||
    evidence.functionName !== "CreateReferral" ||
    evidence.validationCode !== 0 ||
    evidence.matchCount !== 1 ||
    !VALID_TXID.test(evidence.transactionId ?? "")
  ) {
    return {
      status: "rejected",
      reason: "TRUSTED_EVIDENCE_REQUIRED",
    };
  }

  const transactionId = evidence.transactionId;

  return db.transaction(() => {
    const record = db.prepare(`
      SELECT
        status,
        document_hash,
        fabric_transaction_id
      FROM referral_registry
      WHERE referral_id = ?
    `).get(referralId);

    if (!record) {
      return { status: "not_found" };
    }

    if (
      record.status !== "pending_ledger" ||
      record.fabric_transaction_id != null ||
      record.document_hash !== documentHash
    ) {
      return {
        status: "state_conflict",
        reason: "REGISTRY_STATE_CHANGED",
      };
    }

    const existingOwner = db.prepare(`
      SELECT referral_id
      FROM referral_registry
      WHERE fabric_transaction_id = ?
        AND referral_id <> ?
      LIMIT 1
    `).get(transactionId, referralId);

    if (existingOwner) {
      return {
        status: "state_conflict",
        reason: "TXID_ALREADY_ASSIGNED",
      };
    }

    const result = db.prepare(`
      UPDATE referral_registry
      SET status = 'committed',
          fabric_transaction_id = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE referral_id = ?
        AND status = 'pending_ledger'
        AND fabric_transaction_id IS NULL
        AND document_hash = ?
    `).run(transactionId, referralId, documentHash);

    if (result.changes !== 1) {
      throw new Error("ATOMIC_RECOVERY_CONFLICT");
    }

    return {
      status: "committed",
      referralId,
      transactionId,
    };
  })();
}
