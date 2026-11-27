/**
 * M15 candidate Org1 referral context preflight.
 *
 * Pure frontend consistency check ONLY.
 * Does not authenticate sessions or registry responses.
 * Backend must independently authorize sender, department,
 * receiver key and submitted referral metadata.
 *
 * Not connected to live Org1 submission.
 */

import {
  canonicalReferralContextV3,
} from "./referralContextV3.js";

import {
  canonicalEnvelopeAADV3,
} from "./envelopeAADV3.js";

import {
  validateFHIRReferralContextV3,
} from "./validateFHIRReferralContextV3.js";

const ID = /^[A-Za-z0-9_-]{1,80}$/;

export function prepareOrg1ReferralContextV3({
  user,
  fhir,
  referralId,
  patientId,
  targetDepartmentId,
  selectedDepartment,
  receiverKey,
} = {}) {
  if (
    user?.role !== "org1" ||
    user.institutionId !== "org1" ||
    !ID.test(user.userId ?? "")
  ) {
    throw new Error("INVALID_V3_SENDER_SESSION");
  }

  if (
    !selectedDepartment ||
    selectedDepartment.id !== targetDepartmentId ||
    !ID.test(targetDepartmentId ?? "")
  ) {
    throw new Error("INVALID_V3_SELECTED_DEPARTMENT");
  }

  if (
    receiverKey?.mode !== "registry" ||
    receiverKey.role !== "org1" ||
    receiverKey.institutionId !== "org2"
  ) {
    throw new Error("INVALID_V3_RECEIVER_REGISTRY");
  }

  const context = {
    referralId,
    patientId,
    senderInstitutionId: user.institutionId,
    receiverInstitutionId: receiverKey.institutionId,
    targetDepartmentId,
  };

  const canonical =
    canonicalReferralContextV3(context);

  validateFHIRReferralContextV3(fhir, context);

  const keyIdentity = {
    institutionId: receiverKey.institutionId,
    keyId: receiverKey.keyId,
    version: receiverKey.version,
    fingerprint: receiverKey.fingerprint,
  };

  // Check both AAD domains and receiver/context consistency.
  canonicalEnvelopeAADV3({
    purpose: "content",
    context,
    receiverKey: keyIdentity,
  });

  canonicalEnvelopeAADV3({
    purpose: "wrap",
    context,
    receiverKey: keyIdentity,
  });

  return {
    context,
    canonical,
    receiverKey: keyIdentity,
  };
}
