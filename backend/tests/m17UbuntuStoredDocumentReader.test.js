import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";

import {
  createUbuntuM17StoredDocumentReader,
} from "../src/services/m17UbuntuStoredDocumentReader.js";

const KEY = "referrals/M17SYNTHETIC001.json";
const BUCKET = "synthetic-test-bucket";

function clientWith(data) {
  const calls = [];

  return {
    calls,
    client: {
      async getObject(bucket, key) {
        calls.push({ bucket, key });

        return Readable.from(
          [Buffer.from(data)]
        );
      },
    },
  };
}

test("canonical object is read as a Buffer", async () => {
  const fake = clientWith('{"synthetic":true}');

  const reader = createUbuntuM17StoredDocumentReader({
    minioClient: fake.client,
    bucket: BUCKET,
  });

  const result = await reader(KEY);

  assert.equal(Buffer.isBuffer(result), true);
  assert.equal(
    result.toString("utf8"),
    '{"synthetic":true}',
  );

  assert.deepEqual(fake.calls, [{
    bucket: BUCKET,
    key: KEY,
  }]);
});

test("noncanonical keys are rejected before storage I/O", async () => {
  const fake = clientWith("{}");

  const reader = createUbuntuM17StoredDocumentReader({
    minioClient: fake.client,
    bucket: BUCKET,
  });

  for (const key of [
    "../secret",
    "referrals/../secret.json",
    "referrals/OTHER.txt",
    "/referrals/M17SYNTHETIC001.json",
    "",
  ]) {
    await assert.rejects(
      reader(key),
      /M17_STORAGE_OBJECT_KEY_INVALID/,
    );
  }

  assert.equal(fake.calls.length, 0);
});

test("oversized object is rejected", async () => {
  const fake = clientWith(
    Buffer.alloc(1024 * 1024 + 1),
  );

  const reader = createUbuntuM17StoredDocumentReader({
    minioClient: fake.client,
    bucket: BUCKET,
  });

  await assert.rejects(
    reader(KEY),
    /M17_STORAGE_OBJECT_TOO_LARGE/,
  );
});

test("missing object propagates a storage failure", async () => {
  const reader = createUbuntuM17StoredDocumentReader({
    minioClient: {
      async getObject() {
        throw new Error("SYNTHETIC_NOT_FOUND");
      },
    },
    bucket: BUCKET,
  });

  await assert.rejects(
    reader(KEY),
    /SYNTHETIC_NOT_FOUND/,
  );
});

test("invalid configuration is rejected", () => {
  assert.throws(
    () => createUbuntuM17StoredDocumentReader(),
    /M17_STORAGE_READER_CONFIG_INVALID/,
  );
});

test("empty object is rejected", async () => {
  const fake = clientWith(Buffer.alloc(0));

  const reader = createUbuntuM17StoredDocumentReader({
    minioClient: fake.client,
    bucket: BUCKET,
  });

  await assert.rejects(
    reader(KEY),
    /M17_STORAGE_OBJECT_EMPTY/,
  );
});
