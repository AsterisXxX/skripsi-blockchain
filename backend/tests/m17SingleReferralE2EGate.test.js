import test from "node:test";
import assert from "node:assert/strict";

import {
  checkSingleReferralE2EGateM17,
} from "../src/services/m17SingleReferralE2EGate.js";

const REF = "M17E2ESYNTH001";

const env = {
  NEXUSMED_M17_E2E_ARMED: "true",
  NEXUSMED_M17_E2E_REFERRAL_ID: REF,
};

const body = {
  referralId: REF,
  patientId: "SYNTHETIC001",
};

test("C10 accepts exactly the armed synthetic pair", () => {
  const result = checkSingleReferralE2EGateM17(body, env);
  assert.equal(result.allowed, true);
});

test("C10 rejects missing E2E arming", () => {
  const result = checkSingleReferralE2EGateM17(
    body,
    { NEXUSMED_M17_E2E_REFERRAL_ID: REF }
  );
  assert.equal(result.allowed, false);
});

test("C10 rejects other referral ID", () => {
  const result = checkSingleReferralE2EGateM17(
    { ...body, referralId: "OTHER" },
    env
  );
  assert.equal(result.allowed, false);
});

test("C10 rejects non-synthetic patient ID", () => {
  const result = checkSingleReferralE2EGateM17(
    { ...body, patientId: "REALPATIENT001" },
    env
  );
  assert.equal(result.allowed, false);
});

test("C10 rejects missing allowlist", () => {
  const result = checkSingleReferralE2EGateM17(
    body,
    { NEXUSMED_M17_E2E_ARMED: "true" }
  );
  assert.equal(result.allowed, false);
});

test("C10 rejects malformed allowlist", () => {
  const result = checkSingleReferralE2EGateM17(
    body,
    {
      ...env,
      NEXUSMED_M17_E2E_REFERRAL_ID: "../OTHER",
    }
  );
  assert.equal(result.allowed, false);
});
