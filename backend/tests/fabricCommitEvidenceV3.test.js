import test from "node:test";
import assert from "node:assert/strict";

import {
  verifyFabricCommitEvidenceV3 as verify,
} from "../src/services/fabricCommitEvidenceV3.js";

const expected = Object.freeze({
  transactionId: "synthetic-tx-001",
  referralId: "REF-SYNTH-001",
  patientId: "PAT-SYNTH-001",
  senderHospitalId: "Org1MSP",
  receiverHospitalId: "Org2MSP",
  documentHash: "a".repeat(64),
  timestamp: "2026-11-18T10:00:00.000Z",
});

function fixture() {
  const record = {
    referralId: expected.referralId,
    patientId: expected.patientId,
    senderHospitalId: expected.senderHospitalId,
    receiverHospitalId: expected.receiverHospitalId,
    recordHash: expected.documentHash,
    timestamp: expected.timestamp,
    status: "Aktif",
  };

  const args = [
    "CreateReferral",
    expected.referralId,
    expected.patientId,
    expected.receiverHospitalId,
    expected.documentHash,
    expected.timestamp,
  ].map((value) => Buffer.from(value));

  return {
    data: {
      data: [{
        payload: {
          header: {
            channel_header: {
              tx_id: expected.transactionId,
              channel_id: "referralchannel",
              type: 3,
            },
          },
          data: {
            actions: [{
              payload: {
                chaincode_proposal_payload: {
                  input: {
                    chaincode_spec: {
                      chaincode_id: { name: "rujukan" },
                      input: { args },
                    },
                  },
                },
                action: {
                  proposal_response_payload: {
                    extension: {
                      chaincode_id: { name: "rujukan" },
                      response: { status: 200 },
                      results: {
                        ns_rwset: [{
                          namespace: "rujukan",
                          rwset: {
                            writes: [{
                              key: expected.referralId,
                              is_delete: false,
                              value: Buffer.from(JSON.stringify(record)),
                            }],
                          },
                        }],
                      },
                    },
                  },
                },
              },
            }],
          },
        },
      }],
    },
    metadata: {
      metadata: [null, null, [0]],
    },
  };
}

function transaction(block) {
  return block.data.data[0];
}

function extension(block) {
  return transaction(block)
    .payload.data.actions[0].payload.action
    .proposal_response_payload.extension;
}

function invocation(block) {
  return transaction(block)
    .payload.data.actions[0].payload
    .chaincode_proposal_payload.input.chaincode_spec;
}

function reject(mutator, reason) {
  const block = fixture();
  mutator(block);

  assert.throws(
    () => verify({ block, expected }),
    new RegExp(`FABRIC_COMMIT_EVIDENCE_${reason}`)
  );
}

test("valid decoded evidence accepted", () => {
  const result = verify({
    block: fixture(),
    expected,
  });

  assert.equal(result.verified, true);
  assert.equal(result.transactionId, expected.transactionId);
  assert.equal(result.transactionIndex, 0);
  assert.equal(result.validationCode, 0);
});

test("wrong transaction ID rejected", () => {
  reject(
    b => transaction(b).payload.header
      .channel_header.tx_id = "other-tx",
    "TRANSACTION_NOT_UNIQUE"
  );
});

test("wrong channel rejected", () => {
  reject(
    b => transaction(b).payload.header
      .channel_header.channel_id = "otherchannel",
    "WRONG_CHANNEL_OR_TYPE"
  );
});

test("wrong transaction type rejected", () => {
  reject(
    b => transaction(b).payload.header
      .channel_header.type = 1,
    "WRONG_CHANNEL_OR_TYPE"
  );
});

test("MVCC invalid transaction rejected", () => {
  reject(
    b => b.metadata.metadata[2][0] = 11,
    "TRANSACTION_NOT_VALID"
  );
});

test("missing validation filter rejected", () => {
  reject(
    b => b.metadata.metadata[2] = [],
    "INVALID_BLOCK_STRUCTURE"
  );
});

test("wrong invocation chaincode rejected", () => {
  reject(
    b => invocation(b).chaincode_id.name = "other",
    "WRONG_CHAINCODE"
  );
});

test("wrong response chaincode rejected", () => {
  reject(
    b => extension(b).chaincode_id.name = "other",
    "WRONG_CHAINCODE"
  );
});

test("wrong function rejected", () => {
  reject(
    b => invocation(b).input.args[0] =
      Buffer.from("GetReferral"),
    "INVOCATION_MISMATCH"
  );
});

test("wrong patient ID rejected", () => {
  reject(
    b => invocation(b).input.args[2] =
      Buffer.from("PAT-OTHER"),
    "INVOCATION_MISMATCH"
  );
});

test("wrong document hash rejected", () => {
  reject(
    b => invocation(b).input.args[4] =
      Buffer.from("b".repeat(64)),
    "INVOCATION_MISMATCH"
  );
});

test("failed chaincode response rejected", () => {
  reject(
    b => extension(b).response.status = 500,
    "CHAINCODE_RESPONSE_NOT_SUCCESSFUL"
  );
});

