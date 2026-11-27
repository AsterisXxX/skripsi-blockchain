const ID = /^[A-Za-z0-9_-]{1,80}$/;
const SYNTHETIC_PATIENT =
  /^SYNTHETIC[A-Za-z0-9_-]{1,71}$/;

/**
 * Only relevant when real-submit is enabled.
 * The general staging runtime gate is enforced
 * independently by referralRoutes.js.
 */
export function checkSingleReferralE2EGateM17(
  body,
  env = process.env
) {
  const allowId = env.NEXUSMED_M17_E2E_REFERRAL_ID;

  if (
    env.NEXUSMED_M17_E2E_ARMED !== "true" ||
    !ID.test(allowId ?? "") ||
    !ID.test(body?.referralId ?? "") ||
    body.referralId !== allowId ||
    !SYNTHETIC_PATIENT.test(body?.patientId ?? "")
  ) {
    return Object.freeze({
      allowed: false,
      reason: "M17_E2E_GATE_REJECTED",
    });
  }

  return Object.freeze({
    allowed: true,
    reason: "M17_E2E_GATE_ALLOWED",
  });
}
