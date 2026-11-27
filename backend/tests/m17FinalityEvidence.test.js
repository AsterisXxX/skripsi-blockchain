import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import {
  verifyFabricFinalityEvidenceM17 as verify,
} from "../src/services/fabricFinalityEvidenceM17.js";

const require = createRequire(import.meta.url);
const { protos: peer } = require("fabric-protos");

const expected = Object.freeze({
  transactionId: "a".repeat(64),
  referralId: "M17TEST001",
  patientId: "PATIENT001",
  receiverId: "Org2MSP",
  documentHash: "b".repeat(64),
  timestamp: "2026-11-26T01:00:00.000Z",
});

function makeEvent(
  input = expected,
  overrides = {},
) {
  const args = [
    "CreateReferral",
    input.referralId,
    input.patientId,
    input.receiverId,
    input.documentHash,
    input.timestamp,
  ].map(value => Buffer.from(value, "utf8"));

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
    isValid: true,
    status: "VALID",
    transactionData: {
      actions: [{
        payload: {
          chaincode_proposal_payload: proposal,
        },
      }],
    },
    ...overrides,
  };
}

test("C3 accepts matching VALID full transaction", () => {
  assert.equal(
    verify({ event: makeEvent(), expected }).verified,
    true
  );
});

test("C3 rejects different TxID", () => {
  assert.equal(
    verify({
      event: makeEvent(expected, {
        transactionId: "c".repeat(64),
      }),
      expected,
    }).verified,
    false
  );
});

test("C3 rejects invalid Fabric validation", () => {
  assert.equal(
    verify({
      event: makeEvent(expected, {
        isValid: false,
        status: "MVCC_READ_CONFLICT",
      }),
      expected,
    }).verified,
    false
  );
});

test("C3 rejects filtered evidence", () => {
  assert.equal(
    verify({
      event: makeEvent(expected, {
        transactionData: {
          transaction_actions: [],
        },
      }),
      expected,
    }).verified,
    false
  );
});

test("C3 rejects wrong referral invocation", () => {
  assert.equal(
    verify({
      event: makeEvent({
        ...expected,
        referralId: "OTHERREFERRAL",
      }),
      expected,
    }).verified,
    false
  );
});

test("C3 rejects wrong ciphertext hash", () => {
  assert.equal(
    verify({
      event: makeEvent({
        ...expected,
        documentHash: "c".repeat(64),
      }),
      expected,
    }).verified,
    false
  );
});

test("C3 rejects missing full transaction data", () => {
  assert.equal(
    verify({
      event: {
        transactionId: expected.transactionId,
        isValid: true,
        status: "VALID",
      },
      expected,
    }).verified,
    false
  );
});

function makeDecodedObjectEvent() {
  const event = makeEvent();
  const encoded = event.transactionData.actions[0]
    .payload.chaincode_proposal_payload;

  const proposal =
    peer.ChaincodeProposalPayload.decode(encoded);

  const invocation =
    peer.ChaincodeInvocationSpec.decode(proposal.input);

  event.transactionData.actions[0]
    .payload.chaincode_proposal_payload = {
      input: invocation,
    };

  return event;
}

test("C5.2 accepts fully decoded Fabric proposal object", () => {
  assert.equal(
    verify({
      event: makeDecodedObjectEvent(),
      expected,
    }).verified,
    true
  );
});

test("C5.2 rejects decoded object with wrong referral", () => {
  const event = makeDecodedObjectEvent();

  event.transactionData.actions[0]
    .payload.chaincode_proposal_payload
    .input.chaincode_spec.input.args[1] =
      Buffer.from("WRONGREFERRAL");

  assert.equal(verify({ event, expected }).verified, false);
});

test("C5.2 rejects malformed decoded proposal", () => {
  const event = makeDecodedObjectEvent();

  event.transactionData.actions[0]
    .payload.chaincode_proposal_payload = {
      input: {
        chaincode_spec: {
          chaincode_id: { name: "rujukan" },
          input: { args: ["CreateReferral"] },
        },
      },
    };

  assert.equal(verify({ event, expected }).verified, false);
});

test("C5.2 rejects other chaincode in decoded object", () => {
  const event = makeDecodedObjectEvent();

  event.transactionData.actions[0]
    .payload.chaincode_proposal_payload
    .input.chaincode_spec.chaincode_id.name =
      "other-chaincode";

  assert.equal(verify({ event, expected }).verified, false);
});
