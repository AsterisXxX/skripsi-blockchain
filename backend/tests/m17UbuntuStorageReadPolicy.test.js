import test from "node:test";
import assert from "node:assert/strict";

import {
  assertUbuntuM17StorageReadPolicy,
} from "../src/config/m17UbuntuStorageReadPolicy.js";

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

    MINIO_ACCESS_KEY: "offline-placeholder",
    MINIO_SECRET_KEY: "offline-placeholder",
  };
}

test("isolated Ubuntu storage configuration accepted", () => {
  const policy = assertUbuntuM17StorageReadPolicy(
    validEnv(),
    IDENTITY,
  );

  assert.equal(policy.endpoint, "127.0.0.1");
  assert.equal(policy.port, 19090);
  assert.equal(policy.bucket, "nexusmed-m17-synthetic");
  assert.equal(policy.useSSL, false);

  assert.equal(policy.allowFabricSubmit, false);
  assert.equal(policy.allowFabricRetry, false);
  assert.equal(policy.allowRegistryCommit, false);

  assert.equal(Object.isFrozen(policy), true);
});

test("wrong bucket rejected", () => {
  assert.throws(
    () => assertUbuntuM17StorageReadPolicy(
      {
        ...validEnv(),
        MINIO_BUCKET: "medical-referrals",
      },
      IDENTITY,
    ),
    /M17_UBUNTU_STORAGE_ISOLATION_REJECTED/,
  );
});

test("wrong isolated port rejected", () => {
  assert.throws(
    () => assertUbuntuM17StorageReadPolicy(
      {
        ...validEnv(),
        MINIO_PORT: "19091",
      },
      IDENTITY,
    ),
    /M17_UBUNTU_STORAGE_ISOLATION_REJECTED/,
  );
});

test("SSL configuration mismatch rejected", () => {
  assert.throws(
    () => assertUbuntuM17StorageReadPolicy(
      {
        ...validEnv(),
        MINIO_USE_SSL: "true",
      },
      IDENTITY,
    ),
    /M17_UBUNTU_STORAGE_ISOLATION_REJECTED/,
  );
});

test("wrong Linux identity rejected", () => {
  assert.throws(
    () => assertUbuntuM17StorageReadPolicy(
      validEnv(),
      {
        username: "asa",
        uid: 1000,
      },
    ),
    /M17_UBUNTU_IDENTITY_REJECTED/,
  );
});

test("live submission flag rejected", () => {
  assert.throws(
    () => assertUbuntuM17StorageReadPolicy(
      {
        ...validEnv(),
        NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED: "true",
      },
      IDENTITY,
    ),
    /M17_UBUNTU_READONLY_GATE_REJECTED/,
  );
});

test("missing MinIO credentials rejected", () => {
  const env = validEnv();
  delete env.MINIO_SECRET_KEY;

  assert.throws(
    () => assertUbuntuM17StorageReadPolicy(
      env,
      IDENTITY,
    ),
    /M17_MINIO_EXPLICIT_CONFIGURATION_REQUIRED/,
  );
});

test("production runtime rejected", () => {
  assert.throws(
    () => assertUbuntuM17StorageReadPolicy(
      {
        ...validEnv(),
        NODE_ENV: "production",
      },
      IDENTITY,
    ),
    /M17_UBUNTU_READONLY_GATE_REJECTED/,
  );
});
