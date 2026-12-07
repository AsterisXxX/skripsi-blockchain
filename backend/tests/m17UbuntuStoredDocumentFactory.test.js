import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";

import {
  createUbuntuM17StoredDocumentFactory,
} from "../src/services/m17UbuntuStoredDocumentFactory.js";

const IDENTITY = {
  username: "nexusmed-staging",
  uid: 1001,
};

function validEnv() {
  return {
    NODE_ENV: "staging",
    WSL_DISTRO_NAME: "Ubuntu-24.04",
    HOME: "/home/nexusmed-staging",

    NEXUSMED_M17_STAGING_DATABASE_ENABLED: "true",
    NEXUSMED_M17_STAGING_GATEWAY_ENABLED: "false",
    NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED: "false",
    NEXUSMED_M17_READONLY_GATEWAY_ENABLED: "true",
    NEXUSMED_FABRIC_JOURNAL_MODE: "disabled",

    MINIO_ENDPOINT: "127.0.0.1",
    MINIO_PORT: "19090",
    MINIO_BUCKET: "nexusmed-m17-synthetic",
    MINIO_USE_SSL: "false",
    MINIO_ACCESS_KEY: "offline-writer-access",
    MINIO_SECRET_KEY: "offline-writer-secret",
    MINIO_READER_ACCESS_KEY: "offline-reader-access",
    MINIO_READER_SECRET_KEY: "offline-reader-secret",
  };
}

test("valid binding exposes read-only interface", async () => {
  const calls = [];

  const factory = createUbuntuM17StoredDocumentFactory({
    env: validEnv(),
    identity: IDENTITY,
    clientFactory(config) {
      calls.push({
        type: "client",
        endpoint: config.endPoint,
        port: config.port,
        useSSL: config.useSSL,
      });

      return {
        async getObject(bucket, key) {
          calls.push({ type: "get", bucket, key });
          return Readable.from([
            Buffer.from('{"synthetic":true}'),
          ]);
        },
      };
    },
  });

  assert.equal(Object.isFrozen(factory), true);

  assert.deepEqual(Object.keys(factory).sort(), [
    "allowFabricRetry",
    "allowFabricSubmit",
    "allowRegistryCommit",
    "loadStoredDocument",
  ]);

  assert.equal(factory.allowFabricSubmit, false);
  assert.equal(factory.allowFabricRetry, false);
  assert.equal(factory.allowRegistryCommit, false);

  assert.equal(typeof factory.putObject, "undefined");
  assert.equal(typeof factory.removeObject, "undefined");

  const result = await factory.loadStoredDocument(
    "referrals/M17SYNTHETIC001.json",
  );

  assert.equal(
    result.toString("utf8"),
    '{"synthetic":true}',
  );

  assert.deepEqual(calls, [
    {
      type: "client",
      endpoint: "127.0.0.1",
      port: 19090,
      useSSL: false,
    },
    {
      type: "get",
      bucket: "nexusmed-m17-synthetic",
      key: "referrals/M17SYNTHETIC001.json",
    },
  ]);
});

test("wrong bucket denied before client construction", () => {
  const env = validEnv();
  env.MINIO_BUCKET = "medical-referrals";

  let constructed = 0;

  assert.throws(
    () => createUbuntuM17StoredDocumentFactory({
      env,
      identity: IDENTITY,
      clientFactory() {
        constructed++;
        throw new Error("MUST_NOT_CONSTRUCT");
      },
    }),
    /M17_UBUNTU_STORAGE_ISOLATION_REJECTED/,
  );

  assert.equal(constructed, 0);
});

test("wrong runtime denied before client construction", () => {
  const env = validEnv();
  env.NODE_ENV = "production";

  let constructed = 0;

  assert.throws(
    () => createUbuntuM17StoredDocumentFactory({
      env,
      identity: IDENTITY,
      clientFactory() {
        constructed++;
        throw new Error("MUST_NOT_CONSTRUCT");
      },
    }),
    /M17_UBUNTU_READONLY_GATE_REJECTED/,
  );

  assert.equal(constructed, 0);
});

test("wrong identity denied before client construction", () => {
  let constructed = 0;

  assert.throws(
    () => createUbuntuM17StoredDocumentFactory({
      env: validEnv(),
      identity: { username: "asa", uid: 1000 },
      clientFactory() {
        constructed++;
        throw new Error("MUST_NOT_CONSTRUCT");
      },
    }),
    /M17_UBUNTU_IDENTITY_REJECTED/,
  );

  assert.equal(constructed, 0);
});

test("missing client factory fails closed", () => {
  assert.throws(
    () => createUbuntuM17StoredDocumentFactory({
      env: validEnv(),
      identity: IDENTITY,
    }),
    /M17_STORAGE_CLIENT_FACTORY_INVALID/,
  );
});

test("invalid storage key cannot reach MinIO", async () => {
  let reads = 0;

  const factory = createUbuntuM17StoredDocumentFactory({
    env: validEnv(),
    identity: IDENTITY,
    clientFactory() {
      return {
        async getObject() {
          reads++;
          throw new Error("MUST_NOT_READ");
        },
      };
    },
  });

  await assert.rejects(
    factory.loadStoredDocument("../secret"),
    /M17_STORAGE_OBJECT_KEY_INVALID/,
  );

  assert.equal(reads, 0);
});

test("factory binds dedicated reader credentials only", () => {
  const env = validEnv();
  let constructed = 0;

  createUbuntuM17StoredDocumentFactory({
    env,
    identity: IDENTITY,
    clientFactory(config) {
      constructed++;

      assert.equal(
        config.accessKey,
        env.MINIO_READER_ACCESS_KEY
      );
      assert.equal(
        config.secretKey,
        env.MINIO_READER_SECRET_KEY
      );
      assert.notEqual(
        config.accessKey,
        env.MINIO_ACCESS_KEY
      );
      assert.notEqual(
        config.secretKey,
        env.MINIO_SECRET_KEY
      );

      return {
        async getObject() {
          return Readable.from([Buffer.from("{}")]);
        },
      };
    },
  });

  assert.equal(constructed, 1);
});

test("missing reader credentials block client construction", () => {
  const env = validEnv();
  delete env.MINIO_READER_ACCESS_KEY;
  delete env.MINIO_READER_SECRET_KEY;

  let constructed = 0;

  assert.throws(
    () => createUbuntuM17StoredDocumentFactory({
      env,
      identity: IDENTITY,
      clientFactory() {
        constructed++;
        throw new Error("MUST_NOT_CONSTRUCT");
      },
    }),
    /M17_READER_CREDENTIALS_REQUIRED/
  );

  assert.equal(constructed, 0);
});

test("writer credentials cannot be reused by reader", () => {
  const env = validEnv();

  env.MINIO_READER_ACCESS_KEY = env.MINIO_ACCESS_KEY;
  env.MINIO_READER_SECRET_KEY = env.MINIO_SECRET_KEY;

  let constructed = 0;

  assert.throws(
    () => createUbuntuM17StoredDocumentFactory({
      env,
      identity: IDENTITY,
      clientFactory() {
        constructed++;
        throw new Error("MUST_NOT_CONSTRUCT");
      },
    }),
    /M17_READER_WRITER_CREDENTIAL_COLLISION/
  );

  assert.equal(constructed, 0);
});
