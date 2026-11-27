import {
  calculateReferralDocumentHash,
  verifyReferralDocumentHash,
} from "./versionedReferralIntegrity.js";

/**
 * Read-only reconciliation.
 *
 * Dependencies are injected for isolated testing.
 * No MinIO writes, Fabric submissions, or SQLite updates.
 */
export async function inspectReferralReconciliation({
  db,
  minioClient,
  bucket,
  getReferralFromFabric,
  referralId,
}) {
  if (
    typeof referralId !== "string" ||
    !/^[A-Za-z0-9_-]{1,80}$/.test(referralId)
  ) {
    return { status: "invalid_id" };
  }

  const registry = db.prepare(`
    SELECT
      referral_id,
      document_hash,
      status,
      receiver_institution_id,
      target_department_id,
      fabric_transaction_id
    FROM referral_registry
    WHERE referral_id = ?
  `).get(referralId);

  if (!registry) {
    return { status: "registry_missing", referralId };
  }

  const objectKey = `referrals/${referralId}.json`;

  let document;

  try {
    const stream = await minioClient.getObject(
      bucket,
      objectKey,
    );

    const chunks = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
    }

    document = Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    if (
      error.code === "NotFound" ||
      error.code === "NoSuchKey"
    ) {
      return {
        status: "storage_missing",
        referralId,
        registryStatus: registry.status,
      };
    }

    return {
      status: "storage_unavailable",
      referralId,
      registryStatus: registry.status,
    };
  }

  let calculatedHash;

  try {
    document = JSON.parse(document);

    if (
      document.referralId !== referralId ||
      typeof document.payload !== "object" ||
      document.payload === null
    ) {
      throw new Error("INVALID_DOCUMENT");
    }

    // Calculate according to the stored envelope version.
    calculatedHash = calculateReferralDocumentHash(
      document.payload,
    );
  } catch {
    return {
      status: "storage_invalid",
      referralId,
      registryStatus: registry.status,
    };
  }

  if (
    calculatedHash !== registry.document_hash ||
    document.payload.documentHash !== calculatedHash
  ) {
    return {
      status: "storage_hash_mismatch",
      referralId,
      registryStatus: registry.status,
    };
  }

  // Verify the complete envelope contract.
  // For v2 this also checks the ephemeral P-256 point.
  // Historical verification does not require an active key.
  try {
    verifyReferralDocumentHash(
      document.payload,
      registry.document_hash,
    );
  } catch {
    return {
      status: "storage_invalid",
      referralId,
      registryStatus: registry.status,
    };
  }

  let ledger;

  try {
    ledger = await getReferralFromFabric(referralId);
  } catch {
    return {
      status: "ledger_unavailable",
      referralId,
      registryStatus: registry.status,
      storageVerified: true,
    };
  }

  if (
    !ledger ||
    ledger.referralId !== referralId ||
    ledger.recordHash !== calculatedHash
  ) {
    return {
      status: "ledger_mismatch",
      referralId,
      registryStatus: registry.status,
      storageVerified: true,
    };
  }

  return {
    status: "ledger_consistent",
    referralId,
    registryStatus: registry.status,
    storageVerified: true,
    ledgerVerified: true,
    requiresCommitEvidence:
      registry.status !== "committed" ||
      !registry.fabric_transaction_id,
  };
}
