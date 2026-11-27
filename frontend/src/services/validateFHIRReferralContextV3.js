/**
 * NexusMed M15 - candidate FHIR/context consistency check.
 *
 * Pure validation only. Not connected to encryption.
 * No network, IndexedDB, logs, or persistence.
 *
 * This checks referralId and patientId against FHIR R4.
 * Department and institution authorization remain
 * responsibilities of trusted application metadata.
 */

import {
  canonicalReferralContextV3,
} from "./referralContextV3.js";

const PATIENT_SYSTEM =
  "https://example.org/nexusmed/patient-id";

const REFERRAL_SYSTEM =
  "https://example.org/nexusmed/referral-id";

function singleResource(bundle, resourceType) {
  const matches = bundle.entry
    .filter(item =>
      item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      item.resource?.resourceType === resourceType
    )
    .map(item => item.resource);

  if (matches.length !== 1) {
    throw new Error("FHIR_CONTEXT_RESOURCE_AMBIGUOUS");
  }

  return matches[0];
}

function singleIdentifier(resource, system) {
  if (!Array.isArray(resource.identifier)) {
    throw new Error("FHIR_CONTEXT_IDENTIFIER_MISSING");
  }

  const matches = resource.identifier.filter(
    value => value?.system === system
  );

  if (matches.length !== 1) {
    throw new Error("FHIR_CONTEXT_IDENTIFIER_AMBIGUOUS");
  }

  const identifier = matches[0]?.value;

  if (
    typeof identifier !== "string" ||
    !/^[A-Za-z0-9_-]{1,80}$/.test(identifier)
  ) {
    throw new Error("FHIR_CONTEXT_IDENTIFIER_INVALID");
  }

  return identifier;
}

export function validateFHIRReferralContextV3(
  bundle,
  context
) {
  // Reject malformed or noncanonical context first.
  canonicalReferralContextV3(context);

  if (
    !bundle ||
    typeof bundle !== "object" ||
    Array.isArray(bundle) ||
    bundle.resourceType !== "Bundle" ||
    bundle.type !== "collection" ||
    !Array.isArray(bundle.entry)
  ) {
    throw new Error("FHIR_CONTEXT_BUNDLE_INVALID");
  }

  const patient = singleResource(bundle, "Patient");
  const request = singleResource(bundle, "ServiceRequest");

  const patientId = singleIdentifier(
    patient,
    PATIENT_SYSTEM
  );

  const referralId = singleIdentifier(
    request,
    REFERRAL_SYSTEM
  );

  if (
    patientId !== context.patientId ||
    referralId !== context.referralId
  ) {
    // Never include patient identifiers in error messages.
    throw new Error("FHIR_REFERRAL_CONTEXT_MISMATCH");
  }

  return true;
}
