/**
 * Temporary acceptance-only server-side submission allowlist.
 * Fail closed if the configured ID is missing or malformed.
 * This does NOT replace role/session, origin, schema, or write-gate checks.
 * Remove only after explicit separate production authorization.
 */
const REFERRAL_ID = /^[A-Za-z0-9_-]{1,80}$/;

export function isProductionAcceptanceReferralAllowed(
  requestedId, env = process.env
) {
  const allowedId = env.NEXUSMED_ACCEPTANCE_REFERRAL_ID;
  return (
    typeof requestedId === "string" &&
    typeof allowedId === "string" &&
    REFERRAL_ID.test(allowedId) &&
    requestedId === allowedId
  );
}


export function isReferralAdmissionAllowed(
  requestedId,
  env = process.env
) {
  const mode = env.NEXUSMED_REFERRAL_ADMISSION_MODE;

  if (mode === "acceptance") {
    return isProductionAcceptanceReferralAllowed(requestedId, env);
  }

  if (mode === "production") {
    return (
      env.NEXUSMED_LEGACY_REFERRAL_WRITE_ENABLED === "true" &&
      env.NEXUSMED_PRODUCTION_REFERRAL_SUBMISSION_ENABLED === "true" &&
      typeof requestedId === "string" &&
      REFERRAL_ID.test(requestedId)
    );
  }

  return false;
}
