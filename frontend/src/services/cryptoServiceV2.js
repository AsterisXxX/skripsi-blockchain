import {
  canonicalEnvelopeV2,
  calculateEnvelopeV2Hash,
  validateEnvelopeV2Point,
} from "./envelopeIntegrity.js";

import {
  encodeEnvelopeAADV2,
} from "./envelopeAAD.js";

const subtle = crypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ALGORITHM =
  "AES-256-GCM + ECDH-P256 + HKDF-SHA256";

const HASH = /^[a-f0-9]{64}$/;

function toBase64(value) {
  const bytes = new Uint8Array(value);
  let binary = "";

  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(
      ...bytes.subarray(i, i + 8192)
    );
  }

  return btoa(binary);
}

function fromBase64(value) {
  return Uint8Array.from(
    atob(value),
    char => char.charCodeAt(0)
  );
}

function toHex(value) {
  return Array.from(value)
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

function withoutDocumentHash(payload) {
  const envelope = { ...payload };
  delete envelope.documentHash;
  return envelope;
}

async function fingerprintPublicKeyJwk(jwk) {
  if (
    !jwk ||
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    typeof jwk.x !== "string" ||
    typeof jwk.y !== "string" ||
    jwk.d !== undefined
  ) {
    throw new Error("Invalid receiver public key");
  }

  const decode = value => {
    const base64 = value
      .replace(/-/g, "+")
      .replace(/_/g, "/");

    const bytes = fromBase64(base64 + "=");

    if (bytes.length !== 32) {
      throw new Error("Invalid receiver coordinate");
    }

    return bytes;
  };

  const point = new Uint8Array(65);
  point[0] = 0x04;
  point.set(decode(jwk.x), 1);
  point.set(decode(jwk.y), 33);

  return toHex(
    new Uint8Array(
      await subtle.digest("SHA-256", point)
    )
  );
}

async function deriveWrappingKey(privateKey, publicKey, salt) {
  const secret = await subtle.deriveBits(
    { name: "ECDH", public: publicKey },
    privateKey,
    256
  );

  const material = await subtle.importKey(
    "raw",
    secret,
    "HKDF",
    false,
    ["deriveKey"]
  );

  return subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: encoder.encode("NexusMed-AES-KeyWrap-v2"),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

function aad(purpose, receiverKey) {
  return encodeEnvelopeAADV2({
    purpose,
    receiverKey,
  });
}

function sameReceiverKey(a, b) {
  return Boolean(
    a && b &&
    a.institutionId === b.institutionId &&
    a.keyId === b.keyId &&
    a.version === b.version &&
    a.fingerprint === b.fingerprint
  );
}

/**
 * E2EE v2 sender.
 *
 * receiverKey must come from a verified institutional
 * registry response. The public-key fingerprint is
 * independently checked here.
 */
export async function encryptFHIRV2(
  fhirData,
  receiverPublicKey,
  receiverKey
) {
  // Validate AAD metadata before doing cryptographic work.
  const contentAAD = aad("content", receiverKey);
  const wrapAAD = aad("wrap", receiverKey);

  // Registry JWK is the source of key material when the
  // imported CryptoKey is intentionally non-extractable.
  // The JWK is fingerprint-checked before importing.
  let effectivePublicKey;

  if (receiverPublicKey?.type === "public") {
    if (
      receiverPublicKey.algorithm?.name !== "ECDH" ||
      receiverPublicKey.algorithm?.namedCurve !== "P-256"
    ) {
      throw new Error("Invalid receiver ECDH public key");
    }

    if (!receiverPublicKey.extractable) {
      throw new Error(
        "Non-extractable public CryptoKey requires registry JWK"
      );
    }

    const jwk = await subtle.exportKey("jwk", receiverPublicKey);

    const actualFingerprint =
      await fingerprintPublicKeyJwk(jwk);

    if (actualFingerprint !== receiverKey.fingerprint) {
      throw new Error("Receiver public key fingerprint mismatch");
    }

    effectivePublicKey = receiverPublicKey;
  } else {
    const jwk = receiverPublicKey;

    const actualFingerprint =
      await fingerprintPublicKeyJwk(jwk);

    if (actualFingerprint !== receiverKey.fingerprint) {
      throw new Error("Receiver public key fingerprint mismatch");
    }

    effectivePublicKey = await subtle.importKey(
      "jwk",
      {
        kty: "EC",
        crv: "P-256",
        x: jwk.x,
        y: jwk.y,
      },
      { name: "ECDH", namedCurve: "P-256" },
      false,
      []
    );
  }

  const aesKey = await subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"]
  );

  const iv = crypto.getRandomValues(new Uint8Array(12));

  const ciphertext = await subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: contentAAD,
      tagLength: 128,
    },
    aesKey,
    encoder.encode(JSON.stringify(fhirData))
  );

  const ephemeralKeys = await subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const wrapIv = crypto.getRandomValues(new Uint8Array(12));

  const wrappingKey = await deriveWrappingKey(
    ephemeralKeys.privateKey,
    effectivePublicKey,
    salt
  );

  const rawAesKey = await subtle.exportKey("raw", aesKey);

  const wrappedKey = await subtle.encrypt(
    {
      name: "AES-GCM",
      iv: wrapIv,
      additionalData: wrapAAD,
      tagLength: 128,
    },
    wrappingKey,
    rawAesKey
  );

  const ephemeralPublicKey = await subtle.exportKey(
    "jwk",
    ephemeralKeys.publicKey
  );

  const envelope = {
    version: 2,
    algorithm: ALGORITHM,
    receiverKey: {
      institutionId: receiverKey.institutionId,
      keyId: receiverKey.keyId,
      version: receiverKey.version,
      fingerprint: receiverKey.fingerprint,
    },
    ciphertext: toBase64(ciphertext),
    iv: toBase64(iv),
    wrappedKey: toBase64(wrappedKey),
    wrapIv: toBase64(wrapIv),
    salt: toBase64(salt),
    ephemeralPublicKey,
  };

  await validateEnvelopeV2Point(envelope);

  const documentHash =
    await calculateEnvelopeV2Hash(envelope);

  return { ...envelope, documentHash };
}

