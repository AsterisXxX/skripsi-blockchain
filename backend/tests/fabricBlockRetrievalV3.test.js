import test from "node:test";
import assert from "node:assert/strict";

import {
  retrieveFabricBlockV3,
} from "../src/services/fabricBlockRetrievalV3.js";

const TX = "a".repeat(64);
const BYTES = Buffer.from("synthetic-block");

function decodedBlock() {
  return {
    data: {
      data: [{
        payload: {
          header: {
            channel_header: {
              tx_id: TX,
              channel_id: "referralchannel",
            },
          },
        },
      }],
    },
    metadata: {
      metadata: [null, null, [0]],
    },
  };
}

function mockContract({
  result = BYTES,
  error = null,
  calls = [],
} = {}) {
  return {
    async evaluateTransaction(...args) {
      calls.push(args);

      if (error) {
        throw error;
      }

      return result;
    },

    async submitTransaction() {
      throw new Error("SUBMIT_MUST_NEVER_BE_CALLED");
    },
  };
}

test("QSCC query uses exact channel and TxID", async () => {
  const calls = [];
  const block = decodedBlock();

  const result = await retrieveFabricBlockV3({
    contract: mockContract({ calls }),
    transactionId: TX,
    decodeBlock: bytes => {
      assert.deepEqual(bytes, BYTES);
      return block;
    },
  });

  assert.equal(result, block);
  assert.deepEqual(calls, [[
    "GetBlockByTxID",
    "referralchannel",
    TX,
  ]]);
});

test("malformed TxID rejected before query", async () => {
  const calls = [];

  await assert.rejects(
    retrieveFabricBlockV3({
      contract: mockContract({ calls }),
      transactionId: "not-a-txid",
    }),
    /FABRIC_BLOCK_RETRIEVAL_INVALID_INPUT/
  );

  assert.equal(calls.length, 0);
});

test("missing contract rejected", async () => {
  await assert.rejects(
    retrieveFabricBlockV3({
      transactionId: TX,
    }),
    /FABRIC_BLOCK_RETRIEVAL_INVALID_INPUT/
  );
});

test("QSCC failure is sanitized", async () => {
  const secret = "DO_NOT_LEAK_SYNTHETIC_SECRET";

  await assert.rejects(
    retrieveFabricBlockV3({
      contract: mockContract({
        error: new Error(secret),
      }),
      transactionId: TX,
    }),
    error => {
      assert.equal(
        error.message,
        "FABRIC_BLOCK_RETRIEVAL_QUERY_UNAVAILABLE"
      );

      assert.equal(error.message.includes(secret), false);
      return true;
    }
  );
});

test("empty block response rejected", async () => {
  await assert.rejects(
    retrieveFabricBlockV3({
      contract: mockContract({
        result: Buffer.alloc(0),
      }),
      transactionId: TX,
    }),
    /FABRIC_BLOCK_RETRIEVAL_INVALID_BLOCK_RESPONSE/
  );
});

test("non-buffer response rejected", async () => {
  await assert.rejects(
    retrieveFabricBlockV3({
      contract: mockContract({
        result: "not-protobuf",
      }),
      transactionId: TX,
    }),
    /FABRIC_BLOCK_RETRIEVAL_INVALID_BLOCK_RESPONSE/
  );
});

test("oversized response rejected", async () => {
  await assert.rejects(
    retrieveFabricBlockV3({
      contract: mockContract({
        result: Buffer.alloc(16 * 1024 * 1024 + 1),
      }),
      transactionId: TX,
    }),
    /FABRIC_BLOCK_RETRIEVAL_INVALID_BLOCK_RESPONSE/
  );
});

test("decoder failure is sanitized", async () => {
  await assert.rejects(
    retrieveFabricBlockV3({
      contract: mockContract(),
      transactionId: TX,
      decodeBlock: () => {
        throw new Error("synthetic-patient-identifier");
      },
    }),
    error => {
      assert.equal(
        error.message,
        "FABRIC_BLOCK_RETRIEVAL_BLOCK_DECODE_FAILED"
      );
      return true;
    }
  );
});

test("invalid decoded structure rejected", async () => {
  await assert.rejects(
    retrieveFabricBlockV3({
      contract: mockContract(),
      transactionId: TX,
      decodeBlock: () => ({
        data: { data: [] },
        metadata: { metadata: [] },
      }),
    }),
    /FABRIC_BLOCK_RETRIEVAL_INVALID_DECODED_BLOCK/
  );
});

test("adapter never submits Fabric transaction", async () => {
  const calls = [];

  await retrieveFabricBlockV3({
    contract: mockContract({ calls }),
    transactionId: TX,
    decodeBlock: decodedBlock,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "GetBlockByTxID");
});

test("default SDK decoder rejects malformed protobuf", async () => {
  await assert.rejects(
    retrieveFabricBlockV3({
      contract: mockContract({
        result: Buffer.from([0xff, 0xff, 0xff]),
      }),
      transactionId: TX,
    }),
    /FABRIC_BLOCK_RETRIEVAL_BLOCK_DECODE_FAILED/
  );
});
