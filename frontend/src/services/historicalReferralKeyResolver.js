import { requireReceiverIdentity } from "./keyIdentity.js";
import { loadInstitutionKey } from "./institutionKeyStorage.js";
import {
  calculateEnvelopeV2Hash,
  validateEnvelopeV2Point,
} from "./envelopeIntegrity.js";

const HASH = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,80}$/;

function toHex(bytes) {
  return Array.from(bytes)
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

function decodeCoordinate(value) {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(value)
  ) {
    throw new Error("Invalid local public key coordinate");
  }

  const base64 = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const bytes = Uint8Array.from(
    atob(base64 + "="),
    char => char.charCodeAt(0)
  );

  if (bytes.length !== 32) {
    throw new Error("Invalid local public key coordinate");
  }

  return bytes;
}

async function fingerprintOfLocalPublicKey(publicKey) {
  if (
    publicKey?.type !== "public" ||
    publicKey.algorithm?.name !== "ECDH" ||
    publicKey.algorithm?.namedCurve !== "P-256"
  ) {
    throw new Error("Invalid local public key");
  }

  if (!publicKey.extractable) {
    throw new Error(
      "Historical local public key is not exportable"
    );
  }

  const jwk = await crypto.subtle.exportKey(
    "jwk",
    publicKey
  );

  if (
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    jwk.d !== undefined
  ) {
    throw new Error("Invalid local public key JWK");
  }

  const point = new Uint8Array(65);
  point[0] = 0x04;
  point.set(decodeCoordinate(jwk.x), 1);
  point.set(decodeCoordinate(jwk.y), 33);

  const digest = await crypto.subtle.digest(
    "SHA-256",
    point
  );

  return toHex(new Uint8Array(digest));
}

/**
 * Resolve an Org2 historical E2EE v2 key.
 *
 * "verified" MUST come from an authenticated, authorized
 * GET /referrals/:id/verified response.
 *
 * This function independently checks response consistency,
 * but cannot authenticate the response's network origin.
 *
 * No active registry lookup, key mutation, or private export.
 */
export async function resolveHistoricalReferralKey(
  user,
  verified
) {
  const identity = requireReceiverIdentity(user);

  if (
    verified?.status !== "integrity_verified" ||
    verified.verified !== true ||
    !ID.test(verified.referralId ?? "") ||
    !HASH.test(verified.ledgerHash ?? "") ||
    verified.calculatedHash !== verified.ledgerHash
  ) {
    throw new Error("Verified referral evidence invalid");
  }

  const payload = verified.payload;

  if (
    !payload ||
    payload.version !== 2 ||
    !HASH.test(payload.documentHash ?? "") ||
    payload.documentHash !== verified.ledgerHash
  ) {
    throw new Error("Historical v2 envelope integrity invalid");
  }

  const envelope = { ...payload };
  delete envelope.documentHash;

  const computedHash =
    await calculateEnvelopeV2Hash(envelope);

  if (computedHash !== verified.ledgerHash) {
    throw new Error("Historical v2 envelope hash mismatch");
  }

  await validateEnvelopeV2Point(envelope);

  const receiverKey = payload.receiverKey;

  if (receiverKey.institutionId !== identity.institutionId) {
    throw new Error("Historical receiver institution mismatch");
  }

  // All envelope and receiver checks occur before IndexedDB.
  const stored = await loadInstitutionKey(
    user,
    receiverKey.keyId
  );

  if (!stored) {
    throw new Error(
      "Historical institutional private key unavailable"
    );
  }

  const localFingerprint =
    await fingerprintOfLocalPublicKey(
      stored.keys.publicKey
    );

  if (localFingerprint !== receiverKey.fingerprint) {
    throw new Error(
      "Historical local key fingerprint mismatch"
    );
  }

  return {
    privateKey: stored.keys.privateKey,
    receiverKey: {
      institutionId: receiverKey.institutionId,
      keyId: receiverKey.keyId,
      version: receiverKey.version,
      fingerprint: receiverKey.fingerprint,
    },
    documentHash: computedHash,
  };
}
