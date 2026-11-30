import test from "node:test";
import assert from "node:assert/strict";

import {
  readSenderReferralStatus,
} from "../src/services/referralStatusService.js";

function fixture(record) {
  let reads = 0;

  const db = {
    prepare(sql) {
      assert.equal(sql.trimStart().startsWith("SELECT"), true);
      assert.equal(sql.includes("sender_institution_id"), true);
      assert.equal(sql.includes("u.id = ?"), true);

      return {
        get(id, institutionId, userId) {
          reads++;
          assert.equal(id, "REF_B01");
          assert.equal(institutionId, "org1");
          assert.equal(userId, "sender1");
          return record;
        },
      };
    },
  };

  return { db, reads: () => reads };
}

const input = {
  referralId: "REF_B01",
  userId: "sender1",
  institutionId: "org1",
};

test("B01 pending_storage is readable", () => {
  const f = fixture({
    referral_id: "REF_B01",
    status: "pending_storage",
  });

  const result = readSenderReferralStatus(f.db, input);

  assert.equal(result.code, 200);
  assert.equal(result.body.status, "pending_storage");
  assert.equal(f.reads(), 1);
});

test("B01 pending_ledger is readable", () => {
  const f = fixture({
    referral_id: "REF_B01",
    status: "pending_ledger",
  });

  const result = readSenderReferralStatus(f.db, input);

  assert.equal(result.code, 200);
  assert.equal(result.body.status, "pending_ledger");
});

test("B01 committed exposes stored TxID", () => {
  const txid = "a".repeat(64);

  const f = fixture({
    referral_id: "REF_B01",
    status: "committed",
    fabric_transaction_id: txid,
  });

  const result = readSenderReferralStatus(f.db, input);

  assert.equal(result.code, 200);
  assert.equal(result.body.transactionId, txid);
});

test("B01 missing or unauthorized is not_found", () => {
  const f = fixture(undefined);

  const result = readSenderReferralStatus(f.db, input);

  assert.deepEqual(result, {
    code: 404,
    body: { status: "not_found" },
  });
});

test("B01 rejects invalid input before querying", () => {
  let called = false;
  const db = {
    prepare() {
      called = true;
      throw new Error("must not query");
    },
  };

  assert.equal(
    readSenderReferralStatus(db, {
      ...input,
      referralId: "../bad",
    }).code,
    400,
  );

  assert.equal(
    readSenderReferralStatus(db, {
      ...input,
      userId: "",
    }).code,
    403,
  );

  assert.equal(called, false);
});

test("B01 rejects unknown state and malformed committed TxID", () => {
  for (const record of [
    { referral_id: "REF_B01", status: "unexpected" },
    {
      referral_id: "REF_B01",
      status: "committed",
      fabric_transaction_id: "invalid",
    },
  ]) {
    assert.equal(
      readSenderReferralStatus(fixture(record).db, input).code,
      503,
    );
  }
});

test("B01 fails closed on database error", () => {
  const db = {
    prepare() {
      throw new Error("SQLITE_BUSY");
    },
  };

  assert.deepEqual(
    readSenderReferralStatus(db, input),
    {
      code: 503,
      body: { status: "unavailable" },
    },
  );
});
