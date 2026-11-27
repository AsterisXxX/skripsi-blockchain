/**
 * NexusMed M17 - Fabric full transaction evidence verifier.
 *
 * Pure function. Does not connect to Gateway, submit
 * transactions, write SQLite, or authorize registry commit.
 *
 * Caller must obtain event from a trusted full block source
 * on referralchannel and independently bind it to SQLite.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { protos: peer } = require("fabric-protos");

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HEX = /^[a-f0-9]{64}$/;

function decodeText(bytes) {
  if (
    !(bytes instanceof Uint8Array) &&
    !Buffer.isBuffer(bytes)
  ) {
    throw new Error("INVALID_FABRIC_ARGUMENT");
  }

  // Reject malformed UTF-8 rather than silently replacing
  // bytes in transaction invocation arguments.
  return new TextDecoder("utf-8", {
    fatal: true,
  }).decode(bytes);
}

function isBytes(value) {
  return value instanceof Uint8Array ||
    Buffer.isBuffer(value);
}

function decodeOrValidate(value, codec) {
  if (isBytes(value)) {
    return codec.decode(value);
  }

  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !isBytes(value)
  ) {
    return value;
  }

  throw new Error("INVALID_PROTOBUF_REPRESENTATION");
}

function extractInvocation(action) {
  const proposal = decodeOrValidate(
    action?.payload?.chaincode_proposal_payload,
    peer.ChaincodeProposalPayload
  );

  const invocation = decodeOrValidate(
    proposal?.input,
    peer.ChaincodeInvocationSpec
  );

  const spec = invocation?.chaincode_spec;
  const args = spec?.input?.args;

  if (
    !spec ||
    !Array.isArray(args) ||
    args.length !== 6 ||
    !args.every(isBytes) ||
    typeof spec?.chaincode_id?.name !== "string"
  ) {
    throw new Error("INVALID_CHAINCODE_INVOCATION");
  }

  return {
    chaincode: spec.chaincode_id.name,
    args: args.map(decodeText),
  };
}

export function verifyFabricFinalityEvidenceM17({
  event,
  expected,
} = {}) {
  try {
    if (
      !expected ||
      !ID.test(expected.referralId ?? "") ||
      !ID.test(expected.patientId ?? "") ||
      expected.receiverId !== "Org2MSP" ||
      !HEX.test(expected.documentHash ?? "") ||
      !HEX.test(expected.transactionId ?? "") ||
      typeof expected.timestamp !== "string" ||
      expected.timestamp.length === 0 ||
      event?.transactionId !== expected.transactionId ||
      event?.status !== "VALID" ||
      event?.isValid !== true
    ) {
      return Object.freeze({
        verified: false,
        reason: "FINALITY_METADATA_MISMATCH",
      });
    }

    // Filtered block events do not contain the full
    // chaincode proposal and must not be accepted.
    const actions = event.transactionData?.actions;

    if (!Array.isArray(actions) || actions.length !== 1) {
      return Object.freeze({
        verified: false,
        reason: "FULL_TRANSACTION_EVIDENCE_REQUIRED",
      });
    }

    const invocation = extractInvocation(actions[0]);

    const expectedArgs = [
      "CreateReferral",
      expected.referralId,
      expected.patientId,
      expected.receiverId,
      expected.documentHash,
      expected.timestamp,
    ];

    if (
      invocation.chaincode !== "rujukan" ||
      !Array.isArray(invocation.args) ||
      invocation.args.length !== expectedArgs.length ||
      invocation.args.some(
        (value, index) => value !== expectedArgs[index]
      )
    ) {
      return Object.freeze({
        verified: false,
        reason: "FABRIC_INVOCATION_MISMATCH",
      });
    }

    return Object.freeze({
      verified: true,
      status: "VALID",
      referralId: expected.referralId,
      transactionId: expected.transactionId,
      documentHash: expected.documentHash,
    });
  } catch {
    return Object.freeze({
      verified: false,
      reason: "FABRIC_EVIDENCE_UNDECODABLE",
    });
  }
}
