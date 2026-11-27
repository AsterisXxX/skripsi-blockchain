/**
 * NexusMed M15 - candidate server-derived context v3.
 *
 * Pure function only.
 *
 * Inputs must originate from:
 * - authorized backend referral lookup (SQLite)
 * - authenticated Fabric gateway result
 * - independently calculated verified envelope hash
 *
 * Never accept patientId or department claims from the
 * requesting Org2 frontend.
 *
 * NOT connected to live routes or cryptographic operations.
 */

import {
  validateTrustedReferralContextV3,
} from "./trustedReferralContextV3.js";

const ID = /^[A-Za-z0-9_-]{1,80}$/;

export function deriveReferralContextV3({
  referralId,
  registry,
  ledger,
  verifiedEnvelopeHash,
} = {}) {
  if (!ID.test(referralId ?? "")) {
    throw new Error("INVALID_REQUESTED_REFERRAL_ID");
  }

  if (
    !registry ||
    typeof registry !== "object" ||
    Array.isArray(registry)
  ) {
    throw new Error("REFERRAL_REGISTRY_UNAVAILABLE");
  }

  if (
    !ledger ||
    typeof ledger !== "object" ||
    Array.isArray(ledger)
  ) {
    throw new Error("REFERRAL_LEDGER_UNAVAILABLE");
  }

  // Build context only from server-side sources.
  // The requested ID is independently checked by the
  // trusted validator against both records.
  const context = {
    referralId,
    patientId: ledger.patientId,
    senderInstitutionId: registry.sender_institution_id,
    receiverInstitutionId: registry.receiver_institution_id,
    targetDepartmentId: registry.target_department_id,
  };

  const result = validateTrustedReferralContextV3({
    context,
    registry,
    ledger,
    expectedHash: verifiedEnvelopeHash,
  });

  return {
    context: result.context,
    canonical: result.canonical,
    documentHash: result.documentHash,
  };
}
