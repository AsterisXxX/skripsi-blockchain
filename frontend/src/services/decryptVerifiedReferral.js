import { requireReceiverIdentity } from "./keyIdentity.js";
import { decryptFHIR } from "./cryptoService.js";
import { decryptFHIRV2 } from "./cryptoServiceV2.js";
import {
  resolveHistoricalReferralKey,
} from "./historicalReferralKeyResolver.js";

const HASH = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * Decrypt a referral returned by an authenticated,
 * authorized GET /referrals/:id/verified request.
 *
 * The caller must obtain `verified` from the backend.
 * Local checks do not authenticate the network response.
 *
 * v1 uses the supplied legacy private key.
 * v2 resolves the exact historical institutional key.
 */
export async function decryptVerifiedReferral(
  user,
  verified,
  { legacyPrivateKey = null } = {}
) {
  requireReceiverIdentity(user);

  if (
    verified?.status !== "integrity_verified" ||
    verified.verified !== true ||
    !ID.test(verified.referralId ?? "") ||
    !HASH.test(verified.ledgerHash ?? "") ||
    verified.calculatedHash !== verified.ledgerHash ||
    !verified.payload ||
    typeof verified.payload !== "object" ||
    Array.isArray(verified.payload) ||
    verified.payload.documentHash !== verified.ledgerHash
  ) {
    throw new Error("Verified referral evidence invalid");
  }

  const { payload } = verified;

  if (payload.version === 1) {
    if (
      legacyPrivateKey?.type !== "private" ||
      legacyPrivateKey.algorithm?.name !== "ECDH" ||
      legacyPrivateKey.algorithm?.namedCurve !== "P-256"
    ) {
      throw new Error("Legacy receiver private key unavailable");
    }

    return decryptFHIR(
      payload,
      legacyPrivateKey,
      verified.ledgerHash
    );
  }

  if (payload.version === 2) {
    const historical = await resolveHistoricalReferralKey(
      user,
      verified
    );

    return decryptFHIRV2(
      payload,
      historical.privateKey,
      historical.documentHash,
      historical.receiverKey
    );
  }

  throw new Error("Unsupported referral envelope version");
}
