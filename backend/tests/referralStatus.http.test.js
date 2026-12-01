import test, { mock } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import Database from "better-sqlite3";

const db = new Database(":memory:");

db.exec(`
  CREATE TABLE institutions (
    id TEXT PRIMARY KEY,
    msp_id TEXT,
    status TEXT NOT NULL,
    can_send INTEGER NOT NULL,
    can_receive INTEGER NOT NULL
  );

  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    institution_id TEXT,
    status TEXT NOT NULL,
    session_version INTEGER NOT NULL
  );

  CREATE TABLE role_assignments (
    user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    revoked_at TEXT
  );

  CREATE TABLE departments (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    institution_id TEXT NOT NULL,
    status TEXT NOT NULL
  );

  CREATE TABLE referral_registry (
    referral_id TEXT PRIMARY KEY,
    sender_institution_id TEXT,
    receiver_institution_id TEXT,
    target_department_id TEXT,
    document_hash TEXT,
    status TEXT,
    fabric_transaction_id TEXT
  );

  INSERT INTO institutions VALUES
    ('org1', 'Org1MSP', 'approved', 1, 0),
    ('org2', 'Org2MSP', 'approved', 0, 1);

  INSERT INTO users VALUES
    ('sender', 'org1', 'active', 1),
    ('receiver', 'org2', 'active', 1),
    ('admin', NULL, 'active', 1);

  INSERT INTO role_assignments VALUES
    ('sender', 'referral_sender', NULL),
    ('receiver', 'referral_receiver', NULL),
    ('admin', 'consortium_admin', NULL);

  INSERT INTO departments VALUES
    ('poli_anak_org2', 'Poli Anak', 'org2', 'active'),
    ('poli_jantung_org2', 'Poli Jantung', 'org2', 'active'),
    ('poli_penyakit_dalam_org2', 'Poli Penyakit Dalam', 'org2', 'active'),
    ('poli_umum_org2', 'Poli Umum', 'org2', 'active');
`);

const root = new URL("../src/", import.meta.url);

mock.module(new URL("config/database.js", root), {
  defaultExport: db,
});

mock.module(new URL("services/staffAuthService.js", root), {
  namedExports: {
    authenticateStaff(username, password) {
      if (password !== "test") return null;

      const accounts = {
        sender: {
          id: "sender",
          username: "sender",
          role: "org1",
          institution: "Org1MSP",
          institutionId: "org1",
          permission: "referral_sender",
          sessionVersion: 1,
        },
        receiver: {
          id: "receiver",
          username: "receiver",
          role: "org2",
          institution: "Org2MSP",
          institutionId: "org2",
          permission: "referral_receiver",
          sessionVersion: 1,
        },
      };

      return accounts[username] ?? null;
    },
  },
});

mock.module(new URL("services/adminAuthService.js", root), {
  namedExports: {
    authenticateAdmin(username, password) {
      if (
        username !== "nexusadmin" ||
        password !== "test"
      ) return null;

      return {
        id: "admin",
        username,
        role: "consortium_admin",
        sessionVersion: 1,
      };
    },
  },
});

mock.module(new URL("config/minio.js", root), {
  namedExports: {
    minioClient: {},
    BUCKET: "synthetic-only",
    checkMinio: async () => true,
  },
});

mock.module(new URL("services/fabricService.js", root), {
  namedExports: {
    createReferralOnFabric: async () => {
      throw new Error("Unexpected Fabric call");
    },
    getReferralFromFabric: async () => {
      throw new Error("Unexpected Fabric call");
    },
  },
});

const { login } = await import(
  new URL("middleware/auth.js", root)
);

const { default: referralRoutes } = await import(
  new URL("routes/referralRoutes.js", root)
);


const B01_TXID = "c".repeat(64);
const B01_HASH = "a".repeat(64);

db.prepare(`
  INSERT INTO referral_registry (
    referral_id,
    sender_institution_id,
    receiver_institution_id,
    target_department_id,
    document_hash,
    status,
    fabric_transaction_id
  )
  VALUES (?, ?, ?, ?, ?, ?, ?)
`).run(
  "B01_PENDING",
  "org1",
  "org2",
  "poli_anak_org2",
  B01_HASH,
  "pending_ledger",
  null,
);

