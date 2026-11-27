import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import Database from "better-sqlite3";

import {
  prepareFabricSubmissionV3,
  findFabricSubmissionV3,
} from "../src/services/fabricSubmissionJournalV3.js";

const require = createRequire(import.meta.url);
const { Client, IdentityContext } = require("fabric-common");
const { common, protos, msp } = require("fabric-protos");

const REF = "REF-SYNTH-032";
const PAT = "PAT-SYNTH-032";
const HASH = "a".repeat(64);
const TIME = "2026-11-18T11:50:00.000Z";

function fixture() {
  const creator = Buffer.from(
    msp.SerializedIdentity.encode({
      mspid: "Org1MSP",
      id_bytes: Buffer.from("SYNTHETIC_IDENTITY_032"),
    }).finish()
  );

  const user = {
    getName: () => "synthetic-org1",
    getMspid: () => "Org1MSP",
    getIdentity: () => ({
      serialize: () => Buffer.from(creator),
    }),
  };

  const client = new Client("nexusmed-offline-032");
  const context = new IdentityContext(
    user,
    client
  ).calculateTransactionId();

  const endorsement = client
    .newChannel("referralchannel")
    .newEndorsement("rujukan");

  const bytes = Buffer.from(endorsement.build(context, {
    fcn: "CreateReferral",
    args: [REF, PAT, "Org2MSP", HASH, TIME],
    generateTransactionId: false,
  }));

  return {
    bytes,
    txId: endorsement.getTransactionId(),
  };
}

