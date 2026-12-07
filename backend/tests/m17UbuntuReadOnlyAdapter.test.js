import test from "node:test";
import assert from "node:assert/strict";

import {
  evaluateM17ReferralReadOnly,
  readUbuntuM17Referral,
} from "../src/services/m17UbuntuReadOnlyAdapter.js";

test("only fixed GetReferral evaluate is invoked", async () => {
  const calls = [];

  const contract = {
    async evaluateTransaction(...args) {
      calls.push(args);
      return Buffer.from(JSON.stringify({
        referralId: "M17SYNTH001",
        recordHash: "a".repeat(64),
      }));
    },
    submitTransaction() {
      throw new Error("SUBMISSION_MUST_NEVER_RUN");
    },
    createTransaction() {
      throw new Error("CREATE_TRANSACTION_MUST_NEVER_RUN");
    },
  };

  const result = await evaluateM17ReferralReadOnly(
    contract,
    "M17SYNTH001",
  );

  assert.equal(result.referralId, "M17SYNTH001");
  assert.deepEqual(calls, [
    ["GetReferral", "M17SYNTH001"],
  ]);
});

test("invalid referral ID rejected before Fabric", async () => {
  let called = false;

  const contract = {
    async evaluateTransaction() {
      called = true;
    },
  };

  for (const value of [
    "",
    "../secret",
    "with spaces",
    "a".repeat(81),
  ]) {
    await assert.rejects(
      evaluateM17ReferralReadOnly(contract, value),
      /M17_READ_INVALID_REFERRAL_ID/,
    );
  }

  assert.equal(called, false);
});

test("missing contract rejected", async () => {
  await assert.rejects(
    evaluateM17ReferralReadOnly({}, "M17SYNTH001"),
    /M17_READ_CONTRACT_UNAVAILABLE/,
  );
});

test("mismatched referral response rejected", async () => {
  const contract = {
    async evaluateTransaction() {
      return Buffer.from(JSON.stringify({
        referralId: "DIFFERENT",
      }));
    },
  };

  await assert.rejects(
    evaluateM17ReferralReadOnly(
      contract,
      "M17SYNTH001",
    ),
    /M17_READ_RESPONSE_INVALID/,
  );
});

test("current developer runtime cannot access Gateway", async () => {
  let called = false;

  const gateway = {
    async getNetwork() {
      called = true;
      throw new Error("MUST_NOT_CONNECT");
    },
  };

  await assert.rejects(
    readUbuntuM17Referral({
      gateway,
      referralId: "M17SYNTH001",
    }),
    /M17_UBUNTU_(READONLY_GATE|IDENTITY)_REJECTED/,
  );

  assert.equal(called, false);
});