db.prepare(`
  INSERT INTO referral_registry (
    referral_id,
    sender_institution_id,
    receiver_institution_id,
    target_department_id,
    document_hash,
    status,
    fabric_transaction_id
  )
  VALUES (?, ?, ?, ?, ?, ?, ?)
`).run(
  "B01_COMMITTED",
  "org1",
  "org2",
  "poli_anak_org2",
  B01_HASH,
  "committed",
  B01_TXID,
);

db.prepare(`
  INSERT INTO referral_registry (
    referral_id,
    sender_institution_id,
    receiver_institution_id,
    target_department_id,
    document_hash,
    status,
    fabric_transaction_id
  )
  VALUES (?, ?, ?, ?, ?, ?, ?)
`).run(
  "B01_OTHER_OWNER",
  "org2",
  "org1",
  "poli_anak_org2",
  B01_HASH,
  "pending_storage",
  null,
);

test("B01 HTTP real-session authorization and read-only contract", async () => {
  const app = express();
  app.use(express.json());

  app.post("/api/test-login", login);
  app.use("/api", referralRoutes);

  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, "127.0.0.1");
    instance.once("listening", () => resolve(instance));
    instance.once("error", reject);
  });

  try {
    const base = `http://127.0.0.1:${server.address().port}`;

    async function signIn(username) {
      const response = await fetch(`${base}/api/test-login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username,
          password: "test",
        }),
      });

      assert.equal(response.status, 200);

      const cookie = response.headers.get("set-cookie");
      assert.ok(cookie?.includes("nexusmed_session="));

      return cookie.split(";")[0];
    }

    async function check(referralId, cookie, expectedStatus) {
      const headers = cookie ? { cookie } : {};

      const response = await fetch(
        `${base}/api/referrals/${encodeURIComponent(referralId)}/status`,
        { headers },
      );

      const body = await response.json();

      assert.equal(
        response.status,
        expectedStatus,
        `${referralId}: ${JSON.stringify(body)}`,
      );

      return body;
    }

    // Real login creates the cookie and in-memory session.
    const sender = await signIn("sender");
    const receiver = await signIn("receiver");
    const admin = await signIn("nexusadmin");

    // Capture the entire SQLite database AFTER login.
    // GET requests must not change its contents.
    const before = db.serialize();

    // Authentication and role authorization.
    await check("B01_PENDING", null, 401);
    await check("B01_PENDING", receiver, 403);
    await check("B01_PENDING", admin, 403);

    // Authorized sender.
    const pending = await check("B01_PENDING", sender, 200);

    assert.equal(pending.status, "pending_ledger");
    assert.equal(pending.referralId, "B01_PENDING");
    assert.equal(pending.transactionId, undefined);

    const committed = await check("B01_COMMITTED", sender, 200);

    assert.equal(committed.status, "committed");
    assert.equal(committed.transactionId, B01_TXID);

    // Prevent cross-institution existence disclosure.
    const other = await check("B01_OTHER_OWNER", sender, 404);
    const missing = await check("B01_NOT_FOUND", sender, 404);

    assert.deepEqual(other, missing);
    assert.equal(other.status, "not_found");

    // Invalid ID must not reach the registry query.
    const invalid = await check("../invalid", sender, 400);
    assert.equal(invalid.status, "invalid_id");

    // The status API must be read-only.
    assert.deepEqual(db.serialize(), before);

    // Revoking the sender role invalidates the session.
    db.prepare(`
      UPDATE role_assignments
      SET revoked_at = CURRENT_TIMESTAMP
      WHERE user_id = 'sender'
        AND role = 'referral_sender'
    `).run();

    await check("B01_PENDING", sender, 401);

    console.log("B01_HTTP_ANONYMOUS=PASS");
    console.log("B01_HTTP_ORG2_FORBIDDEN=PASS");
    console.log("B01_HTTP_ADMIN_FORBIDDEN=PASS");
    console.log("B01_HTTP_SENDER_PENDING=PASS");
    console.log("B01_HTTP_SENDER_COMMITTED=PASS");
    console.log("B01_HTTP_CROSS_OWNER=PASS");
    console.log("B01_HTTP_MISSING=PASS");
    console.log("B01_HTTP_INVALID_ID=PASS");
    console.log("B01_HTTP_READ_ONLY=PASS");
    console.log("B01_HTTP_REVOKED_SESSION=PASS");
  } finally {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
    db.close();
  }
});
