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


test("IC-02D authenticated referral capabilities", async () => {
  const previousMode = process.env.NEXUSMED_REFERRAL_WRITE_MODE;

  const app = express();
  app.use(express.json());
  app.post("/api/test-login", login);
  app.use("/api", referralRoutes);

  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, "127.0.0.1");
    instance.once("listening", () => resolve(instance));
    instance.once("error", reject);
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const endpoint = `${base}/api/referrals/capabilities`;

  async function loginAs(username) {
    const response = await fetch(`${base}/api/test-login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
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

  try {
    const org1 = await loginAs("sender");
    const org2 = await loginAs("receiver");

    process.env.NEXUSMED_REFERRAL_WRITE_MODE = "legacy";

    const anonymous = await fetch(endpoint);
    assert.equal(anonymous.status, 401);

    const forbidden = await fetch(endpoint, {
      headers: { cookie: org2 },
    });
    assert.equal(forbidden.status, 403);

    const legacy = await fetch(endpoint, {
      headers: { cookie: org1 },
    });
    assert.equal(legacy.status, 200);
    assert.equal(
      legacy.headers.get("cache-control"),
      "no-store"
    );
    assert.deepEqual(await legacy.json(), {
      writeEnvelopeVersion: 1,
    });

    process.env.NEXUSMED_REFERRAL_WRITE_MODE = "v2_only";

    const v2 = await fetch(endpoint, {
      headers: { cookie: org1 },
    });
    assert.equal(v2.status, 200);
    assert.equal(
      v2.headers.get("cache-control"),
      "no-store"
    );
    assert.deepEqual(await v2.json(), {
      writeEnvelopeVersion: 2,
    });

    process.env.NEXUSMED_REFERRAL_WRITE_MODE = "invalid-mode";

    const invalid = await fetch(endpoint, {
      headers: { cookie: org1 },
    });
    assert.equal(invalid.status, 503);
    assert.equal(
      invalid.headers.get("cache-control"),
      "no-store"
    );
    assert.ok((await invalid.json()).error);

    console.log("IC02D_ANONYMOUS_DENIED=PASS");
    console.log("IC02D_ORG2_DENIED=PASS");
    console.log("IC02D_LEGACY_V1=PASS");
    console.log("IC02D_V2_ONLY=PASS");
    console.log("IC02D_INVALID_MODE_503=PASS");
    console.log("IC02D_NO_STORE=PASS");
  } finally {
    if (previousMode === undefined) {
      delete process.env.NEXUSMED_REFERRAL_WRITE_MODE;
    } else {
      process.env.NEXUSMED_REFERRAL_WRITE_MODE = previousMode;
    }

    await new Promise((resolve, reject) => {
      server.close(error =>
        error ? reject(error) : resolve()
      );
    });
  }
});
