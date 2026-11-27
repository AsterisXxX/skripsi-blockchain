/**
 * NexusMed M15 - candidate Envelope v3 AAD contract.
 *
 * PURE FUNCTION ONLY.
 *
 * Not connected to encryption, decryption, POST or GET.
 * Does not persist or transmit context.
 *
 * Sensitive patientId appears in AAD bytes.
 * Never log AAD or expose it in the envelope.
 *
 * Decryption will eventually require an independently
 * authenticated referral context from the backend.
 */

import {
  canonicalReferralContextV3,
} from "./referralContextV3.js";

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HASH = /^[a-f0-9]{64}$/;

const ALGORITHM =
  "AES-256-GCM + ECDH-P256 + HKDF-SHA256";

function canonicalReceiverKey(input) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input)
  ) {
    throw new Error("INVALID_V3_RECEIVER_KEY");
  }

  const expected = [
    "institutionId",
    "keyId",
    "version",
    "fingerprint",
  ];

  const actual = Object.keys(input);

  if (
    actual.length !== expected.length ||
    actual.some(key => !expected.includes(key))
  ) {
    throw new Error("INVALID_V3_RECEIVER_KEY_FIELDS");
  }

  if (
    typeof input.institutionId !== "string" ||
    !ID.test(input.institutionId) ||
    typeof input.keyId !== "string" ||
    !ID.test(input.keyId) ||
    !Number.isSafeInteger(input.version) ||
    input.version < 1 ||
    typeof input.fingerprint !== "string" ||
    !HASH.test(input.fingerprint)
  ) {
    throw new Error("INVALID_V3_RECEIVER_KEY_IDENTITY");
  }

  return {
    institutionId: input.institutionId,
    keyId: input.keyId,
    version: input.version,
    fingerprint: input.fingerprint,
  };
}

export function canonicalEnvelopeAADV3({
  purpose,
  context,
  receiverKey,
} = {}) {
  if (purpose !== "content" && purpose !== "wrap") {
    throw new Error("INVALID_V3_AAD_PURPOSE");
  }

  const canonicalContext =
    canonicalReferralContextV3(context);

  const canonicalKey = canonicalReceiverKey(receiverKey);

  if (
    canonicalKey.institutionId !==
    context.receiverInstitutionId
  ) {
    throw new Error("V3_AAD_RECEIVER_CONTEXT_MISMATCH");
  }

  return (
    "NexusMed-AAD-v3\n" +
    JSON.stringify({
      version: 3,
      algorithm: ALGORITHM,
      purpose,
      receiverKey: canonicalKey,
      referralContext: canonicalContext,
    })
  );
}

export function encodeEnvelopeAADV3(input) {
  return new TextEncoder().encode(
    canonicalEnvelopeAADV3(input)
  );
}
