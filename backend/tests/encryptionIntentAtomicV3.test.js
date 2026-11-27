import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

const MAC = "a".repeat(64);

function setup() {
  const db = new Database(":memory:");

  db.exec(`
    CREATE TABLE active_keys (
      institution_id TEXT PRIMARY KEY,
      key_id TEXT NOT NULL
    );

    CREATE TABLE encryption_intents (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      referral_id TEXT NOT NULL UNIQUE,
      context_mac TEXT NOT NULL,
      receiver_institution_id TEXT NOT NULL,
      receiver_key_id TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      state TEXT NOT NULL
        CHECK (state IN ('issued', 'claimed'))
    );

    CREATE TABLE referral_reservations (
      referral_id TEXT PRIMARY KEY,
      intent_id TEXT NOT NULL UNIQUE
    );

    INSERT INTO active_keys VALUES
      ('org2', 'key-v1');

    INSERT INTO encryption_intents VALUES
      (
        'intent-001',
        'session-001',
        'REF-SYNTH-001',
        '${MAC}',
        'org2',
        'key-v1',
        300000,
        'issued'
      );
  `);

  return db;
}

/**
 * Isolated feasibility model.
 *
 * contextMac is assumed to have been calculated and
 * verified by trusted server-side code.
 *
 * A real implementation must independently validate
 * authorization, context MAC, and key registry identity.
 */
function claim(db, overrides = {}) {
  const input = {
    intentId: "intent-001",
    sessionId: "session-001",
    referralId: "REF-SYNTH-001",
    contextMac: MAC,
    nowMs: 100000,
    ...overrides,
  };

  return db.transaction(() => {
    const intent = db.prepare(`
      SELECT *
      FROM encryption_intents
      WHERE id = ?
    `).get(input.intentId);

    if (!intent || intent.state !== "issued") {
      throw new Error("INTENT_NOT_AVAILABLE");
    }

    if (intent.session_id !== input.sessionId) {
      throw new Error("INTENT_SESSION_MISMATCH");
    }

    if (intent.referral_id !== input.referralId) {
      throw new Error("INTENT_REFERRAL_MISMATCH");
    }

    if (intent.context_mac !== input.contextMac) {
      throw new Error("INTENT_CONTEXT_MISMATCH");
    }

    if (input.nowMs >= intent.expires_at_ms) {
      throw new Error("INTENT_EXPIRED");
    }

    const activeKey = db.prepare(`
      SELECT key_id
      FROM active_keys
      WHERE institution_id = ?
    `).get(intent.receiver_institution_id);

    if (
      !activeKey ||
      activeKey.key_id !== intent.receiver_key_id
    ) {
      throw new Error("INTENT_RECEIVER_KEY_CHANGED");
    }

    const result = db.prepare(`
      UPDATE encryption_intents
      SET state = 'claimed'
      WHERE id = ?
        AND state = 'issued'
    `).run(intent.id);

    if (result.changes !== 1) {
      throw new Error("INTENT_ALREADY_CLAIMED");
    }

    db.prepare(`
      INSERT INTO referral_reservations (
        referral_id, intent_id
      ) VALUES (?, ?)
    `).run(input.referralId, intent.id);

    return {
      referralId: input.referralId,
      state: "claimed",
    };
  }).immediate();
}

function state(db) {
  return db.prepare(`
    SELECT state
    FROM encryption_intents
    WHERE id = 'intent-001'
  `).get().state;
}

function reservations(db) {
  return db.prepare(`
    SELECT COUNT(*) AS count
    FROM referral_reservations
  `).get().count;
}

test("valid intent claimed and referral reserved", () => {
  const db = setup();
  try {
    assert.equal(claim(db).state, "claimed");
    assert.equal(state(db), "claimed");
    assert.equal(reservations(db), 1);
  } finally {
    db.close();
  }
});

test("replay cannot claim same intent twice", () => {
  const db = setup();
  try {
    claim(db);

    assert.throws(
      () => claim(db),
      /INTENT_NOT_AVAILABLE/
    );

    assert.equal(reservations(db), 1);
  } finally {
    db.close();
  }
});

test("wrong session rejected before reservation", () => {
  const db = setup();
  try {
    assert.throws(
      () => claim(db, { sessionId: "wrong-session" }),
      /INTENT_SESSION_MISMATCH/
    );

    assert.equal(state(db), "issued");
    assert.equal(reservations(db), 0);
  } finally {
    db.close();
  }
});

test("wrong referral ID rejected", () => {
  const db = setup();
  try {
    assert.throws(
      () => claim(db, { referralId: "REF-OTHER" }),
      /INTENT_REFERRAL_MISMATCH/
    );

    assert.equal(reservations(db), 0);
  } finally {
    db.close();
  }
});

test("wrong context commitment rejected", () => {
  const db = setup();
  try {
    assert.throws(
      () => claim(db, { contextMac: "b".repeat(64) }),
      /INTENT_CONTEXT_MISMATCH/
    );

    assert.equal(state(db), "issued");
  } finally {
    db.close();
  }
});

test("expired intent rejected", () => {
  const db = setup();
  try {
    assert.throws(
      () => claim(db, { nowMs: 300000 }),
      /INTENT_EXPIRED/
    );

    assert.equal(reservations(db), 0);
  } finally {
    db.close();
  }
});

test("rotated receiver key rejects stale intent", () => {
  const db = setup();
  try {
    db.prepare(`
      UPDATE active_keys
      SET key_id = 'key-v2'
      WHERE institution_id = 'org2'
    `).run();

    assert.throws(
      () => claim(db),
      /INTENT_RECEIVER_KEY_CHANGED/
    );

    assert.equal(state(db), "issued");
    assert.equal(reservations(db), 0);
  } finally {
    db.close();
  }
});

test("reservation conflict rolls back intent claim", () => {
  const db = setup();
  try {
    db.prepare(`
      INSERT INTO referral_reservations
      VALUES ('REF-SYNTH-001', 'another-intent')
    `).run();

    assert.throws(
      () => claim(db),
      (error) => {
        assert.ok(
          [
            "SQLITE_CONSTRAINT_PRIMARYKEY",
            "SQLITE_CONSTRAINT_UNIQUE",
          ].includes(error.code),
          `Unexpected SQLite constraint code: ${error.code}`
        );
        return true;
      }
    );

    // The UPDATE to 'claimed' must be rolled back
    // when the subsequent reservation INSERT fails.
    assert.equal(state(db), "issued");
    assert.equal(reservations(db), 1);

    const existing = db.prepare(`
      SELECT intent_id
      FROM referral_reservations
      WHERE referral_id = ?
    `).get("REF-SYNTH-001");

    assert.equal(existing.intent_id, "another-intent");
  } finally {
    db.close();
  }
});