function openDatabase() {
  const db = new Database(":memory:");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL
    );

    CREATE TABLE fabric_submission_journal_v3 (
      referral_id TEXT PRIMARY KEY,
      transaction_id TEXT NOT NULL UNIQUE,
      document_hash TEXT NOT NULL,
      submission_timestamp TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status = 'prepared')
    );
  `);

  db.prepare(`
    INSERT INTO referral_registry VALUES (?, ?, ?)
  `).run(REF, HASH, "pending_ledger");

  return db;
}

/**
 * Test-only verification and preparation.
 * Not imported by production routes.
 */
function verifyThenPrepare(db, bytes, expectedTxId) {
  const proposal = protos.Proposal.decode(bytes);
  const header = common.Header.decode(proposal.header);

  const channel = common.ChannelHeader.decode(
    header.channel_header
  );

  const signature = common.SignatureHeader.decode(
    header.signature_header
  );

  const calculated = createHash("sha256")
    .update(Buffer.concat([
      Buffer.from(signature.nonce),
      Buffer.from(signature.creator),
    ]))
    .digest("hex");

  if (
    channel.tx_id !== expectedTxId ||
    channel.tx_id !== calculated ||
    channel.channel_id !== "referralchannel" ||
    channel.type !== 3
  ) {
    throw new Error("PROPOSAL_IDENTITY_MISMATCH");
  }

  const serializedCreator = msp.SerializedIdentity.decode(
    signature.creator
  );

  if (serializedCreator.mspid !== "Org1MSP") {
    throw new Error("PROPOSAL_CREATOR_MISMATCH");
  }

  const payload = protos.ChaincodeProposalPayload.decode(
    proposal.payload
  );

  const invocation = protos.ChaincodeInvocationSpec.decode(
    payload.input
  );

  if (invocation.chaincode_spec.chaincode_id.name !== "rujukan") {
    throw new Error("PROPOSAL_CHAINCODE_MISMATCH");
  }

  const args = invocation.chaincode_spec.input.args.map(
    value => Buffer.from(value).toString("utf8")
  );

  if (
    JSON.stringify(args) !== JSON.stringify([
      "CreateReferral", REF, PAT, "Org2MSP", HASH, TIME,
    ])
  ) {
    throw new Error("PROPOSAL_ARGUMENTS_MISMATCH");
  }

  return prepareFabricSubmissionV3(db, {
    referralId: REF,
    transactionId: expectedTxId,
    documentHash: HASH,
    timestamp: TIME,
  });
}

function modifyProposal(bytes, mutate) {
  const proposal = protos.Proposal.decode(bytes);
  const header = common.Header.decode(proposal.header);

  mutate({ proposal, header });

  proposal.header = common.Header.encode(header).finish();

  return Buffer.from(
    protos.Proposal.encode(proposal).finish()
  );
}

test("real SDK proposal TxID persists in journal", () => {
  const db = openDatabase();

  try {
    const { bytes, txId } = fixture();

    const result = verifyThenPrepare(db, bytes, txId);
    const saved = findFabricSubmissionV3(db, REF);

    assert.equal(saved.transaction_id, txId);
    assert.equal(saved.status, "prepared");
    assert.equal(result.allowRegistryCommit, false);
    assert.equal(result.allowFabricRetry, false);
  } finally {
    db.close();
  }
});

test("incorrect expected TxID prevents journal", () => {
  const db = openDatabase();

  try {
    const { bytes } = fixture();

    assert.throws(
      () => verifyThenPrepare(db, bytes, "b".repeat(64)),
      /PROPOSAL_IDENTITY_MISMATCH/
    );

    assert.equal(findFabricSubmissionV3(db, REF), null);
  } finally {
    db.close();
  }
});

test("modified proposal nonce prevents journal", () => {
  const db = openDatabase();

  try {
    const { bytes, txId } = fixture();

    const tampered = modifyProposal(bytes, ({ header }) => {
      const signature = common.SignatureHeader.decode(
        header.signature_header
      );

      const nonce = Buffer.from(signature.nonce);
      nonce[0] ^= 0xff;
      signature.nonce = nonce;

      header.signature_header =
        common.SignatureHeader.encode(signature).finish();
    });

    assert.throws(
      () => verifyThenPrepare(db, tampered, txId),
      /PROPOSAL_IDENTITY_MISMATCH/
    );

    assert.equal(findFabricSubmissionV3(db, REF), null);
  } finally {
    db.close();
  }
});

test("modified proposal arguments prevent journal", () => {
  const db = openDatabase();

  try {
    const { bytes, txId } = fixture();
    const proposal = protos.Proposal.decode(bytes);

    const payload = protos.ChaincodeProposalPayload.decode(
      proposal.payload
    );

    const invocation = protos.ChaincodeInvocationSpec.decode(
      payload.input
    );

    invocation.chaincode_spec.input.args[2] =
      Buffer.from("PAT-OTHER");

    payload.input = protos.ChaincodeInvocationSpec
      .encode(invocation).finish();

    proposal.payload = protos.ChaincodeProposalPayload
      .encode(payload).finish();

    const tampered = Buffer.from(
      protos.Proposal.encode(proposal).finish()
    );

    assert.throws(
      () => verifyThenPrepare(db, tampered, txId),
      /PROPOSAL_ARGUMENTS_MISMATCH/
    );

    assert.equal(findFabricSubmissionV3(db, REF), null);
  } finally {
    db.close();
  }
});

test("duplicate preparation cannot replace original TxID", () => {
  const db = openDatabase();

  try {
    const first = fixture();
    const second = fixture();

    verifyThenPrepare(db, first.bytes, first.txId);

    assert.throws(
      () => verifyThenPrepare(db, second.bytes, second.txId),
      e => e.code?.startsWith("SQLITE_CONSTRAINT")
    );

    assert.equal(
      findFabricSubmissionV3(db, REF).transaction_id,
      first.txId
    );
  } finally {
    db.close();
  }
});

test("journal failure does not change referral status", () => {
  const db = openDatabase();

  try {
    const { bytes, txId } = fixture();

    db.prepare(`
      UPDATE referral_registry
      SET status = 'pending_storage'
      WHERE referral_id = ?
    `).run(REF);

    assert.throws(
      () => verifyThenPrepare(db, bytes, txId),
      /REFERRAL_NOT_PENDING_LEDGER/
    );

    assert.equal(findFabricSubmissionV3(db, REF), null);

    assert.equal(
      db.prepare(`
        SELECT status FROM referral_registry
        WHERE referral_id = ?
      `).get(REF).status,
      "pending_storage"
    );
  } finally {
    db.close();
  }
});
