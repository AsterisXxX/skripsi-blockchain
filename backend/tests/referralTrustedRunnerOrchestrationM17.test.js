import test, { mock } from "node:test";
import assert from "node:assert/strict";

const REF = "B03_REF_001";
const HASH = "a".repeat(64);
const TXID = "b".repeat(64);

const db = Object.freeze({ name: "isolated-test-only" });

const state = {
  runtimeAllowed: false,
  eligibilityResult: null,
  finalizerResult: null,
  eligibilityError: null,
  finalizerError: null,
  runtimeCalls: [],
  eligibilityCalls: [],
  finalizerCalls: [],
};

function reset() {
  state.runtimeAllowed = false;
  state.eligibilityResult = null;
  state.finalizerResult = null;
  state.eligibilityError = null;
  state.finalizerError = null;
  state.runtimeCalls = [];
  state.eligibilityCalls = [];
  state.finalizerCalls = [];
}

function eligible() {
  return {
    eligible: true,
    status: "eligible_for_inspection",
    referralId: REF,
    documentHash: HASH,
    transactionId: TXID,
    owner: "legacy",
    allowFabricRetry: false,
    allowRegistryCommit: false,
  };
}

function committed() {
  return {
    status: "committed",
    referralId: REF,
    documentHash: HASH,
    transactionId: TXID,
    allowFabricRetry: false,
    allowRegistryCommit: false,
  };
}

// All dependencies are replaced BEFORE importing the runner.
// None of these mocks can access a live database or Fabric.
mock.module(
  new URL("../src/config/m17StagingRuntimeGuard.js", import.meta.url),
  {
    namedExports: {
      isLegacyM17LiveRuntime(database, options) {
        state.runtimeCalls.push({ database, options });
        return state.runtimeAllowed;
      },
    },
  }
);

mock.module(
  new URL(
    "../src/services/referralReconciliationEligibilityM17.js",
    import.meta.url
  ),
  {
    namedExports: {
      inspectReferralReconciliationEligibilityM17(database, referralId) {
        state.eligibilityCalls.push({ database, referralId });
        if (state.eligibilityError) throw state.eligibilityError;
        return state.eligibilityResult;
      },
    },
  }
);

mock.module(
  new URL(
    "../src/services/fabricLiveRegistryCommitM17.js",
    import.meta.url
  ),
  {
    namedExports: {
      async reconcileAndCommitLiveM17(args) {
        state.finalizerCalls.push(args);
        if (state.finalizerError) throw state.finalizerError;
        return state.finalizerResult;
      },
    },
  }
);

const { runTrustedReconciliationM17 } = await import(
  "../src/services/referralTrustedReconciliationRunnerM17.js"
);

async function run(extra = {}) {
  return runTrustedReconciliationM17({
    db,
    referralId: REF,
    ...extra,
  });
}

function assertFailClosed(result) {
  assert.equal(result.status, "pending_evidence");
  assert.equal(result.allowFabricRetry, false);
  assert.equal(result.allowRegistryCommit, false);
}

test("B03-B runtime denial short-circuits every dependency", async () => {
  reset();

  const result = await run();

  assertFailClosed(result);
  assert.equal(result.reason, "B03_RUNTIME_REJECTED");
  assert.equal(state.runtimeCalls.length, 1);
  assert.equal(state.eligibilityCalls.length, 0);
  assert.equal(state.finalizerCalls.length, 0);
  assert.equal(
    state.runtimeCalls[0].options.requireJournalDisabled,
    true
  );
});

test("B03-B ineligible referral never invokes finalizer", async () => {
  reset();
  state.runtimeAllowed = true;
  state.eligibilityResult = {
    eligible: false,
    reason: "DURABLE_OWNERSHIP_MISMATCH",
    allowFabricRetry: false,
    allowRegistryCommit: false,
  };

  const result = await run();

  assertFailClosed(result);
  assert.equal(result.reason, "B03_DURABLE_EVIDENCE_NOT_ELIGIBLE");
  assert.equal(state.eligibilityCalls.length, 1);
  assert.equal(state.finalizerCalls.length, 0);
});

