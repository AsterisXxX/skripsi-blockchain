import test from "node:test";
import assert from "node:assert/strict";

import {
  assertM17MinioConfig,
} from "../src/config/m17MinioConfigPolicy.js";

const valid = {
  NODE_ENV: "staging",
  MINIO_ENDPOINT: "127.0.0.1",
  MINIO_PORT: "19090",
  MINIO_BUCKET: "m17-synthetic-referrals",
  MINIO_ACCESS_KEY: "synthetic-access",
  MINIO_SECRET_KEY: "synthetic-secret",
  MINIO_USE_SSL: "false",
};

test("explicit isolated staging config accepted", () => {
  assert.doesNotThrow(
    () => assertM17MinioConfig(valid)
  );
});

test("missing staging configuration rejected", () => {
  for (const key of [
    "MINIO_ENDPOINT",
    "MINIO_PORT",
    "MINIO_BUCKET",
    "MINIO_ACCESS_KEY",
    "MINIO_SECRET_KEY",
    "MINIO_USE_SSL",
  ]) {
    const env = { ...valid };
    delete env[key];

    assert.throws(
      () => assertM17MinioConfig(env),
      /M17_MINIO_EXPLICIT_CONFIGURATION_REQUIRED/
    );
  }
});

test("legacy MinIO port rejected", () => {
  assert.throws(
    () => assertM17MinioConfig({
      ...valid,
      MINIO_PORT: "9000",
    }),
    /M17_MINIO_ENDPOINT_REJECTED/
  );
});

test("unexpected endpoint and invalid ports rejected", () => {
  const cases = [
    { MINIO_ENDPOINT: "localhost" },
    { MINIO_ENDPOINT: "192.0.2.10" },
    { MINIO_PORT: "0" },
    { MINIO_PORT: "65536" },
    { MINIO_PORT: "abc" },
    { MINIO_PORT: "9000.0" },
  ];

  for (const change of cases) {
    assert.throws(
      () => assertM17MinioConfig({
        ...valid,
        ...change,
      }),
      /M17_MINIO_ENDPOINT_REJECTED/
    );
  }
});

test("invalid SSL configuration rejected", () => {
  assert.throws(
    () => assertM17MinioConfig({
      ...valid,
      MINIO_USE_SSL: "maybe",
    }),
    /M17_MINIO_SSL_CONFIGURATION_INVALID/
  );
});

test("non-staging retains existing behavior", () => {
  for (const mode of [
    "development",
    "production",
    "test",
  ]) {
    assert.doesNotThrow(
      () => assertM17MinioConfig({
        NODE_ENV: mode,
      })
    );
  }
});
