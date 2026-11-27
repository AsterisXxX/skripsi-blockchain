import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";

import {
  migrateFabricSubmissionJournalV3,
} from "../src/services/fabricSubmissionJournalMigrationV3.js";
import {
  migrateAdmissionCandidateV3,
} from "../src/services/fabricAdmissionCandidateV3.js";
import {
  migrateTxIdOwnershipCandidateV3,
  claimTxIdOwnershipCandidateV3,
} from "../src/services/fabricSubmissionOwnershipTxIdCandidateV3.js";
import {
  createAdmittedRegistryIntentCandidateV3,
} from "../src/services/fabricRegistryAdmissionIntegrationCandidateV3.js";
import {
  decideFabricJournalPathV3,
} from "../src/services/fabricJournalDowngradeGuardV3.js";
import {
  submitPreparedReferralCandidateV3,
} from "../src/services/fabricJournalSubmitCandidateV3.js";
import {
  assertFabricSchemaIntegrityCandidateV3,
} from "../src/services/fabricSchemaIntegrityGuardCandidateV3.js";

const HASH = "a".repeat(64);
const TIME = "2026-11-25T02:00:00.000Z";
const txid = value =>
  createHash("sha256").update(value).digest("hex");

function setup(t, referralId) {
  const source = new Database(process.env.M17_09W_DB, {
    readonly: true,
    fileMustExist: true,
  });

  let objects;
  try {
    source.pragma("query_only = ON");
    assert.equal(
      source.pragma("integrity_check", { simple: true }),
      "ok"
    );

    objects = source.prepare(`
      SELECT type, name, sql FROM sqlite_master
      WHERE type IN ('table','index','trigger')
        AND name NOT LIKE 'sqlite_%'
        AND sql IS NOT NULL
    `).all();
  } finally {
    source.close();
  }

  const required = [
    "institutions", "users", "role_assignments",
    "audit_logs", "departments",
    "user_department_assignments", "referral_registry",
  ];

  assert.deepEqual(
    objects.filter(x => x.type === "table")
      .map(x => x.name).sort(),
    [...required].sort()
  );
  assert.equal(
    objects.filter(x => x.type === "trigger").length, 0
  );

  const db = new Database(":memory:");
  t.after(() => db.close());
  db.pragma("foreign_keys = ON");

  const tables = new Map(
    objects.filter(x => x.type === "table")
      .map(x => [x.name, x.sql])
  );

  for (const name of required) db.exec(tables.get(name));
  for (const item of objects.filter(x => x.type === "index")) {
    db.exec(item.sql);
  }

  migrateFabricSubmissionJournalV3(db);
  migrateAdmissionCandidateV3(db);
  migrateTxIdOwnershipCandidateV3(db);
  assertFabricSchemaIntegrityCandidateV3(db);

  db.prepare(`
    INSERT INTO institutions
      (id, name, status, can_send, can_receive)
    VALUES
      ('org1','Synthetic Sender','approved',1,0),
      ('org2','Synthetic Receiver','approved',0,1)
  `).run();

  db.prepare(`
    INSERT INTO departments
      (id, institution_id, name, status)
    VALUES
      ('poli_jantung_org2','org2','Poli Jantung','active')
  `).run();

  createAdmittedRegistryIntentCandidateV3(db, {
    referralId,
    senderInstitutionId: "org1",
    receiverInstitutionId: "org2",
    targetDepartmentId: "poli_jantung_org2",
    documentHash: HASH,
  });

  assert.equal(db.prepare(`
    UPDATE referral_registry SET status='pending_ledger'
    WHERE referral_id=? AND status='pending_storage'
  `).run(referralId).changes, 1);

  return db;
}