test("missing write set rejected", () => {
  reject(
    b => extension(b).results = null,
    "MISSING_WRITE_SET"
  );
});

test("unexpected write key rejected", () => {
  reject(
    b => extension(b).results.ns_rwset[0]
      .rwset.writes[0].key = "REF-OTHER",
    "INVALID_REFERRAL_WRITE"
  );
});

test("additional referral write rejected", () => {
  reject(
    b => extension(b).results.ns_rwset[0]
      .rwset.writes.push({
        key: "REF-OTHER",
        is_delete: false,
        value: Buffer.from("{}"),
      }),
    "INVALID_REFERRAL_WRITE"
  );
});

test("deleted referral rejected", () => {
  reject(
    b => extension(b).results.ns_rwset[0]
      .rwset.writes[0].is_delete = true,
    "INVALID_REFERRAL_WRITE"
  );
});

test("tampered written record rejected", () => {
  reject(b => {
    const write = extension(b).results
      .ns_rwset[0].rwset.writes[0];

    const record = JSON.parse(write.value.toString());
    record.recordHash = "b".repeat(64);
    write.value = Buffer.from(JSON.stringify(record));
  }, "WRITTEN_RECORD_MISMATCH");
});

test("missing expected transaction is rejected even if other is valid", () => {
  const block = fixture();

  transaction(block).payload.header.channel_header.tx_id =
    "other-tx";

  assert.throws(
    () => verify({ block, expected }),
    /TRANSACTION_NOT_UNIQUE/
  );
});

test("matching transaction uses its own validation index", () => {
  const block = fixture();
  const other = fixture().data.data[0];

  other.payload.header.channel_header.tx_id = "other-tx";

  block.data.data.unshift(other);
  block.metadata.metadata[2] = [11, 0];

  const result = verify({ block, expected });

  assert.equal(result.transactionIndex, 1);
});

test("duplicate transaction IDs rejected", () => {
  const block = fixture();
  block.data.data.push(fixture().data.data[0]);
  block.metadata.metadata[2].push(0);

  assert.throws(
    () => verify({ block, expected }),
    /TRANSACTION_NOT_UNIQUE/
  );
});

test("unexpected number of transaction actions rejected", () => {
  reject(
    b => transaction(b).payload.data.actions.push({}),
    "INVALID_ACTIONS"
  );
});

test("invalid expected context rejected", () => {
  assert.throws(
    () => verify({
      block: fixture(),
      expected: { ...expected, documentHash: "invalid" },
    }),
    /INVALID_EXPECTATION/
  );
});

test("result contains no patient ID or document plaintext", () => {
  const result = verify({
    block: fixture(),
    expected,
  });

  const serialized = JSON.stringify(result);

  assert.equal(serialized.includes(expected.patientId), false);
  assert.equal(serialized.includes(expected.documentHash), false);
});

test("verifier does not mutate decoded block", () => {
  const block = fixture();

  // Preserve Buffer types and byte contents.
  const before = JSON.stringify(block);

  verify({ block, expected });

  assert.equal(JSON.stringify(block), before);
});


// M15 STEP 16F-22: WRITE-SET SIDE-EFFECT GUARD

test("additional namespace write rejected", () => {
  reject(
    b => extension(b).results.ns_rwset.push({
      namespace: "other_chaincode",
      rwset: {
        writes: [{
          key: "OTHER",
          is_delete: false,
          value: Buffer.from("synthetic"),
        }],
      },
    }),
    "UNEXPECTED_NAMESPACE_WRITE"
  );
});

test("read-only additional namespace remains allowed", () => {
  const block = fixture();

  extension(block).results.ns_rwset.push({
    namespace: "other_chaincode",
    rwset: {
      reads: [{ key: "synthetic-read" }],
      writes: [],
      metadata_writes: [],
    },
  });

  const result = verify({ block, expected });

  assert.equal(result.verified, true);
});

test("referral metadata write rejected", () => {
  reject(
    b => {
      extension(b).results.ns_rwset[0]
        .rwset.metadata_writes = [{
          key: "REF-SYNTH-001",
          entries: [],
        }];
    },
    "UNEXPECTED_METADATA_WRITE"
  );
});

test("other namespace metadata write rejected", () => {
  reject(
    b => extension(b).results.ns_rwset.push({
      namespace: "other_chaincode",
      rwset: {
        writes: [],
        metadata_writes: [{
          key: "OTHER",
          entries: [],
        }],
      },
    }),
    "UNEXPECTED_METADATA_WRITE"
  );
});

test("private-data hashed effect rejected", () => {
  reject(
    b => {
      extension(b).results.ns_rwset[0]
        .collection_hashed_rwset = [{
          collection_name: "synthetic-private",
        }];
    },
    "UNEXPECTED_PRIVATE_DATA_EFFECT"
  );
});

test("malformed additional namespace rejected", () => {
  reject(
    b => extension(b).results.ns_rwset.push({
      namespace: "other_chaincode",
      rwset: null,
    }),
    "INVALID_NAMESPACE_STRUCTURE"
  );
});
