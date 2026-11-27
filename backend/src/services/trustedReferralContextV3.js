/**
 * NexusMed M15 - candidate trusted referral context v3.
 *
 * Pure validator. No DB, Fabric, network, or crypto access.
 *
 * IMPORTANT:
 * - registry must be obtained from trusted backend SQLite.
 * - ledger must be obtained through authenticated Fabric gateway.
 * - expectedHash must already be independently verified against
 *   the actual stored envelope.
 * - does not authenticate ciphertext or decrypt patient data.
 * - not connected to POST/GET routes.
 */

import {
  canonicalReferralContextV3,
} from "./referralContextV3.js";

const HASH = /^[a-f0-9]{64}$/;

const MSP = Object.freeze({
  org1: "Org1MSP",
  org2: "Org2MSP",
});

export function validateTrustedReferralContextV3({
  context,
  registry,
  ledger,
  expectedHash,
} = {}) {
  // Validate the complete claimed context first.
  const canonical = canonicalReferralContextV3(context);

  if (
    !registry ||
    typeof registry !== "object" ||
    Array.isArray(registry)
  ) {
    throw new Error("TRUSTED_REFERRAL_REGISTRY_UNAVAILABLE");
  }

  if (
    !ledger ||
    typeof ledger !== "object" ||
    Array.isArray(ledger)
  ) {
    throw new Error("TRUSTED_REFERRAL_LEDGER_UNAVAILABLE");
  }

  if (
    typeof expectedHash !== "string" ||
    !HASH.test(expectedHash)
  ) {
    throw new Error("INVALID_TRUSTED_REFERRAL_HASH");
  }

  const senderMSP = MSP[context.senderInstitutionId];
  const receiverMSP = MSP[context.receiverInstitutionId];

  if (!senderMSP || !receiverMSP) {
    throw new Error("UNSUPPORTED_INSTITUTION_MSP_MAPPING");
  }

  if (
    registry.referral_id !== context.referralId ||
    registry.sender_institution_id !==
      context.senderInstitutionId ||
    registry.receiver_institution_id !==
      context.receiverInstitutionId ||
    registry.target_department_id !==
      context.targetDepartmentId
  ) {
    throw new Error("REFERRAL_SQLITE_CONTEXT_MISMATCH");
  }

  if (registry.status !== "committed") {
    throw new Error("REFERRAL_NOT_COMMITTED");
  }

  if (
    ledger.referralId !== context.referralId ||
    ledger.patientId !== context.patientId ||
    ledger.senderHospitalId !== senderMSP ||
    ledger.receiverHospitalId !== receiverMSP
  ) {
    throw new Error("REFERRAL_FABRIC_CONTEXT_MISMATCH");
  }

  if (
    registry.document_hash !== expectedHash ||
    ledger.recordHash !== expectedHash
  ) {
    throw new Error("REFERRAL_TRUSTED_HASH_MISMATCH");
  }

  return {
    canonical,
    context: {
      referralId: context.referralId,
      patientId: context.patientId,
      senderInstitutionId: context.senderInstitutionId,
      receiverInstitutionId: context.receiverInstitutionId,
      targetDepartmentId: context.targetDepartmentId,
    },
    documentHash: expectedHash,
  };
}