function mockContract(db, tx) {
  const calls = { created: 0, submitted: 0 };
  return {
    calls,
    contract: {
      createTransaction(name) {
        assert.equal(name, "CreateReferral");
        calls.created++;
        return {
          setEndorsingOrganizations(...orgs) {
            assert.deepEqual(
              orgs, ["Org1MSP", "Org2MSP"]
            );
          },
          getTransactionId() { return tx; },
          async submit(referralId) {
            calls.submitted++;
            const ownership = db.prepare(`
              SELECT owner, transaction_id
              FROM fabric_submission_ownership_txid_candidate_v3
              WHERE referral_id=?
            `).get(referralId);
            const journal = db.prepare(`
              SELECT transaction_id, status
              FROM fabric_submission_journal_v3
              WHERE referral_id=?
            `).get(referralId);

            assert.equal(ownership?.owner, "journal");
            assert.equal(ownership.transaction_id, tx);
            assert.equal(journal?.transaction_id, tx);
            assert.equal(journal.status, "prepared");
            return Buffer.from("MOCK_ONLY");
          },
        };
      },
    },
  };
}

function input(db, contract, referralId) {
  return {
    db, contract, mode: "prepare_only",
    storageConfirmed: true,
    referralId,
    patientId: "SYNTH-PATIENT-09W",
    receiverId: "Org2MSP",
    documentHash: HASH,
    timestamp: TIME,
  };
}

test("M17: legacy ownership blocks journal path and submit", async t => {
  const id = "M17-09W-LEGACY";
  const db = setup(t, id);
  const original = txid("M17-09W-LEGACY-TX");

  claimTxIdOwnershipCandidateV3(db, {
    referralId: id,
    documentHash: HASH,
    owner: "legacy",
    transactionId: original,
    timestamp: TIME,
  });

  for (const mode of ["disabled", "prepare_only"]) {
    const decision = decideFabricJournalPathV3({
      db, referralId: id, mode,
    });
    assert.equal(decision.path, "blocked");
    assert.equal(decision.allowFabricRetry, false);
  }

  const mock = mockContract(db, txid("M17-09W-SECOND"));
  await assert.rejects(
    submitPreparedReferralCandidateV3(
      input(db, mock.contract, id)
    )
  );

  assert.equal(mock.calls.submitted, 0);
  assert.equal(db.prepare(`
    SELECT transaction_id
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id=?
  `).get(id).transaction_id, original);

  assert.equal(db.prepare(`
    SELECT COUNT(*) AS n FROM fabric_submission_journal_v3
    WHERE referral_id=?
  `).get(id).n, 0);
});

test("M17: fresh journal owns TxID before mock submit", async t => {
  const id = "M17-09W-FRESH";
  const db = setup(t, id);
  const mock = mockContract(db, txid("M17-09W-FRESH-TX"));

  assert.equal(decideFabricJournalPathV3({
    db, referralId: id, mode: "prepare_only",
  }).path, "journal_candidate");

  const result = await submitPreparedReferralCandidateV3(
    input(db, mock.contract, id)
  );

  assert.equal(mock.calls.submitted, 1);
  assert.equal(result.status, "pending_evidence");
  assert.equal(result.allowRegistryCommit, false);
  assert.equal(result.allowFabricRetry, false);

  assert.equal(db.prepare(`
    SELECT status FROM referral_registry
    WHERE referral_id=?
  `).get(id).status, "pending_ledger");

  assertFabricSchemaIntegrityCandidateV3(db);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
});

test("M17: journal retry never reaches second submit", async t => {
  const id = "M17-09W-RETRY";
  const db = setup(t, id);
  const first = mockContract(db, txid("M17-09W-FIRST"));

  await submitPreparedReferralCandidateV3(
    input(db, first.contract, id)
  );
  assert.equal(first.calls.submitted, 1);

  const second = mockContract(db, txid("M17-09W-SECOND"));

  await assert.rejects(
    submitPreparedReferralCandidateV3(
      input(db, second.contract, id)
    )
  );

  assert.equal(second.calls.submitted, 0);
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS n
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id=?
  `).get(id).n, 1);

  assert.equal(db.prepare(`
    SELECT COUNT(*) AS n
    FROM fabric_submission_journal_v3
    WHERE referral_id=?
  `).get(id).n, 1);
});
