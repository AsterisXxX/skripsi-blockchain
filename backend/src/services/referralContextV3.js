/**
 * NexusMed Referral Context v3 — candidate contract.
 *
 * Pure canonicalization only.
 * Does not encrypt, hash, persist, or transmit metadata.
 * NOT connected to existing v1/v2 routes.
 *
 * Patient identifiers may be sensitive.
 * Inclusion in a future plaintext envelope is NOT approved.
 */

const ID = /^[A-Za-z0-9_-]{1,80}$/;

const FIELDS = Object.freeze([
  "referralId",
  "patientId",
  "senderInstitutionId",
  "receiverInstitutionId",
  "targetDepartmentId",
]);

export function canonicalReferralContextV3(input) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input)
  ) {
    throw new Error("INVALID_REFERRAL_CONTEXT");
  }

  const actual = Object.keys(input);

  if (
    actual.length !== FIELDS.length ||
    actual.some(field => !FIELDS.includes(field))
  ) {
    throw new Error("INVALID_REFERRAL_CONTEXT_FIELDS");
  }

  for (const field of FIELDS) {
    if (
      typeof input[field] !== "string" ||
      !ID.test(input[field])
    ) {
      throw new Error(
        `INVALID_REFERRAL_CONTEXT_${field}`
      );
    }
  }

  if (
    input.senderInstitutionId ===
    input.receiverInstitutionId
  ) {
    throw new Error("INTRA_INSTITUTION_REFERRAL");
  }

  const canonical = {
    referralId: input.referralId,
    patientId: input.patientId,
    senderInstitutionId: input.senderInstitutionId,
    receiverInstitutionId: input.receiverInstitutionId,
    targetDepartmentId: input.targetDepartmentId,
  };

  return (
    "NexusMed-ReferralContext-v3\n" +
    JSON.stringify(canonical)
  );
}