/**
 * E2EE v2 receiver.
 *
 * expectedHash must come from independently verified
 * SQLite/Fabric evidence, not solely the envelope.
 *
 * expectedReceiverKey must be an independently trusted
 * identity for the receiver's private key.
 */
export async function decryptFHIRV2(
  payload,
  receiverPrivateKey,
  expectedHash,
  expectedReceiverKey
) {
  if (
    !HASH.test(expectedHash ?? "") ||
    !HASH.test(payload?.documentHash ?? "")
  ) {
    throw new Error("Invalid trusted document hash");
  }

  const envelope = withoutDocumentHash(payload);

  // Strict format validation before accessing crypto fields.
  canonicalEnvelopeV2(envelope);

  const actualHash =
    await calculateEnvelopeV2Hash(envelope);

  if (
    actualHash !== expectedHash ||
    actualHash !== payload.documentHash
  ) {
    throw new Error("Envelope v2 integrity mismatch");
  }

  if (
    !sameReceiverKey(
      payload.receiverKey,
      expectedReceiverKey
    )
  ) {
    throw new Error("Receiver key identity mismatch");
  }

  if (
    receiverPrivateKey?.type !== "private" ||
    receiverPrivateKey.algorithm?.name !== "ECDH" ||
    receiverPrivateKey.algorithm?.namedCurve !== "P-256"
  ) {
    throw new Error("Invalid receiver ECDH private key");
  }

  await validateEnvelopeV2Point(envelope);

  const ephemeralPublicKey = await subtle.importKey(
    "jwk",
    envelope.ephemeralPublicKey,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );

  const wrappingKey = await deriveWrappingKey(
    receiverPrivateKey,
    ephemeralPublicKey,
    fromBase64(payload.salt)
  );

  const rawAesKey = await subtle.decrypt(
    {
      name: "AES-GCM",
      iv: fromBase64(payload.wrapIv),
      additionalData: aad("wrap", payload.receiverKey),
      tagLength: 128,
    },
    wrappingKey,
    fromBase64(payload.wrappedKey)
  );

  const aesKey = await subtle.importKey(
    "raw",
    rawAesKey,
    "AES-GCM",
    false,
    ["decrypt"]
  );

  const plaintext = await subtle.decrypt(
    {
      name: "AES-GCM",
      iv: fromBase64(payload.iv),
      additionalData: aad("content", payload.receiverKey),
      tagLength: 128,
    },
    aesKey,
    fromBase64(payload.ciphertext)
  );

  return JSON.parse(decoder.decode(plaintext));
}
