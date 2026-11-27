import assert from "node:assert/strict";
import { test } from "node:test";

import {
  resolveReferralWriteMode,
  assertNewReferralVersion,
  assertReadableReferralVersion,
} from "../src/services/referralEnvelopePolicy.js";

const v1 = { version: 1 };
const v2 = { version: 2 };

test("default mode is legacy", () => {
  assert.equal(
    resolveReferralWriteMode({}),
    "legacy"
  );
});

test("legacy mode accepts new v1", () => {
  const result = assertNewReferralVersion(v1, {});

  assert.deepEqual(result, {
    mode: "legacy",
    version: 1,
  });
});

test("legacy mode rejects new v2", () => {
  assert.throws(
    () => assertNewReferralVersion(v2, {}),
    /REFERRAL_V2_NOT_ENABLED/
  );
});

test("v2_only accepts new v2", () => {
  const result = assertNewReferralVersion(v2, {
    NEXUSMED_REFERRAL_WRITE_MODE: "v2_only",
  });

  assert.equal(result.version, 2);
});

test("v2_only rejects v1 downgrade", () => {
  assert.throws(
    () => assertNewReferralVersion(v1, {
      NEXUSMED_REFERRAL_WRITE_MODE: "v2_only",
    }),
    /LEGACY_REFERRAL_WRITE_DISABLED/
  );
});

test("unknown configuration fails closed", () => {
  assert.throws(
    () => resolveReferralWriteMode({
      NEXUSMED_REFERRAL_WRITE_MODE: "mixed",
    }),
    /INVALID_REFERRAL_WRITE_MODE/
  );
});

test("unknown envelope version is rejected", () => {
  assert.throws(
    () => assertNewReferralVersion(
      { version: 3 },
      { NEXUSMED_REFERRAL_WRITE_MODE: "v2_only" }
    ),
    /UNSUPPORTED_REFERRAL_ENVELOPE_VERSION/
  );
});

test("missing envelope is rejected", () => {
  assert.throws(
    () => assertNewReferralVersion(null, {}),
    /UNSUPPORTED_REFERRAL_ENVELOPE_VERSION/
  );
});

test("historical v1 remains readable in v2 policy", () => {
  assert.deepEqual(
    assertReadableReferralVersion(v1),
    { version: 1, readable: true }
  );
});

test("historical v2 is readable", () => {
  assert.deepEqual(
    assertReadableReferralVersion(v2),
    { version: 2, readable: true }
  );
});

test("historical read rejects unsupported version", () => {
  assert.throws(
    () => assertReadableReferralVersion({ version: 99 }),
    /UNSUPPORTED_REFERRAL_ENVELOPE_VERSION/
  );
});