test("B03-B eligibility exception fails closed", async () => {
  reset();
  state.runtimeAllowed = true;
  state.eligibilityError = new Error("SQLITE_UNAVAILABLE");

  const result = await run();

  assertFailClosed(result);
  assert.equal(result.reason, "B03_ELIGIBILITY_UNAVAILABLE");
  assert.equal(state.finalizerCalls.length, 0);
});

test("B03-B verified eligibility plus pending finalizer stays pending", async () => {
  reset();
  state.runtimeAllowed = true;
  state.eligibilityResult = eligible();
  state.finalizerResult = {
    status: "pending_evidence",
    reason: "FABRIC_REPLAY_UNAVAILABLE",
    allowFabricRetry: false,
    allowRegistryCommit: false,
  };

  const result = await run();

  assertFailClosed(result);
  assert.equal(result.reason, "FABRIC_REPLAY_UNAVAILABLE");
  assert.equal(state.finalizerCalls.length, 1);
  assert.deepEqual(state.finalizerCalls[0], {
    db,
    referralId: REF,
  });
});

test("B03-B matching finalizer commit is forwarded", async () => {
  reset();
  state.runtimeAllowed = true;
  state.eligibilityResult = eligible();
  state.finalizerResult = committed();

  const result = await run();

  assert.equal(result.status, "committed");
  assert.equal(result.referralId, REF);
  assert.equal(result.transactionId, TXID);
  assert.equal(result.documentHash, HASH);
  assert.equal(result.allowFabricRetry, false);
  assert.equal(result.allowRegistryCommit, false);
  assert.equal(state.finalizerCalls.length, 1);
});

test("B03-B finalizer exception fails closed", async () => {
  reset();
  state.runtimeAllowed = true;
  state.eligibilityResult = eligible();
  state.finalizerError = new Error("GATEWAY_UNAVAILABLE");

  const result = await run();

  assertFailClosed(result);
  assert.equal(result.reason, "B03_FINALIZER_UNAVAILABLE");
  assert.equal(state.finalizerCalls.length, 1);
});

test("B03-B mismatched finalizer evidence is rejected", async () => {
  for (const mutation of [
    { documentHash: "c".repeat(64) },
    { transactionId: "d".repeat(64) },
    { referralId: "ANOTHER_REF" },
    { allowFabricRetry: true },
    { allowRegistryCommit: true },
  ]) {
    reset();
    state.runtimeAllowed = true;
    state.eligibilityResult = eligible();
    state.finalizerResult = {
      ...committed(),
      ...mutation,
    };

    const result = await run();

    assertFailClosed(result);
    assert.equal(result.reason, "B03_FINALIZER_RESULT_INVALID");
    assert.equal(state.finalizerCalls.length, 1);
  }
});

test("B03-B refuses forged eligibility success flags", async () => {
  for (const mutation of [
    { allowFabricRetry: true },
    { allowRegistryCommit: true },
    { referralId: "OTHER_REF" },
    { status: "committed" },
  ]) {
    reset();
    state.runtimeAllowed = true;
    state.eligibilityResult = {
      ...eligible(),
      ...mutation,
    };

    const result = await run();

    assertFailClosed(result);
    assert.equal(state.finalizerCalls.length, 0);
  }
});

test("B03-B ignores caller-supplied fake finality callbacks", async () => {
  reset();
  state.runtimeAllowed = true;
  state.eligibilityResult = eligible();
  state.finalizerResult = {
    status: "pending_evidence",
    reason: "FINALITY_UNCONFIRMED",
  };

  let fakeEvidenceCalls = 0;

  const result = await run({
    replayFinality: async () => {
      fakeEvidenceCalls += 1;
      return { status: "verified" };
    },
    readLedger: async () => {
      fakeEvidenceCalls += 1;
      return { status: "Aktif" };
    },
    transactionId: "f".repeat(64),
  });

  assertFailClosed(result);
  assert.equal(fakeEvidenceCalls, 0);
  assert.equal(state.finalizerCalls.length, 1);
  assert.deepEqual(state.finalizerCalls[0], {
    db,
    referralId: REF,
  });
});
