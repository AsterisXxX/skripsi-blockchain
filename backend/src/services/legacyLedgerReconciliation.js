/**
 * Read-only reconciliation for legacy hybrid referrals.
 *
 * Never submits Fabric transactions or mutates SQLite.
 * A matching ledger record is not sufficient to recover
 * an independently verified Fabric transaction ID.
 */

const validId = value =>
  typeof value === "string" &&
  /^[A-Za-z0-9_-]{1,80}$/.test(value);

const validHash = value =>
  typeof value === "string" &&
  /^[a-f0-9]{64}$/.test(value);

export async function inspectPendingLedger({
  db,
  referralId,
  readLedger,
}) {
  if (!validId(referralId)) {
    return { status: "invalid_id" };
  }

  const record = db.prepare(`
    SELECT
      referral_id,
      status,
      document_hash,
      fabric_transaction_id
    FROM referral_registry
    WHERE referral_id = ?
  `).get(referralId);

  if (!record) {
    return { status: "not_found" };
  }

  if (record.status !== "pending_ledger") {
    return {
      status: "not_pending",
      registryStatus: record.status,
    };
  }

  if (!validHash(record.document_hash)) {
    return {
      status: "manual_review",
      reason: "REGISTRY_HASH_INVALID",
    };
  }

  let ledger;

  try {
    ledger = await readLedger(referralId);
  } catch {
    // Includes missing-record, timeout, network failure,
    // and uncertain responses. Never authorize retry.
    return {
      status: "ledger_unconfirmed",
      allowResubmit: false,
      allowRegistryCommit: false,
    };
  }

  if (
    ledger?.referralId !== referralId ||
    ledger?.recordHash !== record.document_hash
  ) {
    return {
      status: "integrity_mismatch",
      allowResubmit: false,
      allowRegistryCommit: false,
    };
  }

  return {
    status: "ledger_record_verified",
    referralId,
    documentHash: record.document_hash,
    transactionIdRecovery: "not_verified",
    allowResubmit: false,
    allowRegistryCommit: false,
  };
}
