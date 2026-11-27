/**
 * NexusMed Envelope v2 AES-GCM AAD.
 *
 * Contract:
 * UTF-8(
 *   "NexusMed-AAD-v2\n" +
 *   JSON.stringify(canonicalContext)
 * )
 *
 * No browser storage or network access.
 */

const ALGORITHM =
  "AES-256-GCM + ECDH-P256 + HKDF-SHA256";

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HASH = /^[a-f0-9]{64}$/;

function exactKeys(value, expected) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new Error("Invalid AAD context");
  }

  const keys = Object.keys(value);

  if (
    keys.length !== expected.length ||
    keys.some(key => !expected.includes(key))
  ) {
    throw new Error("Unexpected AAD context fields");
  }
}

export function canonicalEnvelopeAADV2({
  purpose,
  receiverKey,
} = {}) {
  if (purpose !== "content" && purpose !== "wrap") {
    throw new Error("Invalid AAD purpose");
  }

  exactKeys(receiverKey, [
    "institutionId",
    "keyId",
    "version",
    "fingerprint",
  ]);

  if (
    !ID.test(receiverKey.institutionId) ||
    !ID.test(receiverKey.keyId) ||
    !Number.isSafeInteger(receiverKey.version) ||
    receiverKey.version < 1 ||
    !HASH.test(receiverKey.fingerprint)
  ) {
    throw new Error("Invalid AAD receiver identity");
  }

  const context = {
    version: 2,
    algorithm: ALGORITHM,
    purpose,
    receiverKey: {
      institutionId: receiverKey.institutionId,
      keyId: receiverKey.keyId,
      version: receiverKey.version,
      fingerprint: receiverKey.fingerprint,
    },
  };

  return "NexusMed-AAD-v2\n" +
    JSON.stringify(context);
}

export function encodeEnvelopeAADV2(input) {
  return new TextEncoder().encode(
    canonicalEnvelopeAADV2(input)
  );
}
