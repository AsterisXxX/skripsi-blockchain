/**
 * M17 Ubuntu isolated write admission candidate.
 *
 * Readiness evaluation only.
 * Never authorizes a Fabric submission.
 * No SDK, filesystem, database, network or migrations.
 */

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HASH = /^[a-f0-9]{64}$/;

export function evaluateUbuntuM17WriteAdmissionCandidate(
  input = {},
) {
  const {
    referralId,
    patientId,
    receiverId,
    documentHash,
    timestamp,
    syntheticConfirmed,
  } = input ?? {};

  const validTimestamp =
    typeof timestamp === "string" &&
    Number.isFinite(Date.parse(timestamp)) &&
    new Date(timestamp).toISOString() === timestamp;

  const valid =
    ID.test(referralId ?? "") &&
    ID.test(patientId ?? "") &&
    receiverId === "Org2MSP" &&
    HASH.test(documentHash ?? "") &&
    validTimestamp &&
    syntheticConfirmed === true;

  return Object.freeze({
    status: valid
      ? "requires_independent_verification"
      : "rejected",
    reason: valid
      ? "M17_WRITE_REQUIRES_AUTHORIZATION_AND_DURABLE_EVIDENCE"
      : "M17_WRITE_ADMISSION_INVALID",
    allowFabricSubmit: false,
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}
