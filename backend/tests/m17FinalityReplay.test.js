import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import {
  replayFabricFinalityM17,
} from "../src/services/fabricFinalityReplayM17.js";

const require = createRequire(import.meta.url);
const { protos: peer } = require("fabric-protos");

const expected = {
  transactionId: "a".repeat(64),
  referralId: "M17REPLAY001",
  patientId: "PATIENT001",
  receiverId: "Org2MSP",
  documentHash: "b".repeat(64),
  timestamp: "2026-11-26T01:00:00.000Z",
};

function transactionEvent(block, changes = {}) {
  const args = [
    "CreateReferral",
    expected.referralId,
    expected.patientId,
    expected.receiverId,
    expected.documentHash,
    expected.timestamp,
  ].map(v => Buffer.from(v));

  const invocation =
    peer.ChaincodeInvocationSpec.encode({
      chaincode_spec: {
        type: 1,
        chaincode_id: { name: "rujukan" },
        input: { args },
      },
    }).finish();

  const proposal =
    peer.ChaincodeProposalPayload.encode({
      input: invocation,
    }).finish();

  return {
    transactionId: expected.transactionId,
    status: "VALID",
    isValid: true,
    transactionData: {
      actions: [{
        payload: {
          chaincode_proposal_payload: proposal,
        },
      }],
    },
    getBlockEvent: () => block,
    ...changes,
  };
}

function fakeNetwork(blockFactory, { fail = false } = {}) {
  const state = {
    registered: false,
    removed: false,
    options: null,
  };

  return {
    state,

    async addBlockListener(listener, options) {
      state.registered = true;
      state.options = options;

      if (fail) throw new Error("UNAVAILABLE");

      queueMicrotask(() => {
        const block = blockFactory();
        if (block) void listener(block);
      });
    },

    removeBlockListener() {
      state.removed = true;
    },
  };
}

function makeBlock(changes = {}) {
  const block = {
    blockNumber: 17,
    getTransactionEvents: () => [transactionEvent(block, changes)],
  };
  return block;
}

test("C4 verifies matching replayed full transaction", async () => {
  const network = fakeNetwork(() => makeBlock());

  const result = await replayFabricFinalityM17({
    network,
    expected,
    timeoutMs: 500,
  });

  assert.equal(result.status, "verified");
  assert.equal(result.blockNumber, "17");
  assert.equal(result.allowRegistryCommit, false);
  assert.equal(network.state.options.type, "full");
  assert.equal(network.state.options.startBlock, 0);
  assert.equal(network.state.removed, true);
});

test("C4 rejects invalid committed transaction", async () => {
  const network = fakeNetwork(() =>
    makeBlock({
      isValid: false,
      status: "MVCC_READ_CONFLICT",
    })
  );

  const result = await replayFabricFinalityM17({
    network,
    expected,
    timeoutMs: 500,
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.allowFabricRetry, false);
});

test("C4 rejects mismatched block binding", async () => {
  const network = fakeNetwork(() =>
    makeBlock({
      getBlockEvent: () => ({}),
    })
  );

  const result = await replayFabricFinalityM17({
    network,
    expected,
    timeoutMs: 500,
  });

  assert.equal(result.status, "rejected");
});

test("C4 never authorizes commit for unknown TxID", async () => {
  const network = fakeNetwork(() =>
    makeBlock({
      transactionId: "c".repeat(64),
    })
  );

  const result = await replayFabricFinalityM17({
    network,
    expected,
    timeoutMs: 500,
    maxBlocks: 1,
  });

  assert.equal(result.status, "inconclusive");
  assert.equal(result.reason, "REPLAY_SCAN_LIMIT");
  assert.equal(result.allowRegistryCommit, false);
});

test("C4 timeout is inconclusive, not failed submit", async () => {
  const network = fakeNetwork(() => null);

  const result = await replayFabricFinalityM17({
    network,
    expected,
    timeoutMs: 100,
  });

  assert.equal(result.status, "inconclusive");
  assert.equal(result.reason, "REPLAY_TIMEOUT");
  assert.equal(result.allowFabricRetry, false);
  assert.equal(network.state.removed, true);
});

test("C4 listener failure stays fail-closed", async () => {
  const network = fakeNetwork(() => null, {
    fail: true,
  });

  const result = await replayFabricFinalityM17({
    network,
    expected,
    timeoutMs: 100,
  });

  assert.equal(result.status, "inconclusive");
  assert.equal(
    result.reason,
    "REPLAY_LISTENER_UNAVAILABLE"
  );
});
