import test from "node:test";
import assert from "node:assert/strict";

import {
  assertUbuntuM17ReaderCredentialPolicy,
} from "../src/config/m17UbuntuReaderCredentialPolicy.js";

function validEnv() {
  return {
    MINIO_ACCESS_KEY: "writer-access",
    MINIO_SECRET_KEY: "writer-secret",
    MINIO_READER_ACCESS_KEY: "reader-access",
    MINIO_READER_SECRET_KEY: "reader-secret",
  };
}

test("dedicated reader credentials accepted", () => {
  const policy = assertUbuntuM17ReaderCredentialPolicy(
    validEnv()
  );

  assert.equal(policy.dedicatedReaderRequired, true);
  assert.equal(policy.writerCredentialFallback, false);
  assert.equal(policy.allowFabricSubmit, false);
  assert.equal(policy.allowFabricRetry, false);
  assert.equal(policy.allowRegistryCommit, false);
  assert.equal(Object.isFrozen(policy), true);

  assert.equal(
    JSON.stringify(policy).includes("reader-secret"),
    false
  );
});

test("missing reader access key fails closed", () => {
  const env = validEnv();
  delete env.MINIO_READER_ACCESS_KEY;

  assert.throws(
    () => assertUbuntuM17ReaderCredentialPolicy(env),
    /M17_READER_CREDENTIALS_REQUIRED/
  );
});

test("missing reader secret key fails closed", () => {
  const env = validEnv();
  delete env.MINIO_READER_SECRET_KEY;

  assert.throws(
    () => assertUbuntuM17ReaderCredentialPolicy(env),
    /M17_READER_CREDENTIALS_REQUIRED/
  );
});

test("writer access key reuse rejected", () => {
  const env = validEnv();
  env.MINIO_READER_ACCESS_KEY = env.MINIO_ACCESS_KEY;

  assert.throws(
    () => assertUbuntuM17ReaderCredentialPolicy(env),
    /M17_READER_WRITER_CREDENTIAL_COLLISION/
  );
});

test("writer secret key reuse rejected", () => {
  const env = validEnv();
  env.MINIO_READER_SECRET_KEY = env.MINIO_SECRET_KEY;

  assert.throws(
    () => assertUbuntuM17ReaderCredentialPolicy(env),
    /M17_READER_WRITER_CREDENTIAL_COLLISION/
  );
});

test("missing writer identity fails closed", () => {
  const env = validEnv();
  delete env.MINIO_ACCESS_KEY;

  assert.throws(
    () => assertUbuntuM17ReaderCredentialPolicy(env),
    /M17_WRITER_CREDENTIALS_REQUIRED/
  );
});

test("whitespace-only reader secret rejected", () => {
  const env = validEnv();
  env.MINIO_READER_SECRET_KEY = "   ";

  assert.throws(
    () => assertUbuntuM17ReaderCredentialPolicy(env),
    /M17_READER_CREDENTIALS_REQUIRED/
  );
});
